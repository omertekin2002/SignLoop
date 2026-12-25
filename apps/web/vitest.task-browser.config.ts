import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Run after Chromium installation. `observation.test.ts` and `session.test.ts`
// need no database; `task.test.ts` additionally requires a web build and the
// same disposable localhost database (`SIGNLOOP_TEST_DATABASE_URL`) as
// `test:integration`. This suite never uses hosted logins.
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    environment: "node",
    testTimeout: 60_000,
    maxConcurrency: 4,
    include: ["tests/task-browser/**/*.test.ts"],
  },
});
