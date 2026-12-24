import { expect, test as setup } from "@playwright/test";
import type { UsageResponse } from "../../lib/inference-policy";
import { signedInOwnerId } from "./database";
import { TASK_ORIGIN } from "./env";
import { startTaskServer } from "./task-server";

// After the saved-task specs: starts the 3103 server again with unified turns on for the same owner,
// so those specs keep testing the page without turns. task-server-teardown stops this one too.
setup("start the task server again with unified turns", async ({ page }) => {
  await startTaskServer(await signedInOwnerId(), { turns: true });
  const usage = await page.request.get(`${TASK_ORIGIN}/api/usage`);
  expect(usage.status()).toBe(200);
  expect(((await usage.json()) as UsageResponse).turns).toEqual({ python: "auto", files: true, push: true });
});
