import { beforeAll, describe, expect, test } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The server and client each hold a copy of scanMatch.ts, and they must not drift.
//
// WHY THERE ARE TWO COPIES AT ALL. `lib/shared` is not a workspace package, and
// scripts/package-release.sh deletes it from every release tarball while gating the rest of the
// tree behind a hardcoded keep-list — so a shared module is not reachable from a shipped build
// without editing release tooling that this repo's history says fails silently when missed. The
// duplication is deliberate; the drift risk it creates is not allowed to be.
//
// The two test files being pinned to one behavioural table catches drift in BEHAVIOUR. This catches
// drift in the CODE, which is the cheaper failure: it fires the moment someone edits one copy and
// not the other, before any behavioural test has a chance to disagree.
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../../../", import.meta.url)));

const SERVER_COPY = path.join(REPO_ROOT, "artifacts/api-server/src/lib/scanMatch.ts");
const CLIENT_COPY = path.join(REPO_ROOT, "artifacts/feeder-scanner/src/utils/scanMatch.ts");

let server: string;
let client: string;

beforeAll(async () => {
  [server, client] = await Promise.all([
    readFile(SERVER_COPY, "utf8"),
    readFile(CLIENT_COPY, "utf8"),
  ]);
});

/**
 * The client copy carries a header explaining why it is a copy; everything below it must match.
 * Both files are cut at their first `/**` so the differing preamble is not compared.
 */
function body(source: string): string {
  const start = source.indexOf("/**");
  return start === -1 ? source : source.slice(start);
}

describe("scanMatch.ts has two copies that must not drift", () => {
  test("both copies exist and are non-trivial", () => {
    expect(server.length).toBeGreaterThan(1000);
    expect(client.length).toBeGreaterThan(1000);
  });

  test("everything below the preamble is byte-identical", () => {
    // On failure, report the first differing line rather than dumping two 200-line files.
    const s = body(server).split("\n");
    const c = body(client).split("\n");

    let firstDiff = -1;
    for (let i = 0; i < Math.max(s.length, c.length); i += 1) {
      if (s[i] !== c[i]) {
        firstDiff = i;
        break;
      }
    }

    expect(
      firstDiff === -1
        ? "identical"
        : `first difference at body line ${firstDiff + 1}:\n  server: ${s[firstDiff] ?? "(absent)"}\n  client: ${c[firstDiff] ?? "(absent)"}`
    ).toBe("identical");
  });

  test("the exported surface is the same on both sides", () => {
    const exported = (source: string) =>
      [...source.matchAll(/^export (?:function|const|interface|type) (\w+)/gm)].map((m) => m[1]).sort();

    expect(exported(client)).toEqual(exported(server));
  });
});
