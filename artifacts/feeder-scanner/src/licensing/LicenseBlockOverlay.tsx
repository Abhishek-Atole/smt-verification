import { useLicenseContext } from './license-context';
import type { LicenseStatus } from './types';

/**
 * The app's license gate.
 *
 * This used to be `ExpiredBanner`, and it blocked on `status === 'expired'`
 * alone. Every other bad status fell through to a fully usable app — which made
 * the signature check actively counter-productive: editing any signed field
 * (say `expiresAt`) turns `expired` into `invalid_signature`, and
 * `invalid_signature` did not block, so tampering *removed* the only
 * restriction in place. An expired install could un-expire itself by changing
 * one character.
 *
 * Every status that means "this license is not good" now blocks. `active` and
 * `trial_active` do not, and neither does `not_activated` — that is the
 * transient state while `useLicense` is still generating the first-run trial,
 * and blocking it would flash an overlay over a healthy install.
 */
const BLOCKING: Record<string, { headline: string; body: string }> = {
  expired: {
    headline: 'License Expired',
    body: 'Contact Infizent Technology to renew your license.',
  },
  invalid_signature: {
    headline: 'Invalid License',
    body: 'This install’s license could not be verified. Contact Infizent Technology for a new activation string.',
  },
  wrong_machine: {
    headline: 'License Not Valid On This Device',
    body: 'This license was issued for a different device. Contact Infizent Technology for a license tied to this one.',
  },
  invalid_schema: {
    headline: 'License Update Required',
    body: 'This license uses an obsolete format. Contact Infizent Technology for a new activation string.',
  },
};

export function isBlockingStatus(status: LicenseStatus): boolean {
  return status in BLOCKING;
}

export function LicenseBlockOverlay() {
  const { license, status } = useLicenseContext();

  const copy = BLOCKING[status];
  if (!copy) return null;

  const expiredDate = status === 'expired' ? new Date(license.expiresAt).toLocaleDateString('en-GB') : null;

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/80">
      <div className="bg-white dark:bg-slate-900 border-2 border-red-500 rounded-lg p-8 max-w-md text-center shadow-2xl">
        <div className="text-red-500 text-5xl font-black mb-4">
          {status === 'expired' ? 'EXPIRED' : 'BLOCKED'}
        </div>
        <h2 className="text-xl font-bold mb-2">{copy.headline}</h2>
        {expiredDate && (
          <p className="text-sm text-muted-foreground mb-4">
            Your license expired on <strong>{expiredDate}</strong>.
          </p>
        )}
        <p className="text-sm text-muted-foreground mb-6">{copy.body}</p>
        <p className="text-xs text-muted-foreground">
          infizent.io · info@infizent.io
        </p>
      </div>
    </div>
  );
}
