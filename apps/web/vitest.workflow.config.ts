import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { workflow } from "@workflow/vitest";

// The compiled Workflow tests have their own local queue and SQLite files.
export default defineConfig({
  plugins: [workflow({ rootDir: ".workflow-vitest" })],
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    environment: "node",
    testTimeout: 30_000,
    include: ["tests/workflows/**/*.test.ts"],
  },
});
