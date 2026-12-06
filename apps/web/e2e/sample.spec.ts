import { expect, test, type Page, type Request } from "@playwright/test";
import { THEMES, expectNoA11yViolations, startInTheme, waitForAnimations } from "./axe";
import { expectNoCspViolations, recordCspViolations } from "./csp";
import { E2E_ORIGIN } from "./placeholder-env";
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
  STUB_UNCLEAR_EXIT_RIGHT,
  STUB_UNCLEAR_EXIT_RIGHT_QUOTE,
} from "./stub-model-server";

// The public /sample page (app/sample/page.tsx): a fictional agreement's fixed analysis through the
// contract page's own sections, with no request to the API and nothing saved.

test.beforeEach(async ({ context }) => {
  await context.route(
    (url) => url.origin !== E2E_ORIGIN,
    (route) => route.abort("blockedbyclient"),
  );
});

const BANNER = "This is a fictional sample agreement";
const UNCLEAR_NAME = `Exit right: ${STUB_UNCLEAR_EXIT_RIGHT}`;

/**
 * Records every request the page makes. The root layout's AuthKitProvider reads the session through
 * a Next.js server action on every page (a POST to the page's own URL carrying `Next-Action`); that
 * is the only non-GET request a public page makes, and it writes nothing.
 */
function recordRequests(page: Page) {
  const requests: Request[] = [];
  page.on("request", (request) => requests.push(request));
  return {
    api: () => requests.filter((request) => new URL(request.url()).pathname.startsWith("/api/")).map((r) => r.url()),
    writes: async () => {
      const writes: string[] = [];
      for (const request of requests) {
        if (["GET", "HEAD"].includes(request.method())) continue;
        const headers = await request.allHeaders();
        const url = new URL(request.url());
        // AuthKit's session read: a server action posted to this page, never to the API.
        if (request.method() === "POST" && url.pathname === "/sample" && headers["next-action"]) continue;
        writes.push(`${request.method()} ${request.url()}`);
      }
      return writes;
    },
  };
}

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
  await expect(page.getByText(STUB_ANALYSIS_SUMMARY)).toBeVisible();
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

  // Nothing that writes, asks, downloads or compares.
  for (const name of [
    /Record decision/,
    /^Ask /,
    /Re-run/,
    /Delete/,
    /Compare/,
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
    await expect(page.getByText(flag.explanation, { exact: true })).toBeVisible();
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

test("the sample raises no CSP violations", async ({ page }) => {
  const violations = await recordCspViolations(page);
  await openSample(page);
  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  await page.getByRole("button", { name: "View matched quotation for finding 1" }).click();
  await expect(page.getByRole("dialog").locator("mark")).toBeVisible();
  await page.keyboard.press("Escape");
  await pickParty(page, STUB_PAYER);
  await expect(region(page, "Your side")).toBeVisible();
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

    await page.getByRole("button", { name: "View matched quotation for finding 1" }).click();
    await expect(page.getByRole("dialog").locator("mark")).toBeVisible();
    await waitForAnimations(page);
    await expectNoA11yViolations(page, { theme });
  });
}
