import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    restoreMocks: true,
    pool: "threads",
    // `--maxWorkers` and VITEST_MAX_WORKERS replace this.
    maxWorkers: 3,
  },
});
