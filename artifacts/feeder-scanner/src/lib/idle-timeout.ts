import { useEffect, useRef } from "react";

/**
 * True once `timeoutSec` has elapsed with no activity.
 *
 * A missing/non-positive timeout means "not configured" and never expires —
 * callers pass the server's per-device session timeout, which older servers may
 * not return yet.
 */
export function idleElapsed(
  lastActivityMs: number,
  nowMs: number,
  timeoutSec: number | null | undefined,
): boolean {
  if (!timeoutSec || !Number.isFinite(timeoutSec) || timeoutSec <= 0) return false;
  return nowMs - lastActivityMs >= timeoutSec * 1000;
}

// Input that means "someone is still here". `mousemove` is included because an
// operator reading the screen without clicking is not idle; setting a ref is
// cheap enough that throttling it would be premature.
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "mousemove", "wheel", "touchstart", "scroll"] as const;

/**
 * Module 10.3 — idle timeout.
 *
 * The per-device "session timeout" in security_settings used to only shorten the
 * access token, and the client renewed that token automatically, so an open tab
 * never logged out. This watches real input and fires `onIdle` once the window
 * elapses; the caller revokes the session server-side and returns to login.
 *
 * Background tabs throttle timers to ~1/min, well inside the ≥60 s minimum window.
 * `visibilitychange` also checks immediately, so a laptop waking from sleep logs
 * out instead of silently starting a fresh window.
 */
export function useIdleTimeout({
  enabled,
  timeoutSec,
  onIdle,
}: {
  enabled: boolean;
  timeoutSec: number | null | undefined;
  onIdle: () => void;
}): void {
  const lastActivity = useRef(Date.now());
  const onIdleRef = useRef(onIdle);

  // Keep the latest callback without restarting the listeners every render.
  useEffect(() => {
    onIdleRef.current = onIdle;
  }, [onIdle]);

  useEffect(() => {
    if (!enabled) return;

    lastActivity.current = Date.now();
    const markActive = () => { lastActivity.current = Date.now(); };
    const check = () => {
      if (idleElapsed(lastActivity.current, Date.now(), timeoutSec)) onIdleRef.current();
    };
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      if (idleElapsed(lastActivity.current, Date.now(), timeoutSec)) {
        onIdleRef.current();
        return;
      }
      lastActivity.current = Date.now();
    };

    const listenerOptions: AddEventListenerOptions = { passive: true, capture: true };
    ACTIVITY_EVENTS.forEach((event) => window.addEventListener(event, markActive, listenerOptions));
    document.addEventListener("visibilitychange", onVisibility);
    const timer = window.setInterval(check, 15_000);
    check(); // mounting into an already-expired session must not grant a fresh window

    return () => {
      ACTIVITY_EVENTS.forEach((event) => window.removeEventListener(event, markActive, { capture: true }));
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(timer);
    };
  }, [enabled, timeoutSec]);
}
