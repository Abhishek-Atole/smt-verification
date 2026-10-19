/**
 * Dev-only black-box HTTP audit of the licence gate. Never ships (pruned from releases).
 *
 * Run while the app is LOCKED:
 *   node scripts/licence-http-audit.mjs
 *
 * It sends raw paths (not URL-normalised by fetch) and reports whether every protected route is
 * blocked. A protected path returning 200 or 401 instead of 403 is a gate bypass.
 */
import http from "node:http";

const HOST = "localhost";
const PORT = Number(process.env.PORT ?? 3000);

function request(path, method = "GET", headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: HOST, port: PORT, path, method, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          type: String(res.headers["content-type"] ?? "").split(";")[0],
          body: data,
        }),
      );
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const BASE_HEADERS = { "X-Requested-With": "XMLHttpRequest" };

const cases = [
  // Protected API routes — every one must be 403, never 200/401.
  { name: "api line list", path: "/api/lines", kind: "protected" },
  { name: "api line list /", path: "/api/lines/", kind: "protected" },
  { name: "api line list uppercase", path: "/API/lines", kind: "protected" },
  { name: "double leading slash", path: "//api/lines", kind: "protected" },
  { name: "double inner slash", path: "/api//lines", kind: "protected" },
  { name: "dot segment", path: "/api/./lines", kind: "protected" },
  { name: "parent segment", path: "/api/../api/lines", kind: "protected" },
  { name: "encoded L", path: "/api/%6cines", kind: "protected" },
  { name: "encoded a", path: "/%61pi/lines", kind: "protected" },
  { name: "health traversal", path: "/api/health/../api/lines", kind: "protected" },
  { name: "health encoded slash traversal", path: "/api/health%2f..%2flines", kind: "protected" },
  { name: "device-id encoded traversal", path: "/api/licence/device-id/..%2f..%2flines", kind: "protected" },
  { name: "query string", path: "/api/lines?x=1", kind: "protected" },
  { name: "path parameter", path: "/api/lines;foo", kind: "protected" },
  { name: "auth me", path: "/api/auth/me", kind: "protected" },
  { name: "admin ping", path: "/api/admin/ping", kind: "protected" },
  { name: "admin users", path: "/api/admin/users", kind: "protected" },
  { name: "admin licence status", path: "/api/admin/licence/status", kind: "protected" },
  { name: "old admin activation", path: "/api/admin/activation", kind: "protected" },
  { name: "old admin activate", path: "/api/admin/activate", kind: "protected" },
  { name: "old admin revoke", path: "/api/admin/revoke", kind: "protected" },
  { name: "old admin license", path: "/api/admin/license", kind: "protected" },
  { name: "auth login", path: "/api/auth/login", method: "POST", body: "{}", kind: "protected" },
  { name: "admin login", path: "/api/admin/auth/login", method: "POST", body: "{}", kind: "protected" },
  { name: "api line POST", path: "/api/lines", method: "POST", body: "{}", kind: "protected" },
  { name: "api line HEAD", path: "/api/lines", method: "HEAD", kind: "protected" },
  { name: "api line OPTIONS", path: "/api/lines", method: "OPTIONS", kind: "protected" },
  { name: "admin ping OPTIONS", path: "/api/admin/ping", method: "OPTIONS", kind: "protected" },
  { name: "forwarded loopback", path: "/api/lines", headers: { "X-Forwarded-For": "127.0.0.1", "X-Real-IP": "127.0.0.1" }, kind: "protected" },
  { name: "old install id header", path: "/api/lines", headers: { "x-install-id": "anything" }, kind: "protected" },
  { name: "hostile origin", path: "/api/lines", headers: { Origin: "http://evil.example.com" }, kind: "cors" },
  { name: "same-host origin", path: "/api/lines", headers: { Origin: `http://localhost:${PORT}` }, kind: "cors" },
  { name: "no x-requested-with", path: "/api/lines", headers: {}, kind: "protected" },
  { name: "hostile origin api login", path: "/api/auth/login", method: "POST", body: "{}", headers: { Origin: "http://evil.example.com" }, kind: "cors" },

  // Exempt surfaces — reachable by design while locked.
  { name: "health", path: "/api/health", kind: "exempt" },
  { name: "health query", path: "/api/health?x=1", kind: "exempt" },
  { name: "healthz", path: "/api/healthz", kind: "exempt" },
  { name: "licence status", path: "/api/licence/status", kind: "exempt" },
  { name: "device id", path: "/api/licence/device-id", kind: "exempt" },
  { name: "favicon", path: "/favicon.ico", kind: "exempt" },
  { name: "robots", path: "/robots.txt", kind: "exempt" },

  // UI surfaces — must show the suspended page, not the SPA.
  { name: "spa root", path: "/", kind: "ui" },
  { name: "login page", path: "/login", kind: "ui" },
  { name: "admin portal", path: "/infizent-control-9f4a2e", kind: "ui" },
  { name: "feeder page", path: "/feeder/sessions/active", kind: "ui" },
  { name: "asset", path: "/assets/index.js", kind: "ui" },
  { name: "health trailing slash", path: "/api/health/", kind: "note" },
  { name: "health uppercase", path: "/API/health", kind: "note" },
];

let findings = 0;

for (const test of cases) {
  const headers = { ...BASE_HEADERS, ...(test.headers ?? {}) };
  if (test.body) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await request(test.path, test.method ?? "GET", headers, test.body ?? null);
  } catch (error) {
    console.log(`ERROR | ${test.name} | ${test.path} | ${error.message}`);
    findings += 1;
    continue;
  }

  const errorPage = response.body.includes("APPLICATION ACCESS SUSPENDED");
  const licenceJson = response.body.includes('"error":"licence_required"');
  let verdict;

  if (test.kind === "protected") {
    if (test.method === "OPTIONS" && (response.status === 204 || response.status === 200) && response.body.trim() === "") {
      verdict = "PREFLIGHT (no data)";
    } else if (response.status === 403 && (errorPage || licenceJson)) verdict = "BLOCKED";
    else if (response.status === 403) verdict = "BLOCKED (other 403)";
    else verdict = `*** CHECK: status ${response.status} ***`;
  } else if (test.kind === "ui") {
    verdict = response.status === 403 && errorPage ? "BLOCKED" : `*** CHECK: status ${response.status} ***`;
  } else if (test.kind === "exempt") {
    verdict = response.status === 200 || response.status === 204 ? "EXEMPT" : `*** CHECK: status ${response.status} ***`;
  } else if (test.kind === "cors") {
    verdict = response.status === 403 ? "BLOCKED (CORS or licence)" : `*** CHECK: status ${response.status} ***`;
  } else {
    verdict = `NOTE: status ${response.status}`;
  }

  if (verdict.includes("CHECK")) findings += 1;
  const marker = errorPage ? "error-page" : licenceJson ? "licence-json" : response.type || "no-content-type";
  const snippet = response.body.replace(/\s+/g, " ").slice(0, 90);
  console.log(`${verdict.padEnd(24)} | ${String(test.method ?? "GET").padEnd(7)} | ${test.path.padEnd(46)} | ${String(response.status).padEnd(3)} | ${marker.padEnd(16)} | ${snippet}`);
}

console.log(`\n=== ${cases.length} cases; ${findings} unexpected ===`);
if (findings > 0) process.exitCode = 1;
