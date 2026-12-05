import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectNoA11yViolations, startInTheme, waitForAnimations, type Theme } from "../axe";
import { expectNoCspViolations, recordCspViolations } from "../csp";
import {
  STUB_ANALYSIS_FLAGS,
  STUB_CONTRACT_FIXTURE,
  STUB_PAYEE,
  STUB_PAYER,
  STUB_PAYMENT_QUOTE,
  STUB_REVISED_CONTRACT_FIXTURE,
  STUB_REVISED_PAYMENT_QUOTE,
  STUB_UNCLEAR_EXIT_RIGHT,
  STUB_UNCLEAR_EXIT_RIGHT_QUOTE,
} from "../stub-model-server";
import { uploadThroughDashboard } from "./dashboard";
import { downloadBrief } from "./contract-header";
import { SIGNED_IN_ORIGIN } from "./env";

// Its own project, after the workspace project, because it adds two analysed contracts. The stub
// model (e2e/stub-model-server.ts) answers the fixture with stubAnalysis() and the revised fixture,
// which carries STUB_REVISED_MARKER, with stubRevisedAnalysis(): the monthly fee rises and the
// late-payment interest clause, which the first analysis flagged, is gone.

test.beforeEach(async ({ context }) => {
  // The stub is reached by the server, never by the page.
  await context.route(
    (url) => url.origin !== SIGNED_IN_ORIGIN,
    (route) => route.abort("blockedbyclient"),
  );
});

const EARLIER_TEXT = readFileSync(STUB_CONTRACT_FIXTURE, "utf8").trim();
const LATER_TEXT = readFileSync(STUB_REVISED_CONTRACT_FIXTURE, "utf8").trim();
const NOT_A_REDLINE =
  "Comparison of the two stored analyses, not a line-by-line redline of the text.";
const LATE_INTEREST = STUB_ANALYSIS_FLAGS[1].type;
const ATTRIBUTION_MOVES_NOTE =
  "Who owes, pays or holds each item is each analysis's reading of its quoted clause; check both quotations.";

