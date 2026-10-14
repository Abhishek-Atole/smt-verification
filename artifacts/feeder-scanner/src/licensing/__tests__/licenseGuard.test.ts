// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, test, vi } from 'vitest';

// License validation + the blocking gate.
//
// The important test here is the round trip: a license produced by the REAL
// issuer tool must still validate. Making bad statuses block is only safe if
// correctly-issued licenses do not also flip to a blocking status — that is the
// difference between closing a fail-open and locking a live install out of the
// shop floor. So the first test runs generate-license.js as a subprocess and
// feeds its output through the real validator, rather than hand-rolling a
// signature the way the verifier expects (which would pass even if the issuer
// had drifted).
//
// The rest pin the specific holes: the schema-1 bypass, the empty-machineId
// skip, and the fact that tampering lands on a BLOCKING status rather than
// falling through to a usable app.
const HMAC_KEY = 'licensing-test-hmac-key-0123456789abcdef0123456789abcdef';
// fileURLToPath rather than __dirname: these are ESM modules, where __dirname
// is not defined. Five hops up from src/licensing/__tests__/ is the repo root.
const ISSUER = fileURLToPath(
  new URL('../../../../../artifacts/license-issuer/generate-license.js', import.meta.url),
);

// machineId.ts reads `window.electronAPI`; there is no window under node, and
// the real deployment is a browser, so stub it to the browser case.
(globalThis as unknown as { window: unknown }).window = {};

let validateLicense: typeof import('../licenseGuard')['validateLicense'];
let isBlockingStatus: typeof import('../LicenseBlockOverlay')['isBlockingStatus'];

/** Run the real issuer and return the decoded license it emitted. */
function issueLicense(args: string[]): Record<string, unknown> {
  const out = execFileSync('node', [ISSUER, ...args], {
    env: { ...process.env, LICENSE_HMAC_KEY: HMAC_KEY },
    encoding: 'utf8',
  });
  const lines = out.split('\n');
  const at = lines.findIndex((l) => l.includes('ACTIVATION STRING'));
  if (at < 0) throw new Error(`issuer printed no activation string:\n${out}`);
  const b64 = lines[at + 1].trim();
  return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
}

beforeAll(async () => {
  vi.stubEnv('VITE_LICENSE_HMAC_KEY', HMAC_KEY);
  ({ validateLicense } = await import('../licenseGuard'));
  ({ isBlockingStatus } = await import('../LicenseBlockOverlay'));
});

describe('validateLicense — the real issuer round trip', () => {
  test('a license from generate-license.js validates as active', async () => {
    const lic = issueLicense([
      '--customer', 'UCAL', '--type', 'professional',
      '--machine', 'dev-mode-no-machine-binding', '--days', '365',
    ]);
    expect(await validateLicense(lic as never)).toBe('active');
  });

  test('that same license is NOT blocking — the fix cannot lock out a good install', async () => {
    const lic = issueLicense([
      '--customer', 'UCAL', '--type', 'standard',
      '--machine', 'dev-mode-no-machine-binding', '--days', '365',
    ]);
    expect(isBlockingStatus(await validateLicense(lic as never))).toBe(false);
  });

  test('the issuer now emits the keys LicenseFeatures declares', () => {
    const lic = issueLicense([
      '--customer', 'UCAL', '--type', 'professional',
      '--machine', 'dev-mode-no-machine-binding', '--days', '365',
    ]);
    const features = lic.features as Record<string, unknown>;
    // Before this change only `adminDashboard` overlapped with the app's type.
    for (const key of ['maxLines', 'feederModule', 'locationVerification', 'exportPDF', 'finalReport', 'spliceTracking', 'qaSignOff', 'maxSessionHistory']) {
      expect(features[key], `features.${key} missing`).toBeDefined();
    }
    // ...and the old vocabulary is gone.
    expect(features.feederVerification).toBeUndefined();
    expect(features.printerChangeover).toBeUndefined();
  });
});

describe('validateLicense — the holes that were open', () => {
  test('tampering with expiresAt is invalid_signature, not expired — and it BLOCKS', async () => {
    const lic = issueLicense([
      '--customer', 'UCAL', '--type', 'standard',
      '--machine', 'dev-mode-no-machine-binding', '--days', '365',
    ]) as Record<string, unknown>;
    lic.expiresAt = '2099-01-01T00:00:00.000Z';

    const status = await validateLicense(lic as never);
    expect(status).toBe('invalid_signature');
    // The bug: this used to fall through to a fully usable app, so editing the
    // expiry *removed* the only restriction in place.
    expect(isBlockingStatus(status)).toBe(true);
  });

  test('a schemaVersion-1 license no longer validates without a signature', async () => {
    const forged = {
      licenseKey: 'AAAA-BBBB-CCCC-DDDD',
      licenseType: 'professional',
      status: 'active',
      customerId: 'x',
      customerName: 'X',
      activatedAt: new Date().toISOString(), // used to extend its own grace window
      expiresAt: new Date(Date.now() + 864e5 * 365).toISOString(),
      daysRemaining: 365,
      features: {},
      issuedBy: 'Infizent Technology',
      issuedTo: 'X',
      machineId: 'dev-mode-no-machine-binding',
      signature: '',
      schemaVersion: 1,
    };
    const status = await validateLicense(forged as never);
    expect(status).toBe('invalid_schema');
    expect(isBlockingStatus(status)).toBe(true);
  });

  test('a license with no machineId is wrong_machine, not silently accepted', async () => {
    const lic = issueLicense([
      '--customer', 'UCAL', '--type', 'standard',
      '--machine', 'dev-mode-no-machine-binding', '--days', '365',
    ]) as Record<string, unknown>;
    // Clear it AND re-sign, so the only thing wrong is the missing machine —
    // otherwise this would just be testing the signature again.
    lic.machineId = '';
    const { computeLicenseSignature } = await import('../licenseGuard');
    lic.signature = await computeLicenseSignature(lic as never, HMAC_KEY);

    const status = await validateLicense(lic as never);
    expect(status).toBe('wrong_machine');
    expect(isBlockingStatus(status)).toBe(true);
  });

  test('an expired but correctly-signed license is still just expired', async () => {
    const lic = issueLicense([
      '--customer', 'UCAL', '--type', 'standard',
      '--machine', 'dev-mode-no-machine-binding', '--days', '-1',
    ]) as Record<string, unknown>;
    const status = await validateLicense(lic as never);
    expect(status).toBe('expired');
    expect(isBlockingStatus(status)).toBe(true);
  });
});

describe('isBlockingStatus — the gate itself', () => {
  test('good and transient statuses do not block', () => {
    // `not_activated` is the state while the first-run trial is still being
    // generated; blocking it would flash an overlay over a healthy install.
    expect(isBlockingStatus('active')).toBe(false);
    expect(isBlockingStatus('trial_active')).toBe(false);
    expect(isBlockingStatus('not_activated')).toBe(false);
  });

  test('every non-usable status blocks', () => {
    expect(isBlockingStatus('expired')).toBe(true);
    expect(isBlockingStatus('invalid_signature')).toBe(true);
    expect(isBlockingStatus('wrong_machine')).toBe(true);
    expect(isBlockingStatus('invalid_schema')).toBe(true);
  });
});
