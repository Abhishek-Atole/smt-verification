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
      ? (warn ? 'bg-amber-900/60 text-amber-300 border-amber-700' : 'bg-emerald-900/60 text-emerald-300 border-emerald-700')
      : 'bg-red-900/60 text-red-300 border-red-700';

  return (
    <span className={`inline-block text-[0.625rem] font-mono font-bold px-1.5 py-0.5 border rounded ${colorClass}`}>
      {label}
    </span>
  );
}
