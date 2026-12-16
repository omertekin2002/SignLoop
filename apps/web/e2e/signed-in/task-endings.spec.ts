import { openNewChat, test } from "./task-fixture";
import {
  expect,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import type { AccountQuota } from "../../lib/inference-policy";
import { expectNoA11yViolations } from "../axe";
import { expectNoCspViolations } from "../csp";
import { STUB_MODEL } from "../stub-model-server";
import { STUB_TASK_FAILURE } from "../stub-task-mode";
import { E2E_MODEL_STUB_URL } from "./env";
import {
  accountUsage,
  card,
  chargedBetween,
  control,
  expectHoldsBounded,
  expectNoIssues,
  expectSlotsFree,
  fitsWidth,
  open,
  runEvents,
  snapshot,
  taskRequests,
  waitForHeld,
  waitForStatus,
} from "./tasks";

// T8a-c: WP2's app-written texts in the signed-in app. A review-only reply ends with the criteria
// the reviewer checked, a model that keeps failing ends Blocked with its unblocking step and no
// provider detail, and the card shows the app's own assumption for a choice the request left open.
// Runs against the 3103 task server with the stub model's task mode.

// lib/chat-runs/endings.ts ENDINGS.model, pinned by endings.test.ts; the reason is also the one
// progress.ts retryDecision stores after the third failed decision.
const MODEL_REASON = "The model could not produce a usable next step.";
const MODEL_STEP = "To finish, try the task again in a few minutes.";
// lib/chat-runs/coverage.ts appAssumptions, pinned by coverage.test.ts.
const TEAM_SIZE_DEFAULT =
  "No team size was given, so prices are compared for one person.";
// lib/chat-runs/progress.ts retryDecision's message for a decision.
const RETRYING = "Retrying the model request";
// lib/chat-runs/notes.ts replyNotes.
const REVIEWED_FOR = "_Reviewed for:_ ";
// lib/chat-runs/research.ts RESEARCH_TOOL_NAMES that reach the web; "Offline only" withholds them.
const WEB_TOOLS = ["search_web", "read_url", "http_get"];

type StoredThread = {
  id: string;
  messages: Array<{ role: string; content: string }>;
};

async function readThread(page: Page, threadId: string): Promise<StoredThread> {
  const response = await page.request.get(`/api/chat/threads/${threadId}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { data: StoredThread }).data;
}

/** The thread's single turn, as stored: the user's question and the published reply. */
async function storedReply(page: Page, threadId: string): Promise<string> {
  const { messages } = await readThread(page, threadId);
  expect(messages.map((message) => message.role)).toEqual([
    "user",
    "assistant",
  ]);
  return messages[1]!.content;
}

/** The rendered "Reviewed for:" paragraph of the thread's reply. */
const reviewedLine = (page: Page): Locator =>
  page
    .getByRole("main")
    .locator("p")
    .filter({ has: page.locator("em", { hasText: /^Reviewed for:$/ }) });

/**
 * Fully inside the viewport, with the card's own scrolling taken into account, once any scroll in
 * progress has settled (the element kept its position for three frames, or two seconds passed).
 */
async function inViewport(locator: Locator): Promise<boolean> {
  return locator.evaluate(
    (node) =>
      new Promise<boolean>((resolve) => {
        let last = Number.NaN;
        let still = 0;
        const started = performance.now();
        const settle = () => {
          const top = node.getBoundingClientRect().top;
          still = top === last ? still + 1 : 0;
          last = top;
          if (still < 3 && performance.now() - started < 2_000) {
            requestAnimationFrame(settle);
            return;
          }
          const observer = new IntersectionObserver(([entry]) => {
            observer.disconnect();
            resolve((entry?.intersectionRatio ?? 0) > 0.99);
          });
          observer.observe(node);
        };
        requestAnimationFrame(settle);
      }),
  );
}

function expectCharged(
  testInfo: TestInfo,
  before: AccountQuota,
  after: AccountQuota,
  expected: number,
) {
  const delta = chargedBetween(before, after);
  if (delta === null) {
    testInfo.annotations.push({
      type: "note",
      description: "Skipped quota delta across hour reset",
    });
  } else {
    expect(delta, "requests charged for the task").toBe(expected);
  }
}

test("a review-only task's published reply names the criteria the reviewer checked", async ({
  tasks,
}, testInfo) => {
  const token = `E2E-POEM-${Date.now()}`;
  const poem = "Rivers carry the offsite plans\ndown to a quiet bend.";
  await tasks.register({ token, script: { kind: "answer", text: poem } });

  const phone = await tasks.device({ width: 375, theme: "light" });
  await openNewChat(phone);
  const before = (await accountUsage(phone.page)).account;
  const started = await tasks.start(phone.page, {
    text: `Write a two-line poem about the team offsite. Mention a river. Offline only. Reference ${token}.`,
  });

  const done = await waitForStatus(phone.page, started.runId, "completed");
  await expect(card(phone.page)).toHaveCount(0, { timeout: 60_000 });

  // The poem, then one app-written paragraph that ends the reply: each criterion only the reviewer
  // judged, as a code span. Nothing here checks a poem mechanically, so "Mention a river." is one.
  const content = await storedReply(phone.page, started.threadId);
  expect(content.startsWith(`${poem}\n\n${REVIEWED_FOR}`)).toBe(true);
  const note = content.slice(poem.length + 2);
  expect(note).toMatch(/^_Reviewed for:_ `[^`\n]+`(?: · `[^`\n]+`)*$/);
  const reviewed = [...note.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
  expect(reviewed).toContain("Mention a river.");
  const criteria = done.requirements.map((item) => item.criterion);
  for (const criterion of reviewed) expect(criteria).toContain(criterion);

  async function expectReviewedLine() {
    const main = phone.page.getByRole("main");
    await expect(main).toContainText("Rivers carry the offsite plans");
    await expect(reviewedLine(phone.page)).toHaveCount(1);
    await expect(reviewedLine(phone.page).locator("code")).toHaveText(reviewed);
  }
  await expectReviewedLine();

  // A reload shows the same reply, from the same stored text.
  await open(phone, `/dashboard?thread=${started.threadId}`);
  await expectReviewedLine();
  expect(await storedReply(phone.page, started.threadId)).toBe(content);
  await expectNoA11yViolations(phone.page, { theme: "light" });

  const records = await taskRequests(token);
  expect(
    records
      .filter((entry) => entry.kind === "task")
      .map((entry) => entry.answered),
  ).toEqual([["text"]]);
  expect(records.filter((entry) => entry.kind === "task-review")).toHaveLength(
    1,
  );
  expectCharged(testInfo, before, (await accountUsage(phone.page)).account, 1);

  await expectHoldsBounded(token, { page: phone.page, runId: started.runId });
  expectNoCspViolations(phone.violations, "T8a phone (light)");
  expectNoIssues(phone, "T8a phone");
  await expectSlotsFree(phone.page);
});

test("a task whose model keeps failing ends Blocked and says how to finish, without provider detail", async ({
  tasks,
}, testInfo) => {
  const token = `E2E-FAIL-${Date.now()}`;
  await tasks.register({ token, script: { kind: "fail" } });

  const phone = await tasks.device({ width: 320, theme: "dark" });
  await openNewChat(phone);
  const before = (await accountUsage(phone.page)).account;
  const started = await tasks.start(phone.page, {
    text: `Summarise the offsite plan in three bullet points. Offline only. Reference ${token}.`,
  });

  // Every decision answers HTTP 500. The worker retries twice, after about 2 and 4 seconds
  // (retry-policy.ts decisionRetryDelay), and the third failure ends the task.
  const ended = await waitForStatus(phone.page, started.runId, "blocked");
  await expect(card(phone.page)).toHaveCount(0, { timeout: 60_000 });

  const records = await taskRequests(token);
  expect(records.map((entry) => [entry.kind, entry.answered])).toEqual([
    ["task", ["error"]],
    ["task", ["error"]],
    ["task", ["error"]],
  ]);
  const received = records.map((entry) => entry.receivedAt!);
  expect(received[1]! - received[0]!).toBeGreaterThanOrEqual(2_000);
  expect(received[2]! - received[1]!).toBeGreaterThanOrEqual(4_000);

  // The retries are this test's subject, so the progress lines must show exactly those two
  // (expectHoldsBounded below is called without the run, whose check forbids them).
  const events = await runEvents(
    phone.page,
    started.runId,
    Math.max(0, ended.lastSeq - 128),
  );
  expect(
    events
      .filter((event) => event.message.includes(RETRYING))
      .map((event) => event.status),
  ).toEqual(["waiting", "waiting"]);

  // The reply is the model ending: its reason, then (no item names its own step) the catalogue's
  // unblocking step. Nothing from the provider's error reaches the owner.
  const content = await storedReply(phone.page, started.threadId);
  expect(content.startsWith(`**Blocked.** ${MODEL_REASON}`)).toBe(true);
  expect(content).toContain(MODEL_STEP);
  const providerDetail = [
    "500",
    STUB_TASK_FAILURE,
    STUB_MODEL,
    E2E_MODEL_STUB_URL,
    "primary-openai-compatible",
    "openrouter",
    "openai",
    "internal server error",
  ];
  const expectNoProviderDetail = (text: string, where: string) => {
    const plain = text.replaceAll(token, "").toLowerCase();
    for (const detail of providerDetail)
      expect(plain, `${where} mentions "${detail}"`).not.toContain(
        detail.toLowerCase(),
      );
  };
  expectNoProviderDetail(content, "the reply");
  expectNoProviderDetail(ended.message, "the final progress line");
  for (const event of events)
    expectNoProviderDetail(event.message, `progress line ${event.seq}`);

  // The rendered reply (the assistant's Markdown block; the chat header names the model).
  const rendered = phone.page
    .getByRole("main")
    .locator(".prose")
    .filter({ hasText: MODEL_REASON });
  await expect(rendered).toHaveCount(1);
  await expect(rendered.locator("strong").first()).toHaveText("Blocked.");
  await expect(rendered).toContainText(MODEL_STEP);
  expectNoProviderDetail(await rendered.innerText(), "the rendered reply");
  await expectNoA11yViolations(phone.page, { theme: "dark" });

  expectCharged(testInfo, before, (await accountUsage(phone.page)).account, 1);
  await expectHoldsBounded(token);
  expectNoCspViolations(phone.violations, "T8b phone (dark)");
  expectNoIssues(phone, "T8b phone");
  await expectSlotsFree(phone.page);
});

test("the card shows the app's own assumption for an unstated choice", async ({
  tasks,
}) => {
  const token = `E2E-ASSUME-${Date.now()}`;
  await tasks.register({
    token,
    script: { kind: "answer", text: "Stub comparison answer." },
    hold: true,
  });

  const phone = await tasks.device({ width: 375, theme: "light" });
  await openNewChat(phone);
  const { page } = phone;
  // "Offline only" withholds every web tool (goal.ts webAllowed), so nothing is read.
  const started = await tasks.start(page, {
    text: `Compare the monthly prices of Slotwise (https://slotwise.example.com/pricing) and Bookwell (https://bookwell.example.org/plans) and recommend one. Offline only. Reference ${token}.`,
  });
  await waitForHeld(token);

  // The plan step wrote the assumptions before the first decision, so no model wrote any of them.
  const held = await snapshot(page, started.runId);
  expect(held.assumptions).toContain(TEAM_SIZE_DEFAULT);
  const [decision] = await taskRequests(token);
  for (const name of WEB_TOOLS) expect(decision!.tools).not.toContain(name);

  const taskCard = card(page);
  await expect(taskCard).toContainText(held.message, { timeout: 15_000 });
  const details = control(page, /Task details/);
  await details.focus();
  await details.press("Enter");
  await expect(details).toHaveAttribute("aria-expanded", "true");

  const heading = taskCard.getByRole("heading", {
    name: "Assumptions",
    exact: true,
  });
  await expect(heading.locator("xpath=..").locator("p")).toHaveText(
    held.assumptions,
  );

  // Reachable by keyboard: from the details control, PageDown scrolls the card to the section.
  for (
    let presses = 0;
    presses < 12 && !(await inViewport(heading));
    presses += 1
  )
    await page.keyboard.press("PageDown");
  expect(await inViewport(heading), "the Assumptions heading in view").toBe(
    true,
  );
  await fitsWidth(page);
  await expectNoA11yViolations(page, { theme: "light" });

  const stop = control(page, "Stop");
  await stop.focus();
  await stop.press("Enter");
  await waitForStatus(page, started.runId, "cancelled");
  await expect(taskCard).toHaveCount(0, { timeout: 60_000 });
  const content = await storedReply(page, started.threadId);
  expect(content.startsWith("**Cancelled.** You stopped this task.")).toBe(
    true,
  );
  await expect(page.getByRole("main")).toContainText("You stopped this task");

  await expectHoldsBounded(token, { page, runId: started.runId });
  expectNoCspViolations(phone.violations, "T8c phone (light)");
  expectNoIssues(phone, "T8c phone");
  await expectSlotsFree(page);
});
