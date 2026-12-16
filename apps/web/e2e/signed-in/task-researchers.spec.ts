import { openNewChat, test } from "./task-fixture";
import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { expectNoA11yViolations } from "../axe";
import { expectNoCspViolations } from "../csp";
import { seedDelegation } from "./database";
import {
  card,
  control,
  expectHoldsBounded,
  expectNoIssues,
  expectSlotsFree,
  fitsWidth,
  open,
  snapshot,
  taskRequests,
  waitForHeld,
  waitForStatus,
} from "./tasks";

// T5: the task card's projection of delegated researchers at 320 px in both themes, before and
// after a change of direction. The delegation receipt is seeded in PostgreSQL because researchers
// need public web reads, which this suite never makes; CHAT_TASK_SPECIALISTS stays off on the 3103
// task server.

test("a task's details list its researchers at 320 px in both themes and mark them before your update after a change of direction", async ({
  tasks,
}) => {
  const stamp = Date.now();
  const token = `E2E-RESEARCH-${stamp}`;
  // A listed host has no spaces to wrap at and is 80 characters long.
  const host =
    "pricing-for-small-teams-and-growing-companies.cadencehub-scheduling.example.net";
  const childIds = [randomUUID(), randomUUID()];

  await tasks.register({
    token,
    script: { kind: "answer", text: "Research summary." },
    hold: true,
  });

  const lightPhone = await tasks.device({ width: 320, theme: "light" });
  await openNewChat(lightPhone);

  const started = await tasks.start(lightPhone.page, {
    text: `Compare the monthly prices of Slotwise, Bookwell, Meetfold and Calendrome for 12 people. Offline only. Reference ${token}.`,
    mode: "30",
  });

  await waitForHeld(token, 1);

  await seedDelegation(started.runId, {
    kind: "research-v1",
    goalVersion: 1,
    children: childIds.map((id, index) => ({
      id,
      ordinal: index + 1,
      sites: [index ? "slotwise.example" : host],
      pending: [
        `https://${index ? "slotwise.example" : host}/private-follow-up`,
      ],
    })),
    owner: [
      {
        label: "Researcher 1",
        status: "working",
        products: 4,
        pagesRead: 3,
        unreadable: [host],
      },
      {
        label: "Researcher 2",
        status: "working",
        products: 4,
        pagesRead: 4,
        unreadable: [],
      },
    ],
  });

  const researchers = (page: Page) =>
    card(page).getByRole("list").filter({ hasText: "Researcher 1 ·" });
  const lines = (page: Page) =>
    researchers(page).getByRole("listitem").allTextContents();

  async function expectListOnly(page: Page) {
    expect(
      await researchers(page)
        .locator("a, button, input, select, textarea, [tabindex]")
        .count(),
    ).toBe(0);
    expect(
      await card(page)
        .locator('[role="status"], [role="alert"], [role="log"], [aria-live]')
        .count(),
    ).toBe(1);
    expect(await card(page).getByRole("status").textContent()).not.toContain(
      "Researcher",
    );

    const detailsToggle = control(page, /Task details/);
    await detailsToggle.focus();
    await page.keyboard.press("Tab");
    await expect(control(page, "Pause")).toBeFocused();

    for (const item of await researchers(page).getByRole("listitem").all()) {
      expect(
        await item.evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
    }
    await fitsWidth(page);

    const shown = (await card(page).textContent()) ?? "";
    for (const value of [...childIds, "private-follow-up"]) {
      expect(shown).not.toContain(value);
    }
  }

  // Reopen the thread so the card reads the seeded delegation immediately rather than waiting on
  // the open events stream's keep-alive window.
  await open(lightPhone, `/dashboard?thread=${started.threadId}`);
  await expect(control(lightPhone.page, "Pause")).toBeVisible();
  const lightDetails = control(lightPhone.page, /Task details/);
  await lightDetails.focus();
  await lightDetails.press("Enter");

  await expect
    .poll(() => lines(lightPhone.page), { timeout: 10_000 })
    .toEqual([
      `Researcher 1 · 4 products · 3 pages read · 1 unreadable (${host}) · Working · provisional until the final check`,
      "Researcher 2 · 4 products · 4 pages read · Working · provisional until the final check",
    ]);
  await expectListOnly(lightPhone.page);
  await expectNoA11yViolations(lightPhone.page, { theme: "light" });

  // Open in dark theme at 320 px and change direction by keyboard.
  const darkPhone = await tasks.device({
    width: 320,
    theme: "dark",
    from: lightPhone.context,
  });
  await open(darkPhone, `/dashboard?thread=${started.threadId}`);
  await expect(control(darkPhone.page, "Pause")).toBeVisible();
  const darkDetails = control(darkPhone.page, /Task details/);
  await darkDetails.focus();
  await darkDetails.press("Enter");
  await expect(researchers(darkPhone.page)).toBeVisible();

  const requestsBeforeSteer = (await taskRequests(token)).length;
  const directionButton = control(darkPhone.page, "Change direction");
  await directionButton.focus();
  await directionButton.press("Enter");
  const editor = darkPhone.page.getByRole("textbox", {
    name: "Update the current task",
  });
  await expect(editor).toBeVisible();
  await editor.fill("Only recommend products with a confirmed free trial.");
  const applyButton = control(darkPhone.page, "Apply change");
  await applyButton.focus();
  await applyButton.press("Enter");
  await expect(editor).toBeHidden();

  await expect
    .poll(async () => (await taskRequests(token)).length, {
      message: "the post-steer decision arrives",
      timeout: 30_000,
    })
    .toBeGreaterThan(requestsBeforeSteer);
  await waitForHeld(token, 1);

  await expect
    .poll(() => lines(darkPhone.page), { timeout: 10_000 })
    .toEqual([
      `Researcher 1 · 4 products · 3 pages read · 1 unreadable (${host}) · Before your update`,
      "Researcher 2 · 4 products · 4 pages read · Before your update",
    ]);

  const steered = await snapshot(darkPhone.page, started.runId);
  expect(steered.goalVersion).toBe(2);
  expect(steered.researchers?.map((researcher) => researcher.status)).toEqual([
    "superseded",
    "superseded",
  ]);
  await expectListOnly(darkPhone.page);
  await expectNoA11yViolations(darkPhone.page, { theme: "dark" });

  // Stop the task cleanly at the end.
  const stopButton = control(darkPhone.page, "Stop");
  await stopButton.focus();
  await stopButton.press("Enter");
  await waitForStatus(darkPhone.page, started.runId, "cancelled");
  await expect(card(darkPhone.page)).toHaveCount(0, { timeout: 60_000 });

  await expectHoldsBounded(token, {
    page: darkPhone.page,
    runId: started.runId,
  });
  expectNoCspViolations(lightPhone.violations, "T5 phone (light)");
  expectNoCspViolations(darkPhone.violations, "T5 phone (dark)");
  expectNoIssues(lightPhone, "T5 light phone");
  expectNoIssues(darkPhone, "T5 dark phone");
  await expectSlotsFree(darkPhone.page);
});
