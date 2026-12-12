import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { THEMES, expectNoA11yViolations, startInTheme, waitForAnimations } from "./axe";
import { expectNoCspViolations, recordCspViolations } from "./csp";
import { E2E_ORIGIN } from "./placeholder-env";
import { blockOtherOrigins, recordRequests } from "./sample-requests";
import {
  STUB_ANALYSIS_FLAGS,
  STUB_ANALYSIS_SUMMARY,
  STUB_CLIENT_EXIT_RIGHT,
  STUB_CLIENT_EXIT_RIGHT_QUOTE,
  STUB_EITHER_EXIT_RIGHT,
  STUB_FEE,
  STUB_KEY_DATE,
  STUB_OBLIGATION,
  STUB_PAYEE,
  STUB_PAYER,
  STUB_PAYMENT_QUOTE,
  STUB_QUESTION,
  STUB_REVISED_PAYMENT_QUOTE,
  STUB_REVISED_QUESTION,
  STUB_UNCLEAR_EXIT_RIGHT,
  STUB_UNCLEAR_EXIT_RIGHT_QUOTE,
} from "./stub-model-server";

// The public /sample page (app/sample/page.tsx): a fictional agreement's fixed analysis through the
// contract page's own sections, with no request to the API and nothing saved.

test.beforeEach(async ({ context }) => {
  await blockOtherOrigins(context);
});

const BANNER = "This is a fictional sample agreement";
const UNCLEAR_NAME = `Exit right: ${STUB_UNCLEAR_EXIT_RIGHT}`;
/** `CLIENT_BRIEF` in `lib/sample-contract.ts`: the sample's fictional client brief. */
const CLIENT_BRIEF = "Client brief (fictional sample)";
/**
 * The sample's one stored difference from that brief, read from the committed fixture
 * (`lib/sample-analysis.json`, which `lib/sample-contract.test.ts` recomputes). Read from disk:
 * Playwright's loader does not import JSON modules.
 */
const SAMPLE_DIFFERENCE = (
  JSON.parse(readFileSync(new URL("../lib/sample-analysis.json", import.meta.url), "utf8")) as {
    project_differences: {
      topic: string;
      contract_says: string;
      project_says: string;
      contract_citation: { quote: string };
      project_citation: { title: string; quote: string };
    }[];
  }
).project_differences[0]!;

async function openSample(page: Page) {
  const response = await page.goto("/sample");
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("fictional sample");
  // A first visit opens the privacy notice over the page, as on every public page.
  const notice = page.getByRole("alertdialog", { name: "SignLoop Privacy Notice" });
  await notice.getByRole("button", { name: "I Understand and Accept" }).click();
  await expect(notice).toBeHidden();
}

// `CONTRACT_SECTION_IDS` in `lib/contract-sections.ts`: the ids are fixed by design.
const SECTION_IDS = [
  "compare",
  "overview",
  "your-party",
  "jurisdiction",
  "your-side",
  "before-you-sign",
  "payments-and-fees",
  "term-and-exit",
  "obligations",
  "key-dates",
  "red-flags",
  "regional-comparisons",
  "project-differences",
  "project-context",
  "chats",
  "notes",
  "history",
];
const switcher = (page: Page) => page.getByRole("radiogroup", { name: "Which party are you?" });
/**
 * Picks a side through the party switch, reopening it first when a party is already picked. A click,
 * not `check()`: picking a party turns the card compact, so the radio is gone before `check()` could
 * see it checked; the card's "You are" line (or the checked Not set) shows the choice instead.
 */
async function pickParty(page: Page, name: string) {
  const card = page.locator("#your-party");
  const change = card.getByRole("button", { name: "Change party" });
  if (await change.isVisible()) await change.click();
  await switcher(page).getByRole("radio", { name }).click();
  if (name === "Not set") await expect(switcher(page).getByRole("radio", { name })).toBeChecked();
  else await expect(card.getByRole("status")).toHaveText(`You are ${name}.`);
}
const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
/** A collapsible card's toggle, beside its heading: named by the card and showing its count. */
const toggle = (page: Page, card: string, name: string) =>
  region(page, card).getByRole("button", { name, exact: true });
