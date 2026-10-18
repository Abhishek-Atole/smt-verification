import { useState, useCallback, useEffect } from 'react';
import type { LicenseInfo, LicenseCustomer, LicenseStatus } from './types';
import { TRIAL_FEATURES, STANDARD_FEATURES } from './types';
import { generateUUID, computeSignature } from './licenseGuard';
import { activationStatus } from '../activation/status';
import { ACTIVATION_PRODUCT, ACTIVATION_PUBLIC_KEY } from '../activation/publicKey';
import { getMachineId } from './machineId';
import { getInstallId } from '../activation/installId';
import { BRAND } from '../brand';

const LICENSE_KEY = 'lic_info';

/**
 * The options ActivationGuard needs, resolved once per call.
 *
 * `licenseKey` on a stored LicenseInfo now holds the RAW ACTIVATION KEY, not a generated UUID. That
 * keeps the stored shape — and every consumer reading `license.customerName`, `license.expiresAt`
 * and the rest — unchanged while the credential underneath it changes completely.
 */
async function activationOpts() {
  return {
    publicKeyPem: ACTIVATION_PUBLIC_KEY,
    // getInstallId(), NOT getMachineId() — the latter is a browser constant, so every install
    // would verify against the same string. See src/activation/installId.ts.
    installId: getInstallId(),
    product: ACTIVATION_PRODUCT,
  };
}

/**
 * The last instant of a calendar day, in LOCAL time.
 *
 * NOT `T23:59:59Z`. That is midnight-to-8am IST on the FOLLOWING day, so a key valid "to 2026-10-31"
 * would stay open into 1 November for this deployment — the same naive-timestamp/UTC trap that made
 * `my-stats` chart the night shift on the wrong day. The payload's date is a calendar day; the record
 * has to expire on that day as the site reads a calendar.
 */
