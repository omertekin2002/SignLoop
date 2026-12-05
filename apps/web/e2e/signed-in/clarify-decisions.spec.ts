import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { expectNoA11yViolations, startInTheme, waitForAnimations } from "../axe";
import { expectNoCspViolations, recordCspViolations } from "../csp";
import {
  STUB_ANALYSIS_FLAGS,
  STUB_CONTRACT_FIXTURE,
  STUB_QUESTION,
  STUB_RISK_BADGE,
  STUB_UNCLEAR_EXIT_RIGHT,
} from "../stub-model-server";
import { openDashboard, openSidebar, uploadThroughDashboard } from "./dashboard";
import { SIGNED_IN_ORIGIN } from "./env";

// Its own project, after the workspace project, because it adds an analysed contract with a
// decision. The app's model is the local stub (e2e/stub-model-server.ts), which answers every
// analysis of the fixture with the same report, so a re-run on unchanged text lists the same items
// under the same keys and source revision.

test.beforeEach(async ({ context }) => {
  // The stub is reached by the server, never by the page.
  await context.route(
    (url) => url.origin !== SIGNED_IN_ORIGIN,
    (route) => route.abort("blockedbyclient"),
  );
});

const FIXTURE_TEXT = readFileSync(STUB_CONTRACT_FIXTURE, "utf8").trim();
const REASON = "Agreed with the provider: renewal needs our written yes.";

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

function analyzeResponse(page: Page, id: string) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/contracts/${id}/analyze`,
  );
}

function decisionsResponse(page: Page, id: string, method: "PUT" | "DELETE") {
  return page.waitForResponse(
    (response) =>
      response.request().method() === method &&
      new URL(response.url()).pathname.startsWith(`/api/contracts/${id}/decisions`),
  );
}

type StoredDecision = {
  id: string;
  analysisId: string | null;
  itemKey: string;
  state: string;
  reason: string;
  itemLabel: string;
};

async function storedDecisions(page: Page, id: string): Promise<StoredDecision[]> {
  const response = await page.request.get(`/api/contracts/${id}/decisions`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { decisions: StoredDecision[] }).decisions;
}

async function analysisIds(page: Page, id: string): Promise<string[]> {
  const response = await page.request.get(`/api/contracts/${id}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { analyses: { id: string }[] }).analyses.map((each) => each.id);
}

