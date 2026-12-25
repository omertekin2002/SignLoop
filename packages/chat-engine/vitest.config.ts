import { defineConfig } from "vitest/config";

const maxWorkers = (() => {
  const fromEnv = Number(process.env.VITEST_MAX_WORKERS);
  return Number.isInteger(fromEnv) && fromEnv >= 1 ? fromEnv : 3;
})();

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    pool: "threads",
    maxWorkers,
  },
});
