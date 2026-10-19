import { defineConfig } from "vitest/config";

// The api-server src/ tree currently contains stale, git-tracked compiled *.js
// files sitting next to their *.ts sources (build cruft — tsconfig outDir is
// dist/, and nothing imports these .js files). Vite's default resolver tries
// `.js` before `.ts` for extensionless imports, so `await import("../app")`
// and every transitive extensionless import inside it would load the stale
// shadow instead of the current source. Prefer TypeScript extensions so tests
// always exercise the real sources. Safe to delete once the src/*.js shadows
// are removed from the repo.
export default defineConfig({
  resolve: {
    extensions: [".ts", ".mts", ".mjs", ".js", ".tsx", ".jsx", ".json"],
  },
  test: {
    // The licence gate is fail-closed; app-level suites mock the verifier so requests reach the
    // route under test. The real verifier has its own suite (lib/licence/verify.test.ts).
    setupFiles: ["./src/__tests__/setup-licence.ts"],
    // Every integration file's beforeAll does `await import("../../app")` — a heavy
    // cold import of the whole API — and vitest runs the files in parallel. With nine
    // integration files that import alone exceeds the 10s default under contention, and
    // the hook is killed mid-setup: the fixtures are left half-created and the file
    // reports as failed with every test skipped, which looks like a product failure and
    // is not one. Raise the ceiling rather than serialise the suite.
    hookTimeout: 60_000,
    testTimeout: 30_000,
  },
});