test("a decision on a Before you sign item survives a reload and a re-analysis, and can be removed", async ({
  page,
}) => {
  const pageErrors = collectPageErrors(page);
  const violations = await recordCspViolations(page);
  await startInTheme(page, "dark");
  const stamp = Date.now();
  const title = `E2E decisions agreement ${stamp}`;
  const id = await uploadThroughDashboard(
    page,
    title,
    `${FIXTURE_TEXT}\n\nAgreement reference: E2E-DECIDE-${stamp}.\n`,
  );

  await page.goto(`/contracts/${id}`);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const analysed = analyzeResponse(page, id);
  await page.getByRole("button", { name: "Start Analysis" }).click();
  expect((await analysed).status()).toBe(200);
  const checklist = page.getByRole("region", { name: "Before you sign: what to clarify" });
  await expect(checklist).toBeVisible({ timeout: 30_000 });
  const [firstAnalysis] = await analysisIds(page, id);

  const [flag] = STUB_ANALYSIS_FLAGS;
  const name = `finding: ${flag.type}`;
  const item = checklist
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: flag.type, exact: true }) });
  const askLinks = async () =>
    checklist.getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  const linksBefore = await askLinks();

  // Record: choose a state, give a reason, save.
  await checklist.getByRole("button", { name: `Record decision on ${name}`, exact: true }).click();
  const form = checklist.getByRole("form", { name: `Your decision on ${name}` });
  await form.getByRole("radio", { name: "Accepted" }).check();
  await form.getByLabel(`Reason for your decision on ${name}`).fill(REASON);
  await expectNoA11yViolations(page, { theme: "dark" });
  const saved = decisionsResponse(page, id, "PUT");
  await form.getByRole("button", { name: `Save decision on ${name}` }).click();
  expect((await saved).status()).toBe(200);
  await expect(item).toContainText(REASON);
  await expect(item).toContainText("Accepted");
  await expect(form).toHaveCount(0);
  // Saving changes neither the items nor their links.
  expect(await askLinks()).toEqual(linksBefore);
  expect(await storedDecisions(page, id)).toMatchObject([
    { analysisId: firstAnalysis, state: "accepted", reason: REASON, itemLabel: `Finding: ${flag.type}` },
  ]);

  // It is still there after a reload.
  await page.reload();
  await expect(item).toContainText(REASON);
  await expectNoA11yViolations(page, { theme: "dark" });

  // Re-run the analysis on the same text: the new analysis lists the same item, and the decision
  // stays on it rather than moving to the earlier group.
  const rerun = analyzeResponse(page, id);
  await page.getByRole("button", { name: "Re-run Analysis" }).click();
  expect((await rerun).status()).toBe(200);
  await expect.poll(async () => (await analysisIds(page, id)).length).toBe(2);
  await page.reload();
  await expect(item).toContainText(REASON);
  await expect(item).toContainText("Accepted");
  await expect(checklist.getByText(/Decisions from earlier analyses/)).toHaveCount(0);
  const [decision] = await storedDecisions(page, id);
  // Saved on the first analysis and shown on the second, by key and source revision alone.
  expect(decision!.analysisId).toBe(firstAnalysis);

  // The light theme, with the saved decision on screen.
  await startInTheme(page, "light");
  await page.reload();
  await expect(item).toContainText(REASON);
  await expectNoA11yViolations(page, { theme: "light" });

  // The downloaded and the printed brief carry it under Your decisions, right after Before you
  // sign, from the list the checklist already loaded: building them sends no request.
  const requested: string[] = [];
  const recordRequest = (request: { url(): string }) => requested.push(request.url());
  page.on("request", recordRequest);
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download brief" }).click();
  const download = await downloading;
  expect(await download.failure()).toBeNull();
  const markdown = await readFile((await download.path())!, "utf8");
  const sections: string[] = markdown.match(/^## .+$/gm) ?? [];
  expect(sections.indexOf("## Your decisions")).toBe(
    sections.indexOf("## Before you sign: what to clarify") + 1,
  );
  const yours = markdown.slice(
    markdown.indexOf("\n## Your decisions\n"),
    markdown.indexOf("\n## Payments and fees\n"),
  );
  expect(yours).toContain(`- **Finding 1:** ${flag.type}\n  - Your decision: Accepted\n`);
  expect(yours).toContain(`  - Your reason:\n    > ${REASON}\n`);
  expect(yours).not.toContain("From earlier analyses");
  const printed = page.locator("body > [data-print-brief]");
  await expect(
    printed.getByRole("heading", { level: 2, name: "Your decisions", includeHidden: true }),
  ).toHaveCount(1);
  await expect(printed).toContainText(REASON);
  page.off("request", recordRequest);
  expect(requested.filter((url) => new URL(url).pathname.startsWith("/api/"))).toEqual([]);

  // Delete analyses from the Analysis History card through the app's own dialogs. A third
  // analysis lets one row go on its own, then the rest at once. The decision outlives both.
  const third = analyzeResponse(page, id);
  await page.getByRole("button", { name: "Re-run Analysis" }).click();
  expect((await third).status()).toBe(200);
  await expect.poll(async () => (await analysisIds(page, id)).length).toBe(3);
  const [latestAnalysis, secondAnalysis] = await analysisIds(page, id);
  await page.reload();
  const olderRows = page.getByRole("list", { name: "Older analyses" }).getByRole("listitem");
  await expect(olderRows).toHaveCount(2);
  // Newest first, so the first analysis, which the decision was saved on, is the last row.
  const firstRow = olderRows.last();
  await expect(firstRow).toContainText(STUB_RISK_BADGE);
  const firstRowDate = (
    await firstRow.getByText(/^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/).textContent()
  )!;
  const deleteOne = page.getByRole("alertdialog", { name: "Delete this analysis?" });
  const deleteOneText = `This permanently deletes the ${STUB_RISK_BADGE} analysis from ${firstRowDate}. The contract, its text, your notes and your decisions stay. This cannot be undone.`;

  // Cancel deletes nothing (light theme).
  const deleteRequests: string[] = [];
  const recordDelete = (request: { method(): string; url(): string }) => {
    if (request.method() === "DELETE" && new URL(request.url()).pathname.includes("/analysis")) {
      deleteRequests.push(request.url());
    }
  };
  page.on("request", recordDelete);
  await firstRow.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(deleteOne).toBeVisible();
  await expect(deleteOne).toHaveAccessibleDescription(deleteOneText);
  await waitForAnimations(page);
  await expectNoA11yViolations(page, { theme: "light" });
  await deleteOne.getByRole("button", { name: "Cancel" }).click();
  await expect(deleteOne).toHaveCount(0);
  await expect(olderRows).toHaveCount(2);
  expect(deleteRequests).toEqual([]);
  expect(await analysisIds(page, id)).toHaveLength(3);

  // Confirm deletes only that analysis (dark theme).
  await startInTheme(page, "dark");
  await page.reload();
  await expect(olderRows).toHaveCount(2);
  await firstRow.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(deleteOne).toHaveAccessibleDescription(deleteOneText);
  await waitForAnimations(page);
  await expectNoA11yViolations(page, { theme: "dark" });
  const deletedOne = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" &&
      new URL(response.url()).pathname === `/api/contracts/${id}/analysis/${firstAnalysis}`,
  );
  await deleteOne.getByRole("button", { name: "Delete", exact: true }).click();
  expect((await deletedOne).status()).toBe(200);
  await expect(deleteOne).toHaveCount(0);
  await expect(olderRows).toHaveCount(1);
  await page.reload();
  await expect(olderRows).toHaveCount(1);
  expect(await analysisIds(page, id)).toEqual([latestAnalysis, secondAnalysis]);
  // The decision stays, no longer tied to the deleted analysis, and still shows on its item.
  expect(await storedDecisions(page, id)).toMatchObject([
    { analysisId: null, state: "accepted", reason: REASON },
  ]);
  await expect(item).toContainText(REASON);

  // Delete older analyses: Cancel deletes nothing (dark theme).
  const deleteOlder = page.getByRole("alertdialog", { name: "Delete older analyses?" });
  const deleteOlderText =
    "This permanently deletes every analysis of this contract except the latest, including any not loaded in the history yet. The latest analysis stays. The contract, its text, your notes and your decisions stay. This cannot be undone.";
  deleteRequests.length = 0;
  await page.getByRole("button", { name: "Delete older analyses" }).click();
  await expect(deleteOlder).toHaveAccessibleDescription(deleteOlderText);
  await waitForAnimations(page);
  await expectNoA11yViolations(page, { theme: "dark" });
  await deleteOlder.getByRole("button", { name: "Cancel" }).click();
  await expect(deleteOlder).toHaveCount(0);
  expect(deleteRequests).toEqual([]);
  expect(await analysisIds(page, id)).toHaveLength(2);

  // Confirm keeps only the latest analysis (light theme).
  await startInTheme(page, "light");
  await page.reload();
  await page.getByRole("button", { name: "Delete older analyses" }).click();
  await expect(deleteOlder).toHaveAccessibleDescription(deleteOlderText);
  await waitForAnimations(page);
  await expectNoA11yViolations(page, { theme: "light" });
  const deletedOlder = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" &&
      new URL(response.url()).pathname === `/api/contracts/${id}/analysis`,
  );
  await deleteOlder.getByRole("button", { name: "Delete", exact: true }).click();
  expect((await deletedOlder).status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Analysis History" })).toHaveCount(0);
  page.off("request", recordDelete);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Analysis History" })).toHaveCount(0);
  expect(await analysisIds(page, id)).toEqual([latestAnalysis]);
  expect(await storedDecisions(page, id)).toMatchObject([
    { analysisId: null, state: "accepted", reason: REASON },
  ]);
  await expect(item).toContainText(REASON);

  // Remove it.
  const removed = decisionsResponse(page, id, "DELETE");
  await checklist.getByRole("button", { name: `Remove decision on ${name}`, exact: true }).click();
  expect((await removed).status()).toBe(200);
  await expect(
    checklist.getByRole("button", { name: `Record decision on ${name}`, exact: true }),
  ).toBeVisible();
  await expect(item).not.toContainText(REASON);
  expect(await storedDecisions(page, id)).toEqual([]);
  await page.reload();
  await expect(
    checklist.getByRole("button", { name: `Record decision on ${name}`, exact: true }),
  ).toBeVisible();

  expectNoCspViolations(violations, "a contract page with decisions");
  expect(pageErrors).toEqual([]);
});

