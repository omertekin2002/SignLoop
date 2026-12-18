import { expect, test as setup } from "@playwright/test";
import type { UsageResponse } from "../../lib/inference-policy";
import { signedInOwnerId } from "./database";
import { TASK_AUTH_STATE_PATH, TASK_ORIGIN } from "./env";
import { startTaskServer } from "./task-server";

// After the sign-in project: reads the owner id the first callback minted, starts the 3103 server
// enrolled in the task pilot for that owner, and saves a storage state for the task specs. The
// session cookie reaches 3103 as it is (cookies ignore ports); the privacy notice is accepted again
// because its acceptance lives in localStorage, which is per origin. The project runs with the
// sign-in project's storage state and records no trace or screenshot.
setup("start the task server enrolled for the signed-in owner", async ({ page }) => {
  await startTaskServer(await signedInOwnerId());

  const response = await page.goto(`${TASK_ORIGIN}/dashboard`);
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(`${TASK_ORIGIN}/dashboard`);
  const notice = page.getByRole("alertdialog", { name: "SignLoop Privacy Notice" });
  await notice.getByRole("button", { name: "I Understand and Accept" }).click();
  await expect(notice).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Chat message" })).toBeEnabled();

  // The pilot is on for this owner here, and only here.
  const usage = await page.request.get(`${TASK_ORIGIN}/api/usage`);
  expect(usage.status()).toBe(200);
  expect(((await usage.json()) as UsageResponse).tasks).toMatchObject({ contracts: true, files: true });

  await page.context().storageState({ path: TASK_AUTH_STATE_PATH });
});
