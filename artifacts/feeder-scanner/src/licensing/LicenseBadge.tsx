import { useLicenseContext } from './license-context';

const WARN_DAYS = 30;

export function LicenseBadge() {
  const { valid, daysRemaining, loading } = useLicenseContext();
  const warn = valid && daysRemaining !== undefined && daysRemaining <= WARN_DAYS;

  const label = loading
    ? '…'
    : valid
      ? (warn ? `Licensed · ${daysRemaining}d` : 'Licensed')
      : 'No License';

  const colorClass = loading
    ? 'bg-slate-700 text-slate-400 border-slate-600'
    : valid
      ? (warn ? 'bg-[#FFF4E5]/10 text-[#F1B25B] border-[#FFF4E5]/20' : 'bg-success/10 text-success border-success/30')
      : 'bg-red-900/60 text-red-300 border-red-700';

  return (
    <span className={`inline-block text-[0.625rem] font-mono font-bold px-1.5 py-0.5 border rounded ${colorClass}`}>
      {label}
    </span>
  );
}
