// App-defined "accept" sentinel. The operator prints a Code128/QR barcode that
// encodes ACCEPT_TOKEN; scanning it into any manual-accept field fires that
// site's accept handler instead of being treated as scan data. This lets the
// operator confirm with the handheld scanner instead of the keyboard/button.
export const ACCEPT_TOKEN = "##ACCEPT##";

export function isAcceptToken(value: string): boolean {
  return value.trim().toUpperCase() === ACCEPT_TOKEN;
}

// App-defined "reload page" sentinel. Printed once per station (Print Labels page);
// scanning it with that station's handheld scanner reloads whatever page is on
// screen — no scan field or page wiring needed (see installScannerReloadWatcher).
export const RELOAD_TOKEN = "##RELOAD##";

export function isReloadToken(value: string): boolean {
  return value.trim().toUpperCase() === RELOAD_TOKEN;
}

// Keyboard-wedge scanners deliver the QR text as a burst of keystrokes ending in
// Enter. A document-level capture buffer catches the sentinel wherever it is
// scanned — even on pages with no scan input. Human typing slower than the
// silence window keeps the buffer flushed, so normal input can't trigger it.
const SCAN_SILENCE_MS = 300;
let watcherInstalled = false;

export function installScannerReloadWatcher(): void {
  if (watcherInstalled || typeof document === "undefined") return;
  watcherInstalled = true;
  let buffer = "";
  let silencer = 0;
  const reset = () => {
    buffer = "";
    window.clearTimeout(silencer);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key.length === 1) {
      window.clearTimeout(silencer);
      if (buffer.length > 32) buffer = "";
      buffer += e.key;
      silencer = window.setTimeout(reset, SCAN_SILENCE_MS);
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      if (buffer.trim().toUpperCase() === RELOAD_TOKEN) {
        // Capture phase + stopPropagation: the field under the scanner sees the
        // characters but never the Enter/Tab, so no submit/verification fires
        // on the sentinel value before the reload.
        e.preventDefault();
        e.stopPropagation();
        reset();
        window.location.reload();
        return;
      }
    }
    reset();
  };
  document.addEventListener("keydown", onKey, { capture: true });
  uninstallers.push(() =>
    document.removeEventListener("keydown", onKey, { capture: true }),
  );
}

const uninstallers: Array<() => void> = [];

export function uninstallScannerReloadWatcher(): void {
  while (uninstallers.length) uninstallers.pop()!();
  watcherInstalled = false;
}