/** Downloads the page's decision brief and returns its "Changes from the earlier draft" section. */
async function downloadedChanges(page: Page): Promise<string> {
  const downloading = page.waitForEvent("download");
  await downloadBrief(page);
  const download = await downloading;
  expect(await download.failure()).toBeNull();
  const markdown = await readFile((await download.path())!, "utf8");
  const sections: string[] = markdown.match(/^## .+$/gm) ?? [];
  // The page always passes the person's decisions, so the section follows Your decisions.
  expect(sections.indexOf("## Your decisions")).toBe(
    sections.indexOf("## Before you sign: what to clarify") + 1,
  );
  expect(sections.indexOf("## Changes from the earlier draft")).toBe(
    sections.indexOf("## Your decisions") + 1,
  );
  expect(sections.indexOf("## Payments and fees")).toBe(
    sections.indexOf("## Changes from the earlier draft") + 1,
  );
  return markdown.slice(
    markdown.indexOf("\n## Changes from the earlier draft\n"),
    markdown.indexOf("\n## Payments and fees\n"),
  );
}

/**
 * Scans the open picker with the pointer on its linked draft, so the hovered row's tint is always
 * measured instead of depending on where the pointer happens to rest when the dialog opens.
 */
async function expectNoA11yViolationsWithLinkedHovered(page: Page, linked: Locator, theme: Theme) {
  await linked.hover();
  await waitForAnimations(page);
  await expectNoA11yViolations(page, { theme });
}

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

async function analyse(page: Page, id: string, title: string) {
  await page.goto(`/contracts/${id}`);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const analysed = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/contracts/${id}/analyze`,
  );
  await page.getByRole("button", { name: "Start Analysis" }).click();
  expect((await analysed).status()).toBe(200);
  await expect(
    page.getByRole("region", { name: "Before you sign: what to clarify" }),
  ).toBeVisible({ timeout: 30_000 });
}

test("a revised draft compares with the earlier one picked on its page, and the choice survives a reload", async ({
  page,
}) => {
  const pageErrors = collectPageErrors(page);
  const violations = await recordCspViolations(page);
  await startInTheme(page, "dark");
  const stamp = Date.now();
  const earlierTitle = `E2E earlier draft ${stamp}`;
  const laterTitle = `E2E revised draft ${stamp}`;
  const earlierId = await uploadThroughDashboard(
    page,
    earlierTitle,
    `${EARLIER_TEXT}\n\nAgreement reference: E2E-COMPARE-${stamp}.\n`,
  );
  const laterId = await uploadThroughDashboard(
    page,
    laterTitle,
    `${LATER_TEXT}\n\nAgreement reference: E2E-COMPARE-${stamp}.\n`,
  );
  await analyse(page, earlierId, earlierTitle);
  await analyse(page, laterId, laterTitle);

  // Pick the earlier draft. A search both titles match lists only the other contract.
  await page.getByRole("button", { name: "Compare with an earlier draft" }).click();
  const picker = page.getByRole("dialog", { name: "Compare with an earlier draft" });
  await picker.getByLabel("Search analysed contracts").fill(String(stamp));
  const options = picker.getByRole("list", { name: "Analysed contracts" });
  await expect(options.getByRole("button", { name: new RegExp(earlierTitle) })).toBeVisible();
  await expect(options.getByText(laterTitle)).toHaveCount(0);
  await expectNoA11yViolations(page, { theme: "dark" });
  const compared = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/contracts/${laterId}/compare`,
  );
  await options.getByRole("button", { name: new RegExp(earlierTitle) }).click();
  expect((await compared).status()).toBe(200);
  await expect(picker).toBeHidden();
  await expect(page).toHaveURL(`/contracts/${laterId}?compare=${earlierId}`);

  const section = page.getByRole("region", { name: `Changes since ${earlierTitle}` });
  const expectComparison = async () => {
    await expect(section).toBeVisible();
    await expect(section.getByText(NOT_A_REDLINE)).toBeVisible();
    const removed = section.getByRole("region", { name: /^Quotation removed from the text/ });
    await expect(removed).toContainText("(1)");
    await expect(removed).toContainText(LATE_INTEREST);
    const changedFacts = section.getByRole("region", { name: /^Changed value/ });
    await expect(changedFacts).toContainText("(1)");
    await expect(changedFacts).toContainText("Payment");
    await expect(changedFacts).toContainText("1,200 GBP · Monthly");
    await expect(changedFacts).toContainText("1,500 GBP · Monthly");
    // The revised analysis claims no payee for the payment, so its party moved.
    const moved = section.getByRole("region", { name: "Who owes, pays or holds this changed" });
    await expect(moved.getByRole("listitem")).toHaveCount(1);
    await expect(moved).toContainText(`Paid by ${STUB_PAYER} to ${STUB_PAYEE}`);
    await expect(moved).toContainText(STUB_PAYMENT_QUOTE);
    await expect(moved).toContainText(STUB_REVISED_PAYMENT_QUOTE);
    // Both analyses read their contracts' current text, and nothing was missed.
    await expect(section.getByText("Partial comparison")).toHaveCount(0);
    await expect(section.getByText(/analysis is out of date/)).toHaveCount(0);
  };
  await expectComparison();
  await expectNoA11yViolations(page, { theme: "dark" });

  // The route says the same: one removed-quotation finding and one changed fact, neither side stale.
  const response = await page.request.get(`/api/contracts/${laterId}/compare?earlier=${earlierId}`);
  expect(response.status()).toBe(200);
  const comparison = (await response.json()) as {
    partial: boolean;
    earlier: { stale: boolean };
    later: { stale: boolean };
    facts: { kind: string; status: string }[];
    findings: { textRemoved: { type: string }[] };
    attributionMoves: { kind: string; move: string }[];
  };
  expect(comparison).toMatchObject({
    partial: false,
    earlier: { stale: false },
    later: { stale: false },
  });
  expect(comparison.findings.textRemoved.map((finding) => finding.type)).toEqual([LATE_INTEREST]);
  expect(comparison.attributionMoves).toEqual([
    expect.objectContaining({ kind: "payment", move: "toOtherParty" }),
  ]);
  expect(comparison.facts.filter((fact) => fact.status !== "unchanged")).toEqual([
    expect.objectContaining({ kind: "payment", status: "changed" }),
  ]);

  // A reload keeps the earlier draft in the URL, and so the comparison.
  await page.reload();
  await expect(page).toHaveURL(`/contracts/${laterId}?compare=${earlierId}`);
  await expectComparison();

  // The light theme, with the comparison on screen.
  await startInTheme(page, "light");
  await page.reload();
  await expectComparison();
  await expectNoA11yViolations(page, { theme: "light" });

  // Stop comparing clears it from the page and the URL.
  await section.getByRole("button", { name: "Stop comparing" }).click();
  await expect(page).toHaveURL(`/contracts/${laterId}`);
  await expect(section).toHaveCount(0);

  expectNoCspViolations(violations, "a contract page comparing two drafts");
  expect(pageErrors).toEqual([]);
});

