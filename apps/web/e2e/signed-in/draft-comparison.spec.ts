import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { expectNoA11yViolations, startInTheme } from "../axe";
import { expectNoCspViolations, recordCspViolations } from "../csp";
import {
  STUB_ANALYSIS_FLAGS,
  STUB_CONTRACT_FIXTURE,
  STUB_REVISED_CONTRACT_FIXTURE,
} from "../stub-model-server";
import { uploadThroughDashboard } from "./dashboard";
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
  };
  expect(comparison).toMatchObject({
    partial: false,
    earlier: { stale: false },
    later: { stale: false },
  });
  expect(comparison.findings.textRemoved.map((finding) => finding.type)).toEqual([LATE_INTEREST]);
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

  // Analyse the revision, then compare: the linked earlier draft is listed first.
  await revisedLine.getByRole("link", { name: laterTitle }).click();
  await expect(page).toHaveURL(`/contracts/${laterId}`);
  await analyse(page, laterId, laterTitle);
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

  await linked.click();
  await expect(picker).toBeHidden();
  await expect(page).toHaveURL(`/contracts/${laterId}?compare=${earlierId}`);
  const section = page.getByRole("region", { name: `Changes since ${earlierTitle}` });
  await expect(section).toBeVisible();
  await expect(section.getByText(NOT_A_REDLINE)).toBeVisible();
  await expect(page.getByText(/^Earlier draft:/)).toContainText(earlierTitle);
  await expectNoA11yViolations(page, { theme: "light" });

  await startInTheme(page, "dark");
  await page.reload();
  await expect(section).toBeVisible();
  await expectNoA11yViolations(page, { theme: "dark" });

  expectNoCspViolations(violations, "contract pages linking a revised draft");
  expect(pageErrors).toEqual([]);
});
