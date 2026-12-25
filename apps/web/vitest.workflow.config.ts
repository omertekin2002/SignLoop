import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { workflow } from "@workflow/vitest";

// The suites that start Workflow runs inside the test process. Only they need the plugin, which
// compiles every workflow before the first test and gives each worker a local queue and SQLite files.
const IN_PROCESS = [
  "tests/workflows/runtime-probe.test.ts",
  "tests/workflows/start-retention.test.ts",
];
// The slowest files start first, so that none of them is left to run alone at the end.
const SLOWEST = ["/deployment-change.test.ts", "/turn-deployment-change.test.ts"];

class SlowestFirst extends BaseSequencer {
  async sort(files: TestSpecification[]) {
    const rank = ({ moduleId }: TestSpecification) => {
      const index = SLOWEST.findIndex((name) => moduleId.endsWith(name));
      return index < 0 ? SLOWEST.length : index;
    };
    return (await super.sort(files)).sort((a, b) => rank(a) - rank(b));
  }
}

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    environment: "node",
    testTimeout: 30_000,
    sequence: { sequencer: SlowestFirst },
    projects: [
      {
        extends: true,
        plugins: [workflow({ rootDir: ".workflow-vitest" })],
        test: {
          name: "in-process",
          include: IN_PROCESS,
          globalSetup: ["./tests/workflows/fresh-world.ts"],
        },
      },
      {
        // These drive `next start` from the production build, whose workflows are already compiled.
        extends: true,
        test: {
          name: "compiled",
          include: ["tests/workflows/**/*.test.ts"],
          exclude: IN_PROCESS,
        },
      },
    ],
  },
});