test("a revised draft uploaded from the earlier contract links both pages and is offered first to compare", async ({
  page,
}) => {
  const pageErrors = collectPageErrors(page);
  const violations = await recordCspViolations(page);
  // Every comparison request, so the brief is seen to ask only once there is something to compare.
  const compareRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.endsWith("/compare")) compareRequests.push(pathname);
  });
  await startInTheme(page, "dark");
  const stamp = Date.now();
  const earlierTitle = `E2E linked earlier draft ${stamp}`;
  const laterTitle = `${earlierTitle} (revised)`;
  const earlierId = await uploadThroughDashboard(
    page,
    earlierTitle,
    `${EARLIER_TEXT}\n\nAgreement reference: E2E-LINKED-${stamp}.\n`,
  );
  await analyse(page, earlierId, earlierTitle);
  await expect(page.getByText(/^Earlier draft:/)).toHaveCount(0);
  await expect(page.getByText(/^Revised by:/)).toHaveCount(0);

  // Upload the revision from the earlier contract's page; the name defaults to "‹title› (revised)".
  await page.getByRole("button", { name: "Upload revised draft" }).click();
  const dialog = page.getByRole("dialog", { name: `Upload revised draft of ${earlierTitle}` });
  await expect(dialog.getByLabel("Contract Name")).toHaveValue(laterTitle);
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "e2e-services-agreement-revised.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(`${LATER_TEXT}\n\nAgreement reference: E2E-LINKED-${stamp}.\n`),
  });
  await expect(dialog.getByLabel("Contract Name")).toHaveValue(laterTitle);
  await expectNoA11yViolations(page, { theme: "dark" });
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/contracts",
  );
  await dialog.getByRole("button", { name: "Upload Contract" }).click();
  const creation = await created;
  expect(creation.status()).toBe(201);
  expect(creation.request().postDataJSON()).toMatchObject({ revisionOf: earlierId });
  const { id: laterId } = (await creation.json()) as { id: string };

  // It lands on the new contract's page, which links back to the earlier draft.
  await expect(page).toHaveURL(`/contracts/${laterId}`);
  await expect(page.getByRole("heading", { level: 1, name: laterTitle })).toBeVisible();
  const earlierLine = page.getByText(/^Earlier draft:/);
  await expect(earlierLine).toContainText(earlierTitle);
  await expect(page.getByText(/^Revised by:/)).toHaveCount(0);
  const detail = await page.request.get(`/api/contracts/${laterId}`);
  expect(detail.status()).toBe(200);
  expect(await detail.json()).toMatchObject({
    revisionOf: { id: earlierId, title: earlierTitle },
    projectId: null,
  });
  // Scan once the upload's toast has gone: mid-fade, its text fails the contrast check.
  await expect(page.getByText("Contract uploaded successfully")).toBeHidden({ timeout: 15_000 });
  await expectNoA11yViolations(page, { theme: "dark" });

  // Following it back shows "Revised by" with no reload.
  await earlierLine.getByRole("link", { name: earlierTitle }).click();
  await expect(page).toHaveURL(`/contracts/${earlierId}`);
  const revisedLine = page.getByText(/^Revised by:/);
  await expect(revisedLine).toContainText(laterTitle);
  await expect(page.getByText(/^Earlier draft:/)).toHaveCount(0);
  await expectNoA11yViolations(page, { theme: "dark" });

  await startInTheme(page, "light");
  await page.reload();
  await expect(revisedLine).toContainText(laterTitle);
  await expectNoA11yViolations(page, { theme: "light" });

  // Neither page asked for a comparison: the earlier draft links to no draft before it, and the
  // revision has no analysis yet.
  expect(compareRequests).toEqual([]);

  // Analyse the revision, then compare: the linked earlier draft is listed first.
  await revisedLine.getByRole("link", { name: laterTitle }).click();
  await expect(page).toHaveURL(`/contracts/${laterId}`);
  const briefCompared = page.waitForResponse(
    (response) => new URL(response.url()).pathname === `/api/contracts/${laterId}/compare`,
  );
  await analyse(page, laterId, laterTitle);
  // With no comparison on screen, the brief compares with the linked earlier draft.
  expect((await briefCompared).status()).toBe(200);
  const linkedChanges = await downloadedChanges(page);
  expect(linkedChanges).toContain(`Changes since ${earlierTitle}, the earlier draft`);
  expect(linkedChanges).toContain(`**${NOT_A_REDLINE}**`);
  expect(linkedChanges).toContain("#### Quotation removed from the text (1)");
  expect(linkedChanges).toContain(LATE_INTEREST);
  expect(linkedChanges).toContain(
    `### Who owes, pays or holds this changed\n\n${ATTRIBUTION_MOVES_NOTE}\n\n- **Payment:** 1,500 GBP · Monthly\n  - Earlier draft: Paid by ${STUB_PAYER} to ${STUB_PAYEE}\n`,
  );
  expect(linkedChanges.indexOf(NOT_A_REDLINE)).toBeLessThan(linkedChanges.indexOf("### Findings"));
  await page.getByRole("button", { name: "Compare with an earlier draft" }).click();
  const picker = page.getByRole("dialog", { name: "Compare with an earlier draft" });
  const options = picker.getByRole("list", { name: "Analysed contracts" });
  const linked = options.getByRole("button").first();
  await expect(linked).toContainText("Earlier draft (linked)");
  await expect(linked).toContainText(earlierTitle);
  await expect(linked).toBeEnabled();
  await expect(options.getByText(earlierTitle)).toHaveCount(1);
  await expect(options.getByText(laterTitle, { exact: true })).toHaveCount(0);
  // Nothing is compared until the person picks.
  await expect(page).toHaveURL(`/contracts/${laterId}`);
  await expectNoA11yViolations(page, { theme: "light" });
  // The "Earlier draft (linked)" label keeps 4.5:1 on the hovered row's tint too.
  await expectNoA11yViolationsWithLinkedHovered(page, linked, "light");

  await linked.click();
  await expect(picker).toBeHidden();
  await expect(page).toHaveURL(`/contracts/${laterId}?compare=${earlierId}`);
  const section = page.getByRole("region", { name: `Changes since ${earlierTitle}` });
  await expect(section).toBeVisible();
  await expect(section.getByText(NOT_A_REDLINE)).toBeVisible();
  // On screen only: the hidden print brief's compared items also start with "Earlier draft:".
  await expect(page.getByText(/^Earlier draft:/).filter({ visible: true })).toContainText(
    earlierTitle,
  );
  await expectNoA11yViolations(page, { theme: "light" });
  // With it on screen, the brief carries the same comparison, from the section's request.
  await expect(section.getByText(LATE_INTEREST).first()).toBeVisible();
  expect(await downloadedChanges(page)).toBe(linkedChanges);
  expect(compareRequests.every((path) => path === `/api/contracts/${laterId}/compare`)).toBe(true);

  await startInTheme(page, "dark");
  await page.reload();
  await expect(section).toBeVisible();
  await expectNoA11yViolations(page, { theme: "dark" });

  // And in the dark theme, with the linked draft hovered.
  await page.getByRole("button", { name: "Compare with an earlier draft" }).click();
  await expect(linked).toContainText("Earlier draft (linked)");
  await expectNoA11yViolationsWithLinkedHovered(page, linked, "dark");
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();

  expectNoCspViolations(violations, "contract pages linking a revised draft");
  expect(pageErrors).toEqual([]);
});