test("the dashboard search finds a contract by a decision's reason or a note, labelled as the owner's words", async ({
  page,
}) => {
  const pageErrors = collectPageErrors(page);
  const violations = await recordCspViolations(page);
  await startInTheme(page, "dark");
  const stamp = Date.now();
  // Words no title, contract text or analysis holds, so only the owner's own words can match them.
  const decisionWord = `quokkadecided${stamp}`;
  const noteWord = `wombatnoted${stamp}`;
  const title = `E2E own words agreement ${stamp}`;
  const id = await uploadThroughDashboard(
    page,
    title,
    `${FIXTURE_TEXT}\n\nAgreement reference: E2E-OWN-WORDS-${stamp}.\n`,
  );

  await page.goto(`/contracts/${id}`);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const analysed = analyzeResponse(page, id);
  await page.getByRole("button", { name: "Start Analysis" }).click();
  expect((await analysed).status()).toBe(200);
  const checklist = page.getByRole("region", { name: "Before you sign: what to clarify" });
  await expect(checklist).toBeVisible({ timeout: 30_000 });
  const [flag] = STUB_ANALYSIS_FLAGS;
  const name = `finding: ${flag.type}`;
  await checklist.getByRole("button", { name: `Record decision on ${name}`, exact: true }).click();
  const form = checklist.getByRole("form", { name: `Your decision on ${name}` });
  await form.getByRole("radio", { name: "Still open" }).check();
  await form.getByLabel(`Reason for your decision on ${name}`).fill(`Waiting on the ${decisionWord} answer.`);
  const saved = decisionsResponse(page, id, "PUT");
  await form.getByRole("button", { name: `Save decision on ${name}` }).click();
  expect((await saved).status()).toBe(200);
  const notes = await page.request.put(`/api/contracts/${id}/notes`, {
    data: { acceptanceReasons: "", openQuestions: `Ask about the ${noteWord} clause.`, expectedUpdatedAt: null },
  });
  expect(notes.status()).toBe(200);

  // The API labels each match and returns only a short excerpt of the owner's words.
  const byDecision = await page.request.get(`/api/contracts?standalone=true&q=${decisionWord}`);
  expect(await byDecision.json()).toMatchObject({
    total: 1,
    data: [{ id, match: { in: "decision", state: "open", snippet: `Waiting on the ${decisionWord} answer.` } }],
  });
  const byNote = await page.request.get(`/api/contracts?standalone=true&q=${noteWord}`);
  expect(await byNote.json()).toMatchObject({
    total: 1,
    data: [{ id, match: { in: "notes", field: "open_questions", snippet: `Ask about the ${noteWord} clause.` } }],
  });

  const searchFor = async (term: string) => {
    await openDashboard(page);
    await openSidebar(page);
    await page.getByRole("button", { name: "Contracts", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Contracts" })).toBeVisible();
    await page.getByRole("searchbox", { name: "Search contracts" }).fill(term);
    await expect(page.getByRole("status").filter({ hasText: "1 contract matches" })).toBeVisible();
    return page
      .getByRole("main")
      .getByRole("link")
      .filter({ has: page.getByRole("heading", { name: title, exact: true }) });
  };

  const decisionCard = await searchFor(decisionWord);
  await expect(decisionCard.getByText("Matched in your decision · Still open")).toBeVisible();
  await expect(decisionCard.locator("mark")).toHaveText(decisionWord);
  await expect(decisionCard.getByText("Matched in contract text")).toHaveCount(0);
  await expectNoA11yViolations(page, { theme: "dark" });

  await startInTheme(page, "light");
  const noteCard = await searchFor(noteWord);
  await expect(noteCard.getByText("Matched in your notes · Open questions")).toBeVisible();
  await expect(noteCard.locator("mark")).toHaveText(noteWord);
  await expectNoA11yViolations(page, { theme: "light" });
  // The light theme with a decision match on screen too.
  await page.getByRole("searchbox", { name: "Search contracts" }).fill(decisionWord);
  await expect(decisionCard.getByText("Matched in your decision · Still open")).toBeVisible();
  await expectNoA11yViolations(page, { theme: "light" });

  expectNoCspViolations(violations, "the dashboard search of the owner's words");
  expect(pageErrors).toEqual([]);
});

test("the dashboard search finds a contract by what its analysis flagged, labelled as the analysis", async ({
  page,
}) => {
  const pageErrors = collectPageErrors(page);
  const violations = await recordCspViolations(page);
  await startInTheme(page, "dark");
  const stamp = Date.now();
  const title = `E2E analysis search agreement ${stamp}`;
  // Words only the stub's second finding and its question hold: never the fixture contract's text.
  const findingWords = "compounds quickly";
  const questionWords = "interest be reduced";
  expect(STUB_ANALYSIS_FLAGS[1].explanation).toContain(findingWords);
  expect(STUB_QUESTION).toContain(questionWords);
  expect(FIXTURE_TEXT.toLowerCase()).not.toContain(findingWords);
  expect(FIXTURE_TEXT.toLowerCase()).not.toContain(questionWords);
  const id = await uploadThroughDashboard(
    page,
    title,
    `${FIXTURE_TEXT}\n\nAgreement reference: E2E-ANALYSIS-SEARCH-${stamp}.\n`,
  );

  // Before any analysis, nothing but the contract's text can match: the words find nothing here.
  const before = await page.request.get(`/api/contracts?q=${encodeURIComponent(findingWords)}&limit=100`);
  expect(((await before.json()) as { data: Array<{ id: string }> }).data.map((row) => row.id)).not.toContain(id);

  await page.goto(`/contracts/${id}`);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const analysed = analyzeResponse(page, id);
  await page.getByRole("button", { name: "Start Analysis" }).click();
  expect((await analysed).status()).toBe(200);
  await expect(page.getByRole("region", { name: "Before you sign: what to clarify" })).toBeVisible({
    timeout: 30_000,
  });

  // The API labels each match and returns only a short excerpt of the analysis's words. Every
  // contract the stub analysed says the same, so look for this one among them.
  const matchFor = async (term: string) => {
    const response = await page.request.get(`/api/contracts?q=${encodeURIComponent(term)}&limit=100`);
    expect(response.status()).toBe(200);
    const body = (await response.json()) as { data: Array<{ id: string; match?: unknown }> };
    return body.data.find((row) => row.id === id)?.match;
  };
  expect(await matchFor(findingWords)).toEqual({ in: "finding", snippet: STUB_ANALYSIS_FLAGS[1].explanation });
  expect(await matchFor(questionWords)).toEqual({ in: "question", snippet: STUB_QUESTION });

  const searchFor = async (term: string) => {
    await openDashboard(page);
    await openSidebar(page);
    await page.getByRole("button", { name: "Contracts", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Contracts" })).toBeVisible();
    await page.getByRole("searchbox", { name: "Search contracts" }).fill(term);
    await expect(page.getByRole("status").filter({ hasText: /contracts? match/ })).toBeVisible();
    return page
      .getByRole("main")
      .getByRole("link")
      .filter({ has: page.getByRole("heading", { name: title, exact: true }) });
  };

  const findingCard = await searchFor(findingWords);
  await expect(findingCard.getByText("Matched in the analysis · Finding")).toBeVisible();
  await expect(findingCard.locator("mark")).toHaveText(findingWords);
  await expect(findingCard.getByText("Matched in contract text")).toHaveCount(0);
  await expectNoA11yViolations(page, { theme: "dark" });

  await startInTheme(page, "light");
  const questionCard = await searchFor(questionWords);
  await expect(questionCard.getByText("Matched in the analysis · Question to ask")).toBeVisible();
  await expect(questionCard.locator("mark")).toHaveText(questionWords);
  await expectNoA11yViolations(page, { theme: "light" });

  expectNoCspViolations(violations, "the dashboard search of an analysis");
  expect(pageErrors).toEqual([]);
});

test("the dashboard's still-open decisions filter lists a contract until its decision is resolved", async ({
  page,
}) => {
  const pageErrors = collectPageErrors(page);
  const violations = await recordCspViolations(page);
  await startInTheme(page, "dark");
  const stamp = Date.now();
  const title = `E2E open decision agreement ${stamp}`;
  const id = await uploadThroughDashboard(
    page,
    title,
    `${FIXTURE_TEXT}\n\nAgreement reference: E2E-OPEN-DECISION-${stamp}.\n`,
  );

  await page.goto(`/contracts/${id}`);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const analysed = analyzeResponse(page, id);
  await page.getByRole("button", { name: "Start Analysis" }).click();
  expect((await analysed).status()).toBe(200);
  const checklist = page.getByRole("region", { name: "Before you sign: what to clarify" });
  await expect(checklist).toBeVisible({ timeout: 30_000 });
  const [flag] = STUB_ANALYSIS_FLAGS;
  const name = `finding: ${flag.type}`;
  await checklist.getByRole("button", { name: `Record decision on ${name}`, exact: true }).click();
  const form = checklist.getByRole("form", { name: `Your decision on ${name}` });
  await form.getByRole("radio", { name: "Still open" }).check();
  const saved = decisionsResponse(page, id, "PUT");
  await form.getByRole("button", { name: `Save decision on ${name}` }).click();
  expect((await saved).status()).toBe(200);

  // Other tests leave contracts with open decisions, so the title narrows the list to this one.
  const filteredApi = `/api/contracts?standalone=true&decisions=open&q=${encodeURIComponent(title)}`;
  expect(await (await page.request.get(filteredApi)).json()).toMatchObject({ total: 1, data: [{ id }] });
  const refused = await page.request.get("/api/contracts?decisions=resolved");
  expect(refused.status()).toBe(400);

  const showFiltered = async () => {
    await openSidebar(page);
    await page.getByRole("button", { name: "Contracts", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Contracts" })).toBeVisible();
    await page.getByRole("combobox", { name: "Decisions" }).selectOption("open");
    await page.getByRole("searchbox", { name: "Search contracts" }).fill(title);
  };
  const card = page
    .getByRole("main")
    .getByRole("link")
    .filter({ has: page.getByRole("heading", { name: title, exact: true }) });

  await openDashboard(page);
  await showFiltered();
  await expect(
    page.getByRole("status").filter({
      hasText: `1 contract matches “${title}” and the filters: with still-open decisions`,
    }),
  ).toBeVisible();
  await expect(card).toBeVisible();
  // Keyboard-operable: the select takes focus and changes from the keyboard.
  const decisions = page.getByRole("combobox", { name: "Decisions" });
  await decisions.focus();
  await expect(decisions).toBeFocused();
  await expectNoA11yViolations(page, { theme: "dark" });

  // Resolve it on the contract page, reached and left without a page load.
  await page.evaluate(() => {
    (window as Window & { e2eSamePage?: boolean }).e2eSamePage = true;
  });
  await card.click();
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await checklist.getByRole("button", { name: `Edit decision on ${name}`, exact: true }).click();
  await form.getByRole("radio", { name: "Resolved" }).check();
  const resolved = decisionsResponse(page, id, "PUT");
  await form.getByRole("button", { name: `Save decision on ${name}` }).click();
  expect((await resolved).status()).toBe(200);
  await expect(form).toHaveCount(0);
  await page.getByRole("link", { name: "Back to Dashboard" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await showFiltered();
  await expect(
    page.getByRole("heading", {
      name: `No contracts match “${title}” and the filters: with still-open decisions`,
    }),
  ).toBeVisible();
  await expect(card).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as Window & { e2eSamePage?: boolean }).e2eSamePage),
  ).toBe(true);
  expect(await (await page.request.get(filteredApi)).json()).toMatchObject({ total: 0, data: [] });

  // The light theme, with the empty state and the cleared controls.
  await startInTheme(page, "light");
  await openDashboard(page);
  await showFiltered();
  await expect(page.getByRole("heading", { name: /^No contracts match/ })).toBeVisible();
  await expectNoA11yViolations(page, { theme: "light" });
  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(page.getByRole("combobox", { name: "Decisions" })).toHaveValue("");

  expectNoCspViolations(violations, "the dashboard's still-open decisions filter");
  expect(pageErrors).toEqual([]);
});

test("a decision on an Unclear attribution survives a reload, counts as still open and reaches the brief", async ({
  page,
}) => {
  const pageErrors = collectPageErrors(page);
  const violations = await recordCspViolations(page);
  await startInTheme(page, "dark");
  const stamp = Date.now();
  const title = `E2E unclear decision agreement ${stamp}`;
  const id = await uploadThroughDashboard(
    page,
    title,
    `${FIXTURE_TEXT}\n\nAgreement reference: E2E-UNCLEAR-DECISION-${stamp}.\n`,
  );

  await page.goto(`/contracts/${id}`);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const analysed = analyzeResponse(page, id);
  await page.getByRole("button", { name: "Start Analysis" }).click();
  expect((await analysed).status()).toBe(200);
  const checklist = page.getByRole("region", { name: "Before you sign: what to clarify" });
  await expect(checklist).toBeVisible({ timeout: 30_000 });

  // The stub's passive exit right (`unclear-1`), the group's only item.
  const name = `Exit right: ${STUB_UNCLEAR_EXIT_RIGHT}`;
  const item = checklist
    .locator("section")
    .filter({
      has: page.getByRole("heading", { level: 3, name: "Unclear who owes, pays or holds this", exact: true }),
    })
    .getByRole("listitem");
  await expect(item).toHaveCount(1);
  const reason = `Asked who may end it, ref ${stamp}.`;
  await item.getByRole("button", { name: `Record decision on ${name}`, exact: true }).click();
  const form = checklist.getByRole("form", { name: `Your decision on ${name}` });
  await form.getByRole("radio", { name: "Still open" }).check();
  await form.getByLabel(`Reason for your decision on ${name}`).fill(reason);
  await expectNoA11yViolations(page, { theme: "dark" });
  const saved = decisionsResponse(page, id, "PUT");
  await form.getByRole("button", { name: `Save decision on ${name}` }).click();
  expect((await saved).status()).toBe(200);
  await expect(item).toContainText(reason);
  await expect(item).toContainText("Still open");
  expect(await storedDecisions(page, id)).toMatchObject([
    {
      itemKey: expect.stringMatching(/^v1:unclear:exit-right:[0-9a-f]{16}$/),
      state: "open",
      reason,
      itemLabel: name,
    },
  ]);

  // Still on its item after a reload, not under the earlier group.
  await page.reload();
  await expect(item).toContainText(reason);
  await expect(checklist.getByText(/Decisions from earlier analyses/)).toHaveCount(0);

  // It counts under the still-open decisions filter.
  const filteredApi = `/api/contracts?standalone=true&decisions=open&q=${encodeURIComponent(title)}`;
  expect(await (await page.request.get(filteredApi)).json()).toMatchObject({ total: 1, data: [{ id }] });

  // The downloaded brief lists it under its Unclear item in Your decisions.
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download brief" }).click();
  const download = await downloading;
  expect(await download.failure()).toBeNull();
  const markdown = await readFile((await download.path())!, "utf8");
  const yours = markdown.slice(
    markdown.indexOf("\n## Your decisions\n"),
    markdown.indexOf("\n## Payments and fees\n"),
  );
  expect(yours).toContain(`- **${name.replace(": ", ":** ")}\n  - Your decision: Still open\n`);
  expect(yours).toContain(`  - Your reason:\n    > ${reason}\n`);
  expect(yours).not.toContain("From earlier analyses");

  // Resolved, it no longer counts; then it is removed.
  await startInTheme(page, "light");
  await page.reload();
  await item.getByRole("button", { name: `Edit decision on ${name}`, exact: true }).click();
  await form.getByRole("radio", { name: "Resolved" }).check();
  const resolved = decisionsResponse(page, id, "PUT");
  await form.getByRole("button", { name: `Save decision on ${name}` }).click();
  expect((await resolved).status()).toBe(200);
  await expect(item).toContainText("Resolved");
  expect(await (await page.request.get(filteredApi)).json()).toMatchObject({ total: 0, data: [] });
  await expectNoA11yViolations(page, { theme: "light" });
  const removed = decisionsResponse(page, id, "DELETE");
  await item.getByRole("button", { name: `Remove decision on ${name}`, exact: true }).click();
  expect((await removed).status()).toBe(200);
  await expect(item.getByRole("button", { name: `Record decision on ${name}`, exact: true })).toBeVisible();
  expect(await storedDecisions(page, id)).toEqual([]);

  expectNoCspViolations(violations, "a decision on an Unclear attribution");
  expect(pageErrors).toEqual([]);
});
