import { openNewChat, test } from "./task-fixture";
import { readFile } from "node:fs/promises";
import { expect, type Locator, type Page } from "@playwright/test";
import { json, unzip } from "../../lib/test-unzip";
import { expectNoA11yViolations } from "../axe";
import { expectNoCspViolations } from "../csp";
import { fileFamilyOf } from "./database";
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
  releaseTask,
  snapshot,
  taskRequests,
  waitForHeld,
  waitForStatus,
} from "./tasks";

// T1 and T2: saved-task file creation, live card requirement/clock display, reload and second-device
// recovery, follow-up file editing through the saved-file picker, and account export of both
// versions. Runs against the 3103 task server with the stub model's task mode.

const EXPORT_ROOT = "signloop-export";

type ExportedChat = {
  id: string;
  tasks: Array<{
    id: string;
    files: Array<{
      id: string;
      fileId: string;
      filename: string;
      revision: number;
      published: boolean;
      path: string | null;
    }>;
  }>;
};

type StoredThread = {
  id: string;
  messages: Array<{ role: string; content: string }>;
};

async function downloadText(
  page: Page,
  link: Locator,
): Promise<{ filename: string; content: string }> {
  const pending = page.waitForEvent("download");
  await link.click();
  const download = await pending;
  expect(await download.failure()).toBeNull();
  const filePath = await download.path();
  expect(filePath).toBeTruthy();
  return {
    filename: download.suggestedFilename(),
    content: (await readFile(filePath!)).toString("utf8"),
  };
}

