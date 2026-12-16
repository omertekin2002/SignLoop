import { dirname, join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

// The hosted trials' sign-in (WP6 §3.4), started by `run.ts users sign-in` with the path of a
// private manifest; it names files only (passwords, bypass, storage states). Nothing is recorded:
// no traces, screenshots or videos, and the output folder is inside the private state directory.
// eslint-disable-next-line turbo/no-undeclared-env-vars -- set by the driver for this process only.
const manifest = process.env.HOSTED_TRIAL_SIGNIN;
if (!manifest) throw new Error("Run the sign-in through bun --no-env-file run trial:hosted users sign-in");

export default defineConfig({
  testDir: ".",
  testMatch: "sign-in.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 120_000,
  outputDir: join(dirname(manifest), "playwright-output"),
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    trace: "off",
    screenshot: "off",
    video: "off",
  },
});
