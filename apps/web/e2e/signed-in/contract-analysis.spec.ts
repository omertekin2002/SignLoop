import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectNoA11yViolations, startInTheme, waitForAnimations } from "../axe";
import { expectNoCspViolations, recordCspViolations } from "../csp";
import {
  STUB_ANALYSIS_FLAGS,
  STUB_ANALYSIS_SUMMARY,
  STUB_CLIENT_EXIT_RIGHT,
  STUB_CLIENT_EXIT_RIGHT_QUOTE,
  STUB_CONTRACT_FIXTURE,
  STUB_EITHER_EXIT_RIGHT,
  STUB_EITHER_EXIT_RIGHT_QUOTE,
  STUB_FEE,
  STUB_FEE_QUOTE,
  STUB_KEY_DATE,
  STUB_KEY_DATE_DERIVED_FROM,
  STUB_KEY_DATE_QUOTE,
  STUB_MODEL,
  STUB_NOTICE_QUOTE,
  STUB_OBLIGATION,
  STUB_OBLIGATION_OWNER,
  STUB_OBLIGATION_QUOTE,
  STUB_PAYEE,
  STUB_PAYER,
  STUB_PAYMENT_QUOTE,
  STUB_PENALTY,
  STUB_PENALTY_QUOTE,
  STUB_QUESTION,
  STUB_RENEWAL_QUOTE,
  STUB_TERM_QUOTE,
  STUB_UNCLEAR_EXIT_RIGHT,
  STUB_UNCLEAR_EXIT_RIGHT_QUOTE,
  STUB_UNQUOTED_OBLIGATION,
  type StubModelRequest,
} from "../stub-model-server";
import { uploadThroughDashboard } from "./dashboard";
import {
  closeHeaderMenu,
  downloadBrief,
  expandAllSections,
  expectHeaderActions,
  openHeaderMenu,
  openSection,
  sectionToggle,
} from "./contract-header";
import { E2E_MODEL_STUB_URL, SIGNED_IN_ORIGIN } from "./env";

// Its own project, after the workspace project, because it adds analysed contracts. The app's model
// is the local stub (e2e/stub-model-server.ts, started by global-setup.ts), so each test runs the
// real analysis path: the dashboard's upload, the analyze route, the stub's JSON answer, the
// server's check of each quotation against the extracted text, the stored report, and the page that
// renders it from the database after a reload.

test.beforeEach(async ({ context }) => {
  // The stub is reached by the server, never by the page, so the page still talks only to its
  // own origin.
  await context.route(
    (url) => url.origin !== SIGNED_IN_ORIGIN,
    (route) => route.abort("blockedbyclient"),
  );
});

const FIXTURE_TEXT = readFileSync(STUB_CONTRACT_FIXTURE, "utf8").trim();

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

async function stubRequests(page: Page): Promise<StubModelRequest[]> {
  // From the test process, not the page: the stub listens on 127.0.0.1 for the server only.
  const response = await page.context().request.get(`${E2E_MODEL_STUB_URL}/__e2e/requests`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { data: StubModelRequest[] }).data;
}

type StoredContract = {
  status: string;
  analyses: {
    llmModel: string | null;
    llmProvider: string | null;
    resultJson: {
      red_flags?: { citation?: { status?: string; quote?: string } | null }[];
      obligation_citations?: { obligation?: string; citation?: { status?: string; quote?: string } }[];
      obligation_attributions?: { obligation?: string; owed_by?: string | null }[];
      payment_parties?: { paid_by?: string | null; paid_to?: string | null };
      key_date_citations?: { type?: string; date?: string; citation?: { status?: string; quote?: string } }[];
      summary?: {
        payments?: {
          payment_citation?: { status?: string; quote?: string } | null;
          fee_citations?: { fee?: string; citation?: { status?: string; quote?: string } }[];
          fee_parties?: { fee?: string; paid_by?: string | null; paid_to?: string | null }[];
        };
        term?: { term_citation?: { status?: string; quote?: string } | null };
        renewal?: { renewal_citation?: { status?: string; quote?: string } | null };
        cancellation?: {
          notice_citation?: { status?: string; quote?: string } | null;
          penalty_citations?: { penalty?: string; citation?: { status?: string; quote?: string } }[];
          penalty_parties?: { penalty?: string; paid_by?: string | null; paid_to?: string | null }[];
          exit_rights?: string[];
          exit_right_citations?: { exit_right?: string; citation?: { status?: string; quote?: string } }[];
          exit_right_holders?: { exit_right?: string; held_by?: string | null }[];
        };
      };
    };
  }[];
};

// The contract page has no <main> landmark, and its printable brief repeats the report in a hidden
// element, so the checks below look only at what is on screen.
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function onScreen(locator: Locator): Locator {
  return locator.filter({ visible: true });
}

const PAYMENT_PARTIES_NOTE =
  "Who pays is this analysis's reading of the quoted clause; check it against the quotation.";

/** The Payment box of the Payments and fees card. */
function paymentBox(page: Page): Locator {
  return page
    .getByRole("region", { name: "Payments and fees" })
    .locator("section")
    .filter({ has: page.getByRole("heading", { level: 3, name: "Payment", exact: true }) });
}

/** The Payment box says who pays whom in exactly these words, with the reading note once. */
async function expectWhoPays(page: Page, line: string) {
  const box = paymentBox(page);
  await expect(box.getByText(line, { exact: true })).toBeVisible();
  await expect(box.getByText(PAYMENT_PARTIES_NOTE, { exact: true })).toHaveCount(1);
}

/**
 * The stub's fee says who pays it in exactly these words, under the fee's text in its own list item,
 * and the reading note appears once in the whole Payments and fees card (with the payment's line).
 */
async function expectFeeWhoPays(page: Page, line: string) {
  const card = page.getByRole("region", { name: "Payments and fees" });
  const fee = card.getByRole("listitem").filter({ has: page.getByText(STUB_FEE, { exact: true }) });
  await expect(fee.getByText(line, { exact: true })).toBeVisible();
  await expect(card.getByText(PAYMENT_PARTIES_NOTE, { exact: true })).toHaveCount(1);
}

/**
 * The stub's penalty says who pays it in exactly these words, under the penalty's text in its own
 * list item, and the reading note appears once in the Term, renewal and how it ends card (in its
 * Penalties box).
 */
async function expectPenaltyWhoPays(page: Page, line: string) {
  const card = page.getByRole("region", { name: "Term, renewal and how it ends" });
  const penalty = card
    .getByRole("listitem")
    .filter({ has: page.getByText(STUB_PENALTY, { exact: true }) });
  await expect(penalty.getByText(line, { exact: true })).toBeVisible();
  await expect(card.getByText(PAYMENT_PARTIES_NOTE, { exact: true })).toHaveCount(1);
}

const EXIT_RIGHTS_NOTE =
  "Who holds each right is this analysis's reading of the quoted clause, not legal advice; check it against the quotation.";

/**
 * Each of the stub's ways to end it says who holds it in exactly these words, under the right's text
 * in its own list item of the Term, renewal and how it ends card's "Ways to end it" box, with the
 * reading note once in that card. The third right's quotation names no party, so it is Unclear
 * whichever party is confirmed.
 */