function localEndOfDay(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00`);
  d.setDate(d.getDate() + 1);
  d.setMilliseconds(-1);
  return d.toISOString();
}

/** Rebuild the LicenseInfo shape the rest of the app reads, from a verified activation payload. */
function licenseFromPayload(payload: {
  customer: string;
  validFrom: string;
  validTo: string;
  keyId: string;
}, key: string): LicenseInfo {
  return {
    licenseKey: key,
    licenseType: 'standard',
    status: 'active',
    customerId: payload.customer,
    customerName: payload.customer,
    activatedAt: new Date(payload.validFrom).toISOString(),
    expiresAt: localEndOfDay(payload.validTo),
    daysRemaining: computeDaysRemaining(localEndOfDay(payload.validTo)),
    features: STANDARD_FEATURES,
    issuedBy: BRAND.company,
    issuedTo: payload.customer,
    machineId: '',
    schemaVersion: SCHEMA_VERSION,
    signature: payload.keyId,
  } as LicenseInfo;
}
const CUSTOMER_KEY = 'lic_customer';
const SCHEMA_VERSION = 2;

function loadJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(key: string, value: unknown): void {
  localStorage.setItem(key, JSON.stringify(value));
}

function computeDaysRemaining(expiresAt: string): number {
  const now = new Date();
  const exp = new Date(expiresAt);
  const diff = exp.getTime() - now.getTime();
  return Math.max(0, Math.ceil(diff / (1000 * 60 * 60 * 24)));
}

async function getOrCreateTrialMarker(): Promise<{ firstActivated: string; machineId: string } | null> {
  const fileData = await window.electronAPI?.trialRead?.();
  if (fileData) {
    try { return JSON.parse(fileData); } catch {}
  }
  const regData = await window.electronAPI?.trialReadRegistry?.();
  if (regData) {
    try { return JSON.parse(regData); } catch {}
  }
  return null;
}

async function writeTrialMarker(machineId: string): Promise<void> {
  const marker = JSON.stringify({
    firstActivated: new Date().toISOString(),
    machineId,
  });
  await window.electronAPI?.trialWrite?.(marker);
  await window.electronAPI?.trialWriteRegistry?.(marker);
}

async function generateTrialLicense(): Promise<LicenseInfo> {
  const marker = await getOrCreateTrialMarker();
  const activatedAt = marker ? marker.firstActivated : new Date().toISOString();
  const firstMachineId = marker ? marker.machineId : await getMachineId();
  const now = new Date(activatedAt);
  const expiry = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);

  if (!marker) {
    await writeTrialMarker(firstMachineId);
  }

  const partial: Omit<LicenseInfo, 'signature'> = {
    licenseKey: generateUUID(),
    licenseType: 'trial',
    status: 'trial_active',
    customerId: 'TRIAL',
    customerName: 'Trial User',
    activatedAt,
    expiresAt: expiry.toISOString(),
    daysRemaining: computeDaysRemaining(expiry.toISOString()),
    features: TRIAL_FEATURES,
    issuedBy: BRAND.company,
    issuedTo: 'Trial User',
    machineId: firstMachineId,
    schemaVersion: SCHEMA_VERSION,
  };

  return { ...partial, signature: await computeSignature(partial) };
}

export function useLicense() {
  const [license, setLicense] = useState<LicenseInfo | null>(null);
  const [status, setStatus] = useState<LicenseStatus>('not_activated');
  const [loading, setLoading] = useState(true);

  const [customer, setCustomer] = useState<LicenseCustomer>(() =>
    loadJSON<LicenseCustomer>(CUSTOMER_KEY, {
      id: 'TRIAL',
      name: 'Trial User',
    })
  );

  useEffect(() => {
    (async () => {
      const stored = loadJSON<LicenseInfo | null>(LICENSE_KEY, null);
      if (!stored) {
        const trial = await generateTrialLicense();
        saveJSON(LICENSE_KEY, trial);
        setLicense(trial);
        // THE TRIAL IS DELIBERATELY NOT VERIFIED. ActivationGuard's whole property is that the app
        // cannot mint credentials it will accept; a locally-generated trial would either need a
        // signature (which the app must not be able to produce) or an exception, and an exception is
        // the old weakness wearing a new name. So the trial is what it honestly is: a LOCAL marker,
        // trusted only because it lives on the machine it was written to, and as patchable as any
        // client-side check. It is not a licence and must not be treated as one.
        setStatus('trial_active');
      } else {
        stored.daysRemaining = computeDaysRemaining(stored.expiresAt);
        setLicense(stored);
        // TWO KINDS OF RECORD LIVE IN THE SAME SLOT, and they are checked differently.
        //
        // A TRIAL is a local marker, not a credential: its `licenseKey` is a generated UUID with no
        // signature behind it, so running it through activationStatus reports `malformed` and locks
        // the app out on the SECOND load — it works once, then never. Caught by an arena reviewer
        // ("trial record survives one load") against the first version of this swap.
        //
        // A LICENSED record holds the raw activation key, and IS re-verified on every load rather
        // than trusted because it was accepted once.
        if (stored.licenseType === 'trial') {
          setStatus(new Date(stored.expiresAt) > new Date() ? 'trial_active' : 'expired');
        } else {
          setStatus((await activationStatus(stored.licenseKey, await activationOpts())).status);
        }
      }
      setLoading(false);
    })();
  }, []);

  useEffect(() => {
    if (license) saveJSON(LICENSE_KEY, license);
  }, [license]);

  useEffect(() => {
    saveJSON(CUSTOMER_KEY, customer);
  }, [customer]);

  const activateLicense = useCallback(
    async (activationString: string) => {
      try {
        // The pasted string IS the activation key — `base64url(payload).base64url(signature)`.
        // Nothing is decoded here first: verification is what makes the payload trustworthy, so
        // reading it before checking the signature would be reading attacker-controlled data.
        const result = await activationStatus(activationString, await activationOpts());
        if (result.status === 'active' && result.payload) {
          const filled = licenseFromPayload(result.payload, activationString.trim());
          setLicense(filled);
          setStatus('active');
          setCustomer({ id: result.payload.customer, name: result.payload.customer });
          return null;
        }
        return result.status;
      } catch {
        return 'invalid_signature';
      }
    },
    []
  );

  const updateCustomer = useCallback((updates: Partial<LicenseCustomer>) => {
    setCustomer((prev) => ({ ...prev, ...updates }));
  }, []);

  return {
    license: license!,
    customer,
    status,
    loading,
    activateLicense,
    updateCustomer,
  };
}
