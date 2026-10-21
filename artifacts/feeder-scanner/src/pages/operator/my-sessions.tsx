import { useMemo, type ReactNode } from "react";
import { Link } from "wouter";
import { useListSessions } from "@workspace/api-client-react";
import { useAuth } from "@/context/auth-context";
import {
  CalendarCheck,
  CheckCircle2,
  Clock,
  Loader2,
  Play,
  Plus,
  Scissors,
  XCircle,
} from "lucide-react";

// "My Sessions Today" — the operator's own changeovers for the current day.
//
// The list comes from GET /api/sessions, which ALREADY scopes operators to the
// changeovers they own (creator or accepted handover co-owner — see sessions.ts:989).
// There is deliberately no ?operatorId= here: the server decides what "mine"
// means, so this page cannot be pointed at someone else's work.
//
// Filtering to "today" happens here rather than server-side because the endpoint
// returns the operator's whole history in one array and the per-operator set is
// small. If that stops being true, add a `today` param to the endpoint rather
// than paginating this page.
//
// KNOWN GAP vs the spec this was translated from: there is no qaStatus or
// rejectionReason on this endpoint, so the QA badge is derived from the session
// status. Showing a rejection reason would need the qa-rejections endpoint.

/**
 * Session statuses as the user sees them.
 *
 * The vocabulary is the real `changeover_session_status` enum. Anything not
 * listed falls back to a neutral badge rather than rendering blank, so a new
 * status added server-side degrades visibly instead of invisibly.
 */
const STATUS_STYLE: Record<string, { label: string; className: string; icon: ReactNode }> = {
  active: {
    label: "In Progress",
    className: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
    icon: <Play size={11} />,
  },
  completed: {
    label: "Completed",
    className: "bg-green-500/10 text-green-600 dark:text-green-400",
    icon: <CheckCircle2 size={11} />,
  },
  qa_confirmed: {
    label: "QA Confirmed",
    className: "bg-green-500/10 text-green-600 dark:text-green-400",
    icon: <CheckCircle2 size={11} />,
  },
  pending_qa: {
    label: "Pending QA",
    className: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
    icon: <Clock size={11} />,
  },
  qa_in_review: {
    label: "QA In Review",
    className: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
    icon: <Clock size={11} />,
  },
  active_splicing: {
    label: "Splicing",
    className: "bg-purple-500/10 text-purple-600 dark:text-purple-400",
    icon: <Scissors size={11} />,
  },
  handed_over: {
    label: "Handed Over",
    className: "bg-slate-500/10 text-slate-600 dark:text-slate-400",
    icon: <CheckCircle2 size={11} />,
  },
  cancelled: {
    label: "Cancelled",
    className: "bg-red-500/10 text-red-600 dark:text-red-400",
    icon: <XCircle size={11} />,
  },
  incomplete: {
    label: "Incomplete",
    className: "bg-red-500/10 text-red-600 dark:text-red-400",
    icon: <XCircle size={11} />,
  },
};

const FALLBACK_STYLE = {
  label: "Unknown",
  className: "bg-slate-500/10 text-muted-foreground",
  icon: <Clock size={11} />,
};

function styleFor(status: string) {
  return STATUS_STYLE[status] ?? { ...FALLBACK_STYLE, label: status };
}

/** Local calendar day, matching how the rest of the UI labels dates. */
function isToday(value: string | Date | null | undefined): boolean {
  if (!value) return false;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return false;
  const now = new Date();
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  );
}

function formatTime(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export default function MySessionsToday() {
  const { user } = useAuth();
  const { data, isLoading } = useListSessions();

  // The generated hook's payload is a bare array; guard rather than assume, the
  // same way dashboard.tsx does.
  const sessions = Array.isArray(data) ? data : [];

  const todays = useMemo(
    () =>
      sessions
        .filter((s: any) => isToday(s.startTime ?? s.createdAt))
        .sort(
          (a: any, b: any) =>
            new Date(b.startTime ?? 0).getTime() - new Date(a.startTime ?? 0).getTime(),
        ),
    [sessions],
  );

  const counts = useMemo(() => {
    const done = (s: any) => ["completed", "qa_confirmed", "handed_over"].includes(s.status);
    return {
      total: todays.length,
      complete: todays.filter(done).length,
      inProgress: todays.filter((s: any) => s.status === "active").length,
      cancelled: todays.filter((s: any) => s.status === "cancelled").length,
    };
  }, [todays]);

  return (
    <div className="p-4 md:p-6 flex flex-col gap-5">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-bold text-foreground flex items-center gap-2">
            <CalendarCheck size={20} className="text-primary" />
            My Sessions Today
          </h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            {user?.name ?? "Operator"} ·{" "}
            {new Date().toLocaleDateString(undefined, {
              weekday: "long",
              day: "numeric",
              month: "long",
            })}
          </p>
        </div>
        <Link
          href="/feeder/sessions/new"
          className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold text-primary-foreground bg-primary active:scale-95 transition-transform"
        >
          <Plus size={15} />
          New Session
        </Link>
      </div>

      {todays.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {[
            { label: "Total", value: counts.total, className: "text-primary" },
            { label: "Complete", value: counts.complete, className: "text-green-600 dark:text-green-400" },
            { label: "In Progress", value: counts.inProgress, className: "text-amber-600 dark:text-amber-400" },
            { label: "Cancelled", value: counts.cancelled, className: "text-red-600 dark:text-red-400" },
          ].map((s) => (
            <div
              key={s.label}
              className="rounded-xl p-3 text-center bg-card border border-border"
            >
              <div className={`font-mono text-2xl font-bold ${s.className}`}>{s.value}</div>
              <div className="text-[0.625rem] text-muted-foreground uppercase tracking-wide mt-0.5">
                {s.label}
              </div>
            </div>
          ))}
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center justify-center py-20 text-muted-foreground gap-2">
          <Loader2 size={18} className="animate-spin" />
          <span className="text-sm">Loading your sessions…</span>
        </div>
      ) : todays.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20 gap-4">
          <div className="w-16 h-16 rounded-2xl flex items-center justify-center bg-muted">
            <Clock size={28} className="text-muted-foreground" />
          </div>
          <div className="text-center">
            <p className="text-base font-semibold text-foreground">No sessions yet today</p>
            <p className="text-sm text-muted-foreground mt-1">
              Start a new session to begin feeder verification
            </p>
          </div>
          <Link
            href="/feeder/sessions/new"
            className="px-6 py-3 rounded-xl font-semibold text-sm text-primary-foreground bg-primary active:scale-95 transition-transform"
          >
            Start First Session
          </Link>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {todays.map((s: any) => {
            const style = styleFor(s.status);
            return (
              <Link
                key={s.id}
                href={`/feeder/sessions/${s.id}`}
                className="block rounded-xl p-4 bg-card border border-border transition-colors hover:border-primary/40"
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="flex-1 min-w-0">
                    <span
                      className={`inline-flex items-center gap-1 text-[0.625rem] font-bold uppercase tracking-widest px-2 py-0.5 rounded-full ${style.className}`}
                    >
                      {style.icon}
                      {style.label}
                    </span>
                    <h3 className="font-semibold text-foreground truncate mt-1.5">
                      {s.panelName ?? s.bomName ?? `Session ${s.id}`}
                    </h3>
                    <p className="text-sm text-muted-foreground mt-0.5">
                      {s.lineName ? `Line ${s.lineName} · ` : ""}
                      Shift {s.shiftName ?? "—"} · {formatTime(s.startTime)}
                      {s.endTime ? ` – ${formatTime(s.endTime)}` : ""}
                    </p>
                  </div>
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
