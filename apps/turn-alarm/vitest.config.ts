import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const maxWorkers = (() => {
  const fromEnv = Number(process.env.VITEST_MAX_WORKERS);
  return Number.isInteger(fromEnv) && fromEnv >= 1 ? fromEnv : 3;
})();

export default defineConfig({
  resolve: {
    alias: {
      // Only the Workers runtime has this module.
      "cloudflare:workers": fileURLToPath(new URL("./tests/workers-runtime.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    restoreMocks: true,
    pool: "threads",
    maxWorkers,
  },
});