async function readThread(page: Page, threadId: string): Promise<StoredThread> {
  const response = await page.request.get(`/api/chat/threads/${threadId}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { data: StoredThread }).data;
}

test("a 30-minute task delivers a verified TXT file; its card shows the requirements and the clock; a reload and a second device recover it", async ({
  tasks,
}, testInfo) => {
  const stamp = Date.now();
  const token = `E2E-FILE-${stamp}`;
  const content =
    "Section one\nOpen.\nSection two\nDraft.\nSection three\nThirty days.\n";
  const answer = "Your e2e-notes.txt file is ready.";

  await tasks.register({
    token,
    script: { kind: "file", name: "e2e-notes", content, answer },
    hold: true,
  });

  const phone = await tasks.device({ width: 375, theme: "light" });
  await openNewChat(phone);
  const beforeQuota = (await accountUsage(phone.page)).account;

  const prompt = `Write a TXT file named e2e-notes with three sections. Section three says thirty days. Offline only. Reference ${token}.`;
  const started = await tasks.start(phone.page, { text: prompt, mode: "30" });

  await waitForHeld(token);

  // While the first decision is held, inspect the live card, requirements, interpretation and clock.
  const heldSnap = await snapshot(phone.page, started.runId);
  const requirementCount = heldSnap.requirements.length;
  expect(requirementCount).toBeGreaterThan(0);
  expect(
    heldSnap.requirements.some((item) =>
      item.interpretation?.includes("1 TXT file"),
    ),
  ).toBe(true);

  const taskCard = card(phone.page);
  await expect(taskCard).toBeVisible();
  await expect(taskCard).toContainText("Working");
  await expect(taskCard.getByText(/\d+:\d{2} of 30 min/)).toBeVisible();
  await expect(
    taskCard.getByText(`0 of ${requirementCount} checked`, { exact: true }),
  ).toBeVisible();

  const detailsToggle = control(phone.page, /Task details/);
  await detailsToggle.focus();
  await detailsToggle.press("Enter");
  await expect(detailsToggle).toHaveAttribute("aria-expanded", "true");

  const requirementItems = taskCard
    .getByRole("heading", { name: "Requirements", exact: true })
    .locator("xpath=following-sibling::ul[1]/li");
  await expect(requirementItems).toHaveCount(requirementCount);
  for (const [index, req] of heldSnap.requirements.entries()) {
    await expect(requirementItems.nth(index)).toContainText(
      `Pending · ${req.criterion}`,
    );
    if (req.interpretation?.length) {
      await expect(requirementItems.nth(index)).toContainText(
        `SignLoop checks: ${req.interpretation.join(" · ")}`,
      );
    }
  }
  await expect(
    taskCard.getByText("SignLoop checks: 1 TXT file", { exact: true }),
  ).toBeVisible();

  await fitsWidth(phone.page);
  await expectNoA11yViolations(phone.page, { theme: "light" });

  // Release the held decision and wait for verified delivery.
  expect(await releaseTask(token)).toBeGreaterThanOrEqual(1);
  await waitForStatus(phone.page, started.runId, "completed");
  await expect(taskCard).toHaveCount(0, { timeout: 60_000 });

  await expect(phone.page.getByRole("main")).toContainText(answer);
  const phoneDownloadLink = phone.page.locator('a[download="e2e-notes.txt"]');
  await expect(phoneDownloadLink).toHaveCount(1);
  expect(await downloadText(phone.page, phoneDownloadLink)).toEqual({
    filename: "e2e-notes.txt",
    content,
  });

  // Reloading the thread recovers the saved reply and file download.
  await open(phone, `/dashboard?thread=${started.threadId}`);
  await expect(phone.page.getByRole("main")).toContainText(answer);
  await expect(phoneDownloadLink).toHaveCount(1);
  expect(await downloadText(phone.page, phoneDownloadLink)).toEqual({
    filename: "e2e-notes.txt",
    content,
  });

  // A second device (desktop, dark) sees the same reply and downloads identical bytes.
  const desktop = await tasks.device({
    width: 1280,
    theme: "dark",
    from: phone.context,
  });
  await open(desktop, `/dashboard?thread=${started.threadId}`);
  await expect(desktop.page.getByRole("main")).toContainText(answer);
  const desktopDownloadLink = desktop.page.locator(
    'a[download="e2e-notes.txt"]',
  );
  await expect(desktopDownloadLink).toHaveCount(1);
  expect(await downloadText(desktop.page, desktopDownloadLink)).toEqual({
    filename: "e2e-notes.txt",
    content,
  });
  await expectNoA11yViolations(desktop.page, { theme: "dark" });

  // Server state, quota charge and stub model sequence.
  expect((await snapshot(desktop.page, started.runId)).status).toBe(
    "completed",
  );
  const stored = await readThread(desktop.page, started.threadId);
  expect(stored.messages.map((message) => message.role)).toEqual([
    "user",
    "assistant",
  ]);

  const delta = chargedBetween(
    beforeQuota,
    (await accountUsage(desktop.page)).account,
  );
  if (delta === null) {
    testInfo.annotations.push({
      type: "note",
      description: "Skipped quota delta across hour reset",
    });
  } else {
    expect(delta).toBe(1);
  }

  const records = await taskRequests(token);
  expect(
    records
      .filter((entry) => entry.kind === "task")
      .map((entry) => entry.answered),
  ).toEqual([["create_file"], ["text"]]);
  expect(records.filter((entry) => entry.kind === "task-review")).toHaveLength(
    1,
  );

  await expectHoldsBounded(token, { page: desktop.page, runId: started.runId });
  expectNoCspViolations(phone.violations, "T1 phone (light)");
  expectNoCspViolations(desktop.violations, "T1 desktop (dark)");
  expectNoIssues(phone, "T1 phone");
  expectNoIssues(desktop, "T1 desktop");
  await expectSlotsFree(desktop.page);
});

test("a follow-up task edits section three of the saved file and keeps both versions downloadable and exported", async ({
  tasks,
}) => {
  const stamp = Date.now();
  const fileToken = `E2E-FILE2-${stamp}`;
  const editToken = `E2E-EDIT-${stamp}`;
  const original =
    "Section one\nOpen.\nSection two\nDraft.\nSection three\nThirty days.\n";
  const edited = original.replace("Thirty days.", "Sixty days.");

  await tasks.register({
    token: fileToken,
    script: {
      kind: "file",
      name: "e2e-notes",
      content: original,
      answer: "Created e2e-notes.txt.",
    },
  });

  const phone = await tasks.device({ width: 320, theme: "dark" });
  await openNewChat(phone);

  const first = await tasks.start(phone.page, {
    text: `Write a TXT file named e2e-notes with three sections. Section three says thirty days. Offline only. Reference ${fileToken}.`,
    mode: "30",
  });

  await waitForStatus(phone.page, first.runId, "completed");
  await expect(card(phone.page)).toHaveCount(0, { timeout: 60_000 });

  // Select the saved file v1 in the same thread, remove it by keyboard, then select it again.
  const picker = phone.page.getByRole("combobox", { name: "Use saved file" });
  const v1Option = picker.locator("option", { hasText: "e2e-notes.txt · v1" });
  await expect(v1Option).toBeAttached({ timeout: 15_000 });
  const versionId = await v1Option.getAttribute("value");
  expect(versionId).toBeTruthy();

  await phone.page
    .getByRole("combobox", { name: "Reply mode" })
    .selectOption("30");
  await picker.selectOption({ label: "e2e-notes.txt · v1" });
  const removeButton = phone.page.getByRole("button", {
    name: "Remove e2e-notes.txt · v1",
  });
  await expect(removeButton).toBeVisible();
  await removeButton.focus();
  await removeButton.press("Enter");
  await expect(removeButton).toBeHidden();
  await picker.selectOption(versionId!);
  await expect(removeButton).toBeVisible();
  expect(
    await phone.page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await expectNoA11yViolations(phone.page, { theme: "dark" });

  // Register the edit script; the first turn's token in earlier discussion must not shadow it.
  const fileId = await fileFamilyOf(versionId!);
  await tasks.register({
    token: editToken,
    script: {
      kind: "edit",
      fileId,
      versionId: versionId!,
      offset: original.indexOf("Section three"),
      find: "Thirty days.",
      replace: "Sixty days.",
      answer: "Section three now says sixty days.",
    },
  });

  const second = await tasks.start(phone.page, {
    text: `Change section three to sixty days. Offline only. Reference ${editToken}.`,
    mode: "30",
  });
  expect(second.threadId).toBe(first.threadId);

  await waitForStatus(phone.page, second.runId, "completed");
  await expect(card(phone.page)).toHaveCount(0, { timeout: 60_000 });

  // Both versions remain downloadable in the thread with their exact bytes.
  // The owner's follow-up also links its input attachment. Check the two
  // assistant downloads independently of that extra link to v1.
  const phoneLinks = phone.page.getByRole("link", {
    name: /Download e2e-notes\.txt$/,
  });
  await expect(phoneLinks).toHaveCount(2);
  const firstDownload = await downloadText(phone.page, phoneLinks.nth(0));
  const secondDownload = await downloadText(phone.page, phoneLinks.nth(1));
  expect(firstDownload).toEqual({
    filename: "e2e-notes.txt",
    content: original,
  });
  expect(secondDownload).toEqual({
    filename: "e2e-notes.txt",
    content: edited,
  });

  // A second device sees v2 in the saved-file picker.
  const desktop = await tasks.device({
    width: 1280,
    theme: "light",
    from: phone.context,
  });
  await open(desktop, `/dashboard?thread=${first.threadId}`);
  await expect(
    desktop.page
      .getByRole("combobox", { name: "Use saved file" })
      .locator("option", { hasText: "e2e-notes.txt · v2" }),
  ).toBeAttached();
  await expectNoA11yViolations(desktop.page, { theme: "light" });

  // Settings' "Download my data" exports both versions under files/chats/<thread>/tasks/<run>/.
  await open(desktop, "/settings");
  await expect(
    desktop.page.getByRole("heading", { level: 1, name: "Settings" }),
  ).toBeVisible();
  await expect(
    desktop.page.getByRole("combobox", { name: "Theme" }),
  ).toBeEnabled();
  await expect(desktop.page.getByText("Loading settings...")).toHaveCount(0);
  const exportButton = desktop.page.getByRole("button", {
    name: "Download my data",
  });
  await expect(exportButton).toBeEnabled();

  const downloading = desktop.page.waitForEvent("download");
  await exportButton.click();
  const archiveDownload = await downloading;
  await expect(
    desktop.page.getByText("Your data export has downloaded."),
  ).toBeVisible();
  expect(await archiveDownload.failure()).toBeNull();
  const archivePath = await archiveDownload.path();
  expect(archivePath).toBeTruthy();

  const entries = await unzip(await readFile(archivePath!));
  const chats = json(entries, `${EXPORT_ROOT}/chats.json`) as ExportedChat[];
  const exportedThread = chats.find((chat) => chat.id === first.threadId);
  expect(exportedThread, "the thread is in chats.json").toBeDefined();

  const exportedFirst = exportedThread!.tasks.find(
    (task) => task.id === first.runId,
  );
  const exportedSecond = exportedThread!.tasks.find(
    (task) => task.id === second.runId,
  );
  expect(exportedFirst, "first task is exported").toBeDefined();
  expect(exportedSecond, "second task is exported").toBeDefined();

  const v1Export = exportedFirst!.files.find(
    (file) => file.filename === "e2e-notes.txt" && file.revision === 1,
  );
  const v2Export = exportedSecond!.files.find(
    (file) => file.filename === "e2e-notes.txt" && file.revision === 2,
  );
  expect(v1Export?.path).toMatch(
    new RegExp(`^files/chats/${first.threadId}/tasks/${first.runId}/`),
  );
  expect(v2Export?.path).toMatch(
    new RegExp(`^files/chats/${first.threadId}/tasks/${second.runId}/`),
  );
  expect(
    entries.get(`${EXPORT_ROOT}/${v1Export!.path}`)?.toString("utf8"),
  ).toBe(original);
  expect(
    entries.get(`${EXPORT_ROOT}/${v2Export!.path}`)?.toString("utf8"),
  ).toBe(edited);

  const editRecords = await taskRequests(editToken);
  expect(
    editRecords
      .filter((entry) => entry.kind === "task")
      .map((entry) => entry.answered),
  ).toEqual([["read_file_range"], ["edit_file"], ["text"]]);
  expect(
    editRecords.filter((entry) => entry.kind === "task-review"),
  ).toHaveLength(1);

  await expectHoldsBounded(fileToken, {
    page: desktop.page,
    runId: first.runId,
  });
  await expectHoldsBounded(editToken, {
    page: desktop.page,
    runId: second.runId,
  });
  expectNoCspViolations(phone.violations, "T2 phone (dark)");
  expectNoCspViolations(desktop.violations, "T2 desktop (light)");
  expectNoIssues(phone, "T2 phone");
  expectNoIssues(desktop, "T2 desktop");
  await expectSlotsFree(desktop.page);
});
