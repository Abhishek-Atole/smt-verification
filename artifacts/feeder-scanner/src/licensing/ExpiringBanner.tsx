import { useLicenseContext } from './license-context';

const WARN_DAYS = 30;
const URGENT_DAYS = 7;

/** Shown when a VALID licence is within 30 days of expiry. The hard lock is server-side. */
export function ExpiringBanner() {
  const { valid, daysRemaining, validUntil } = useLicenseContext();

  if (!valid || daysRemaining === undefined || daysRemaining > WARN_DAYS) return null;

  const urgent = daysRemaining <= URGENT_DAYS;
  const date = validUntil ? ` (${new Date(validUntil).toLocaleDateString('en-GB')})` : '';

  return (
    <div
      className={
        urgent
          ? 'bg-red-700 px-4 py-1.5 text-center text-white'
          : 'bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200 dark:border-amber-800 px-4 py-1.5 text-center'
      }
    >
      <span className={`text-xs font-mono ${urgent ? 'text-white' : 'text-amber-700 dark:text-amber-300'}`}>
        License expires in {daysRemaining} day(s){date}. Contact{' '}
        <span className="font-bold">Infizent Technology</span> to renew.
      </span>
    </div>
  );
}