test("a decision on the earlier draft is carried to the revised draft's matching item, one click per item", async ({
  page,
}) => {
  const pageErrors = collectPageErrors(page);
  const violations = await recordCspViolations(page);
  const modelRequests: string[] = [];
  // A request that could reach a model: a chat turn or an analysis. The contract page's own reads
  // (its "Chats about this contract" list is GET /api/chat/threads) never do.
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (
      request.method() !== "GET" &&
      (pathname.startsWith("/api/chat") || pathname.endsWith("/analyze"))
    ) {
      modelRequests.push(`${request.method()} ${pathname}`);
    }
  });
  await startInTheme(page, "dark");
  const stamp = Date.now();
  const earlierTitle = `E2E carry earlier draft ${stamp}`;
  const laterTitle = `E2E carry revised draft ${stamp}`;
  const reason = `Carried decision ${stamp}: the cap stays at one month of fees.`;
  // "Liability cap" survives word for word in stubRevisedAnalysis(), so the two pair as unchanged.
  const flag = STUB_ANALYSIS_FLAGS[2];
  const name = `finding: ${flag.type}`;
  const decisionsOf = async (id: string) => {
    const response = await page.request.get(`/api/contracts/${id}/decisions`);
    expect(response.status()).toBe(200);
    return (
      (await response.json()) as {
        decisions: {
          id: string;
          analysisId: string | null;
          state: string;
          reason: string;
          itemLabel: string;
          updatedAt: string;
        }[];
      }
    ).decisions;
  };
  const latestAnalysis = async (id: string) => {
    const response = await page.request.get(`/api/contracts/${id}`);
    expect(response.status()).toBe(200);
    return ((await response.json()) as { analyses: { id: string }[] }).analyses[0]!.id;
  };
  const checklistItem = () =>
    page
      .getByRole("region", { name: "Before you sign: what to clarify" })
      .getByRole("listitem")
      .filter({ has: page.getByRole("link", { name: flag.type, exact: true }) });

  const earlierId = await uploadThroughDashboard(
    page,
    earlierTitle,
    `${EARLIER_TEXT}\n\nAgreement reference: E2E-CARRY-${stamp}.\n`,
  );
  const laterId = await uploadThroughDashboard(
    page,
    laterTitle,
    `${LATER_TEXT}\n\nAgreement reference: E2E-CARRY-${stamp}.\n`,
  );
  await analyse(page, earlierId, earlierTitle);

  // Record a decision on the earlier draft's finding.
  const checklist = page.getByRole("region", { name: "Before you sign: what to clarify" });
  await checklist.getByRole("button", { name: `Record decision on ${name}`, exact: true }).click();
  const form = checklist.getByRole("form", { name: `Your decision on ${name}` });
  await form.getByRole("radio", { name: "Still open" }).check();
  await form.getByLabel(`Reason for your decision on ${name}`).fill(reason);
  const recorded = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname === `/api/contracts/${earlierId}/decisions`,
  );
  await form.getByRole("button", { name: `Save decision on ${name}` }).click();
  expect((await recorded).status()).toBe(200);
  const [earlierDecision] = await decisionsOf(earlierId);
  expect(earlierDecision).toMatchObject({ state: "open", reason });

  await analyse(page, laterId, laterTitle);
  const laterAnalysis = await latestAnalysis(laterId);
  await expect(checklistItem()).not.toContainText(reason);
  modelRequests.length = 0;

  // Compare: the earlier decision shows on the paired item, with one Carry button for it.
  await page.goto(`/contracts/${laterId}?compare=${earlierId}`);
  const section = page.getByRole("region", { name: `Changes since ${earlierTitle}` });
  await expect(section).toBeVisible();
  await expect(section.getByText(reason)).toBeVisible();
  await expect(section.getByText("Your decision on the earlier draft:")).toBeVisible();
  const carry = section.getByRole("button", { name: `Carry to this draft for ${name}` });
  await expect(carry).toBeVisible();
  await expect(section.getByRole("button", { name: /^Carry to this draft/ })).toHaveCount(1);
  await expectNoA11yViolations(page, { theme: "dark" });

  const carried = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname === `/api/contracts/${laterId}/decisions`,
  );
  await carry.click();
  const save = await carried;
  expect(save.status()).toBe(200);
  expect(save.request().postDataJSON()).toEqual({
    analysisId: laterAnalysis,
    itemKey: expect.stringMatching(/^v1:finding:/),
    state: "open",
    reason,
    itemLabel: `Finding: ${flag.type}`,
    expectedUpdatedAt: null,
    requireLatestAnalysis: true,
  });

  // Without a reload: the item reads as decided here, and the checklist shows it on its item.
  await expect(section.getByText("Decided on this draft:")).toBeVisible();
  await expect(carry).toHaveCount(0);
  await expect(checklistItem()).toContainText(reason);
  await expect(checklistItem()).toContainText("Still open");
  await expectNoA11yViolations(page, { theme: "dark" });

  // Exactly one decision is stored on the revised draft's latest analysis; the earlier one is untouched.
  expect(await decisionsOf(laterId)).toEqual([
    expect.objectContaining({
      analysisId: laterAnalysis,
      state: "open",
      reason,
      itemLabel: `Finding: ${flag.type}`,
    }),
  ]);
  expect(await decisionsOf(earlierId)).toEqual([earlierDecision]);

  // After a reload, in the light theme, the decision is still on the revised draft's item.
  await startInTheme(page, "light");
  await page.reload();
  await expect(section.getByText("Decided on this draft:")).toBeVisible();
  await expect(checklistItem()).toContainText(reason);
  await expectNoA11yViolations(page, { theme: "light" });

  // Neither the comparison nor the carry asked a model anything.
  expect(modelRequests).toEqual([]);
  expectNoCspViolations(violations, "a contract page carrying a decision to a revised draft");
  expect(pageErrors).toEqual([]);
});

