import { useEffect, useState } from 'react';
import { adminApi, type AdminLicenceStatus } from '../api';
import { BRAND } from '../../brand';

const ADMIN_EMAIL = 'abhiatole17@gmail.com';

/**
 * Read-only licence page.
 *
 * The previous page could activate a licence from the running app, which meant an operator with
 * admin credentials could disable their own licence lock. Issuing and renewal now happen only on the
 * vendor machine with the private key; this page can show the status and the device id needed for a
 * renewal request, and nothing else.
 */
export default function LicensePage() {
  const [status, setStatus] = useState<AdminLicenceStatus | null>(null);
  const [deviceId, setDeviceId] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;

    adminApi
      .licenceStatus()
      .then((value) => {
        if (!cancelled) setStatus(value);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load licence status.');
      });

    fetch('/api/licence/device-id')
      .then((res) => res.json() as Promise<{ fingerprint?: string }>)
      .then((data) => {
        if (!cancelled) setDeviceId(data.fingerprint ?? '');
      })
      .catch(() => {
        /* the status card still works without the device id */
      });

    return () => {
      cancelled = true;
    };
  }, []);

  async function copyDeviceId() {
    if (!deviceId) return;
    try {
      await navigator.clipboard.writeText(deviceId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable (non-secure origin) — the id is selectable in the page */
    }
  }

  const date = (value?: string) => (value ? new Date(value).toLocaleDateString('en-GB') : '—');

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-black tracking-tight">License</h1>
        <p className="text-sm text-muted-foreground">{BRAND.company} — read-only licence status</p>
      </div>

      {error && (
        <div className="rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</div>
      )}

      {!status && !error && <p className="text-sm text-muted-foreground">Loading licence status…</p>}

      {status && (
        <>
          <div className="border rounded-lg p-4 space-y-3">
            <h2 className="font-bold text-sm">CURRENT LICENSE</h2>
            {status.valid ? (
              <div className="grid grid-cols-2 gap-3 text-sm font-mono">
                <div>
                  <span className="text-muted-foreground">Status:</span>{' '}
                  <span className="text-emerald-500">● Active</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Customer:</span> {status.clientName ?? '—'}
                </div>
                <div>
                  <span className="text-muted-foreground">Valid from:</span> {date(status.validFrom)}
                </div>
                <div>
                  <span className="text-muted-foreground">Expires:</span> {date(status.validUntil)} (
                  {status.daysRemaining ?? 0}d)
                </div>
                {/* The file licence contains no raw key. keyId is a short reference fingerprint. */}
                <div className="col-span-2">
                  <span className="text-muted-foreground">Key reference:</span>{' '}
                  <code className="font-mono">{status.keyId ?? '—'}</code>
                </div>
              </div>
            ) : (
              <div className="text-sm">
                <p className="font-semibold text-red-600">{status.reason ?? 'Licence unavailable'}</p>
                <p className="text-muted-foreground">{status.message}</p>
              </div>
            )}
          </div>

          <div className="border rounded-lg p-4 space-y-3">
            <h2 className="font-bold text-sm">MACHINE ID</h2>
            <p className="text-xs text-muted-foreground">
              Send this Device ID with a renewal request. The licence is bound to this server, so
              copying the app to another machine will not work.
            </p>
            <div className="flex items-center gap-2">
              <code className="flex-1 px-3 py-2 bg-muted rounded text-sm font-mono break-all">
                {deviceId || 'Loading…'}
              </code>
              <button
                onClick={copyDeviceId}
                className="px-3 py-2 bg-secondary text-secondary-foreground rounded text-xs font-medium shrink-0"
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>

          <div className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            Licence management is handled by the system administrator. To renew, email{' '}
            <a href={`mailto:${ADMIN_EMAIL}`} className="underline font-semibold">
              {ADMIN_EMAIL}
            </a>{' '}
            with the Device ID above. This portal cannot issue, extend or revoke a licence.
          </div>
        </>
      )}
    </div>
  );
}
