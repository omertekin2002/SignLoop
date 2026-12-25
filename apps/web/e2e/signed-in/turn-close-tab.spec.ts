import { expect } from "@playwright/test";
import { endAllowanceWait, loseTurnHost, seedAllowanceWait, turnSegments } from "./database";
import { E2E_CHAT_TURN_DETACHED_MS } from "./env";
import { open } from "./tasks";
import {
  ask,
  button,
  expectSound,
  readThread,
  releaseTurn,
  retheme,
  test,
  waitForHeldTurn,
} from "./turns";

// A reply that goes on in the background: after its only page was closed, after its host was lost, and
// after a wait. The server has CHAT_TASK_TURN_HANDOFF on (e2e/signed-in/env.ts).

const step = (text: string) => ({
  say: `Now: ${text}.`,
  calls: [{ name: "update_plan", input: { items: [{ text, status: "in_progress" }] } }],
});
const script = (at: number, answer: string) => ({
  kind: "hold" as const,
  steps: ["Read", "Compare", "Check"].map(step),
  at,
  answer,
});

test("closing the tab moves the reply to the background, where it finishes", async ({ turns }) => {
  const token = `E2E-TAB-${Date.now()}`;
  await turns.register({ token, script: script(1, "Finished in the background.") });
  const first = await turns.newChat({ width: 1280, theme: "dark" });
  const { threadId } = await ask(first.page, `Take your time. ${token}`);
  await waitForHeldTurn(token);
  const { runId } = (await readThread(first.page, threadId)).liveTurn!;
  expect(await turnSegments(runId)).toBe(1);
  await first.page.close();
  // A reader's absence counts once the request has worked for INLINE_HOST.detachedMs, which this
  // server shortens (e2e/signed-in/env.ts).
  await new Promise((resolve) => setTimeout(resolve, E2E_CHAT_TURN_DETACHED_MS + 1_000));
  await releaseTurn(token);
  const later = await turns.device({ width: 1280, theme: "dark", from: first.context });
  await expect
    .poll(async () => (await readThread(later.page, threadId)).liveTurn, {
      timeout: 30_000,
      intervals: [50, 100, 200],
    })
    .toBeUndefined();
  // A second host finished it: the request handed it over instead of working on unseen.
  expect(await turnSegments(runId)).toBe(2);
  await open(later, `/dashboard?thread=${threadId}`);
  await expect(later.page.getByText("Finished in the background.")).toHaveCount(1);
  await expect(button(later.page, /^Worked for /)).toBeVisible();
  const { messages } = await readThread(later.page, threadId);
  expect(messages).toHaveLength(2);
  expect(messages[1]!.turn?.commentary.map(({ text }) => text)).toEqual(["Now: Read.", "Now: Compare.", "Now: Check."]);
});

test("an open page sees a lost reply go on without a click, and a wait explained", async ({ turns }) => {
  const token = `E2E-LOST-${Date.now()}`;
  await turns.register({ token, script: script(2, "Back again.") });
  const phone = await turns.newChat({ width: 320, height: 640, theme: "light" });
  const { page } = phone;
  const { threadId } = await ask(page, `Survive a crash. ${token}`);
  await waitForHeldTurn(token);
  const { runId } = (await readThread(page, threadId)).liveTurn!;

  await seedAllowanceWait(runId, new Date(Date.now() + 3 * 60 * 60_000));
  await open(phone, `/dashboard?thread=${threadId}`);
  await expect(page.getByText(/limit for background work is used up\. This reply goes on by itself after /)).toBeVisible();
  await expect(button(page, "Continue")).toHaveCount(0);
  await expect(button(page, "Stop")).toBeEnabled();
  await expectSound(phone, "light", "a reply waiting for the allowance at 320 px");
  await retheme(page, "dark");
  await expectSound(phone, "dark", "a reply waiting for the allowance at 320 px");

  // The wait ends. The next look starts a background host, which the crash then takes away.
  await endAllowanceWait(runId);
  await open(phone, `/dashboard?thread=${threadId}`);
  await expect(page.getByText(/Working · /)).toBeVisible();
  await expect
    .poll(async () => (await readThread(page, threadId)).liveTurn?.segment, {
      timeout: 30_000,
      intervals: [50, 100, 200],
    })
    .toBe(2);
  await loseTurnHost(runId);
  await expect
    .poll(async () => (await readThread(page, threadId)).liveTurn?.segment, {
      timeout: 30_000,
      intervals: [50, 100, 200],
    })
    .toBe(3);
  await expect(button(page, "Continue")).toHaveCount(0);
  await releaseTurn(token);
  await expect(page.getByText("Back again.")).toHaveCount(1);
  await expect(button(page, "Send message")).toBeVisible();
  expect((await readThread(page, threadId)).messages).toHaveLength(2);
});
