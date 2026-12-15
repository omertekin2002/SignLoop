import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// This suite provisions real Vercel resources. It must be selected explicitly
// with a disposable database and an existing authorized project link.
// eslint-disable-next-line turbo/no-undeclared-env-vars -- CLI opt-in only, never part of a Turbo task.
const live = process.env.SIGNLOOP_LIVE_SANDBOX_TRIAL;
if (
  (live !== "1" && live !== "browser") ||
  !process.env.SIGNLOOP_TEST_DATABASE_URL
)
  throw Error(
    "Enable the live Sandbox trial and supply a disposable test database.",
  );
export default defineConfig({
  envDir: false,
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    environment: "node",
    testTimeout: 350_000,
    include: [
      live === "browser"
        ? "tests/task-sandbox/browser.test.ts"
        : "tests/task-sandbox/computation.test.ts",
    ],
    bail: 1,
    retry: 0,
  },
});
