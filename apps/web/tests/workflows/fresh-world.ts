import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Global setup of the in-process suites. The plugin keeps its local world between runs, and each
// worker clears only the rows it tagged with its own number. With more than one worker a suite can
// get another number the next time and find the last run's rows, so every run starts without them.
export default async function freshWorld() {
  await rm(fileURLToPath(new URL("../../.workflow-vitest/.workflow-data", import.meta.url)), {
    recursive: true,
    force: true,
  });
}