async function expectExitRightHolders(page: Page, either: string, client: string) {
  const card = page.getByRole("region", { name: "Term, renewal and how it ends" });
  for (const [right, line] of [
    [STUB_EITHER_EXIT_RIGHT, either],
    [STUB_CLIENT_EXIT_RIGHT, client],
    [STUB_UNCLEAR_EXIT_RIGHT, "Unclear who holds this right"],
  ] as const) {
    const item = card.getByRole("listitem").filter({ has: page.getByText(right, { exact: true }) });
    await expect(item.getByText(line, { exact: true })).toBeVisible();
  }
  await expect(card.getByText(EXIT_RIGHTS_NOTE, { exact: true })).toHaveCount(1);
}

/**
 * The "Your side" card for the stub's first party (the payee, who owes the quoted obligation): what
 * you deliver, what you're paid (the payment and the fee), how you can exit (the either-party right)
 * and how the other side can exit (the Client's early exit), with the unquoted obligation and the
 * passive exit right counted as Unclear and each quoted item's quotation one click away.
 */
async function expectPayeeYourSide(page: Page) {
  const side = page.getByRole("region", { name: "Your side" });
  await expect(side.getByText(`As ${STUB_OBLIGATION_OWNER}, the party you confirmed.`, { exact: true })).toBeVisible();
  await expect(side.getByRole("heading", { level: 3 })).toHaveText([
    "What you deliver",
    "What you're paid",
    "How you can exit",
    "How the other side can exit",
  ]);
  const group = (heading: string) =>
    side.locator("section").filter({ has: page.getByRole("heading", { level: 3, name: heading, exact: true }) });
  await expect(group("What you deliver").getByRole("listitem")).toHaveText([
    `${STUB_OBLIGATION}View quotation`,
  ]);
  const paid = group("What you're paid").getByRole("listitem");
  await expect(paid).toHaveCount(2);
  await expect(paid.first().getByText(`${STUB_PAYER} pays you`, { exact: true })).toBeVisible();
  await expect(paid.nth(1).getByText(STUB_FEE, { exact: true })).toBeVisible();
  await expect(group("How you can exit").getByText(STUB_EITHER_EXIT_RIGHT, { exact: true })).toBeVisible();
  await expect(group("How the other side can exit").getByText(STUB_CLIENT_EXIT_RIGHT, { exact: true })).toBeVisible();
  // Unclear counts exactly what Before you sign lists as Unclear (the passive termination right);
  // the unquoted obligation is counted on its own line, never as Unclear.
  await expect(
    side.getByText("1 item doesn't say clearly who owes, pays or holds it; see the sections below.", { exact: true }),
  ).toBeVisible();
  await expect(
    side.getByText(
      "1 item has no verified quotation, so who owes, pays or holds it wasn't checked; see Before you sign.",
      { exact: true },
    ),
  ).toBeVisible();
  // It never says you have no obligations, and never repeats a quotation.
  await expect(side.getByText(/no obligations/i)).toHaveCount(0);
  await expect(side.locator("blockquote")).toHaveCount(0);

  // An item's citation opens its quotation in the source text.
  const source = page.getByRole("dialog", { name: "Extracted contract text" });
  for (const [name, quote] of [
    ["View quotation of obligation 1 (Your side)", STUB_OBLIGATION_QUOTE],
    ["View quotation of the payment (Your side)", STUB_PAYMENT_QUOTE],
  ] as const) {
    await side.getByRole("button", { name }).click();
    await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
    await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(quote);
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();
  }
}

/** The caption labelling an Unclear item's clarification draft as SignLoop's. */
const CLARIFICATION_LABEL =
  "Drafted by SignLoop from a fixed template, not by the analysis. Check and edit it before you send it. Edits stay in this browser and aren't saved. Not legal advice.";

/** The "Before you sign" group listing quoted items whose party is Unclear. */
const UNCLEAR_GROUP = "Unclear who owes, pays or holds this";
const UNCLEAR_QUOTATION_BUTTON = "View quotation of exit right 3 (Before you sign)";

function unclearGroup(page: Page): Locator {
  return page
    .getByRole("region", { name: "Before you sign: what to clarify" })
    .locator("section")
    .filter({ has: page.getByRole("heading", { level: 3, name: UNCLEAR_GROUP, exact: true }) });
}

