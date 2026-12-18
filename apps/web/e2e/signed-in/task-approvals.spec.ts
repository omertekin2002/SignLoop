import { test } from "./task-fixture";
import { readFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import { expectNoA11yViolations } from "../axe";
import { expectNoCspViolations } from "../csp";
import { STUB_CONTRACT_FIXTURE } from "../stub-model-server";
import { uploadThroughDashboard } from "./dashboard";
import { TASK_ORIGIN } from "./env";
import {
  analyseContract,
  card,
  control,
  expectHoldsBounded,
  expectNoIssues,
  expectSlotsFree,
  fitsWidth,
  open,
  runEvents,
  taskRequests,
  waitForStatus,
} from "./tasks";

// T4: a timed contract task asks for two owner-approved changes; change 1 is approved by keyboard
// on a 320 px phone, change 2 is denied after a reload on desktop, and only change 1 is saved.

const FIXTURE_TEXT = readFileSync(STUB_CONTRACT_FIXTURE, "utf8").trim();

type ContractNotesPayload = {
  acceptanceReasons: string;
  openQuestions: string;
  updatedAt: string | null;
};

type ContractDetailPayload = {
  id: string;
  confirmedJurisdiction: string | null;
  jurisdictionConfirmedAt: string | null;
};

async function readContractNotes(
  page: Page,
  contractId: string,
): Promise<ContractNotesPayload> {
  const response = await page.request.get(
    `${TASK_ORIGIN}/api/contracts/${contractId}/notes`,
  );
  expect(response.status()).toBe(200);
  return (await response.json()) as ContractNotesPayload;
}

async function readContractDetail(
  page: Page,
  contractId: string,
): Promise<ContractDetailPayload> {
  const response = await page.request.get(
    `${TASK_ORIGIN}/api/contracts/${contractId}`,
  );
  expect(response.status()).toBe(200);
  return (await response.json()) as ContractDetailPayload;
}

test("a timed contract task asks for two changes; one is approved by keyboard on a phone, the other denied after a reload on desktop, and only the approved change is saved", async ({
  tasks,
}) => {
  const stamp = Date.now();
  const token = `E2E-APPROVE-${stamp}`;
  const title = `E2E approval agreement ${stamp}`;
  const acceptanceReasons = "The monthly fee is fixed for twelve months.";
  const openQuestions = "Can the membership be paused while travelling?";
  const jurisdiction = "England and Wales";

  const phone = await tasks.device({ width: 320, theme: "light" });
  const contractId = await uploadThroughDashboard(
    phone.page,
    title,
    FIXTURE_TEXT,
  );
  await analyseContract(phone.page, contractId, title);

  const initialNotes = await readContractNotes(phone.page, contractId);
  const initialContract = await readContractDetail(phone.page, contractId);
  expect(initialNotes.updatedAt).toBeNull();
  expect(initialContract.confirmedJurisdiction).toBeNull();

  await tasks.register({
    token,
    script: {
      kind: "approvals",
      contractId,
      acceptanceReasons,
      openQuestions,
      jurisdiction,
      notesUpdatedAt: initialNotes.updatedAt,
      jurisdictionConfirmedAt: initialContract.jurisdictionConfirmedAt,
      answer:
        "Applied the approved contract update and left the declined jurisdiction unchanged.",
    },
  });

  // Start the timed contract task from the contract page's "Ask about this contract" link.
  const askLink = phone.page.getByRole("link", {
    name: "Ask about this contract",
  });
  await expect(askLink).toHaveAttribute(
    "href",
    `/dashboard?contract=${contractId}`,
  );
  await askLink.click();
  await expect(phone.page).toHaveURL(`${TASK_ORIGIN}/dashboard`);
  await expect(
    phone.page.getByRole("textbox", { name: "Chat message" }),
  ).toBeEnabled();
  await expect(
    phone.page.getByRole("combobox", { name: "Reply mode" }),
  ).toBeVisible();

  await expect(
    phone.page
      .getByRole("main")
      .getByRole("link", { name: title, exact: true }),
  ).toHaveAttribute("href", `/contracts/${contractId}`);
  const started = await tasks.start(phone.page, {
    text: `Save my contract notes and set the jurisdiction to ${jurisdiction}. Reference ${token}.`,
    mode: "30",
  });

  await waitForStatus(phone.page, started.runId, "needs_input");

  // Phone shows the approval group with both changes and no Pause button.
  const phoneGroup = card(phone.page).getByRole("group", {
    name: "2 changes need your approval",
  });
  await expect(phoneGroup).toBeVisible();
  const phoneNotesCard = phoneGroup.getByRole("region", {
    name: /^Approve contract notes update/,
  });
  const phoneJurisdictionCard = phoneGroup.getByRole("region", {
    name: /^Approve confirmed jurisdiction/,
  });
  for (const value of [title, acceptanceReasons, openQuestions]) {
    await expect(
      phoneNotesCard.getByText(value, { exact: true }),
    ).toBeVisible();
  }
  for (const value of [title, jurisdiction]) {
    await expect(
      phoneJurisdictionCard.getByText(value, { exact: true }),
    ).toBeVisible();
  }
  await expect(control(phone.page, "Pause")).toHaveCount(0);

  // Approve change 1 by keyboard; focus moves to change 2's heading and nothing is saved yet.
  const approveFirst = phoneNotesCard.getByRole("button", {
    name: "Approve change 1 of 2",
  });
  await approveFirst.focus();
  await approveFirst.press("Enter");

  await expect(phoneNotesCard).toContainText("Answer recorded");
  await expect(phoneGroup).toContainText("1 of 2 answered");
  await expect(phoneNotesCard.getByRole("button")).toHaveCount(0);

  const nextHeading = phoneJurisdictionCard.getByRole("heading", {
    name: /^Approve confirmed jurisdiction\s*, change 2 of 2$/,
  });
  await expect(nextHeading).toBeFocused();

  expect(
    (await readContractNotes(phone.page, contractId)).updatedAt,
  ).toBeNull();
  expect(
    (await readContractDetail(phone.page, contractId)).confirmedJurisdiction,
  ).toBeNull();

  await fitsWidth(phone.page);
  await expectNoA11yViolations(phone.page, { theme: "light" });

  // Desktop opens the thread, reloads it, sees change 1 recorded with no buttons, and denies 2.
  const desktop = await tasks.device({
    width: 1280,
    theme: "dark",
    from: phone.context,
  });
  await open(desktop, `/dashboard?thread=${started.threadId}`);
  const desktopGroup = card(desktop.page).getByRole("group", {
    name: "2 changes need your approval",
  });
  await expect(desktopGroup).toBeVisible();

  await open(desktop, `/dashboard?thread=${started.threadId}`);
  await expect(desktopGroup).toBeVisible();
  const desktopNotesCard = desktopGroup.getByRole("region", {
    name: /^Approve contract notes update/,
  });
  const desktopJurisdictionCard = desktopGroup.getByRole("region", {
    name: /^Approve confirmed jurisdiction/,
  });
  await expect(desktopNotesCard).toContainText("Answer recorded");
  await expect(desktopNotesCard.getByRole("button")).toHaveCount(0);
  await expect(desktopGroup).toContainText("1 of 2 answered");
  await expectNoA11yViolations(desktop.page, { theme: "dark" });

  const denySecond = desktopJurisdictionCard.getByRole("button", {
    name: "Deny change 2 of 2",
  });
  await denySecond.focus();
  await denySecond.press("Enter");

  // Once the last pending approval is answered, the group leaves and focus lands on progress.
  await expect(desktopGroup).toHaveCount(0);
  await expect
    .poll(() =>
      desktop.page.evaluate(
        () => document.activeElement?.getAttribute("role") ?? "",
      ),
    )
    .toBe("status");

  // The run settles partial: notes saved, jurisdiction untouched.
  const finalSnap = await waitForStatus(desktop.page, started.runId, "partial");
  expect(finalSnap.status).toBe("partial");
  await expect(card(desktop.page)).toHaveCount(0, { timeout: 60_000 });

  const events = await runEvents(desktop.page, started.runId);
  expect(
    events.some((event) =>
      event.message.includes("Decisions saved. Continuing your task."),
    ),
  ).toBe(true);

  const main = desktop.page.getByRole("main");
  await expect(main).toContainText("Saved the contract notes.");
  await expect(main).toContainText(
    "Confirmed jurisdiction — you declined this change. It was not made.",
  );
  await expectNoA11yViolations(desktop.page, { theme: "dark" });

  const savedNotes = await readContractNotes(desktop.page, contractId);
  expect(savedNotes.acceptanceReasons).toBe(acceptanceReasons);
  expect(savedNotes.openQuestions).toBe(openQuestions);
  expect(savedNotes.updatedAt).not.toBeNull();

  const savedContract = await readContractDetail(desktop.page, contractId);
  expect(savedContract.confirmedJurisdiction).toBeNull();
  expect(savedContract.jurisdictionConfirmedAt).toBeNull();

  // Tool offering progression: reads first, writes on the second decision, neither afterwards.
  const decisions = (await taskRequests(token)).filter(
    (entry) => entry.kind === "task",
  );
  expect(decisions.length).toBeGreaterThanOrEqual(3);
  expect(decisions[0]!.tools).toEqual(
    expect.arrayContaining(["get_notes", "get_analysis"]),
  );
  expect(decisions[0]!.tools).not.toContain("save_notes");
  expect(decisions[1]!.tools).toEqual(
    expect.arrayContaining(["save_notes", "set_jurisdiction"]),
  );
  for (const later of decisions.slice(2)) {
    expect(later.tools).not.toContain("save_notes");
    expect(later.tools).not.toContain("set_jurisdiction");
  }

  await expectHoldsBounded(token, { page: desktop.page, runId: started.runId });
  expectNoCspViolations(phone.violations, "T4 phone (light)");
  expectNoCspViolations(desktop.violations, "T4 desktop (dark)");
  expectNoIssues(phone, "T4 phone");
  expectNoIssues(desktop, "T4 desktop");
  await expectSlotsFree(desktop.page);
});
