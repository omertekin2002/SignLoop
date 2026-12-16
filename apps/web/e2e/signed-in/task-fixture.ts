import { expect, test as base, type Page } from "@playwright/test";
import { resetWindows, signedInOwnerId } from "./database";
import {
  device,
  open,
  registerTask,
  saveSession,
  startTask,
  stopTask,
  unregisterTask,
  type StartedTask,
  type TaskDevice,
} from "./tasks";

type TaskSession = {
  device: (options: Parameters<typeof device>[1]) => Promise<TaskDevice>;
  register: typeof registerTask;
  start: typeof startTask;
};

// One WorkOS identity is shared across projects. Keep the newest session for the
// next spec, but never leave a held decision or a queued run for it to inherit.
export const test = base.extend<{ tasks: TaskSession }>({
  tasks: async ({ browser }, runTest) => {
    const ownerId = await signedInOwnerId();
    await resetWindows(ownerId);
    const devices: TaskDevice[] = [];
    const tokens: string[] = [];
    const runs: (StartedTask & { page: Page })[] = [];
    try {
      await runTest({
        async device(options) {
          const target = await device(browser, options);
          devices.push(target);
          return target;
        },
        async register(script) {
          await registerTask(script);
          tokens.push(script.token);
        },
        async start(page, input) {
          const run = await startTask(page, input);
          runs.push({ page, ...run });
          return run;
        },
      });
    } finally {
      const latest = devices.at(-1);
      try {
        for (const token of tokens) await unregisterTask(token);
        for (const { page, runId, threadId } of runs) {
          if (page.isClosed()) continue;
          await stopTask(page, runId);
          const thread = await page.request.get(
            `/api/chat/threads/${threadId}`,
          );
          expect(thread.status()).toBe(200);
          const active = (await thread.json()).data.activeRun;
          if (active) await stopTask(page, active.id);
        }
        if (latest) await saveSession(latest.context);
      } finally {
        await Promise.all(devices.map(({ context }) => context.close()));
        await resetWindows(ownerId);
      }
    }
  },
});

export async function openNewChat(target: TaskDevice) {
  await open(target, "/dashboard");
  const { page } = target;
  await expect(
    page.getByRole("textbox", { name: "Chat message" }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(
    page.getByRole("combobox", { name: "Reply mode" }),
  ).toBeVisible();
}