// The stub's report as the contract page renders it: its summary and key points, the payment, the
// extra fee, the term, renewal, the notice period, the cancellation penalty, the obligation, the key date and every finding with
// the quotation the server verified, and the stub named as the model.
async function expectStubAnalysis(page: Page) {
  await expect(onScreen(page.getByText(STUB_ANALYSIS_SUMMARY, { exact: true }))).toBeVisible();
  await expect(
    onScreen(page.getByText("Stub key point: the agreement renews automatically each year.", { exact: true })),
  ).toBeVisible();
  // The cards in reading order: Overview, the person's party and Jurisdiction, Before you sign, then
  // the detail groups, then the contract's chats and notes. "Which party are you?" has no brief
  // section of its own, and the brief keeps its own order.
  await expect(onScreen(page.getByRole("heading", { level: 2 }))).toHaveText([
    "Overview",
    "Which party are you?",
    "Jurisdiction",
    "Before you sign: what to clarify",
    "Payments and fees",
    "Term, renewal and how it ends",
    "Obligations in the contract",
    "Key dates",
    "Findings and draft emails",
    "Chats about this contract",
    "Your notes",
  ]);
  // The "Contract sections" nav lists the same cards, in the same order.
  await expect(
    page.getByRole("navigation", { name: "Contract sections" }).getByRole("link"),
  ).toHaveText([
    "Overview",
    "Which party are you?",
    "Jurisdiction",
    "Before you sign",
    "Payments and fees",
    "Term, renewal and how it ends",
    "Obligations",
    "Key dates",
    "Findings and draft emails",
    "Chats",
    "Your notes",
  ]);
  // The reference lists load collapsed behind their counts, and the commercial terms open; Expand
  // all opens them to read the rest.
  for (const [id, name, expanded] of [
    ["payments-and-fees", "Hide Payments and fees", "true"],
    ["term-and-exit", "Hide Term, renewal and how it ends", "true"],
    ["obligations", "Obligations in the contract: 2 obligations", "false"],
    ["key-dates", "Key dates: 1 key date", "false"],
    ["red-flags", `Findings and draft emails: ${STUB_ANALYSIS_FLAGS.length} findings, no draft emails`, "false"],
  ] as const) {
    await expect(sectionToggle(page, id)).toHaveAccessibleName(name);
    await expect(sectionToggle(page, id)).toHaveAttribute("aria-expanded", expanded);
  }
  await expandAllSections(page);
  await expect(page.locator("#red-flags [id^='finding-']")).toHaveCount(STUB_ANALYSIS_FLAGS.length);
  for (const { explanation, quote } of STUB_ANALYSIS_FLAGS) {
    await expect(onScreen(page.getByText(explanation, { exact: true }))).toBeVisible();
    await expect(onScreen(page.locator("blockquote").filter({ hasText: quote }))).toHaveText(`“${quote}”`);
  }
  await expect(onScreen(page.getByText("Verified source quotation unavailable."))).toHaveCount(0);
  // The first finding quotes the whole sentence, which contains the notice clause, so match from the
  // opening quotation mark.
  await expect(onScreen(page.locator("blockquote").filter({ hasText: `“${STUB_NOTICE_QUOTE}` }))).toHaveText(
    `“${STUB_NOTICE_QUOTE}”`,
  );
  // The first finding's quotation starts with the renewal clause, so match the renewal quotation's
  // own element: the block quote holding exactly that clause.
  await expect(onScreen(page.getByText("Auto-renews", { exact: true }))).toBeVisible();
  await expect(onScreen(page.getByText("Period: 12 months", { exact: true }))).toBeVisible();
  await expect(
    onScreen(page.locator("blockquote").filter({ hasText: new RegExp(`^“${escapeRegExp(STUB_RENEWAL_QUOTE)}”$`) })),
  ).toHaveCount(1);
  // The late-interest finding quotes the line after the payment clause, which also mentions
  // payments, so match the payment quotation's own element too.
  await expect(onScreen(page.getByText("1,200 GBP", { exact: true }))).toBeVisible();
  await expect(
    onScreen(page.locator("blockquote").filter({ hasText: new RegExp(`^“${escapeRegExp(STUB_PAYMENT_QUOTE)}”$`) })),
  ).toHaveCount(1);
  // Under it, who pays whom as the quotation names them; never "you" before a party is confirmed.
  await expectWhoPays(page, `Paid by ${STUB_PAYER} to ${STUB_PAYEE}`);
  await expect(paymentBox(page)).not.toContainText(/\byou\b/i);
  // The term card lists the minimum term and the start. The renewal and penalty lines right after the
  // term clause also speak of the term, so match the term quotation's own element.
  await expect(onScreen(page.getByText("12 months", { exact: true }))).toBeVisible();
  await expect(onScreen(page.getByText("Starts: The date of the order form", { exact: true }))).toBeVisible();
  await expect(
    onScreen(page.locator("blockquote").filter({ hasText: new RegExp(`^“${escapeRegExp(STUB_TERM_QUOTE)}”$`) })),
  ).toHaveCount(1);
  // The penalty is listed with its own quotation, in the same list item. The fixture's termination
  // line also ends with the notice clause's wording, so match the quotation's own element.
  const penalty = onScreen(page.getByRole("listitem").filter({ hasText: STUB_PENALTY }));
  await expect(penalty).toHaveCount(1);
  await expect(
    penalty.locator("blockquote").filter({ hasText: new RegExp(`^“${escapeRegExp(STUB_PENALTY_QUOTE)}”$`) }),
  ).toHaveCount(1);
  await expect(penalty.getByRole("button", { name: "View matched quotation of penalty 1" })).toBeVisible();
  // Under the penalty, who pays it, as its quotation names them (no payee is named); never "you"
  // before a party is confirmed.
  await expectPenaltyWhoPays(page, `Paid by ${STUB_PAYER}`);
  await expect(penalty).not.toContainText(/\byou\b/i);
  // "Ways to end it", under How to cancel, lists all three of the stub's exit rights, each with its
  // holder line and then its own quotation; never "you" before a party is confirmed.
  const cancellationBox = page
    .getByRole("region", { name: "Term, renewal and how it ends" })
    .locator("section")
    .filter({ has: page.getByRole("heading", { level: 3, name: "Cancellation", exact: true }) });
  await expect(cancellationBox.getByRole("heading", { level: 4 })).toHaveText([
    "How to cancel",
    "Ways to end it",
    "Notice period",
    "Penalties",
  ]);
  for (const [index, right, quote] of [
    [0, STUB_EITHER_EXIT_RIGHT, STUB_EITHER_EXIT_RIGHT_QUOTE],
    [1, STUB_CLIENT_EXIT_RIGHT, STUB_CLIENT_EXIT_RIGHT_QUOTE],
    [2, STUB_UNCLEAR_EXIT_RIGHT, STUB_UNCLEAR_EXIT_RIGHT_QUOTE],
  ] as const) {
    const item = onScreen(
      cancellationBox.getByRole("listitem").filter({ has: page.getByText(right, { exact: true }) }),
    );
    await expect(item).toHaveCount(1);
    await expect(
      item.locator("blockquote").filter({ hasText: new RegExp(`^“${escapeRegExp(quote)}”$`) }),
    ).toHaveCount(1);
    await expect(item.getByRole("button", { name: `View matched quotation of exit right ${index + 1}` })).toBeVisible();
    await expect(item).not.toContainText(/\byou\b/i);
  }
  await expectExitRightHolders(page, "Either party", `Held by ${STUB_PAYER}`);
  // So is the fee, in the Fees group. Its clause sits right after the payment clause and
  // the late-interest finding's line, so match the list item holding exactly the fee's text and the
  // quotation's own element.
  const fees = page.getByRole("heading", { level: 3, name: "Fees", exact: true }).locator("xpath=..");
  const fee = onScreen(fees.getByRole("listitem").filter({ has: page.getByText(STUB_FEE, { exact: true }) }));
  await expect(fee).toHaveCount(1);
  await expect(
    fee.locator("blockquote").filter({ hasText: new RegExp(`^“${escapeRegExp(STUB_FEE_QUOTE)}”$`) }),
  ).toHaveCount(1);
  await expect(fee.getByRole("button", { name: "View matched quotation of fee 1" })).toBeVisible();
  // Under the fee, who pays it, as its quotation names them; never "you" before a party is confirmed.
  await expectFeeWhoPays(page, `Paid by ${STUB_PAYER} to ${STUB_PAYEE}`);
  await expect(fee).not.toContainText(/\byou\b/i);
  // So is the obligation, in the Obligations in the contract card: the list item holding exactly its text and the
  // quotation's own element.
  const obligations = page.getByRole("region", { name: "Obligations in the contract" });
  const obligation = onScreen(
    obligations.getByRole("listitem").filter({ has: page.getByText(STUB_OBLIGATION, { exact: true }) }),
  );
  await expect(obligation).toHaveCount(1);
  await expect(
    obligation.locator("blockquote").filter({ hasText: new RegExp(`^“${escapeRegExp(STUB_OBLIGATION_QUOTE)}”$`) }),
  ).toHaveCount(1);
  await expect(obligation.getByRole("button", { name: "View matched quotation of obligation 1" })).toBeVisible();
  // Beside its quotation, the party the quotation names first owes it; the card says this is the
  // analysis's reading, and never says "you".
  await expect(obligation.getByText(`Owed by ${STUB_OBLIGATION_OWNER}`, { exact: true })).toBeVisible();
  await expect(
    obligations.getByText(
      "Who owes each obligation is this analysis's reading of the quoted clause; check it against the quotation.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(obligations.getByText("This analysis does not record which party owes each obligation.")).toHaveCount(0);
  await expect(obligations).not.toContainText(/\byou(r)?\b/i);
  // So is the key date, in the Key dates card, beside the analysis's own explanation, which is
  // labelled as such rather than shown as contract text.
  const keyDate = onScreen(
    page
      .getByRole("list", { name: "Key dates" })
      .getByRole("listitem")
      .filter({ has: page.getByText(STUB_KEY_DATE.date, { exact: true }) }),
  );
  await expect(keyDate).toHaveCount(1);
  await expect(keyDate.getByText("PRICE REVIEW", { exact: true })).toBeVisible();
  await expect(
    keyDate.getByText(`Analysis’s explanation: ${STUB_KEY_DATE_DERIVED_FROM}`, { exact: true }),
  ).toBeVisible();
  await expect(
    keyDate.locator("blockquote").filter({ hasText: new RegExp(`^“${escapeRegExp(STUB_KEY_DATE_QUOTE)}”$`) }),
  ).toHaveCount(1);
  await expect(keyDate.getByRole("button", { name: "View matched quotation of key date 1" })).toBeVisible();
  // The second obligation has no quotation, so it carries the marker, and only it does on the page.
  const unquoted = onScreen(
    obligations.getByRole("listitem").filter({ has: page.getByText(STUB_UNQUOTED_OBLIGATION, { exact: true }) }),
  );
  await expect(unquoted.getByText("No verified quotation", { exact: true })).toBeVisible();
  await expect(unquoted.locator("blockquote")).toHaveCount(0);
  await expect(unquoted.getByText("Unclear who owes this", { exact: true })).toBeVisible();
  await expect(unquoted.getByText(/Owed by/)).toHaveCount(0);
  await expect(onScreen(page.getByRole("button", { name: "View matched quotation of obligation 2" }))).toHaveCount(0);
  // Before you sign lists that obligation, every finding (highest severity first, each linking to its
  // entry in the Findings and draft emails card) and the stub's question, which appears nowhere else.
  const checklist = page.getByRole("region", { name: "Before you sign: what to clarify" });
  await expect(checklist).toBeVisible();
  await expect(
    checklist.getByRole("listitem").filter({ hasText: `Obligation: ${STUB_UNQUOTED_OBLIGATION}` }),
  ).toContainText("No verified quotation");
  await expect(checklist.getByText("Every stated fact has a verified quotation", { exact: false })).toHaveCount(0);
  // The passive exit right is quoted but names no party, so it is listed under its own group, with
  // its quotation one click away, a decision control and an Ask link holding only ids and its key.
  // Nothing else is.
  await expect(checklist.getByRole("heading", { level: 3 })).toHaveText([
    "Stated without a verified quotation",
    UNCLEAR_GROUP,
    "Findings",
    "Questions to Ask",
  ]);
  const unclearItems = unclearGroup(page).getByRole("listitem");
  await expect(unclearItems).toHaveCount(1);
  await expect(unclearItems).toContainText(`Exit right: ${STUB_UNCLEAR_EXIT_RIGHT}`);
  await expect(unclearItems.getByText("Unclear who holds this right", { exact: true })).toBeVisible();
  await expect(unclearItems.getByText("No verified quotation", { exact: true })).toHaveCount(0);
  await expect(unclearItems.getByRole("button", { name: UNCLEAR_QUOTATION_BUTTON })).toBeVisible();
  await expect(
    unclearItems.getByRole("button", {
      name: `Record decision on Exit right: ${STUB_UNCLEAR_EXIT_RIGHT}`,
      exact: true,
    }),
  ).toBeVisible();
  const unclearAsk = unclearItems.getByRole("link", {
    name: `Ask who owes, pays or holds Exit right: ${STUB_UNCLEAR_EXIT_RIGHT}`,
    exact: true,
  });
  await expect(unclearAsk).toHaveAttribute(
    "href",
    new RegExp(`^/dashboard\\?contract=[0-9a-f-]{36}&analysis=[0-9a-f-]{36}&ask=unclear-1$`),
  );
  expect(decodeURIComponent((await unclearAsk.getAttribute("href"))!)).not.toContain("terminated");
  // The findings' own links; each item's Ask link (contract-chat.spec.ts) opens a chat instead.
  await expect(checklist.locator('a[href^="#finding-"]')).toHaveText(
    STUB_ANALYSIS_FLAGS.map(({ type }) => type),
  );
  for (const [index, { type }] of STUB_ANALYSIS_FLAGS.entries()) {
    await expect(checklist.getByRole("link", { name: type, exact: true })).toHaveAttribute(
      "href",
      `#finding-${index + 1}`,
    );
  }
  await expect(checklist.getByRole("listitem").filter({ hasText: STUB_QUESTION })).toHaveCount(1);
  await expect(onScreen(page.getByText(STUB_QUESTION, { exact: true }))).toHaveCount(1);
  await expect(onScreen(page.getByRole("heading", { name: "Questions to Ask" }))).toHaveCount(1);
  await expect(onScreen(page.getByText("No verified quotation", { exact: true }))).toHaveCount(2);
  await expect(onScreen(page.getByText(`LLM: Primary provider • ${STUB_MODEL}`, { exact: true }))).toBeVisible();
  const more = await openHeaderMenu(page, "More actions");
  await expect(more.getByRole("menuitem", { name: "Re-run Analysis" })).toBeEnabled();
  await closeHeaderMenu(page, "More actions");
}

// One theme is enough for this flow: a11y.spec.ts and the scan-only tests cover both themes, and
// the flows alternate between them so each theme still sees a share of the states.
for (const theme of ["dark"] as const) {
  test(`a contract uploaded on the dashboard is analysed by the model, and its cited findings load after a reload (${theme} theme)`, async ({
    page,
  }) => {
    const pageErrors = collectPageErrors(page);
    const violations = await recordCspViolations(page);
    await startInTheme(page, theme);
    const stamp = `${theme}-${Date.now()}`;
    const title = `E2E analysed contract ${stamp}`;
    // A line only this upload carries, so the stub's requests can be matched to this test (CI
    // retries and other themes analyse the same fixture).
    const reference = `Agreement reference: E2E-${stamp}.`;
    const contents = `${FIXTURE_TEXT}\n\n${reference}\n`;

    const id = await uploadThroughDashboard(page, title, contents);
    const card = page.getByRole("main").getByRole("link").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
    await card.click();
    await page.waitForURL(`${SIGNED_IN_ORIGIN}/contracts/${id}`);
    await expect(page.getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "No Analysis Yet" })).toBeVisible();

    // Start Analysis runs the real route against the stub; the page refreshes itself when it ends.
    const analysed = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/api/contracts/${id}/analyze`,
    );
    await page.getByRole("button", { name: "Start Analysis" }).click();
    expect((await analysed).status()).toBe(200);
    await expect(page.getByText("Analysis complete", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expectStubAnalysis(page);
    await expect(onScreen(page.getByText("ANALYZED", { exact: true }))).toBeVisible();

    // A finding's quotation opens the extracted text with that passage highlighted.
    const [first] = STUB_ANALYSIS_FLAGS;
    await page.getByRole("button", { name: "View matched quotation for finding 1" }).click();
    const source = page.getByRole("dialog", { name: "Extracted contract text" });
    await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
    await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(first.quote);
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();

    // So does the notice period's quotation of the clause stating it.
    await page.getByRole("button", { name: "View matched quotation of the notice-period clause" }).click();
    await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
    await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(STUB_NOTICE_QUOTE);
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();

    // So does renewal's quotation of the clause stating it.
    await page.getByRole("button", { name: "View matched quotation of the renewal clause" }).click();
    await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
    await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(STUB_RENEWAL_QUOTE);
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();

    // So does the payment's quotation of the clause stating its amount and frequency.
    await page.getByRole("button", { name: "View matched quotation of the payment clause" }).click();
    await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
    await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(STUB_PAYMENT_QUOTE);
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();

    // So does the term's quotation of the clause stating it.
    await page.getByRole("button", { name: "View matched quotation of the term clause" }).click();
    await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
    await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(STUB_TERM_QUOTE);
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();

    // So does the penalty's quotation of the clause stating it.
    await page.getByRole("button", { name: "View matched quotation of penalty 1" }).click();
    await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
    await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(STUB_PENALTY_QUOTE);
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();

    // So does each exit right's quotation of the clause stating it.
    for (const [index, quote] of [
      STUB_EITHER_EXIT_RIGHT_QUOTE,
      STUB_CLIENT_EXIT_RIGHT_QUOTE,
      STUB_UNCLEAR_EXIT_RIGHT_QUOTE,
    ].entries()) {
      await page.getByRole("button", { name: `View matched quotation of exit right ${index + 1}` }).click();
      await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
      await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(quote);
      await page.keyboard.press("Escape");
      await expect(source).toBeHidden();
    }

    // So does the Unclear exit right's button in Before you sign.
    await unclearGroup(page).getByRole("button", { name: UNCLEAR_QUOTATION_BUTTON }).click();
    await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
    await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(
      STUB_UNCLEAR_EXIT_RIGHT_QUOTE,
    );
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();

    // So does the fee's quotation of the clause stating it.
    await page.getByRole("button", { name: "View matched quotation of fee 1" }).click();
    await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
    await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(STUB_FEE_QUOTE);
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();

    // So does the obligation's quotation of the clause stating it.
    await page.getByRole("button", { name: "View matched quotation of obligation 1" }).click();
    await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
    await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(
      STUB_OBLIGATION_QUOTE,
    );
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();

    // And the key date's quotation of the clause stating it.
    await page.getByRole("button", { name: "View matched quotation of key date 1" }).click();
    await expect(source.getByText("Quotation matched in the analyzed text. Highlighted below.")).toBeVisible();
    await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toHaveText(
      STUB_KEY_DATE_QUOTE,
    );
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();

    // A fresh load reads the stored report back from the database.
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible();
    await expectStubAnalysis(page);
    await page.waitForLoadState("networkidle");

    // The Unclear exit right (`unclear-1`) offers SignLoop's own editable clarification draft,
    // closed by default. Opened, it is labelled as SignLoop's, quotes the clause, names the stub's
    // parties as the choices, and copies the edited text. The axe scan below runs with it open.
    const unclearName = `Exit right: ${STUB_UNCLEAR_EXIT_RIGHT}`;
    const draftToggle = unclearGroup(page).getByRole("button", {
      name: `Draft a clarification question on ${unclearName}`,
      exact: true,
    });
    await expect(draftToggle).toHaveAttribute("aria-expanded", "false");
    await expect(unclearGroup(page).getByText(CLARIFICATION_LABEL)).toHaveCount(0);
    await draftToggle.click();
    await expect(draftToggle).toHaveAttribute("aria-expanded", "true");
    await expect(unclearGroup(page).getByText(CLARIFICATION_LABEL, { exact: true })).toBeVisible();
    await expect(
      unclearGroup(page).getByRole("textbox", { name: `Subject of the clarification question on ${unclearName}` }),
    ).toHaveValue("Question before signing: who holds this right to end the agreement");
    const draftBody = unclearGroup(page).getByRole("textbox", {
      name: `Message of the clarification question on ${unclearName}`,
    });
    const prefilled = await draftBody.inputValue();
    expect(prefilled).toContain(`"${STUB_UNCLEAR_EXIT_RIGHT_QUOTE}"`);
    expect(prefilled).toContain(
      `Which party holds this right to end the agreement? Could you confirm whether it is ${STUB_OBLIGATION_OWNER}, ${STUB_PAYER} or both, and name that party in the clause?`,
    );
    const edited = `${prefilled}\n\nEdited before sending (${stamp}).`;
    await draftBody.fill(edited);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: SIGNED_IN_ORIGIN,
    });
    await unclearGroup(page)
      .getByRole("button", { name: `Copy clarification question on ${unclearName}`, exact: true })
      .click();
    await expect(
      unclearGroup(page).getByRole("button", { name: `Copied clarification question on ${unclearName}`, exact: true }),
    ).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      `Subject: Question before signing: who holds this right to end the agreement\n\n${edited}`,
    );
    // Kept apart from the analysis's draft emails.
    await expect(page.locator("#red-flags")).not.toContainText("Question before signing");

    await expectNoA11yViolations(page, { theme, structure: true });
    // One filled primary in the header; the Export and More menus pass axe while open.
    await expectHeaderActions(page, theme);

    // The downloaded brief carries the same labels and line, built from the page's data.
    const downloading = page.waitForEvent("download");
    await downloadBrief(page);
    const download = await downloading;
    expect(await download.failure()).toBeNull();
    const brief = await readFile((await download.path())!, "utf8");
    const obligationsBrief = brief.slice(brief.indexOf("## Obligations in the contract"));
    expect(obligationsBrief).toContain(
      "Who owes each obligation is this analysis's reading of the quoted clause; check it against the quotation.",
    );
    expect(obligationsBrief).toContain(`- ${STUB_OBLIGATION}\n  - **Owed by ${STUB_OBLIGATION_OWNER}**\n`);
    expect(obligationsBrief).toContain(
      `- ${STUB_UNQUOTED_OBLIGATION} (**No verified quotation**)\n  - **Unclear who owes this**\n`,
    );
    const paymentsBrief = brief.slice(
      brief.indexOf("## Payments and fees"),
      brief.indexOf("## Term, renewal and how it ends"),
    );
    expect(paymentsBrief).toContain(
      `- **Who pays:** Paid by ${STUB_PAYER} to ${STUB_PAYEE}\n  - ${PAYMENT_PARTIES_NOTE}\n`,
    );
    expect(paymentsBrief).toContain(
      `- **Fees:**\n  - ${STUB_FEE}\n    - **Paid by ${STUB_PAYER} to ${STUB_PAYEE}**\n`,
    );
    expect(paymentsBrief.split(PAYMENT_PARTIES_NOTE)).toHaveLength(2);
    const termBrief = brief.slice(
      brief.indexOf("## Term, renewal and how it ends"),
      brief.indexOf("## Obligations in the contract"),
    );
    expect(termBrief).toContain(
      `  - Penalties: ${PAYMENT_PARTIES_NOTE}\n    - ${STUB_PENALTY}\n      - **Paid by ${STUB_PAYER}**\n`,
    );
    expect(termBrief.split(PAYMENT_PARTIES_NOTE)).toHaveLength(2);
    expect(termBrief).toContain(
      `  - How to cancel: Written notice before the end of the current term.\n  - Ways to end it: ${EXIT_RIGHTS_NOTE}\n    - ${STUB_EITHER_EXIT_RIGHT}\n      - **Either party**\n`,
    );
    expect(termBrief).toContain(`    - ${STUB_CLIENT_EXIT_RIGHT}\n      - **Held by ${STUB_PAYER}**\n`);
    expect(termBrief).toContain(`    - ${STUB_UNCLEAR_EXIT_RIGHT}\n      - **Unclear who holds this right**\n`);
    expect(termBrief.split(EXIT_RIGHTS_NOTE)).toHaveLength(2);
    // Before you sign lists the Unclear exit right under the page's heading, citing its section.
    const clarifyBrief = brief.slice(
      brief.indexOf("## Before you sign: what to clarify"),
      brief.indexOf("## Payments and fees"),
    );
    expect(clarifyBrief).toContain(
      `### ${UNCLEAR_GROUP}\n\n- **Exit right:** ${STUB_UNCLEAR_EXIT_RIGHT} (Unclear who holds this right; quoted under Term, renewal and how it ends)\n  - Question to send (SignLoop's template): Which party holds this right to end the agreement?\n`,
    );
    // Only the question: the edited draft and its message never reach the brief.
    expect(brief).not.toContain("I'm reviewing the draft agreement");
    expect(brief).not.toContain(`Edited before sending (${stamp}).`);
    expect(clarifyBrief.indexOf("### Stated without a verified quotation")).toBeLessThan(
      clarifyBrief.indexOf(`### ${UNCLEAR_GROUP}`),
    );

    // A finding's link in Before you sign goes to that finding in the Findings and draft emails card,
    // opening the card when it is collapsed and moving focus to the finding.
    const second = STUB_ANALYSIS_FLAGS[1];
    await sectionToggle(page, "red-flags").click();
    await expect(sectionToggle(page, "red-flags")).toHaveAttribute("aria-expanded", "false");
    await page
      .getByRole("region", { name: "Before you sign: what to clarify" })
      .getByRole("link", { name: second.type, exact: true })
      .click();
    await expect(page).toHaveURL(`${SIGNED_IN_ORIGIN}/contracts/${id}#finding-2`);
    const target = page.locator("#red-flags").locator("#finding-2");
    await expect(sectionToggle(page, "red-flags")).toHaveAttribute("aria-expanded", "true");
    await expect(target).toContainText(second.explanation);
    await expect(target).toBeInViewport();
    await expect(target).toBeFocused();

    // One report is stored, from the stub, and every finding kept its verified citation.
    const response = await page.request.get(`/api/contracts/${id}`);
    expect(response.status()).toBe(200);
    const stored = (await response.json()) as StoredContract;
    expect(stored.status).toBe("ANALYZED");
    expect(stored.analyses).toHaveLength(1);
    expect(stored.analyses[0]).toMatchObject({ llmModel: STUB_MODEL, llmProvider: "primary-openai-compatible" });
    expect(stored.analyses[0]!.resultJson.red_flags?.map((flag) => flag.citation)).toEqual(
      STUB_ANALYSIS_FLAGS.map(({ quote }) => expect.objectContaining({ status: "verified", quote })),
    );
    expect(stored.analyses[0]!.resultJson.summary?.cancellation?.notice_citation).toMatchObject({
      status: "verified",
      quote: STUB_NOTICE_QUOTE,
    });
    expect(stored.analyses[0]!.resultJson.summary?.renewal?.renewal_citation).toMatchObject({
      status: "verified",
      quote: STUB_RENEWAL_QUOTE,
    });
    expect(stored.analyses[0]!.resultJson.summary?.payments?.payment_citation).toMatchObject({
      status: "verified",
      quote: STUB_PAYMENT_QUOTE,
    });
    expect(stored.analyses[0]!.resultJson.summary?.term?.term_citation).toMatchObject({
      status: "verified",
      quote: STUB_TERM_QUOTE,
    });
    expect(stored.analyses[0]!.resultJson.summary?.cancellation?.penalty_citations).toEqual([
      {
        penalty: STUB_PENALTY,
        citation: expect.objectContaining({ status: "verified", quote: STUB_PENALTY_QUOTE }),
      },
    ]);

    expect(stored.analyses[0]!.resultJson.summary?.payments?.fee_citations).toEqual([
      {
        fee: STUB_FEE,
        citation: expect.objectContaining({ status: "verified", quote: STUB_FEE_QUOTE }),
      },
    ]);
    expect(stored.analyses[0]!.resultJson.obligation_citations).toEqual([
      {
        obligation: STUB_OBLIGATION,
        citation: expect.objectContaining({ status: "verified", quote: STUB_OBLIGATION_QUOTE }),
      },
    ]);
    expect(stored.analyses[0]!.resultJson.obligation_attributions).toEqual([
      { obligation: STUB_OBLIGATION, owed_by: STUB_OBLIGATION_OWNER },
      { obligation: STUB_UNQUOTED_OBLIGATION, owed_by: null },
    ]);
    expect(stored.analyses[0]!.resultJson.key_date_citations).toEqual([
      {
        ...STUB_KEY_DATE,
        citation: expect.objectContaining({ status: "verified", quote: STUB_KEY_DATE_QUOTE }),
      },
    ]);
    expect(stored.analyses[0]!.resultJson.payment_parties).toEqual({
      paid_by: STUB_PAYER,
      paid_to: STUB_PAYEE,
    });
    expect(stored.analyses[0]!.resultJson.summary?.payments?.fee_parties).toEqual([
      { fee: STUB_FEE, paid_by: STUB_PAYER, paid_to: STUB_PAYEE },
    ]);
    expect(stored.analyses[0]!.resultJson.summary?.cancellation?.penalty_parties).toEqual([
      { penalty: STUB_PENALTY, paid_by: STUB_PAYER, paid_to: null },
    ]);
    expect(stored.analyses[0]!.resultJson.summary?.cancellation?.exit_rights).toEqual([
      STUB_EITHER_EXIT_RIGHT,
      STUB_CLIENT_EXIT_RIGHT,
      STUB_UNCLEAR_EXIT_RIGHT,
    ]);
    expect(stored.analyses[0]!.resultJson.summary?.cancellation?.exit_right_citations).toEqual([
      {
        exit_right: STUB_EITHER_EXIT_RIGHT,
        citation: expect.objectContaining({ status: "verified", quote: STUB_EITHER_EXIT_RIGHT_QUOTE }),
      },
      {
        exit_right: STUB_CLIENT_EXIT_RIGHT,
        citation: expect.objectContaining({ status: "verified", quote: STUB_CLIENT_EXIT_RIGHT_QUOTE }),
      },
      {
        exit_right: STUB_UNCLEAR_EXIT_RIGHT,
        citation: expect.objectContaining({ status: "verified", quote: STUB_UNCLEAR_EXIT_RIGHT_QUOTE }),
      },
    ]);
    expect(stored.analyses[0]!.resultJson.summary?.cancellation?.exit_right_holders).toEqual([
      { exit_right: STUB_EITHER_EXIT_RIGHT, held_by: "either" },
      { exit_right: STUB_CLIENT_EXIT_RIGHT, held_by: STUB_PAYER },
      { exit_right: STUB_UNCLEAR_EXIT_RIGHT, held_by: null },
    ]);

    // The stub received exactly one analysis request for this contract, carrying its text.
    const received = (await stubRequests(page)).filter((request) => request.question.includes(reference));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ model: STUB_MODEL, kind: "analysis" });
    expect(received[0]!.question).toContain(contents.trim());

    expectNoCspViolations(violations, `an analysed contract page (${theme} theme)`);
    expect(pageErrors).toEqual([]);
  });
}

