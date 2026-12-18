import { randomUUID } from "node:crypto";
import { test } from "./task-fixture";
import {
  expect,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import type { AccountQuota } from "../../lib/inference-policy";
import type { RunReceipt } from "../../lib/chat-runs/types";
import { expectNoA11yViolations } from "../axe";
import { expectNoCspViolations } from "../csp";
import type { StubModelRequest } from "../stub-model-server";
import { seedPausedReply, setStartsOpen } from "./database";
import { E2E_MODEL_STUB_URL } from "./env";
import {
  accountUsage,
  card,
  chargedBetween,
  control,
  expectHoldsBounded,
  expectNoIssues,
  expectSlotsFree,
  open,
  releaseTask,
  snapshot,
  stopTask,
  taskRequests,
  waitForHeld,
  waitForStatus,
  type TaskDevice,
} from "./tasks";

// T7 and T9: the task runtime's two owner-visible switches in the signed-in app. A saved reply that
// ran out of time continues as a background task ("Continue in background", CHAT_TASK_ESCALATION),
// and an operator who closes new task starts leaves quick replies working. Runs against the 3103
// task server with the stub model's task mode.

// components/chat-panel.tsx PausedReplyNotice and MOVED_TO_TASK.
const PAUSED_NOTICE = "Paused: out of time.";
const MOVED_TO_TASK = "Moved to a background task. Follow its progress below.";
// components/chat-escalation.tsx.
const ESCALATE = "Continue in background";
const ESCALATE_DIALOG = "Continue in the background?";
// components/chat-task-choice.tsx TaskChoiceSelect, for starts closed by the operator.
const STARTS_CLOSED_CAPTION =
  "New background tasks are paused. Quick replies still work.";
// lib/chat-runs/http.ts taskFailure, code "closed".
const STARTS_CLOSED_ERROR =
  "New background tasks are paused. Choose a quick reply, or try again later.";

type StoredMessage = {
  id: string;
  role: string;
  content: string;
  position: number;
  turnId?: string;
  paused?: string;
  escalated?: { runId: string; status?: string };
};
type StoredThread = {
  id: string;
  activeRun?: { id: string } | null;
  messages: StoredMessage[];
};

async function readThread(page: Page, threadId: string): Promise<StoredThread> {
  const response = await page.request.get(`/api/chat/threads/${threadId}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { data: StoredThread }).data;
}

/** The chat route's request body, as the composer sends it. */
type ChatRequestBody = {
  threadId: string;
  turnId: string;
  task?: unknown;
  messages: { role: string; content: string }[];
  temporary: boolean;
  stream: boolean;
};

/**
 * Sends `question` from the open composer of a new chat as a quick reply and waits for the stub's
 * streamed answer. Returns the new thread and the turn's request body.
 */
async function sendQuickReply(
  page: Page,
  question: string,
): Promise<{ threadId: string; body: ChatRequestBody }> {
  const createdThread = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/chat/threads",
  );
  const sentTurn = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/chat",
  );
  await page.getByRole("textbox", { name: "Chat message" }).fill(question);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const created = await createdThread;
  expect(created.status()).toBe(201);
  const { data } = (await created.json()) as { data: { id: string } };
  const turn = await sentTurn;
  expect(turn.status(), "the chat route answered the quick reply").toBe(200);
  // The stub's reply quotes the question's first line; these questions have one line.
  await expect(
    page
      .getByRole("main")
      .getByText(`Stub reply to: ${question}`, { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Send message", exact: true }),
  ).toBeVisible();
  return {
    threadId: data.id,
    body: turn.request().postDataJSON() as ChatRequestBody,
  };
}

/** Opens the dashboard with a new, empty chat, whatever the composer offers for the reply mode. */
async function openEmptyChat(target: TaskDevice): Promise<void> {
  await open(target, "/dashboard");
  await expect(
    target.page.getByRole("textbox", { name: "Chat message" }),
  ).toBeEnabled();
  await target.page
    .getByRole("button", { name: "New chat", exact: true })
    .click();
}

/** The stub's records of streamed quick replies whose question names `token`. */
async function quickReplies(token: string): Promise<StubModelRequest[]> {
  const response = await fetch(`${E2E_MODEL_STUB_URL}/__e2e/requests`, {
    signal: AbortSignal.timeout(10_000),
  });
  expect(response.status).toBe(200);
  const { data } = (await response.json()) as { data: StubModelRequest[] };
  return data.filter(
    (entry) => entry.kind === "reply" && entry.question.includes(token),
  );
}

function expectCharged(
  testInfo: TestInfo,
  before: AccountQuota,
  after: AccountQuota,
  expected: number,
  what: string,
) {
  const delta = chargedBetween(before, after);
  if (delta === null) {
    testInfo.annotations.push({
      type: "note",
      description: `Skipped quota delta across hour reset (${what})`,
    });
  } else {
    expect(delta, `requests charged ${what}`).toBe(expected);
  }
}

const isFocused = (target: Locator) =>
  target.evaluate((node) => node === document.activeElement);

const fitsPage = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

// T9 closes task starts for the whole database. Hooks run after a timeout too, so no later spec
// inherits closed starts.
test.afterEach(async () => {
  await setStartsOpen(true);
});

test("a paused saved reply continues in the background by keyboard, keeps its turn and charge, and is replaced in place", async ({
  tasks,
}, testInfo) => {
  const token = `E2E-ESCALATE-${Date.now()}`;
  const question = `Compare the offsite venues. Offline only. Reference ${token}.`;
  const answer = "Escalated answer.";

  const phone = await tasks.device({ width: 320, theme: "light" });
  const { page } = phone;
  await openEmptyChat(phone);
  const usage = await accountUsage(page);
  expect(usage.tasks?.escalation, "the task server offers escalation").toBe(
    true,
  );
  const before = usage.account;

  // The short turn: the app saves the question and the stub's streamed reply, and charges it.
  await page
    .getByRole("combobox", { name: "Reply mode" })
    .selectOption("short");
  const { threadId, body: shortTurn } = await sendQuickReply(page, question);
  const saved = await readThread(page, threadId);
  expect(saved.messages.map((message) => message.role)).toEqual([
    "user",
    "assistant",
  ]);
  const [asked, reply] = saved.messages as [StoredMessage, StoredMessage];
  expect(asked.turnId).toBe(shortTurn.turnId);
  expect(reply.content.startsWith(`Stub reply to: ${question}`)).toBe(true);
  expect(reply.paused).toBeUndefined();
  expectCharged(
    testInfo,
    before,
    (await accountUsage(page)).account,
    1,
    "for the quick reply",
  );

  // The stub never runs out of time, so the saved reply is marked paused with one finished step.
  expect(await seedPausedReply(threadId)).toBe(reply.id);
  await tasks.register({
    token,
    script: { kind: "answer", text: answer },
    hold: true,
  });

  await open(phone, `/dashboard?thread=${threadId}`);
  const main = page.getByRole("main");
  const notice = page.getByRole("status").filter({ hasText: PAUSED_NOTICE });
  await expect(notice).toBeVisible();
  const continueButton = notice.getByRole("button", {
    name: "Continue",
    exact: true,
  });
  const trigger = notice.getByRole("button", { name: ESCALATE, exact: true });
  await expect(continueButton).toBeEnabled();
  await expect(trigger).toBeEnabled();
  expect(await fitsPage(page)).toBe(true);
  await expectNoA11yViolations(page, { theme: "light" });

  // Keyboard only: open the dialog, choose 60 minutes with the arrow keys, confirm.
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: ESCALATE_DIALOG });
  await expect(dialog).toBeVisible();
  const limits = dialog.getByRole("group", { name: "Time limit" });
  const thirty = limits.getByRole("radio", { name: "30 minutes" });
  const sixty = limits.getByRole("radio", { name: "60 minutes" });
  await expect(thirty).toBeChecked();
  await expectNoA11yViolations(page, { theme: "light" });
  await thirty.focus();
  await page.keyboard.press("ArrowRight");
  await expect(sixty).toBeChecked();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const confirm = dialog.getByRole("button", { name: ESCALATE, exact: true });
  await expect.poll(() => isFocused(confirm)).toBe(true);
  const escalated = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `/api/chat/threads/${threadId}/escalate`,
  );
  await page.keyboard.press("Enter");
  const accepted = await escalated;
  expect(accepted.status(), "the escalation was accepted").toBe(202);
  expect(accepted.request().postDataJSON()).toEqual({
    messageId: reply.id,
    turnId: shortTurn.turnId,
    budgetMinutes: 60,
  });
  const { run } = (await accepted.json()) as { run: RunReceipt };

  try {
    // The task keeps the short turn: same thread and turn, 60 minutes, started from the reply.
    expect(run.threadId).toBe(threadId);
    expect(run.turnId).toBe(shortTurn.turnId);
    await waitForHeld(token);
    const held = await snapshot(page, run.id);
    expect(held.input).toMatchObject({
      text: question,
      budgetMinutes: 60,
      escalation: { messageId: reply.id },
    });

    // The card takes the composer's place and focus lands on its progress line; the reply stays,
    // with the moved line instead of its paused notice.
    await expect(dialog).toBeHidden();
    await expect(card(page)).toBeVisible();
    const progress = card(page).getByRole("status");
    await expect.poll(() => isFocused(progress), { timeout: 7_000 }).toBe(true);
    const moved = main.getByRole("status").filter({ hasText: MOVED_TO_TASK });
    await expect(moved).toBeVisible();
    await expect(control(page, "Pause")).toBeVisible();
    await expect(notice).toHaveCount(0);
    await expect(main.getByText(PAUSED_NOTICE)).toHaveCount(0);
    await expect(
      main.getByRole("button", { name: "Continue", exact: true }),
    ).toHaveCount(0);
    await expect(
      main.getByRole("button", { name: ESCALATE, exact: true }),
    ).toHaveCount(0);
    await expect(
      main.getByText(`Stub reply to: ${question}`, { exact: true }),
    ).toBeVisible();
    expect(await fitsPage(page)).toBe(true);
    await expectNoA11yViolations(page, { theme: "light" });

    // While the task works the thread still holds the one pair, the reply marked as moved.
    const working = await readThread(page, threadId);
    expect(working.activeRun?.id).toBe(run.id);
    expect(
      working.messages.map(({ id, role, position }) => ({
        id,
        role,
        position,
      })),
    ).toEqual([
      { id: asked.id, role: "user", position: asked.position },
      { id: reply.id, role: "assistant", position: reply.position },
    ]);
    expect(working.messages[1]!.paused).toBeUndefined();
    expect(working.messages[1]!.escalated).toEqual({ runId: run.id });
    // Escalation charged nothing.
    expectCharged(
      testInfo,
      before,
      (await accountUsage(page)).account,
      1,
      "once the task started",
    );

    expect(await releaseTask(token)).toBeGreaterThanOrEqual(1);
    await waitForStatus(page, run.id, "completed");
    await expect(card(page)).toHaveCount(0, { timeout: 60_000 });
  } finally {
    await stopTask(page, run.id);
  }

  // Replaced in place: the same two messages, at the same positions, with the task's answer.
  const done = await readThread(page, threadId);
  expect(done.activeRun ?? null).toBeNull();
  expect(
    done.messages.map(({ id, role, position }) => ({ id, role, position })),
  ).toEqual([
    { id: asked.id, role: "user", position: asked.position },
    { id: reply.id, role: "assistant", position: reply.position },
  ]);
  expect(done.messages[0]!.content).toBe(question);
  expect(done.messages[0]!.turnId).toBe(shortTurn.turnId);
  const content = done.messages[1]!.content;
  // The answer, then the app's own line naming what only the reviewer checked (notes.ts).
  expect(content).toMatch(
    /^Escalated answer\.(?:\n\n_Reviewed for:_ `[^`\n]+`(?: · `[^`\n]+`)*)?$/,
  );
  expect(content).not.toContain("Stub reply to:");
  expect(done.messages[1]!.paused).toBeUndefined();
  expect(done.messages[1]!.escalated).toEqual({
    runId: run.id,
    status: "completed",
  });

  // One streamed quick reply for the turn; the task then made one decision, which already held the
  // reply's finished step, and one review.
  expect(await quickReplies(token)).toHaveLength(1);
  const records = await taskRequests(token);
  expect(
    records
      .filter((entry) => entry.kind === "task")
      .map((entry) => [entry.answered, entry.request?.includes(question)]),
  ).toEqual([[["text"], true]]);
  expect(records.filter((entry) => entry.kind === "task-review")).toHaveLength(
    1,
  );

  async function expectReplaced(view: Page) {
    const shown = view.getByRole("main");
    await expect(shown).toContainText(answer, { timeout: 60_000 });
    await expect(card(view)).toHaveCount(0);
    await expect(
      view.getByRole("textbox", { name: "Chat message" }),
    ).toBeEnabled();
    await expect(shown.getByText(question, { exact: true })).toHaveCount(1);
    await expect(shown.getByText("Stub reply to:")).toHaveCount(0);
    await expect(shown.getByText(PAUSED_NOTICE)).toHaveCount(0);
    await expect(shown.getByText(MOVED_TO_TASK)).toHaveCount(0);
    await expect(
      shown.getByRole("button", { name: "Continue", exact: true }),
    ).toHaveCount(0);
    await expect(
      shown.getByRole("button", { name: ESCALATE, exact: true }),
    ).toHaveCount(0);
    expect(await fitsPage(view)).toBe(true);
  }
  await expectReplaced(page);
  await expectNoA11yViolations(page, { theme: "light" });

  // A second device sees the replaced reply and nothing left to continue.
  const desktop = await tasks.device({
    width: 1280,
    theme: "dark",
    from: phone.context,
  });
  await open(desktop, `/dashboard?thread=${threadId}`);
  await expectReplaced(desktop.page);
  await expectNoA11yViolations(desktop.page, { theme: "dark" });
  expect((await readThread(desktop.page, threadId)).messages).toEqual(
    done.messages,
  );

  // The short turn is the only charge.
  expectCharged(
    testInfo,
    before,
    (await accountUsage(page)).account,
    1,
    "for the whole turn",
  );
  await expectHoldsBounded(token, { page, runId: run.id });
  expectNoCspViolations(phone.violations, "T7 phone (light)");
  expectNoCspViolations(desktop.violations, "T7 desktop (dark)");
  expectNoIssues(phone, "T7 phone");
  expectNoIssues(desktop, "T7 desktop");
  await expectSlotsFree(page);
});

test("closing task starts pauses the composer's task choice and leaves quick replies working", async ({
  tasks,
}, testInfo) => {
  const stamp = Date.now();
  const question = `Does the offsite need a venue? Reference E2E-CLOSED-${stamp}.`;

  const phone = await tasks.device({ width: 375, theme: "dark" });
  const { page } = phone;
  const replyMode = page.getByRole("combobox", { name: "Reply mode" });
  const caption = page.getByText(STARTS_CLOSED_CAPTION, { exact: true });

  // Open starts: the composer offers the reply mode.
  await openEmptyChat(phone);
  await expect(replyMode).toBeVisible();
  await expect(caption).toHaveCount(0);
  expect((await accountUsage(page)).tasks?.paused).toBeUndefined();

  // The operator closes new starts (reopened in afterEach, also when this test fails).
  await setStartsOpen(false);
  await openEmptyChat(phone);
  await expect(caption).toBeVisible();
  await expect(replyMode).toHaveCount(0);
  const closed = await accountUsage(page);
  expect(closed.tasks?.paused).toBe("closed");
  expect(closed.tasks?.automatic).toBe(false);
  expect(await fitsPage(page)).toBe(true);
  await expectNoA11yViolations(page, { theme: "dark" });

  // A quick reply still streams, and is what the composer sends.
  const before = closed.account;
  const { threadId, body } = await sendQuickReply(page, question);
  expect(body.task).toBe("short");
  await expect(caption).toBeVisible();
  await expectNoA11yViolations(page, { theme: "dark" });
  expectCharged(
    testInfo,
    before,
    (await accountUsage(page)).account,
    1,
    "for the quick reply",
  );

  const taskCalls = (await taskRequests()).length;
  // A client that asks for a timed task anyway is refused, and nothing is charged or started.
  const refused = await page.evaluate(
    async (request) => {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
      return {
        status: response.status,
        body: (await response.json().catch(() => null)) as unknown,
      };
    },
    {
      threadId,
      turnId: randomUUID(),
      task: 30,
      messages: [
        {
          role: "user",
          content: `Draft an outline for the team offsite. Offline only. Reference E2E-CLOSED-TASK-${stamp}.`,
        },
      ],
      temporary: false,
      stream: true,
    },
  );
  expect(refused).toEqual({
    status: 409,
    body: { error: STARTS_CLOSED_ERROR, code: "closed" },
  });
  expectCharged(
    testInfo,
    before,
    (await accountUsage(page)).account,
    1,
    "after the refused task",
  );
  const thread = await readThread(page, threadId);
  expect(thread.activeRun ?? null).toBeNull();
  expect(thread.messages.map((message) => message.role)).toEqual([
    "user",
    "assistant",
  ]);
  expect(
    (await taskRequests()).length,
    "task decisions and reviews the stub received",
  ).toBe(taskCalls);

  // Reopened: the reply mode returns after a reload.
  await setStartsOpen(true);
  await openEmptyChat(phone);
  await expect(replyMode).toBeVisible();
  await expect(caption).toHaveCount(0);
  expect((await accountUsage(page)).tasks?.paused).toBeUndefined();
  await expect(replyMode.locator("option[value='30']")).toHaveCount(1);

  expectNoCspViolations(phone.violations, "T9 phone (dark)");
  expectNoIssues(phone, "T9 phone");
  await expectSlotsFree(page);
});
