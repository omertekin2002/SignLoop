import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// This suite provisions real Vercel resources. It must be selected explicitly
// with a disposable database and an existing authorized project link.
// Each SIGNLOOP_LIVE_SANDBOX_TRIAL mode runs exactly one live suite; the
// comment above each row is the most machines that suite may create.
const suites = new Map([
  // Up to six computation machines.
  ["1", "tests/task-sandbox/computation.test.ts"],
  // Up to two isolated Chromium machines.
  ["browser", "tests/task-sandbox/browser.test.ts"],
  // One machine, left for the cleanup sweep to remove.
  ["reclaim", "tests/task-sandbox/reclaim.test.ts"],
  // Up to four Chromium machines across one synthetic multi-page session.
  ["browser-session", "tests/task-sandbox/browser-session.test.ts"],
  // Up to three Chromium machines browsing real public pages.
  ["browser-web", "tests/task-sandbox/browser-web.test.ts"],
  // One workspace machine from the pushed Python image. It needs no database.
  ["manifest", "tests/task-sandbox/manifest.test.ts"],
  // Up to eighteen workspace machines, one or two at a time, through the server's own code.
  ["workspace", "tests/task-sandbox/workspace.test.ts"],
]);
// eslint-disable-next-line turbo/no-undeclared-env-vars -- CLI opt-in only, never part of a Turbo task.
const mode = process.env.SIGNLOOP_LIVE_SANDBOX_TRIAL ?? "";
const suite = suites.get(mode);
if (!suite || (mode !== "manifest" && !process.env.SIGNLOOP_TEST_DATABASE_URL))
  throw Error(
    "Enable the live Sandbox trial and supply a disposable test database.",
  );
export default defineConfig({
  envDir: false,
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    environment: "node",
    testTimeout: 350_000,
    include: [suite],
    bail: 1,
    retry: 0,
  },
});