test("a decision on an Unclear item is carried to the revised draft, whose clause moved", async ({
  page,
}) => {
  const pageErrors = collectPageErrors(page);
  const violations = await recordCspViolations(page);
  const modelRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (
      request.method() !== "GET" &&
      (pathname.startsWith("/api/chat") || pathname.endsWith("/analyze"))
    ) {
      modelRequests.push(`${request.method()} ${pathname}`);
    }
  });
  await startInTheme(page, "dark");
  const stamp = Date.now();
  const earlierTitle = `E2E unclear earlier draft ${stamp}`;
  const laterTitle = `E2E unclear revised draft ${stamp}`;
  const reason = `Carried Unclear decision ${stamp}: ask who may end it.`;
  // The stub's passive exit right names no party, so both analyses list it as Unclear. The revised
  // draft adds a sentence and drops a clause before it, so its quotation's offsets, and its key, move.
  expect(LATER_TEXT.indexOf(STUB_UNCLEAR_EXIT_RIGHT_QUOTE)).not.toBe(
    EARLIER_TEXT.indexOf(STUB_UNCLEAR_EXIT_RIGHT_QUOTE),
  );
  const name = `Exit right: ${STUB_UNCLEAR_EXIT_RIGHT}`;
  const decisionsOf = async (id: string) => {
    const response = await page.request.get(`/api/contracts/${id}/decisions`);
    expect(response.status()).toBe(200);
    return (
      (await response.json()) as {
        decisions: {
          id: string;
          itemKey: string;
          analysisId: string | null;
          state: string;
          reason: string;
          itemLabel: string;
        }[];
      }
    ).decisions;
  };
  const latestAnalysis = async (id: string) => {
    const response = await page.request.get(`/api/contracts/${id}`);
    expect(response.status()).toBe(200);
    return ((await response.json()) as { analyses: { id: string }[] }).analyses[0]!.id;
  };
  const checklist = page.getByRole("region", { name: "Before you sign: what to clarify" });
  const unclearItem = () =>
    checklist
      .locator("section")
      .filter({
        has: page.getByRole("heading", {
          level: 3,
          name: "Unclear who owes, pays or holds this",
          exact: true,
        }),
      })
      .getByRole("listitem");

  const earlierId = await uploadThroughDashboard(
    page,
    earlierTitle,
    `${EARLIER_TEXT}\n\nAgreement reference: E2E-UNCLEAR-${stamp}.\n`,
  );
  const laterId = await uploadThroughDashboard(
    page,
    laterTitle,
    `${LATER_TEXT}\n\nAgreement reference: E2E-UNCLEAR-${stamp}.\n`,
  );
  await analyse(page, earlierId, earlierTitle);

  // Record a decision on the earlier draft's Unclear exit right.
  await expect(unclearItem()).toHaveCount(1);
  await unclearItem().getByRole("button", { name: `Record decision on ${name}`, exact: true }).click();
  const form = checklist.getByRole("form", { name: `Your decision on ${name}` });
  await form.getByRole("radio", { name: "Still open" }).check();
  await form.getByLabel(`Reason for your decision on ${name}`).fill(reason);
  const recorded = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname === `/api/contracts/${earlierId}/decisions`,
  );
  await form.getByRole("button", { name: `Save decision on ${name}` }).click();
  expect((await recorded).status()).toBe(200);
  const [earlierDecision] = await decisionsOf(earlierId);
  expect(earlierDecision).toMatchObject({
    itemKey: expect.stringMatching(/^v1:unclear:exit-right:/),
    state: "open",
    reason,
  });

  await analyse(page, laterId, laterTitle);
  const laterAnalysis = await latestAnalysis(laterId);
  await expect(unclearItem()).toHaveCount(1);
  await expect(unclearItem()).not.toContainText(reason);
  modelRequests.length = 0;

  // Compare: the pair holding the earlier decision is listed open, with one Carry button for it.
  await page.goto(`/contracts/${laterId}?compare=${earlierId}`);
  const section = page.getByRole("region", { name: `Changes since ${earlierTitle}` });
  await expect(section).toBeVisible();
  await expect(
    section.getByRole("heading", { level: 3, name: "Unclear who owes, pays or holds this" }),
  ).toBeVisible();
  await expect(
    section.getByRole("button", { name: "1 item still Unclear on both drafts" }),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(section.getByText(reason)).toBeVisible();
  const carry = section.getByRole("button", { name: `Carry to this draft for ${name}` });
  await expect(carry).toBeVisible();
  await expect(section.getByRole("button", { name: /^Carry to this draft/ })).toHaveCount(1);
  await expectNoA11yViolations(page, { theme: "dark" });

  const carried = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname === `/api/contracts/${laterId}/decisions`,
  );
  await carry.click();
  const save = await carried;
  expect(save.status()).toBe(200);
  const body = save.request().postDataJSON() as { itemKey: string };
  expect(body).toEqual({
    analysisId: laterAnalysis,
    itemKey: expect.stringMatching(/^v1:unclear:exit-right:/),
    state: "open",
    reason,
    itemLabel: name,
    expectedUpdatedAt: null,
    requireLatestAnalysis: true,
  });
  // The moved clause has its own key on the revised draft: the earlier key would not have matched.
  expect(body.itemKey).not.toBe(earlierDecision!.itemKey);

  await expect(section.getByText("Decided on this draft:")).toBeVisible();
  await expect(carry).toHaveCount(0);
  await expect(unclearItem()).toContainText(reason);
  await expectNoA11yViolations(page, { theme: "dark" });

  expect(await decisionsOf(laterId)).toEqual([
    expect.objectContaining({
      itemKey: body.itemKey,
      analysisId: laterAnalysis,
      state: "open",
      reason,
      itemLabel: name,
    }),
  ]);
  expect(await decisionsOf(earlierId)).toEqual([earlierDecision]);

  // After a reload, on the revised draft's own page with no comparison, the decision is on its item.
  await startInTheme(page, "light");
  await page.goto(`/contracts/${laterId}`);
  await expect(unclearItem()).toContainText(reason);
  await expect(unclearItem()).toContainText("Still open");
  await expectNoA11yViolations(page, { theme: "light" });

  expect(modelRequests).toEqual([]);
  expectNoCspViolations(violations, "a contract page carrying an Unclear item's decision");
  expect(pageErrors).toEqual([]);
});
