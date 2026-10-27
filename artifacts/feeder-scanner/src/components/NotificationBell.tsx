import { useEffect, useState } from "react";
import { Bell, BellRing, CheckCircle2, Eraser, Info, TriangleAlert, XCircle } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "@/lib/utils";

// Module 14 — the bell is now driven by the scoped server feed (GET
// /api/notifications), not by local toasts. Rows arrive already filtered to
// this user's role/id; per-user "seen" is tracked server-side, so unread state
// is consistent across a user's devices and local scan toasts no longer leak in.
interface FeedRow {
  id: number;
  type: string;
  message: string;
  detail?: string | null;
  eventClass?: string | null;
  createdAt: string;
  seen: boolean;
}

export type { FeedRow };

// The server feed caps at 100 rows (route clamps ?limit to 100), so the badge is
// honest up to that cap and deliberately shows 99+ beyond it rather than a count
// of only the rows this panel fetched (the old "?limit=30" badge stopped at 30).
const FEED_ROW_LIMIT = 100;
const FEED_URL = `/api/notifications?limit=${FEED_ROW_LIMIT}`;
const BELL_QUERY_KEY = ["notification-bell"] as const;
// "Clear all" hides the loaded rows on this device only. The server feed keeps
// the history and its per-user seen flags — clearing here is a local filter, not
// a deletion, so a fresh notification after a clear still shows up everywhere.
const CLEARED_KEY = "notifications_cleared_ids";

function loadClearedIds(): number[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(CLEARED_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((v): v is number => typeof v === "number") : [];
  } catch {
    return [];
  }
}

function persistClearedIds(ids: number[]): void {
  try {
    localStorage.setItem(CLEARED_KEY, JSON.stringify(ids.slice(-500)));
  } catch {
    // Quota/private mode — ignoring is safe, clearing just becomes ephemeral.
  }
}

type RowToneKey = "success" | "error" | "warning" | "info";

const TONE: Record<RowToneKey, { icon: React.ComponentType<{ className?: string }>; iconColor: string; chipBg: string }> = {
  success: { icon: CheckCircle2, iconColor: "text-emerald-600", chipBg: "bg-emerald-500/10" },
  error: { icon: XCircle, iconColor: "text-red-600", chipBg: "bg-red-500/10" },
  warning: { icon: TriangleAlert, iconColor: "text-amber-600", chipBg: "bg-amber-500/10" },
  info: { icon: Info, iconColor: "text-blue-600", chipBg: "bg-blue-500/10" },
};

function toneFor(type: string) {
  return (
    TONE[type as RowToneKey] ?? {
      icon: Info,
      iconColor: "text-slate-500",
      chipBg: "bg-slate-500/10",
    }
  );
}

