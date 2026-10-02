import { useCallback, useEffect, useRef } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { useFloorModeStore } from "@/store/useFloorModeStore";
import { Button } from "@/components/ui/button";

// Floor mode — see useFloorModeStore for what it is and is not.
//
// EXIT IS NOT KEYBOARD-ONLY. Entering hides the sidebar and header, so the button
// that got you in disappears. A shortcut alone would strand anyone on a touch
// device, which is half the point of a floor mode, so an on-screen exit is part of
// the feature rather than a nicety.
//
// The shortcut is F9, not F11: F11 is the browser's own full-screen key, and
// swallowing it fights the user's expectations instead of helping.

const SHORTCUT_KEY = "F9";

/** Enter/leave full screen, tolerating refusal — browsers may decline without a gesture. */
function applyFullscreen(enter: boolean) {
  if (enter) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  }
}

export function useFloorMode() {
  const isFloorMode = useFloorModeStore((s) => s.active);
  const setActive = useFloorModeStore((s) => s.setActive);

  const toggle = useCallback(() => {
    const next = !useFloorModeStore.getState().active;
    useFloorModeStore.getState().setActive(next);
    applyFullscreen(next);
  }, []);

  /** Leave floor mode without touching full screen (used after Esc already exited it). */
  const exit = useCallback(() => {
    useFloorModeStore.getState().setActive(false);
  }, []);

  return { isFloorMode, toggle, exit, setActive };
}

/**
 * Bind the keyboard shortcut and keep the two states in step.
 *
 * Mount once, high in the tree. When the user leaves full screen by any route
 * (Esc, the browser's own control), floor mode follows them out rather than
 * leaving a half-state where the chrome is hidden but the window is not.
 */
export function useFloorModeShortcut() {
  const { toggle, exit } = useFloorMode();
  const hadFullscreen = useRef(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== SHORTCUT_KEY) return;
      // Don't steal the key from a text field the user is typing in.
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || el?.isContentEditable) return;
      e.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle]);

  useEffect(() => {
    const onFullscreenChange = () => {
      if (document.fullscreenElement) {
        hadFullscreen.current = true;
        return;
      }
      // Left full screen. Only act if we were the ones who entered it — otherwise a
      // browser that refused full screen would immediately bounce us back out.
      if (hadFullscreen.current && useFloorModeStore.getState().active) {
        hadFullscreen.current = false;
        exit();
      }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, [exit]);
}

/** Header control that enters floor mode. */
export function FloorModeButton() {
  const { isFloorMode, toggle } = useFloorMode();
  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={toggle}
      title={isFloorMode ? `Exit floor mode (${SHORTCUT_KEY})` : `Floor mode (${SHORTCUT_KEY})`}
      className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground rounded-full"
    >
      {isFloorMode ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
    </Button>
  );
}

/**
 * The way out, rendered only while floor mode is on.
 *
 * Faint until hovered so it does not compete with the scan screen, but always
 * present and always tappable.
 */
export function FloorModeExitButton() {
  const { isFloorMode, exit } = useFloorMode();

  const leave = useCallback(() => {
    exit();
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  }, [exit]);

  if (!isFloorMode) return null;

  return (
    <button
      onClick={leave}
      className="fixed top-3 right-3 z-[300] flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium opacity-30 hover:opacity-100 focus:opacity-100 transition-opacity bg-card border border-border text-foreground shadow-lg"
      title={`Exit floor mode (${SHORTCUT_KEY})`}
      aria-label="Exit floor mode"
    >
      <Minimize2 className="w-3.5 h-3.5" />
      Exit floor mode
    </button>
  );
}
