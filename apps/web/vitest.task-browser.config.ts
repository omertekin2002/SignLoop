import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Run after the web build and Chromium installation with the same disposable
// localhost database as test:integration. This suite never uses hosted logins.
if (!process.env.SIGNLOOP_TEST_DATABASE_URL)
  throw new Error("A disposable test database is required.");
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    environment: "node",
    testTimeout: 60_000,
    include: ["tests/task-browser/**/*.test.ts"],
  },
});
