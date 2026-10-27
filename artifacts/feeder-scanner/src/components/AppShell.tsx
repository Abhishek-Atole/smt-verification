import { useEffect, useState } from "react";
import { Clock, AlertCircle } from "lucide-react";
import { useLocation } from "wouter";
import { useAuth } from "@/context/auth-context";
import { useSession } from "@/context/session-context";
import { useFloorMode, useFloorModeShortcut } from "@/components/operator/floor-mode";
import { AppLogo } from "@/components/AppLogo";
import { appConfig } from "@/lib/appConfig";
import { formatSmtSessionCode } from "@/lib/session-code";
import { NotificationBell } from "@/components/NotificationBell";

interface AppShellProps {
  children: React.ReactNode;
}

interface SessionSummary {
  id: number;
  startedAt: string | null;
  status: string;
  panelId?: string | null;
}

export function AppShell({ children }: AppShellProps) {
  const { user } = useAuth();
  const { activeSession, loading: sessionLoading } = useSession();
  const { isFloorMode } = useFloorMode();
  // Bound once, here, so the shortcut works on every page and not only where the
  // header button happens to be mounted.
  useFloorModeShortcut();
  const [location] = useLocation();
  const [time, setTime] = useState<string>(new Date().toLocaleTimeString());
  const [lastActionTime, setLastActionTime] = useState<string>(new Date().toLocaleTimeString());
  const [bomLoaded, setBomLoaded] = useState(true);

  // Display state: which session to show in the top-right badge
  const [displaySession, setDisplaySession] = useState<SessionSummary | null>(null);
  const [displayLoading, setDisplayLoading] = useState(true);

  // Determine the source of the displayed session:
  // - On /session/:id (numeric) -> fetch that specific session
  // - Otherwise -> fetch the latest session from the database
  useEffect(() => {
    if (!user) {
      setDisplaySession(null);
      setDisplayLoading(false);
      return;
    }

    const sessionMatch = location.match(/^\/session\/(\d+)(?:\/.*)?$/);
    const targetSessionId = sessionMatch ? Number(sessionMatch[1]) : null;

    let cancelled = false;
    setDisplayLoading(true);

    const load = async () => {
      try {
        if (targetSessionId !== null) {
          // Specific session page -> fetch that session directly
          const res = await fetch(`/api/sessions/${targetSessionId}`, {
            credentials: "include",
          });
          if (!res.ok) {
            if (!cancelled) {
              setDisplaySession(null);
              setDisplayLoading(false);
            }
            return;
          }
          const data = await res.json();
          const s = (data && (data.session || data)) as (SessionSummary & { startTime?: string | null }) | null;
          if (!cancelled) {
            setDisplaySession(
              s && s.id
                ? {
                    id: s.id,
                    startedAt: s.startedAt ?? s.startTime ?? null,
                    status: s.status ?? "active",
                    panelId: s.panelId,
                  }
                : null,
            );
            setDisplayLoading(false);
          }
          return;
        }

        // Dashboard / other pages -> fetch the latest session (most recent by start time)
        const res = await fetch(`/api/sessions/latest`, {
          credentials: "include",
        });
        if (!res.ok) {
          if (!cancelled) {
            setDisplaySession(null);
            setDisplayLoading(false);
          }
          return;
        }
        const data = await res.json();
        const latest: SessionSummary | null = data?.session ?? null;
        if (!cancelled) {
          setDisplaySession(
            latest
              ? { id: latest.id, startedAt: latest.startedAt ?? null, status: latest.status ?? "active", panelId: latest.panelId }
              : null,
          );
          setDisplayLoading(false);
        }
      } catch {
        if (!cancelled) {
          setDisplaySession(null);
          setDisplayLoading(false);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [user, location]);

  // Periodic refresh every 10s to keep the latest-session badge current
  useEffect(() => {
    const interval = setInterval(() => {
      if (!user) return;
      const sessionMatch = location.match(/^\/session\/(\d+)(?:\/.*)?$/);
      const targetSessionId = sessionMatch ? Number(sessionMatch[1]) : null;
      void (async () => {
        try {
          if (targetSessionId !== null) {
            const res = await fetch(`/api/sessions/${targetSessionId}`, { credentials: "include" });
            if (!res.ok) return;
          const data = await res.json();
          const s = (data && (data.session || data)) as (SessionSummary & { startTime?: string | null }) | null;
          if (s && s.id) {
            setDisplaySession({
              id: s.id,
              startedAt: s.startedAt ?? s.startTime ?? null,
              status: s.status ?? "active",
              panelId: s.panelId,
            });
          }
          return;
          }
          const res = await fetch(`/api/sessions/latest`, { credentials: "include" });
          if (!res.ok) return;
          const data = await res.json();
          const latest: SessionSummary | null = data?.session ?? null;
          if (latest) {
            setDisplaySession({ id: latest.id, startedAt: latest.startedAt ?? null, status: latest.status ?? "active", panelId: latest.panelId });
          }
        } catch {
          // ignore
        }
      })();
    }, 10000);
    return () => clearInterval(interval);
  }, [user, location]);

  const displaySessionId = displaySession
    ? formatSmtSessionCode(displaySession.startedAt, displaySession.id)
    : null;
  const isOnSessionPage = /^\/session\/\d+/.test(location);
  const isRunningSession = displaySession?.status === "active";

  // Update clock every second
  useEffect(() => {
    const timer = setInterval(() => {
      setTime(new Date().toLocaleTimeString());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // Track last action (document interaction)
  useEffect(() => {
    const updateLastAction = () => {
      setLastActionTime(new Date().toLocaleTimeString());
    };

    document.addEventListener("click", updateLastAction);
    document.addEventListener("keydown", updateLastAction);

    return () => {
      document.removeEventListener("click", updateLastAction);
      document.removeEventListener("keydown", updateLastAction);
    };
  }, []);

  return (
    <div className="flex flex-col h-screen bg-background">
      {/* Floor mode hides this header along with the sidebar — see Layout. */}
      {!isFloorMode && (
      <header className="border-b border-border bg-card sticky top-0 z-50">
        <div className="flex items-center justify-between gap-2 px-4 sm:px-6 py-3 sm:py-4">
          <div className="flex items-center gap-3 min-w-0">
            <AppLogo className="h-10 w-10 shrink-0" />
            <div className="flex flex-col min-w-0">
              <h1 className="text-base sm:text-lg font-bold text-foreground truncate">{appConfig.companyShort} — {appConfig.systemTitle}</h1>
              <p className="hidden sm:block text-xs text-muted-foreground truncate">{appConfig.companyName}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <div className="flex items-center gap-2 sm:gap-8 shrink-0">
            {/* Clock */}
            <div className="hidden sm:flex items-center gap-2">
              <Clock className="w-4 h-4 text-muted-foreground" />
              <time className="font-mono text-sm font-semibold text-foreground">{time}</time>
            </div>

            {/* Changeover ID Badge */}
            {displayLoading || sessionLoading ? (
              <div className="px-3 py-1.5 rounded-full bg-muted border border-border">
                <p className="text-xs font-medium text-muted-foreground">Session: Loading...</p>
              </div>
            ) : displaySessionId ? (
              <div
                className={
                  isOnSessionPage && isRunningSession
                    ? "px-3 py-1.5 rounded-full bg-teal-100 border border-teal-300"
                    : "px-3 py-1.5 rounded-full bg-accent border border-accent-foreground/20"
                }
                title={
                  isOnSessionPage
                    ? `Open session — ${displaySession?.status}`
                    : `Latest changeover in system`
                }
              >
                <p
                  className={
                    (isOnSessionPage && isRunningSession
                      ? "text-xs font-medium text-teal-900"
                      : "text-xs font-medium text-accent-foreground") + " truncate max-w-[42vw] sm:max-w-none"
                  }
                >
                  {isOnSessionPage
                    ? `Session: ${displaySessionId}`
                    : `Latest: ${displaySessionId}`}
                </p>
              </div>
            ) : (
              <div className="px-3 py-1.5 rounded-full bg-[#FFF4E5] border border-[#B8860B]/50">
                <p className="text-xs font-medium text-[#B8860B]">No active session</p>
              </div>
            )}
            </div>

            {/* Relocated from the sidebar header — top-right is the conventional
                bell spot, and the old dropdown opened over the left nav. */}
            <NotificationBell />
          </div>
        </div>
      </header>
      )}

      {/* Main Content */}
      <main className="flex-1 overflow-auto">{children}</main>

      {/* Bottom Status Bar */}
      <footer className="border-t border-neutral-200 bg-card px-4 sm:px-6 py-3 shadow-md">
        <div className="flex items-center justify-between gap-3 text-sm">
          <div className="flex items-center gap-3 sm:gap-6 min-w-0">
            {/* Operator Mode */}
            <div className="flex flex-col min-w-0">
              <span className="text-xs text-neutral-500 uppercase tracking-wider">Operator Mode</span>
              <span className="font-semibold text-neutral-900 truncate">{user?.name || "Unknown"} — {user?.role || "N/A"}</span>
            </div>

            {/* Last Action — dropped on the narrowest widths; the clock is in the header */}
            <div className="hidden sm:flex flex-col">
              <span className="text-xs text-neutral-500 uppercase tracking-wider">Last Action</span>
              <time className="font-mono text-neutral-700">{lastActionTime}</time>
            </div>
          </div>

          {/* BOM Loaded Status */}
          <div className="flex items-center gap-2 shrink-0">
            {bomLoaded ? (
              <>
                <div className="w-2 h-2 rounded-full bg-success/100" />
                <span className="hidden sm:inline text-neutral-700">BOM Loaded</span>
                <span className="sm:hidden text-neutral-700">BOM OK</span>
              </>
            ) : (
              <>
                <AlertCircle className="w-4 h-4 text-red-500" />
                <span className="text-red-700">BOM Not Loaded</span>
              </>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
}