const COLLAPSED_BY_DEFAULT = [
  // The sample fixture's counts (`contractSectionCounts`).
  ["Obligations in the contract", "Obligations in the contract: 2 obligations"],
  ["Key dates", "Key dates: 1 key date"],
  ["Findings and draft emails", "Findings and draft emails: 3 findings, no draft emails"],
  // The fictional client brief's difference and the record of it (`SAMPLE_PROJECT_DOCUMENT`).
  ["Against your project", "Against your project: 1 difference"],
  ["Project context used", "Project context used: 1 document"],
] as const;
const OPEN_BY_DEFAULT = [
  ["Payments and fees", "Hide Payments and fees"],
  ["Term, renewal and how it ends", "Hide Term, renewal and how it ends"],
] as const;
const FINDINGS_TOGGLE = COLLAPSED_BY_DEFAULT[2][1];
/** The content a toggle opens and closes, by its `aria-controls`. */
async function controlled(page: Page, button: ReturnType<typeof toggle>) {
  const id = await button.getAttribute("aria-controls");
  expect(id).toBeTruthy();
  return page.locator(`[id="${id}"]`);
}
const unclearGroup = (page: Page) =>
  page.locator("section").filter({
    has: page.getByRole("heading", { name: "Unclear who owes, pays or holds this", exact: true }),
  });

test("signed out, /sample is public and returns 200", async ({ request }) => {
  const direct = await request.get("/sample", { maxRedirects: 0 });
  expect(direct.status()).toBe(200);
});

