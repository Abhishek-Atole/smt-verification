import type { LicenceStatus } from "../lib/licence/verify";

type Failure = Extract<LicenceStatus, { valid: false }>;

const LABELS: Record<string, { title: string; detail: string }> = {
  LICENCE_MISSING: { title: "Licence Not Found", detail: "No licence file was found on this machine." },
  LICENCE_MALFORMED: { title: "Licence File Corrupt", detail: "The licence file is damaged or unreadable." },
  LICENCE_SIGNATURE_INVALID: { title: "Licence Tampered", detail: "The licence file has been modified and is no longer valid." },
  LICENCE_DEVICE_MISMATCH: { title: "Wrong Machine", detail: "This licence was issued for a different device." },
  LICENCE_NOT_YET_VALID: { title: "Licence Not Yet Active", detail: "This licence is not yet valid." },
  LICENCE_EXPIRED: { title: "Licence Expired", detail: "Your licence has expired and must be renewed." },
  LICENCE_CLOCK_ROLLBACK: {
    title: "Clock Anomaly Detected",
    detail: "The system clock has moved backward unexpectedly. This may indicate tampering. Contact your administrator.",
  },
};

const ADMIN_EMAIL = "abhiatole17@gmail.com";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#39;";
    }
  });
}

/**
 * The only page the app serves while the licence is invalid.
 *
 * Self-contained (inline styles, one nonce-guarded script) so it needs no SPA bundle, no static
 * assets and no API calls — every one of which the gate is blocking. The device id is embedded so
 * the operator can send it with a renewal request even on a machine with no working email client.
 */
export function renderLicenceErrorPage(failure: Failure, fingerprint: string, nonce: string): string {
  const label = LABELS[failure.reason] ?? { title: "Licence Error", detail: "An unknown licence error occurred." };
  const reason = escapeHtml(failure.reason);
  const message = escapeHtml(failure.message || label.detail);
  const deviceId = escapeHtml(fingerprint);
  const mailto =
    `mailto:${ADMIN_EMAIL}?subject=${encodeURIComponent(`Licence Renewal Request (${failure.reason})`)}` +
    `&body=${encodeURIComponent(`Device ID: ${fingerprint}`)}`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Application Access Suspended</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         padding: 24px; background: #09090b; color: #f4f4f5;
         font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  .card { width: 100%; max-width: 560px; background: #18181b; border: 1px solid #7f1d1d;
          border-radius: 16px; overflow: hidden; box-shadow: 0 24px 48px rgba(0,0,0,.5); }
  .band { display: flex; gap: 14px; align-items: center; padding: 20px 24px; background: #7f1d1d; }
  .band .lock { font-size: 30px; line-height: 1; }
  .band h1 { margin: 0; font-size: 17px; letter-spacing: .02em; }
  .band p { margin: 2px 0 0; font-size: 13px; color: #fecaca; }
  .body { padding: 24px; display: grid; gap: 18px; }
  .danger { background: rgba(127,29,29,.22); border: 1px solid rgba(127,29,29,.6);
            border-radius: 12px; padding: 16px 18px; }
  .danger .code { margin: 0 0 4px; font: 600 11px/1.4 ui-monospace, monospace;
                  letter-spacing: .08em; text-transform: uppercase; color: #f87171; }
  .danger h2 { margin: 0; font-size: 18px; }
  .danger p { margin: 6px 0 0; font-size: 14px; color: #d4d4d8; }
  .copy { margin: 0; font-size: 14px; line-height: 1.55; color: #a1a1aa; }
  .contact { display: flex; gap: 12px; align-items: center; padding: 14px 16px;
             background: #27272a; border-radius: 12px; }
  .contact span { font-size: 24px; }
  .contact small { display: block; font-size: 10px; letter-spacing: .08em;
                   text-transform: uppercase; color: #a1a1aa; margin-bottom: 3px; }
  .contact a { color: #60a5fa; font: 600 13px ui-monospace, monospace; }
  .device { display: grid; gap: 8px; }
  .device code { display: block; padding: 10px 12px; background: #27272a; border-radius: 8px;
                 color: #e4e4e7; font: 12px/1.5 ui-monospace, monospace; word-break: break-all;
                 user-select: all; }
  .device button { padding: 9px 12px; border: 0; border-radius: 9px; background: #3f3f46;
                   color: #fff; font-size: 13px; font-weight: 600; cursor: pointer; }
  .device button:hover { background: #52525b; }
  .device small { color: #71717a; font-size: 11px; line-height: 1.5; }
  footer { border-top: 1px solid #27272a; padding: 12px 24px; text-align: center;
           color: #52525b; font-size: 11px; }
</style>
</head>
<body>
  <div class="card">
    <div class="band">
      <div class="lock" aria-hidden="true">&#128274;</div>
      <div>
        <h1>APPLICATION ACCESS SUSPENDED</h1>
        <p>SMT Feeder Verification System</p>
      </div>
    </div>
    <div class="body">
      <div class="danger">
        <p class="code">Error: ${reason}</p>
        <h2>${escapeHtml(label.title)}</h2>
        <p>${message}</p>
      </div>
      <p class="copy">
        All dashboards &mdash; Admin, Supervisor, QA, Operator and Store &mdash; are inaccessible
        until a valid licence is installed on this machine.
      </p>
      <div class="contact">
        <span aria-hidden="true">&#128231;</span>
        <div>
          <small>Contact Administrator</small>
          <a href="${mailto}">${ADMIN_EMAIL}</a>
        </div>
      </div>
      <div class="device">
        <small>Device ID (include this in your email so a licence can be issued for this machine)</small>
        <code id="device-id">${deviceId}</code>
        <button id="copy" type="button">Copy device ID</button>
      </div>
    </div>
    <footer>SMT Feeder Verification System &middot; Licence verification prevents unauthorised use.</footer>
  </div>
  <script nonce="${nonce}">
    (function () {
      var button = document.getElementById("copy");
      var target = document.getElementById("device-id");
      if (!button || !target) return;
      button.addEventListener("click", function () {
        var text = target.textContent.trim();
        function done() {
          button.textContent = "Copied";
          window.setTimeout(function () { button.textContent = "Copy device ID"; }, 2000);
        }
        function selectIt() {
          var range = document.createRange();
          range.selectNodeContents(target);
          var selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          try { document.execCommand("copy"); done(); } catch (e) { /* user can copy manually */ }
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done, selectIt);
        } else {
          selectIt();
        }
      });
    })();
  </script>
</body>
</html>`;
}
