import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // Only the Workers runtime has this module.
      "cloudflare:workers": fileURLToPath(new URL("./tests/workers-runtime.ts", import.meta.url)),
    },
  },
  test: { environment: "node", include: ["tests/**/*.test.ts"], restoreMocks: true },
});