function timeAgo(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/**
 * Top-bar notification bell with an unread-count badge and a dropdown panel.
 * Notifications come from the scoped server feed and stay unread until the panel
 * is opened, which marks the loaded unread rows seen server-side
 * ("auto-clear on view"). History is retained on the server — there is no
 * client-side clear.
 */
export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [dismissedIds, setDismissedIds] = useState<number[]>(() => loadClearedIds());
  const queryClient = useQueryClient();

  const { data } = useQuery({
    queryKey: BELL_QUERY_KEY,
    queryFn: async () => {
      const res = await fetch(FEED_URL, { credentials: "include" });
      if (!res.ok) return { notifications: [] as FeedRow[] };
      return (await res.json()) as { notifications: FeedRow[] };
    },
    refetchInterval: 15_000,
    refetchOnWindowFocus: false,
  });

  const history = data?.notifications ?? [];
  const dismissed = new Set(dismissedIds);
  const visible = history.filter((n) => !dismissed.has(n.id));
  const unread = visible.reduce((n, item) => n + (item.seen ? 0 : 1), 0);

  // A dismissed id that is no longer in the feed (row aged past the limit) is
  // dead weight — prune the stored list to what the feed actually carries.
  useEffect(() => {
    if (history.length === 0) return;
    setDismissedIds((prev) => {
      const kept = prev.filter((id) => history.some((n) => n.id === id));
      if (kept.length === prev.length) return prev;
      persistClearedIds([...kept].reverse());
      return kept;
    });
  }, [history]);

  const markSeen = useMutation({
    mutationFn: async (ids: number[]) => {
      await fetch("/api/notifications/seen", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: BELL_QUERY_KEY }),
  });

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && unread > 0) {
      markSeen.mutate(visible.filter((n) => !n.seen).map((n) => n.id));
    }
  };

  const clearAll = () => {
    if (visible.length === 0) return;
    const unreadIds = visible.filter((n) => !n.seen).map((n) => n.id);
    if (unreadIds.length > 0) markSeen.mutate(unreadIds);
    // Newest last so a rotation cap in clearLocalStorage keeps recent ids.
    persistClearedIds([...visible.map((n) => n.id)].reverse());
    setDismissedIds(visible.map((n) => n.id));
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={toggle}
        title="Notifications"
        aria-label={`Notifications${unread > 0 ? ` (${unread} unread)` : ""}`}
        aria-expanded={open}
        className="relative inline-flex h-9 w-9 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <Bell className="h-4 w-4" />
        {unread > 0 && (
          <span className="absolute -right-0.5 -top-0.5 inline-flex min-w-[1.1rem] items-center justify-center rounded-full bg-red-600 px-1 text-[0.625rem] font-bold leading-4 text-white">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-[9998]" onClick={() => setOpen(false)} />
          <div className="absolute right-0 z-[9999] mt-2 w-[22rem] max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg border border-border bg-card text-card-foreground shadow-xl">
            <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
              <div className="flex items-center gap-2">
                <BellRing className="h-4 w-4 text-primary" />
                <span className="text-sm font-semibold">Notifications</span>
              </div>
              <div className="flex items-center gap-2">
                {unread > 0 && (
                  <span className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-bold text-primary">
                    {unread} unread
                  </span>
                )}
                {visible.length > 0 && (
                  <button
                    type="button"
                    onClick={clearAll}
                    disabled={markSeen.isPending}
                    title="Hide these notifications on this device (history stays on the server)"
                    className="inline-flex items-center gap-1 rounded-sm text-[0.6875rem] font-semibold text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Eraser className="h-3.5 w-3.5" />
                    Clear all
                  </button>
                )}
              </div>
            </div>
            <div className="max-h-[26rem] overflow-y-auto" role="list">
              {visible.length === 0 ? (
                <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
                  <span className="flex h-10 w-10 items-center justify-center rounded-full bg-muted">
                    <Bell className="h-5 w-5 text-muted-foreground/60" />
                  </span>
                  <p className="text-sm font-medium text-foreground/80">No notifications</p>
                  <p className="text-xs text-muted-foreground">
                    QA requests and system alerts will appear here.
                  </p>
                </div>
              ) : (
                visible.map((n) => {
                  const tone = toneFor(n.type);
                  const Icon = tone.icon;
                  return (
                    <div
                      key={n.id}
                      role="listitem"
                      className={cn(
                        "flex items-start gap-3 border-b border-border/60 px-4 py-3 last:border-b-0",
                        !n.seen && "bg-primary/[0.04]",
                      )}
                    >
                      <span
                        className={cn(
                          "mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md",
                          tone.chipBg,
                        )}
                        aria-hidden
                      >
                        <Icon className={cn("h-4 w-4", tone.iconColor)} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-start justify-between gap-2">
                          <p
                            className={cn(
                              "text-[0.8125rem] leading-snug",
                              n.seen ? "text-muted-foreground" : "font-semibold text-foreground",
                            )}
                          >
                            {n.message}
                          </p>
                          {!n.seen && (
                            <span
                              className="mt-1 inline-block h-2 w-2 shrink-0 rounded-full bg-primary"
                              title="Unread"
                            />
                          )}
                        </div>
                        {n.detail && (
                          <p className="mt-0.5 line-clamp-3 whitespace-pre-line text-xs text-muted-foreground/80">
                            {n.detail}
                          </p>
                        )}
                        <p
                          className="mt-1 text-[0.6875rem] text-muted-foreground/70"
                          title={new Date(n.createdAt).toLocaleString()}
                        >
                          {timeAgo(n.createdAt)}
                        </p>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
