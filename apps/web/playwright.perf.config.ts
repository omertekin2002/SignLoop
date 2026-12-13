import { defineConfig, devices } from "@playwright/test";
import { E2E_ORIGIN, E2E_PORT, E2E_SERVER_ENV } from "./e2e/placeholder-env";

// Playwright runs outside Turbo, so CI needs no turbo.json entry.
// eslint-disable-next-line turbo/no-undeclared-env-vars
const isCI = Boolean(process.env.CI);

// Load and interaction performance of /sample against the production build, with the CPU throttled
// in the spec (e2e/perf/). Run `bun run build` first. The server is the smoke suite's: `next start`
// with the placeholder WorkOS configuration, no database or model provider.
export default defineConfig({
  testDir: "./e2e/perf",
  // One test at a time, so nothing else competes for the CPU while a timing is taken.
  workers: 1,
  fullyParallel: false,
  forbidOnly: isCI,
  // No retries: a retry would hide a slow run, which is what this suite exists to catch.
  retries: 0,
  timeout: 120_000,
  // Separate from the smoke suite's folders so one run never clears the other's report.
  outputDir: "test-results/perf",
  reporter: isCI
    ? [["github"], ["list"], ["html", { open: "never", outputFolder: "playwright-report/perf" }]]
    : [["list"], ["html", { open: "never", outputFolder: "playwright-report/perf" }]],
  use: {
    baseURL: E2E_ORIGIN,
    // A trace snapshots the DOM around every action, which would add to the timings it measures.
    // The spec's JSON attachment and a screenshot are what a failure keeps.
    trace: "off",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `bunx next start --hostname 127.0.0.1 --port ${E2E_PORT}`,
    url: `${E2E_ORIGIN}/privacy`,
    // Never reuse a server started with other configuration; the assertions depend on these values.
    reuseExistingServer: false,
    timeout: 60_000,
    env: E2E_SERVER_ENV,
  },
});