test("the sample shows the analysis, opens quotations, switches party and copies a draft with no API request", async ({
  page,
  context,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const requests = recordRequests(page);
  await openSample(page);
  await expect(page).toHaveTitle("Sample contract · SignLoop");

  // The banner sits above the title, says what the page is, and has no way to close it.
  const banner = region(page, BANNER);
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("fictional");
  await expect(banner).toContainText("nothing is saved");
  await expect(banner).toContainText("and so is the client brief it is checked against");
  await expect(banner).toContainText("not legal advice");
  await expect(banner.getByRole("button")).toHaveCount(0);
  await expect(banner.getByRole("link", { name: "Upload your own" })).toHaveAttribute("href", "/sign-in");
  const bannerBox = await banner.boundingBox();
  const titleBox = await page.getByRole("heading", { level: 1 }).boundingBox();
  expect(bannerBox!.y).toBeLessThan(titleBox!.y);

  // Every section of the contract page, with the stub's facts and verified quotations.
  for (const name of [
    "Overview",
    "Before you sign: what to clarify",
    "Payments and fees",
    "Term, renewal and how it ends",
    "Obligations in the contract",
    "Key dates",
    "Findings and draft emails",
  ])
    await expect(region(page, name)).toBeVisible();
  // In <main>: the hidden printed brief under <body> holds the same text.
  await expect(page.locator("main").getByText(STUB_ANALYSIS_SUMMARY)).toBeVisible();
  await expect(region(page, "Payments and fees")).toContainText(STUB_PAYMENT_QUOTE);
  await expect(region(page, "Payments and fees")).toContainText(STUB_FEE);
  const term = region(page, "Term, renewal and how it ends");
  await expect(term.getByText("Ways to end it", { exact: true })).toBeVisible();
  for (const right of [STUB_EITHER_EXIT_RIGHT, STUB_CLIENT_EXIT_RIGHT, STUB_UNCLEAR_EXIT_RIGHT])
    await expect(term).toContainText(right);
  await expect(term).toContainText(STUB_CLIENT_EXIT_RIGHT_QUOTE);
  // The reference lists start collapsed; Expand all opens them.
  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  await expect(region(page, "Obligations in the contract").getByText(STUB_OBLIGATION, { exact: true })).toBeVisible();
  await expect(region(page, "Key dates").getByText(STUB_KEY_DATE.date, { exact: true })).toBeVisible();
  const findings = region(page, "Findings and draft emails");
  for (const flag of STUB_ANALYSIS_FLAGS) {
    await expect(findings).toContainText(flag.type);
    await expect(findings).toContainText(flag.quote);
  }

  // Nothing that writes or asks, and no draft picker; the brief is only under the Export menu.
  for (const name of [
    /Record decision/,
    /^Ask /,
    /Re-run/,
    /Delete/,
    /Carry/,
    /Download/,
    /Print/,
    /Upload revised/,
    /Confirm /,
    /Change jurisdiction/,
    /Clear party/,
  ]) {
    await expect(page.getByRole("button", { name })).toHaveCount(0);
    await expect(page.getByRole("link", { name })).toHaveCount(0);
  }
  // Compare's only control opens the fixed comparison with the fictional earlier draft.
  await expect(page.getByRole("button", { name: /Compare/ })).toHaveText([
    "Compare with its earlier draft",
  ]);
  await expect(page.getByRole("link", { name: /Compare/ })).toHaveCount(0);
  await expect(page.getByText("Chats about this contract")).toHaveCount(0);
  await expect(page.getByText("Your notes")).toHaveCount(0);

  // A finding's quotation opens at its clause in the sample text.
  const dialog = page.getByRole("dialog", { name: "Extracted contract text" });
  await page.getByRole("button", { name: "View matched quotation for finding 1" }).click();
  await expect(dialog.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
  await expect(dialog.locator("mark")).toHaveText(STUB_ANALYSIS_FLAGS[0].quote);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // So does an exit right's, from Ways to end it.
  await term.getByRole("button", { name: "View matched quotation of exit right 2" }).click();
  await expect(dialog.locator("mark")).toHaveText(STUB_CLIENT_EXIT_RIGHT_QUOTE);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // And View source text shows the whole agreement.
  await page.getByRole("button", { name: "View source text" }).click();
  await expect(dialog.getByRole("region", { name: "Source passage" })).toContainText("WEBSITE SERVICES AGREEMENT");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // The party switch: as the Provider, then as the Client, then Not set again. A picked party turns
  // the card compact, "You are ‹party›" with Change party, which reopens the switch in place.
  const partyCard = page.locator("#your-party");
  await expect(switcher(page).getByRole("radio", { name: "Not set" })).toBeChecked();
  await expect(partyCard).not.toHaveAttribute("data-compact");
  await expect(region(page, "Your side")).toHaveCount(0);
  await pickParty(page, STUB_PAYEE);
  await expect(partyCard).toHaveAttribute("data-compact", "");
  await expect(partyCard.getByRole("status")).toHaveText(`You are ${STUB_PAYEE}.`);
  await expect(switcher(page)).toHaveCount(0);
  await expect(partyCard.getByRole("button", { name: "Change party" })).toBeFocused();
  await expect(region(page, "Your side")).toBeVisible();
  await expect(region(page, "Payments and fees").getByText(`${STUB_PAYER} pays you`).first()).toBeVisible();
  await pickParty(page, STUB_PAYER);
  await expect(partyCard.getByRole("status")).toHaveText(`You are ${STUB_PAYER}.`);
  await expect(region(page, "Your side")).toBeVisible();
  await expect(region(page, "Payments and fees").getByText(`You pay ${STUB_PAYEE}`).first()).toBeVisible();
  await pickParty(page, "Not set");
  await expect(partyCard).not.toHaveAttribute("data-compact");
  await expect(region(page, "Your side")).toHaveCount(0);
  await expect(
    region(page, "Payments and fees").getByText(`Paid by ${STUB_PAYER} to ${STUB_PAYEE}`).first(),
  ).toBeVisible();

  // SignLoop's clarification draft on the Unclear exit right opens and copies, all in the page.
  const draftToggle = unclearGroup(page).getByRole("button", {
    name: `Draft a clarification question on ${UNCLEAR_NAME}`,
    exact: true,
  });
  await draftToggle.click();
  const body = unclearGroup(page).getByRole("textbox", {
    name: `Message of the clarification question on ${UNCLEAR_NAME}`,
  });
  expect(await body.inputValue()).toContain(`"${STUB_UNCLEAR_EXIT_RIGHT_QUOTE}"`);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: E2E_ORIGIN });
  await unclearGroup(page)
    .getByRole("button", { name: `Copy clarification question on ${UNCLEAR_NAME}`, exact: true })
    .click();
  await expect(
    unclearGroup(page).getByRole("button", { name: `Copied clarification question on ${UNCLEAR_NAME}`, exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(STUB_UNCLEAR_EXIT_RIGHT_QUOTE);

  // Nothing persists: a reload starts at Not set with the draft closed.
  await pickParty(page, STUB_PAYEE);
  await expect(region(page, "Your side")).toBeVisible();
  await page.reload();
  await expect(region(page, BANNER)).toBeVisible();
  await expect(switcher(page).getByRole("radio", { name: "Not set" })).toBeChecked();
  await expect(region(page, "Your side")).toHaveCount(0);
  await page.waitForLoadState("networkidle");

  expect(requests.api()).toEqual([]);
  expect(await requests.writes()).toEqual([]);
  expect(pageErrors).toEqual([]);
});

const SAMPLE_NOTICE =
  "**Fictional sample.** Every name and clause is invented. This brief was built in your browser from SignLoop's fixed sample analysis; nothing was uploaded or saved, and no model ran. It is not legal advice.";
const SAMPLE_CLOSING =
  "Exported from SignLoop's fixed sample analysis. No model ran to produce this brief.";
const SAMPLE_BRIEF_FILE =
  "signloop-sample-brief-website-services-agreement-fictional-sample-2026-12-05.md";
const exportTrigger = (page: Page) => page.getByRole("button", { name: "Export", exact: true });

/**
 * Opens the header's Export menu. It first waits for a menu that is still closing (after a choice,
 * during its exit animation) to unmount: a click on the trigger before then reaches that menu's
 * outside-click handler, which closes the menu the click has just opened.
 */
async function openExport(page: Page) {
  await expect(page.getByRole("menu")).toHaveCount(0);
  await exportTrigger(page).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  return menu;
}

/** Downloads the brief from the Export menu and returns its file name and text. */
async function downloadSampleBrief(page: Page) {
  const downloading = page.waitForEvent("download");
  await (await openExport(page)).getByRole("menuitem", { name: "Download brief", exact: true }).click();
  const download = await downloading;
  expect(await download.failure()).toBeNull();
  return { filename: download.suggestedFilename(), text: await readFile((await download.path())!, "utf8") };
}

test("the sample downloads and prints its decision brief, marked as a fictional sample, with no API request", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const requests = recordRequests(page);
  await openSample(page);

  // Export is an outline menu beside View source text; Upload your own stays the one filled action.
  const header = page.locator(".app-header");
  await expect(header.getByRole("button", { name: "View source text" })).toBeVisible();
  await expect(exportTrigger(page)).toHaveAttribute("aria-haspopup", "menu");
  await expect(exportTrigger(page)).not.toHaveClass(/(^|\s)bg-primary(\s|$)/);
  const filled = page.locator("a.bg-primary, button.bg-primary");
  await expect(filled).toHaveCount(1);
  await expect(filled).toHaveText("Upload your own");
  const menu = await openExport(page);
  await expect(menu.getByRole("menuitem")).toHaveText(["Download brief", "Print brief"]);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(exportTrigger(page)).toBeFocused();

  // With no party picked: the notice, the sample's closing line and the disclaimer, and no side.
  let brief = await downloadSampleBrief(page);
  expect(brief.filename).toBe(SAMPLE_BRIEF_FILE);
  expect(brief.text).toMatch(/^# Decision brief: Website Services Agreement \(fictional sample\)\n/);
  expect(brief.text).toContain(`\n\n${SAMPLE_NOTICE}\n`);
  expect(brief.text).toContain(`\n${SAMPLE_CLOSING}\n`);
  expect(brief.text).toContain("**Disclaimer:** ");
  expect(brief.text).toContain("- **Analyzed:** Dec 5, 2026");
  for (const text of ["(confirmed by you)", "stored analysis", "Your party", "## Your side"])
    expect(brief.text).not.toContain(text);
  // The fictional client brief: what the analysis read, and the one difference with both quotations.
  const difference = SAMPLE_DIFFERENCE;
  expect(brief.text).toContain("\n## Project context used\n");
  expect(brief.text).toContain(CLIENT_BRIEF);
  const against = brief.text.slice(brief.text.indexOf("\n## Against your project\n"));
  expect(against).toMatch(/^\n## Against your project\n/);
  expect(against).toContain(`\n> ${difference.contract_citation.quote}\n`);
  expect(against).toContain(`**From your project: ${CLIENT_BRIEF}**`);
  expect(against).toContain(`\n> ${difference.project_citation.quote}\n`);
  // A fixed sample: nothing was added to or deleted from its project since.
  expect(brief.text).not.toContain("documents changed after this analysis");

  // The printed brief holds the same notice and no party.
  const printed = page.locator("body > [data-print-brief]");
  await expect(printed).toHaveCount(1);
  await expect(printed).toBeHidden();
  await expect(printed).toContainText("Fictional sample. Every name and clause is invented.");
  await expect(printed).not.toContainText("Your party");

  // A party picked in the switch reaches both.
  await pickParty(page, STUB_PAYEE);
  brief = await downloadSampleBrief(page);
  expect(brief.filename).toBe(SAMPLE_BRIEF_FILE);
  expect(brief.text).toContain(`- **Your party:** ${STUB_PAYEE} (chosen on the sample page)\n`);
  expect(brief.text).toContain("\n## Your side\n");
  expect(brief.text).toContain(`\n\n${SAMPLE_NOTICE}\n`);
  expect(brief.text).not.toContain("(confirmed by you)");
  await expect(printed).toContainText(`Your party: ${STUB_PAYEE} (chosen on the sample page)`);
  // Hidden on screen, so by tag: roles leave out hidden elements.
  await expect(printed.locator("h2").filter({ hasText: /^Your side$/ })).toHaveCount(1);

  // Print brief opens the browser's print dialog, and in print media only the brief shows.
  await page.evaluate(() => {
    const counter = window as unknown as { __printed: number };
    counter.__printed = 0;
    window.print = () => {
      counter.__printed += 1;
    };
  });
  await (await openExport(page)).getByRole("menuitem", { name: "Print brief", exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __printed: number }).__printed)).toBe(1);
  await page.emulateMedia({ media: "print" });
  await expect(printed).toBeVisible();
  await expect(
    printed.getByRole("heading", { level: 1, name: "Decision brief: Website Services Agreement (fictional sample)" }),
  ).toBeVisible();
  await expect(printed).toContainText(SAMPLE_CLOSING);
  await expect(page.locator("main")).toBeHidden();
  await page.emulateMedia({ media: "screen" });

  // Back to Not set: the printed brief drops the party again.
  await pickParty(page, "Not set");
  await expect(printed).not.toContainText("Your party");

  await page.waitForLoadState("networkidle");
  expect(requests.api()).toEqual([]);
  expect(await requests.writes()).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("the Contract sections nav links each rendered section in order and moves focus to it", async ({
  page,
}) => {
  const requests = recordRequests(page);
  await openSample(page);
  const nav = page.getByRole("navigation", { name: "Contract sections" });
  const hrefs = () =>
    nav.getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href") ?? ""));
  // Every link names an element on the page, and the targets follow the nav in its order.
  const inOrder = (targets: string[]) =>
    page.evaluate((targets) => {
      const elements = targets.map((href) => document.getElementById(href.slice(1)));
      if (elements.some((element) => !element)) return `missing: ${targets.join(" ")}`;
      const nav = document.querySelector('nav[aria-label="Contract sections"]')!;
      return [nav, ...elements].every(
        (element, index, all) =>
          index === 0 ||
          Boolean(all[index - 1]!.compareDocumentPosition(element!) & Node.DOCUMENT_POSITION_FOLLOWING),
      );
    }, targets);

  // Every element carrying a section id, in document order: the nav lists exactly these.
  const rendered = () =>
    page.evaluate((ids) => {
      const known = new Set(ids);
      return Array.from(document.querySelectorAll("[id]"))
        .filter((element) => known.has(element.id))
        .map((element) => `#${element.id}`);
    }, SECTION_IDS);

  const withoutParty = await hrefs();
  expect(withoutParty).toEqual([
    "#overview",
    "#your-party",
    "#jurisdiction",
    "#before-you-sign",
    "#payments-and-fees",
    "#term-and-exit",
    "#obligations",
    "#key-dates",
    "#red-flags",
    "#project-differences",
    "#project-context",
  ]);
  expect(await inOrder(withoutParty)).toBe(true);
  expect(await rendered()).toEqual(withoutParty);

  // Your side appears only once a listed party is chosen, after the party and Jurisdiction cards.
  await pickParty(page, STUB_PAYER);
  await expect(region(page, "Your side")).toBeVisible();
  const withParty = await hrefs();
  expect(withParty).toEqual([...withoutParty.slice(0, 3), "#your-side", ...withoutParty.slice(3)]);
  expect(await inOrder(withParty)).toBe(true);
  expect(await rendered()).toEqual(withParty);

  // A click opens the collapsed card, scrolls to it and moves focus to it.
  const keyDatesToggle = toggle(page, "Key dates", "Key dates: 1 key date");
  await expect(keyDatesToggle).toHaveAttribute("aria-expanded", "false");
  await nav.getByRole("link", { name: "Key dates", exact: true }).click();
  const keyDates = region(page, "Key dates");
  await expect(keyDates).toBeFocused();
  await expect(keyDates).toBeInViewport();
  await expect(keyDatesToggle).toHaveAttribute("aria-expanded", "true");
  await expect(keyDates.getByRole("list", { name: "Key dates" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe("#key-dates");

  // So does Enter on a focused link.
  await page.evaluate(() => window.scrollTo(0, 0));
  await nav.getByRole("link", { name: "Findings and draft emails", exact: true }).focus();
  await page.keyboard.press("Enter");
  const findings = region(page, "Findings and draft emails");
  await expect(findings).toBeFocused();
  await expect(findings).toBeInViewport();
  await expect(toggle(page, "Findings and draft emails", FINDINGS_TOGGLE)).toHaveAttribute(
    "aria-expanded",
    "true",
  );

  // Not every card is open yet, so the nav still offers Expand all.
  await expect(page.getByRole("button", { name: "Expand all", exact: true })).toBeVisible();

  // Before you sign's links to each finding open the collapsed card and land on the finding.
  await toggle(page, "Findings and draft emails", FINDINGS_TOGGLE).click();
  await expect(page.locator("#finding-1")).toBeHidden();
  await page.evaluate(() => window.scrollTo(0, 0));
  await region(page, "Before you sign: what to clarify")
    .locator('a[href="#finding-1"]')
    .click();
  await expect(page.locator("#finding-1")).toBeVisible();
  await expect(page.locator("#finding-1")).toBeInViewport();
  await expect(page.locator("#finding-1")).toBeFocused();
  expect(new URL(page.url()).hash).toBe("#finding-1");
  // The same link again, after its card is collapsed (no hashchange this time), still opens it.
  await toggle(page, "Findings and draft emails", FINDINGS_TOGGLE).click();
  await expect(page.locator("#finding-1")).toBeHidden();
  await page.evaluate(() => window.scrollTo(0, 0));
  await region(page, "Before you sign: what to clarify")
    .locator('a[href="#finding-1"]')
    .click();
  await expect(page.locator("#finding-1")).toBeInViewport();
  await expect(page.locator("#finding-1")).toBeFocused();

  await page.waitForLoadState("networkidle");
  expect(requests.api()).toEqual([]);
});

// The sample's fictional earlier draft (`SAMPLE_EARLIER_CONTRACT_TITLE` in `lib/sample-contract.ts`).
const COMPARE_HEADING =
  "Changes since Website Services Agreement, earlier draft (fictional sample)";
const compareToggle = (page: Page) =>
  page.getByRole("button", { name: "Compare with its earlier draft", exact: true });

/** Opens Compare from the header's outline toggle and waits for its card. */
async function openComparison(page: Page) {
  await compareToggle(page).click();
  const card = region(page, COMPARE_HEADING);
  await expect(card).toBeVisible();
  return card;
}

test("the sample compares with its fictional earlier draft, read-only, with no API request", async ({
  page,
}) => {
  const requests = recordRequests(page);
  await openSample(page);
  const url = page.url();
  const nav = page.getByRole("navigation", { name: "Contract sections" });
  const compareLink = nav.getByRole("link", { name: "Changes since the earlier draft", exact: true });
  await expect(compareToggle(page)).toHaveAttribute("aria-expanded", "false");
  await expect(region(page, COMPARE_HEADING)).toHaveCount(0);
  await expect(compareLink).toHaveCount(0);

  const card = await openComparison(page);
  await expect(compareToggle(page)).toHaveAttribute("aria-expanded", "true");
  // Focus moves to the card's heading, and the card says the earlier draft is invented too.
  await expect(card.getByRole("heading", { level: 2, name: COMPARE_HEADING })).toBeFocused();
  await expect(card).toContainText("The earlier draft is fictional too");
  await expect(card).toContainText("not a line-by-line redline");
  // The fee change, the added interest finding, the changed question and the payment's party move.
  const changed = region(page, "Changed value (1)");
  await expect(changed).toContainText("1,500 GBP");
  await expect(changed).toContainText("1,200 GBP");
  await expect(changed).toContainText(STUB_REVISED_PAYMENT_QUOTE);
  const interest = STUB_ANALYSIS_FLAGS.find((flag) => flag.type === "Late payment interest")!;
  const added = region(page, "New in this draft (1)");
  await expect(added).toContainText(interest.type);
  await expect(added).toContainText(interest.quote);
  await expect(card).toContainText(STUB_QUESTION);
  await expect(card).toContainText(STUB_REVISED_QUESTION);
  const moves = card.getByRole("region", { name: "Who owes, pays or holds this changed" });
  await expect(moves).toContainText("1,200 GBP");
  // Nothing to carry, no link to a contract page, and the address never changes.
  await expect(card.getByRole("button", { name: /Carry/ })).toHaveCount(0);
  await expect(page.locator('a[href^="/contracts/"]')).toHaveCount(0);
  expect(page.url()).toBe(url);

  // The nav lists it first and jumps to it; the card sits ahead of Overview.
  const hrefs = await nav
    .getByRole("link")
    .evaluateAll((links) => links.map((link) => link.getAttribute("href") ?? ""));
  expect(hrefs.slice(0, 2)).toEqual(["#compare", "#overview"]);
  expect(
    await page.evaluate(() =>
      Boolean(
        document.getElementById("compare")!.compareDocumentPosition(document.getElementById("overview")!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ),
  ).toBe(true);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await compareLink.click();
  await expect(card).toBeFocused();
  await expect(card).toBeInViewport();

  // The brief stays as it was: no comparison in it.
  const { text } = await downloadSampleBrief(page);
  expect(text).toContain("**Fictional sample.**");
  expect(text).not.toContain("Changes from the earlier draft");
  expect(text).not.toContain("earlier draft (fictional sample)");

  // Stop comparing removes the card and its nav link, and returns focus to the toggle.
  await card.getByRole("button", { name: "Stop comparing" }).click();
  await expect(region(page, COMPARE_HEADING)).toHaveCount(0);
  await expect(compareLink).toHaveCount(0);
  await expect(compareToggle(page)).toBeFocused();
  await expect(compareToggle(page)).toHaveAttribute("aria-expanded", "false");

  await page.waitForLoadState("networkidle");
  expect(requests.api()).toEqual([]);
  expect(await requests.writes()).toEqual([]);
});

test("the reference cards load collapsed behind their counts, and Expand all and Collapse all toggle them", async ({
  page,
}) => {
  const requests = recordRequests(page);
  await openSample(page);
  for (const [card, name] of COLLAPSED_BY_DEFAULT) {
    const button = toggle(page, card, name);
    await expect(button).toHaveAttribute("aria-expanded", "false");
    await expect(await controlled(page, button)).toBeHidden();
    // The card keeps its heading and region name while closed.
    await expect(region(page, card).getByRole("heading", { level: 2, name: card, exact: true })).toBeVisible();
  }
  for (const [card, name] of OPEN_BY_DEFAULT) {
    const button = toggle(page, card, name);
    await expect(button).toHaveAttribute("aria-expanded", "true");
    await expect(await controlled(page, button)).toBeVisible();
  }
  // Overview, the party and Jurisdiction cards and Before you sign have no toggle.
  for (const id of ["overview", "your-party", "jurisdiction", "before-you-sign"]) {
    await expect(page.locator(`#${id}`)).not.toHaveAttribute("data-collapsible-section");
    await expect(page.locator(`#${id} > div:first-child button[aria-expanded]`)).toHaveCount(0);
  }
  // The page keeps its one filled action; Expand all is a ghost button.
  const filled = page.locator("a.bg-primary, button.bg-primary");
  await expect(filled).toHaveCount(1);
  await expect(filled).toHaveText("Upload your own");

  // One card opens and closes from its own toggle.
  const payments = toggle(page, "Payments and fees", "Hide Payments and fees");
  await payments.click();
  const showPayments = toggle(page, "Payments and fees", "Show Payments and fees");
  await expect(showPayments).toHaveAttribute("aria-expanded", "false");
  await expect(region(page, "Payments and fees").getByText(STUB_FEE, { exact: true })).toBeHidden();
  await showPayments.click();
  await expect(region(page, "Payments and fees").getByText(STUB_FEE, { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  for (const [card, name] of [...COLLAPSED_BY_DEFAULT, ...OPEN_BY_DEFAULT])
    await expect(toggle(page, card, name)).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#red-flags [id^='finding-']")).toHaveCount(STUB_ANALYSIS_FLAGS.length);
  for (const flag of STUB_ANALYSIS_FLAGS)
    await expect(page.locator("main").getByText(flag.explanation, { exact: true })).toBeVisible();
  await expect(filled).toHaveCount(1);

  await page.getByRole("button", { name: "Collapse all", exact: true }).click();
  for (const [card, name] of COLLAPSED_BY_DEFAULT)
    await expect(toggle(page, card, name)).toHaveAttribute("aria-expanded", "false");
  for (const [card] of OPEN_BY_DEFAULT)
    await expect(toggle(page, card, `Show ${card}`)).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: "Expand all", exact: true })).toBeVisible();

  await page.waitForLoadState("networkidle");
  expect(requests.api()).toEqual([]);
});

for (const [fragment, card, name] of [
  ["#obligations", "Obligations in the contract", COLLAPSED_BY_DEFAULT[0][1]],
  ["#finding-1", "Findings and draft emails", FINDINGS_TOGGLE],
  ["#project-differences", "Against your project", COLLAPSED_BY_DEFAULT[3][1]],
] as const) {
  test(`loading /sample${fragment} opens the card that holds it`, async ({ page }) => {
    const requests = recordRequests(page);
    const response = await page.goto(`/sample${fragment}`);
    expect(response?.status()).toBe(200);
    const target = page.locator(fragment);
    // Open on first render, under the privacy notice a first visit shows.
    await expect(target).toBeVisible();
    const notice = page.getByRole("alertdialog", { name: "SignLoop Privacy Notice" });
    await notice.getByRole("button", { name: "I Understand and Accept" }).click();
    await expect(notice).toBeHidden();
    await expect(toggle(page, card, name)).toHaveAttribute("aria-expanded", "true");
    await expect(target).toBeInViewport();
    // The other reference cards stay closed.
    for (const [other, otherName] of COLLAPSED_BY_DEFAULT.filter(([title]) => title !== card))
      await expect(toggle(page, other, otherName)).toHaveAttribute("aria-expanded", "false");

    // A later hashchange (here, the browser's Back after a jump elsewhere) opens its card too.
    const contents = await controlled(page, toggle(page, card, name));
    await expect(contents).toBeVisible();
    await toggle(page, card, name).click();
    await expect(contents).toBeHidden();
    await page.evaluate(() => {
      window.location.hash = "#key-dates";
    });
    await expect(toggle(page, "Key dates", "Key dates: 1 key date")).toHaveAttribute("aria-expanded", "true");
    await page.goBack();
    expect(new URL(page.url()).hash).toBe(fragment);
    await expect(toggle(page, card, name)).toHaveAttribute("aria-expanded", "true");
    await expect(contents).toBeVisible();
    await expect(target).toBeVisible();

    await page.waitForLoadState("networkidle");
    expect(requests.api()).toEqual([]);
  });
}

test("the sample shows Against your project and Project context used for its fictional client brief", async ({
  page,
}) => {
  const requests = recordRequests(page);
  await openSample(page);
  const difference = SAMPLE_DIFFERENCE;
  const nav = page.getByRole("navigation", { name: "Contract sections" });
  const differencesToggle = toggle(page, "Against your project", COLLAPSED_BY_DEFAULT[3][1]);
  const contextToggle = toggle(page, "Project context used", COLLAPSED_BY_DEFAULT[4][1]);
  await expect(differencesToggle).toHaveAttribute("aria-expanded", "false");
  await expect(contextToggle).toHaveAttribute("aria-expanded", "false");
  // A fixed sample: no caution that its project's documents changed after the analysis.
  await expect(page.getByText(/documents changed after this analysis/)).toHaveCount(0);

  // Project context used opens from its nav link and lists the one document, read in full.
  await nav.getByRole("link", { name: "Project context used", exact: true }).click();
  const context = region(page, "Project context used");
  await expect(context).toBeFocused();
  await expect(contextToggle).toHaveAttribute("aria-expanded", "true");
  const documents = context.getByRole("list", { name: "Project documents read" }).getByRole("listitem");
  await expect(documents).toHaveCount(1);
  await expect(documents).toContainText(CLIENT_BRIEF);

  // Against your project opens from its nav link: the topic, both sentences and both quotations.
  await page.evaluate(() => window.scrollTo(0, 0));
  await nav.getByRole("link", { name: "Against your project", exact: true }).click();
  const card = region(page, "Against your project");
  await expect(card).toBeFocused();
  await expect(card).toBeInViewport();
  await expect(differencesToggle).toHaveAttribute("aria-expanded", "true");
  await expect(card.getByRole("heading", { level: 3, name: difference.topic, exact: true })).toBeVisible();
  await expect(card).toContainText(difference.contract_says);
  await expect(card).toContainText(difference.project_says);
  await expect(card).toContainText("it can't show what either document leaves out");
  const projectQuote = card.getByRole("figure", {
    name: `From your project: ${CLIENT_BRIEF}`,
    exact: true,
  });
  await expect(projectQuote).toContainText(difference.project_citation.quote);
  // The project quotation is not contract text: nothing opens it in the source viewer.
  await expect(projectQuote.getByRole("button")).toHaveCount(0);

  // View in contract opens the sample's source text at the fee clause.
  await card.getByRole("button", { name: /^View in contract/ }).click();
  const dialog = page.getByRole("dialog", { name: "Extracted contract text" });
  await expect(dialog.locator("mark")).toHaveText(difference.contract_citation.quote);
  await expect(dialog.locator("mark")).toHaveText(STUB_PAYMENT_QUOTE);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await page.waitForLoadState("networkidle");
  expect(requests.api()).toEqual([]);
  expect(await requests.writes()).toEqual([]);
});

test("the sample raises no CSP violations", async ({ page }) => {
  const violations = await recordCspViolations(page);
  await openSample(page);
  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  await page.getByRole("button", { name: "View matched quotation for finding 1" }).click();
  await expect(page.getByRole("dialog").locator("mark")).toBeVisible();
  await page.keyboard.press("Escape");
  await pickParty(page, STUB_PAYER);
  await expect(region(page, "Your side")).toBeVisible();
  // The brief is built and saved in the page.
  expect((await downloadSampleBrief(page)).filename).toBe(SAMPLE_BRIEF_FILE);
  await openComparison(page);
  await page.waitForLoadState("networkidle");
  expectNoCspViolations(violations, "/sample");
});

for (const theme of THEMES) {
  test(`the sample has no serious accessibility violations (${theme} theme)`, async ({ page }) => {
    await startInTheme(page, theme);
    await openSample(page);
    // The reference cards as they load, collapsed behind their counts.
    await expectNoA11yViolations(page, { theme, structure: true });

    await page.getByRole("button", { name: "Expand all", exact: true }).click();
    await expect(page.getByRole("button", { name: "Collapse all", exact: true })).toBeVisible();
    await expectNoA11yViolations(page, { theme, structure: true });

    await pickParty(page, STUB_PAYEE);
    await expect(region(page, "Your side")).toBeVisible();
    await expectNoA11yViolations(page, { theme, structure: true });

    // The Export menu, open.
    await openExport(page);
    await waitForAnimations(page);
    await expectNoA11yViolations(page, { theme, structure: true });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    // Compare with the fictional earlier draft, open.
    await openComparison(page);
    await waitForAnimations(page);
    await expectNoA11yViolations(page, { theme, structure: true });

    await page.getByRole("button", { name: "View matched quotation for finding 1" }).click();
    await expect(page.getByRole("dialog").locator("mark")).toBeVisible();
    await waitForAnimations(page);
    await expectNoA11yViolations(page, { theme });
  });
}
