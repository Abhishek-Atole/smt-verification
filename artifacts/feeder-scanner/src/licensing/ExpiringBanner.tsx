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
          : 'bg-[#FFF4E5] dark:bg-[#FFF4E5]/10 border-b border-[#B8860B]/40 dark:border-[#FFF4E5]/20 px-4 py-1.5 text-center'
      }
    >
      <span className={`text-xs font-mono ${urgent ? 'text-white' : 'text-[#B8860B] dark:text-[#F1B25B]'}`}>
        License expires in {daysRemaining} day(s){date}. Contact{' '}
        <span className="font-bold">Infizent Technology</span> to renew.
      </span>
    </div>
  );
}