// One theme is enough for this flow: a11y.spec.ts and the scan-only tests cover both themes, and
// the flows alternate between them so each theme still sees a share of the states.
for (const theme of ["light"] as const) {
  test(`the owner says which party they are in one click, sees the obligations grouped by it and the payment from their side after a reload and in the brief, and clears it (${theme} theme)`, async ({
    page,
  }) => {
    const pageErrors = collectPageErrors(page);
    const violations = await recordCspViolations(page);
    await startInTheme(page, theme);
    const stamp = `party-${theme}-${Date.now()}`;
    const title = `E2E party contract ${stamp}`;
    const reference = `Agreement reference: E2E-${stamp}.`;
    const id = await uploadThroughDashboard(page, title, `${FIXTURE_TEXT}\n\n${reference}\n`);
    await page.goto(`/contracts/${id}`);
    const card = page.getByRole("region", { name: "Which party are you?" });
    const choices = card.getByRole("group", { name: "Which party are you?" }).getByRole("button");

    // Before an analysis there is nothing to pick from.
    await expect(card.getByText(/appears once an analysis names the parties/)).toBeVisible();
    await expect(choices).toHaveCount(0);

    // A jurisdiction confirmed before the analysis: the analysis runs with it, so no re-run is
    // needed and the Jurisdiction card is compact from the start, below the full party card.
    const jurisdiction = page.locator("#jurisdiction");
    const setJurisdiction = async (region: string, button: string) => {
      await jurisdiction.getByRole("button", { name: button }).click();
      await jurisdiction.getByLabel("Jurisdiction").fill(region);
      await jurisdiction.getByRole("button", { name: "Save jurisdiction" }).click();
      await expect(jurisdiction).toContainText(`Confirmed jurisdiction: ${region}`);
      await expect(jurisdiction.getByRole("button", { name: "Change jurisdiction" })).toBeFocused();
    };
    await setJurisdiction("England and Wales", "Set jurisdiction");
    await expect(jurisdiction).toHaveAttribute("data-compact", "");
    await expect(card).not.toHaveAttribute("data-compact");

    const analysed = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/api/contracts/${id}/analyze`,
    );
    await page.getByRole("button", { name: "Start Analysis" }).click();
    expect((await analysed).status()).toBe(200);
    await expect(page.getByText("Analysis complete", { exact: true })).toBeVisible({ timeout: 30_000 });

    // One button per party the stub's analysis names; nobody is "you" until one is picked.
    await expect(choices).toHaveText([STUB_OBLIGATION_OWNER, "The Client"]);
    await expect(card.getByText(/You are/)).toHaveCount(0);
    await page.waitForLoadState("networkidle");
    // The "Analysis complete" toast, stacked over the jurisdiction's, is measured once it has faded in.
    await waitForAnimations(page);
    await expectNoA11yViolations(page, { theme });

    // One click confirms it.
    const saving = page.waitForRequest(
      (request) =>
        request.method() === "PATCH" && new URL(request.url()).pathname === `/api/contracts/${id}`,
    );
    // Until then, "Obligations in the contract" is the flat list with a label on each obligation. The
    // card loads collapsed behind its count; open it to read the list.
    await openSection(page, "obligations");
    const obligations = page.getByRole("region", { name: "Obligations in the contract" });
    const groupHeadings = obligations.getByRole("heading", { level: 3 });
    const obligationGroup = (heading: string) =>
      obligations
        .locator("section")
        .filter({ has: page.getByRole("heading", { level: 3, name: heading, exact: true }) });
    await expect(groupHeadings).toHaveCount(0);
    await expect(obligations.getByText(`Owed by ${STUB_OBLIGATION_OWNER}`, { exact: true })).toBeVisible();

    await choices.filter({ hasText: STUB_OBLIGATION_OWNER }).click();
    expect((await saving).postDataJSON()).toEqual({ party: STUB_OBLIGATION_OWNER });
    await expect(card.getByRole("status")).toHaveText(`You are ${STUB_OBLIGATION_OWNER}.`);
    await expect(choices).toHaveCount(0);
    // Settled, the card is compact: the saved line, Change party and Clear party. Change party opens
    // the picker in place, and Cancel closes it again with nothing saved.
    await expect(card).toHaveAttribute("data-compact", "");
    await expect(card.getByRole("button")).toHaveText(["Change party", "Clear party"]);
    await expect(card.getByRole("button", { name: "Change party" })).toBeFocused();
    await card.getByRole("button", { name: "Change party" }).click();
    await expect(card).not.toHaveAttribute("data-compact");
    await expect(choices).toHaveText([STUB_OBLIGATION_OWNER, "The Client"]);
    await card.getByRole("button", { name: "Cancel" }).click();
    await expect(card).toHaveAttribute("data-compact", "");
    await expect(card.getByRole("button", { name: "Change party" })).toBeFocused();

    // The analysis ran with the confirmed jurisdiction, so that card is compact too: one line and
    // Change jurisdiction, sharing the party card's row.
    const box = async (locator: typeof card) => (await locator.boundingBox())!;
    await expect(jurisdiction).toHaveAttribute("data-compact", "");
    await expect(jurisdiction.getByRole("button")).toHaveText(["Change jurisdiction"]);
    expect((await box(jurisdiction)).y).toBe((await box(card)).y);
    expect((await box(jurisdiction)).x).toBeGreaterThan((await box(card)).x);
    // Another jurisdiction than the analysis ran with: the re-run notice keeps that card full, on
    // its own row below the compact party card. Confirming the first one again settles it.
    await setJurisdiction("Scotland", "Change jurisdiction");
    await expect(jurisdiction).not.toHaveAttribute("data-compact");
    await expect(jurisdiction.getByRole("status")).toContainText(
      "This analysis compared terms with England and Wales. Re-run it to compare terms with typical practice in Scotland.",
    );
    await expect(
      jurisdiction.getByRole("button", { name: "Re-run analysis with Scotland" }),
    ).toBeVisible();
    expect((await box(jurisdiction)).y).toBeGreaterThan((await box(card)).y + (await box(card)).height);
    await page.waitForLoadState("networkidle");
    // The "Jurisdiction confirmed" toast is measured once it has faded in.
    await waitForAnimations(page);
    await expectNoA11yViolations(page, { theme });
    await setJurisdiction("England and Wales", "Change jurisdiction");
    await expect(jurisdiction).toHaveAttribute("data-compact", "");
    await expect(jurisdiction.getByRole("status")).toHaveCount(0);
    // The stub's first party is the payee, so the payment and the fee say the payer pays you. The
    // penalty's quotation names no payee, so it still names its payer.
    await expectWhoPays(page, `${STUB_PAYER} pays you`);
    await expectFeeWhoPays(page, `${STUB_PAYER} pays you`);
    await expectPenaltyWhoPays(page, `Paid by ${STUB_PAYER}`);
    // The early exit is the Client's right, not yours; the renewal right is either party's, yours too.
    await expectExitRightHolders(page, "Either party, including you", `${STUB_PAYER} holds this right`);

    // The obligations regroup at once: the quoted one the stub's first party owes is what you deliver,
    // the unquoted one is unclear, and each keeps its quotation or marker. The stub names no other
    // party as owing anything, so there is no "What you receive".
    const expectGrouped = async () => {
      await expect(
        obligations.getByText(`Grouped by the party you confirmed: ${STUB_OBLIGATION_OWNER}.`, { exact: true }),
      ).toBeVisible();
      await expect(groupHeadings).toHaveText(["What you deliver", "Unclear who owes this"]);
      const deliver = obligationGroup("What you deliver").getByRole("listitem");
      await expect(deliver).toHaveCount(1);
      await expect(deliver.getByText(STUB_OBLIGATION, { exact: true })).toBeVisible();
      await expect(
        deliver.locator("blockquote").filter({ hasText: new RegExp(`^“${escapeRegExp(STUB_OBLIGATION_QUOTE)}”$`) }),
      ).toHaveCount(1);
      await expect(deliver.getByRole("button", { name: "View matched quotation of obligation 1" })).toBeVisible();
      const unclear = obligationGroup("Unclear who owes this").getByRole("listitem");
      await expect(unclear).toHaveCount(1);
      await expect(unclear.getByText(STUB_UNQUOTED_OBLIGATION, { exact: true })).toBeVisible();
      await expect(unclear.getByText("No verified quotation", { exact: true })).toBeVisible();
      await expect(obligations.getByRole("listitem")).toHaveCount(2);
    };
    await expectGrouped();
    // "Your side" puts the party's side together near the top: after the party and Jurisdiction cards,
    // before Before you sign.
    await expect(onScreen(page.getByRole("heading", { level: 2 }))).toContainText([
      "Which party are you?",
      "Your side",
      "Before you sign: what to clarify",
    ]);
    await expectPayeeYourSide(page);

    // It is stored: a fresh load and the API both show it, and the obligations stay grouped.
    await page.reload();
    await expect(card.getByRole("status")).toHaveText(`You are ${STUB_OBLIGATION_OWNER}.`);
    const stored = await page.request.get(`/api/contracts/${id}`);
    expect(await stored.json()).toMatchObject({ confirmedParty: STUB_OBLIGATION_OWNER });
    await openSection(page, "obligations");
    await expectGrouped();
    await expectPayeeYourSide(page);
    await page.waitForLoadState("networkidle");
    await expectNoA11yViolations(page, { theme, structure: true });

    // The downloaded brief names the party and has the same groups, in the same order.
    const downloading = page.waitForEvent("download");
    await downloadBrief(page);
    const download = await downloading;
    expect(await download.failure()).toBeNull();
    const brief = await readFile((await download.path())!, "utf8");
    expect(brief).toContain(`- **Your party:** ${STUB_OBLIGATION_OWNER} (confirmed by you)\n`);
    const obligationsBrief = brief.slice(brief.indexOf("## Obligations in the contract"));
    expect(obligationsBrief).toContain(`Grouped by the party you confirmed: ${STUB_OBLIGATION_OWNER}.\n`);
    expect(obligationsBrief).toContain(`### What you deliver\n\n- ${STUB_OBLIGATION}\n`);
    expect(obligationsBrief).toContain(
      `### Unclear who owes this\n\n- ${STUB_UNQUOTED_OBLIGATION} (**No verified quotation**)\n`,
    );
    expect(obligationsBrief.indexOf("### What you deliver")).toBeLessThan(
      obligationsBrief.indexOf("### Unclear who owes this"),
    );
    expect(obligationsBrief).not.toContain("What you receive");
    expect(brief).toContain(`- **Who pays:** ${STUB_PAYER} pays you\n`);
    expect(brief).toContain(`  - ${STUB_FEE}\n    - **${STUB_PAYER} pays you**\n`);
    expect(brief).toContain(`    - ${STUB_PENALTY}\n      - **Paid by ${STUB_PAYER}**\n`);
    expect(brief).toContain(`    - ${STUB_EITHER_EXIT_RIGHT}\n      - **Either party, including you**\n`);
    expect(brief).toContain(`    - ${STUB_CLIENT_EXIT_RIGHT}\n      - **${STUB_PAYER} holds this right**\n`);
    // "Your side" follows Jurisdiction and comes before "Before you sign", citing the sections.
    const yourSideBrief = brief.slice(
      brief.indexOf("## Your side"),
      brief.indexOf("## Before you sign: what to clarify"),
    );
    expect(brief.indexOf("## Jurisdiction")).toBeLessThan(brief.indexOf("## Your side"));
    expect(yourSideBrief).toContain(
      `### What you deliver\n\n- ${STUB_OBLIGATION} (quoted under Obligations in the contract)\n`,
    );
    expect(yourSideBrief).toContain(`  - **${STUB_PAYER} pays you**\n`);
    expect(yourSideBrief).toContain(
      `### How you can exit\n\n- ${STUB_EITHER_EXIT_RIGHT} (quoted under Term, renewal and how it ends)\n`,
    );

    // Clear removes it, the choice is offered again, and the flat list is back without a reload.
    await card.getByRole("button", { name: "Clear party" }).click();
    await expect(choices).toHaveText([STUB_OBLIGATION_OWNER, "The Client"]);
    await expect(card).not.toHaveAttribute("data-compact");
    await expect(card.getByText(/You are/)).toHaveCount(0);
    await expect(groupHeadings).toHaveCount(0);
    await expect(obligations.getByText(/Grouped by/)).toHaveCount(0);
    await expect(obligations.getByText(`Owed by ${STUB_OBLIGATION_OWNER}`, { exact: true })).toBeVisible();
    await expect(obligations.getByText("Unclear who owes this", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Your side" })).toHaveCount(0);
    const cleared = await page.request.get(`/api/contracts/${id}`);
    expect(await cleared.json()).toMatchObject({ confirmedParty: null, partyConfirmedAt: null });
    await expectWhoPays(page, `Paid by ${STUB_PAYER} to ${STUB_PAYEE}`);
    await expectFeeWhoPays(page, `Paid by ${STUB_PAYER} to ${STUB_PAYEE}`);
    await expectPenaltyWhoPays(page, `Paid by ${STUB_PAYER}`);
    await expectExitRightHolders(page, "Either party", `Held by ${STUB_PAYER}`);
    await page.waitForLoadState("networkidle");
    await expectNoA11yViolations(page, { theme });

    // Confirming the payer instead: the payment says you pay the payee and the penalty "You pay
    // this", with no reload and after one, and so does the brief.
    await choices.filter({ hasText: STUB_PAYER }).click();
    await expect(card.getByRole("status")).toHaveText(`You are ${STUB_PAYER}.`);
    await expectWhoPays(page, `You pay ${STUB_PAYEE}`);
    await expectFeeWhoPays(page, `You pay ${STUB_PAYEE}`);
    await expectPenaltyWhoPays(page, "You pay this");
    await expectExitRightHolders(page, "Either party, including you", "You hold this right");
    await page.reload();
    await expect(card.getByRole("status")).toHaveText(`You are ${STUB_PAYER}.`);
    await expectWhoPays(page, `You pay ${STUB_PAYEE}`);
    await expectFeeWhoPays(page, `You pay ${STUB_PAYEE}`);
    await expectPenaltyWhoPays(page, "You pay this");
    await expectExitRightHolders(page, "Either party, including you", "You hold this right");
    // The payer's side: what you pay, and both exit rights are yours.
    const payerSide = page.getByRole("region", { name: "Your side" });
    await expect(payerSide.getByRole("heading", { level: 3 })).toHaveText([
      "What you receive",
      "What you pay",
      "How you can exit",
    ]);
    await expect(payerSide.getByText(`You pay ${STUB_PAYEE}`, { exact: true })).toHaveCount(2);
    await expect(payerSide.getByText("You pay this", { exact: true })).toBeVisible();
    const payerDownloading = page.waitForEvent("download");
    await downloadBrief(page);
    const payerDownload = await payerDownloading;
    expect(await payerDownload.failure()).toBeNull();
    const payerBrief = await readFile((await payerDownload.path())!, "utf8");
    expect(payerBrief).toContain(
      `- **Who pays:** You pay ${STUB_PAYEE}\n  - ${PAYMENT_PARTIES_NOTE}\n`,
    );
    expect(payerBrief).toContain(`  - ${STUB_FEE}\n    - **You pay ${STUB_PAYEE}**\n`);
    expect(payerBrief).toContain(
      `  - Penalties: ${PAYMENT_PARTIES_NOTE}\n    - ${STUB_PENALTY}\n      - **You pay this**\n`,
    );
    expect(payerBrief).toContain(`    - ${STUB_CLIENT_EXIT_RIGHT}\n      - **You hold this right**\n`);
    await page.waitForLoadState("networkidle");
    await expectNoA11yViolations(page, { theme });

    expectNoCspViolations(violations, `the party card (${theme} theme)`);
    expect(pageErrors).toEqual([]);
  });
}
