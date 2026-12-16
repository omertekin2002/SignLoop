import { openNewChat, test } from "./task-fixture";
import { expect, type Page, type Route } from "@playwright/test";
import { expectNoA11yViolations } from "../axe";
import { expectNoCspViolations, recordCspViolations } from "../csp";
import { TASK_ORIGIN } from "./env";
import {
  accountUsage,
  card,
  chargedBetween,
  control,
  expectHoldsBounded,
  expectNoIssues,
  expectSlotsFree,
  heldCount,
  open,
  runEvents,
  snapshot,
  taskRequests,
  waitForHeld,
  waitForStatus,
} from "./tasks";

// T3: keyboard controls (Pause, Resume, Change direction, Queue next, Stop) across a phone and a
// genuinely stale desktop view, plus a concurrent quick reply on a second desktop page while the
// task holds its slot.

type StoredThread = {
  id: string;
  activeRun?: { id: string } | null;
  messages: Array<{ role: string; content: string }>;
};

async function readThread(page: Page, threadId: string): Promise<StoredThread> {
  const response = await page.request.get(
    `${TASK_ORIGIN}/api/chat/threads/${threadId}`,
  );
  expect(response.status()).toBe(200);
  return ((await response.json()) as { data: StoredThread }).data;
}

test("Pause, Resume, Change direction, Queue next and Stop work by keyboard on a phone and a stale desktop view, and a quick reply runs during the task", async ({
  tasks,
}, testInfo) => {
  const stamp = Date.now();
  const holdToken = `E2E-HOLD-${stamp}`;
  const haikuToken = `E2E-HAIKU-${stamp}`;

  await tasks.register({
    token: holdToken,
    script: { kind: "answer", text: "Stub held answer." },
    hold: true,
  });
  await tasks.register({
    token: haikuToken,
    script: { kind: "answer", text: "Stub haiku answer." },
  });

  const phone = await tasks.device({ width: 375, theme: "dark" });
  await openNewChat(phone);
  const beforeQuota = (await accountUsage(phone.page)).account;

  const firstPrompt = `Draft an outline for the team offsite. Offline only. Reference ${holdToken}.`;
  const started = await tasks.start(phone.page, {
    text: firstPrompt,
    mode: "30",
  });

  await waitForHeld(holdToken, 1);

  // Open desktop device on the same thread (desktop page 1).
  const desktop = await tasks.device({
    width: 1280,
    theme: "dark",
    from: phone.context,
  });
  await open(desktop, `/dashboard?thread=${started.threadId}`);
  // The Pause button is available before planning commits. Wait until both
  // devices have received the version that the held decision belongs to.
  const planned = await snapshot(phone.page, started.runId);
  for (const { page } of [phone, desktop]) {
    await expect(card(page)).toContainText(planned.message, { timeout: 15_000 });
    await expect(control(page, "Pause")).toBeVisible();
  }

  // Pause on phone by keyboard (Enter): both views pause and the held decision aborts.
  const pauseButton = control(phone.page, "Pause");
  await pauseButton.focus();
  await pauseButton.press("Enter");
  await expect(card(phone.page)).toContainText("Paused");
  await expect(control(phone.page, "Resume")).toBeVisible();
  await expect(card(desktop.page)).toContainText("Paused");
  await expect(control(desktop.page, "Resume")).toBeVisible();
  await expectNoA11yViolations(phone.page, { theme: "dark" });

  await expect
    .poll(
      async () =>
        (await taskRequests(holdToken)).filter((entry) => entry.aborted).length,
      {
        message: "the paused decision is aborted",
        timeout: 15_000,
      },
    )
    .toBeGreaterThanOrEqual(1);

  const countBeforeResume = (await taskRequests(holdToken)).length;

  // Resume on phone by keyboard (Space): both show Working and a fresh decision is held.
  const resumeButton = control(phone.page, "Resume");
  await resumeButton.focus();
  await resumeButton.press("Space");
  await expect(card(phone.page)).toContainText("Working");
  await expect(control(phone.page, "Pause")).toBeVisible();
  await expect(card(desktop.page)).toContainText("Working");
  await expect(control(desktop.page, "Pause")).toBeVisible();

  await expect
    .poll(async () => (await taskRequests(holdToken)).length, {
      message: "a new decision arrives after resume",
      timeout: 30_000,
    })
    .toBeGreaterThan(countBeforeResume);
  await waitForHeld(holdToken, 1);

  const preSteerVersion = (await snapshot(phone.page, started.runId)).version;

  // Block desktop page 1's snapshot and events before steering so its view stays at the pre-steer
  // version (F9).
  const isDesktopRunRead = (url: URL) =>
    url.origin === TASK_ORIGIN &&
    (url.pathname === `/api/chat/runs/${started.runId}` ||
      url.pathname === `/api/chat/runs/${started.runId}/events`);
  const abortRunRead = (route: Route) => route.abort("failed");
  await desktop.page.route(isDesktopRunRead, abortRunRead);

  // Change direction on phone by keyboard: Enter opens, Escape restores focus, Space reopens.
  const abortedBeforeSteer = (await taskRequests(holdToken)).filter(
    (entry) => entry.aborted,
  ).length;
  const countBeforeSteer = (await taskRequests(holdToken)).length;

  const directionButton = control(phone.page, "Change direction");
  await directionButton.focus();
  await directionButton.press("Enter");
  const steerEditor = phone.page.getByRole("textbox", {
    name: "Update the current task",
  });
  await expect(steerEditor).toBeVisible();
  await expect(steerEditor).toBeFocused();
  await expectNoA11yViolations(phone.page, { theme: "dark" });

  await steerEditor.press("Escape");
  await expect(steerEditor).toBeHidden();
  await expect(directionButton).toBeFocused();

  await directionButton.press("Space");
  await expect(steerEditor).toBeVisible();
  await expect(steerEditor).toBeFocused();

  const amendment = "Make it a one-page outline.";
  await steerEditor.fill(amendment);
  const applyButton = control(phone.page, "Apply change");
  await applyButton.focus();
  await applyButton.press("Enter");
  await expect(steerEditor).toBeHidden();

  // Wait for the pre-steer decision to abort and the amended decision to be held.
  await expect
    .poll(
      async () =>
        (await taskRequests(holdToken)).filter((entry) => entry.aborted).length,
      {
        message: "the pre-steer decision is aborted",
        timeout: 15_000,
      },
    )
    .toBeGreaterThan(abortedBeforeSteer);
  await expect
    .poll(async () => (await taskRequests(holdToken)).length, {
      message: "the post-steer decision arrives",
      timeout: 30_000,
    })
    .toBeGreaterThan(countBeforeSteer);
  await waitForHeld(holdToken, 1);

  const detailsToggle = control(phone.page, /Task details/);
  await detailsToggle.focus();
  await detailsToggle.press("Enter");
  await expect(detailsToggle).toHaveAttribute("aria-expanded", "true");
  await expect(card(phone.page)).toContainText(`Update 1 · ${amendment}`);

  const latestHoldRecord = (await taskRequests(holdToken)).at(-1);
  expect(latestHoldRecord?.request).toContain(`Owner amendment\n${amendment}`);

  const postSteerSnap = await snapshot(phone.page, started.runId);
  expect(postSteerSnap.goalVersion).toBe(2);
  expect(postSteerSnap.version).toBeGreaterThan(preSteerVersion);
  await expect(card(phone.page)).toContainText(postSteerSnap.message, {
    timeout: 15_000,
  });

  // Queue next on phone by keyboard: does not change the run's version or release the hold.
  const queueButton = control(phone.page, "Queue next");
  await queueButton.focus();
  await queueButton.press("Enter");
  const queueEditor = phone.page.getByRole("textbox", {
    name: "Next task · uses one request and the same time limit",
  });
  await expect(queueEditor).toBeVisible();
  await expect(queueEditor).toBeFocused();

  const haikuPrompt = `Write a haiku about the offsite. Offline only. Reference ${haikuToken}.`;
  await queueEditor.fill(haikuPrompt);
  const addToQueueButton = control(phone.page, "Add to queue");
  await addToQueueButton.focus();
  await addToQueueButton.press("Enter");
  await expect(queueEditor).toBeHidden();
  await expect(card(phone.page)).toContainText(`Queued next · ${haikuPrompt}`);

  expect((await snapshot(phone.page, started.runId)).version).toBe(
    postSteerSnap.version,
  );
  expect((await heldCount(holdToken)).held).toBeGreaterThanOrEqual(1);

  const deltaAfterQueue = chargedBetween(
    beforeQuota,
    (await accountUsage(phone.page)).account,
  );
  if (deltaAfterQueue === null) {
    testInfo.annotations.push({
      type: "note",
      description: "Skipped mid-test quota delta across hour reset",
    });
  } else {
    expect(deltaAfterQueue).toBe(2);
  }

  // Concurrent quick reply on a second desktop page (page 2) while the task holds its slot.
  const desktopPage2 = await desktop.context.newPage();
  const page2Errors: string[] = [];
  desktopPage2.on("pageerror", (error) => page2Errors.push(error.message));
  const page2Violations = await recordCspViolations(desktopPage2);

  const page2Usage = desktopPage2.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === "/api/usage" &&
      response.status() === 200,
  );
  await desktopPage2.goto("/dashboard");
  await page2Usage;
  await desktopPage2
    .getByRole("button", { name: "New chat", exact: true })
    .click();
  await expect(
    desktopPage2.getByRole("textbox", { name: "Chat message" }),
  ).toBeEnabled();
  await desktopPage2
    .getByRole("combobox", { name: "Reply mode" })
    .selectOption("short");

  const quickQuestion = "Does the offsite need a venue?";
  const quickResponse = desktopPage2.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/chat",
  );
  await desktopPage2
    .getByRole("textbox", { name: "Chat message" })
    .fill(quickQuestion);
  await desktopPage2
    .getByRole("button", { name: "Send message", exact: true })
    .click();
  expect((await quickResponse).status()).toBe(200);
  await expect(
    desktopPage2
      .getByRole("main")
      .getByText(`Stub reply to: ${quickQuestion}`, { exact: true }),
  ).toBeVisible();
  // The task is still held while the quick reply streamed and finished.
  expect((await heldCount(holdToken)).held).toBeGreaterThanOrEqual(1);
  expect(page2Errors).toEqual([]);
  expectNoCspViolations(
    page2Violations,
    "T3 concurrent quick reply page (dark)",
  );
  await desktopPage2.close();

  // Stop on the stale desktop page 1: sends a stale expectedVersion and still succeeds.
  const currentVersion = (await snapshot(phone.page, started.runId)).version;
  const stopRequestPromise = desktop.page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname ===
        `/api/chat/runs/${started.runId}/commands`,
  );
  const stopResponsePromise = desktop.page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `/api/chat/runs/${started.runId}/commands`,
  );
  const stopButton = control(desktop.page, "Stop");
  await stopButton.focus();
  await stopButton.press("Enter");

  const stopRequest = await stopRequestPromise;
  const stopBody = stopRequest.postDataJSON() as {
    expectedVersion: number;
    action: { type: string };
  };
  expect(stopBody.action.type).toBe("stop");
  expect(stopBody.expectedVersion).toBeLessThan(currentVersion);
  expect((await stopResponsePromise).status()).toBe(200);
  const stoppedAt = Date.now();

  // Let the desktop reconnect automatically. Its temporary Refresh button
  // disappears as soon as the progress stream catches up.
  await desktop.page.unroute(isDesktopRunRead, abortRunRead);

  await waitForStatus(phone.page, started.runId, "cancelled");
  const stopEvents = await runEvents(phone.page, started.runId);
  expect(
    stopEvents.some((event) => event.message.includes("Stopping your task")),
  ).toBe(true);

  // The queued haiku task starts automatically and completes with its answer.
  await expect(phone.page.getByRole("main")).toContainText(
    "Stub haiku answer.",
    {
      timeout: 60_000,
    },
  );
  await expect(card(phone.page)).toHaveCount(0, { timeout: 60_000 });
  await expect(desktop.page.getByRole("main")).toContainText(
    "Stub haiku answer.",
    {
      timeout: 60_000,
    },
  );

  const thread = await readThread(phone.page, started.threadId);
  expect(thread.messages.map((message) => message.role)).toEqual([
    "user",
    "assistant",
    "user",
    "assistant",
  ]);
  // The stored question carries each accepted change after the original prompt.
  expect(thread.messages[0]!.content).toBe(
    `${firstPrompt}\n\nUpdated instructions\n${amendment}`,
  );
  expect(thread.messages[1]!.content).toContain("Cancelled.");
  expect(thread.messages[1]!.content).toContain("You stopped this task");
  expect(thread.messages[2]!.content).toBe(haikuPrompt);
  expect(thread.messages[3]!.content).toContain("Stub haiku answer.");

  const totalDelta = chargedBetween(
    beforeQuota,
    (await accountUsage(phone.page)).account,
  );
  if (totalDelta === null) {
    testInfo.annotations.push({
      type: "note",
      description: "Skipped total quota delta across hour reset",
    });
  } else {
    expect(totalDelta).toBe(3);
  }

  // No decision for the stopped task arrived after the Stop was accepted.
  const holdRecords = await taskRequests(holdToken);
  expect(
    holdRecords.filter((entry) => (entry.receivedAt ?? 0) > stoppedAt),
  ).toEqual([]);

  await expectHoldsBounded(holdToken, {
    page: phone.page,
    runId: started.runId,
  });
  await expectHoldsBounded(haikuToken);
  expectNoCspViolations(phone.violations, "T3 phone (dark)");
  expectNoCspViolations(desktop.violations, "T3 desktop (dark)");
  expectNoIssues(phone, "T3 phone");
  expectNoIssues(desktop, "T3 desktop");
  await expectSlotsFree(phone.page);
});
