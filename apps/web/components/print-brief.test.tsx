import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { marked, type Tokens } from "marked";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BriefSource } from "@/components/download-brief";
import { usePrintBrief } from "@/components/print-brief";
import { renderAnalysisBriefMarkdown } from "@/lib/analysis-brief";
import { clarifyBeforeSigning } from "@/lib/analysis-clarify";
import { clarifyChecklistKeys } from "@/lib/clarify-keys";
import type { DraftComparison } from "@/lib/draft-comparison";
import { NOT_A_REDLINE, PARTIAL_COMPARISON_DETAIL } from "@/lib/draft-comparison-labels";
import type { AnalysisResult } from "@/lib/schemas";

const mocks = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
const REVISION = `sha256:${"a".repeat(64)}`;
const SOURCE = {
  contract_id: CONTRACT_ID,
  revision: REVISION,
  index_unit: "unicode-code-points" as const,
};

const CONTRACT = {
  id: CONTRACT_ID,
  title: "Gym membership",
  status: "ANALYZED",
  extractionWarning: "Scanned pages were read with OCR.",
};

const RESULT: Partial<AnalysisResult> = {
  source: SOURCE,
  risk_badge: "MEDIUM",
  coverage_notices: ["Only part of this contract was analysed."],
  comparison_jurisdiction: "England and Wales",
  key_points: ["Renews every year."],
  summary: {
    what_it_is: "A gym membership agreement.",
    payments: { amount: "£45", frequency: "Monthly", fees: [] },
    term: { start: null, end: null, minimum_term: "12 months" },
    renewal: { auto_renew: true, renewal_period: "12 months" },
    cancellation: {
      how: "Write to the club.",
      notice_period_days: 30,
      notice_period_text: null,
      penalties: [],
    },
  },
  red_flags: [
    {
      type: "Auto-renewal",
      severity: 7,
      explanation: "The contract renews for a further year unless cancelled.",
      where: "Clause 9.2",
      evidence: { quote: "shall renew automatically", segment: "section-2" },
      citation: {
        ...SOURCE,
        status: "verified",
        quote: "shall renew automatically",
        start: 100,
        end: 125,
      },
      confidence: 80,
    },
  ],
  next_actions: {
    questions_to_ask: ["Can I cancel early?"],
    email_templates: [{ subject: "Cancellation", body: "Dear club,\nI wish to cancel." }],
  },
  disclaimer: "This is an AI analysis, not legal advice.",
};

const ANALYSIS = {
  createdAt: "2026-10-29T10:00:00Z",
  riskBadge: "MEDIUM",
  resultJson: RESULT,
};

const BUTTON = { name: "Print brief" };

// The page puts `print` on a menu item and renders `brief` outside the menu; a plain button
// exercises the same handler.
function PrintBrief(props: BriefSource) {
  const { print, brief } = usePrintBrief(props);
  return (
    <>
      {print ? (
        <button type="button" onClick={print}>
          Print brief
        </button>
      ) : null}
      {brief}
    </>
  );
}

// The brief gives the analysis time in the viewer's local zone, so these tests set the zone instead
// of inheriting the host's. Kiritimati (UTC+14) puts ANALYSIS.createdAt on the next calendar day,
// which a run in UTC could not tell apart from formatting in UTC. Worker threads cannot change the
// process timezone via TZ, so we also default Intl.DateTimeFormat's omitted timeZone to TIME_ZONE.
const TIME_ZONE = "Pacific/Kiritimati";
const RealDateTimeFormat = Intl.DateTimeFormat;

function printedBrief(): HTMLElement {
  const articles = document.body.querySelectorAll<HTMLElement>(":scope > [data-print-brief]");
  expect(articles).toHaveLength(1);
  return articles[0]!;
}

// The Markdown renderer is a chunk of its own (`next/dynamic`): the article is there at once, and its
// content once that chunk has loaded.
async function loadedBrief(): Promise<HTMLElement> {
  await waitFor(() => expect(printedBrief().querySelector("h1")).not.toBeNull());
  return printedBrief();
}

function headingsOf(element: HTMLElement): string[] {
  return Array.from(element.querySelectorAll("h1, h2, h3, h4, h5, h6")).map(
    (heading) => `${heading.tagName.toLowerCase()} ${heading.textContent}`,
  );
}

describe("usePrintBrief", () => {
  const fetchMock = vi.fn();
  const printMock = vi.fn();

  beforeAll(() => {
    vi.stubEnv("TZ", TIME_ZONE);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    fetchMock.mockReset();
    printMock.mockReset();
    mocks.toast.error.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("print", printMock);
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      return new RealDateTimeFormat(locales, {
        ...options,
        timeZone: options?.timeZone ?? TIME_ZONE,
      });
    } as typeof Intl.DateTimeFormat);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders nothing until an analysis exists", () => {
    const { rerender } = render(<PrintBrief contract={CONTRACT} analysis={null} />);
    expect(screen.queryByRole("button", BUTTON)).not.toBeInTheDocument();
    expect(document.body.querySelector("[data-print-brief]")).toBeNull();

    rerender(<PrintBrief contract={CONTRACT} analysis={{ ...ANALYSIS, resultJson: null }} />);
    expect(screen.queryByRole("button", BUTTON)).not.toBeInTheDocument();
    expect(document.body.querySelector("[data-print-brief]")).toBeNull();

    rerender(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} />);
    expect(screen.getByRole("button", BUTTON)).toBeInTheDocument();
    printedBrief();
  });

  it("puts the brief directly under <body>, hidden on screen and shown in print", () => {
    const { container } = render(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} />);
    const brief = printedBrief();
    // Outside the app's tree, so the print styles can hide every other child of <body>.
    expect(container.contains(brief)).toBe(false);
    expect(brief).toHaveClass("hidden", "print:block", "print-brief");
  });

  it("prints the same sections as the Markdown brief", async () => {
    render(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} />);
    const brief = await loadedBrief();

    const { markdown } = renderAnalysisBriefMarkdown({ contract: CONTRACT, analysis: ANALYSIS });
    const expected = marked
      .lexer(markdown)
      .filter((token): token is Tokens.Heading => token.type === "heading")
      .map((token) => `h${token.depth} ${token.text}`);
    expect(expected).toEqual(
      expect.arrayContaining([
        "h1 Decision brief: Gym membership",
        "h2 Overview",
        "h2 Coverage",
        "h2 Jurisdiction",
        "h2 Before you sign: what to clarify",
        "h2 Payments and fees",
        "h2 Term, renewal and how it ends",
        "h2 Obligations in the contract",
        "h2 Key dates",
        "h2 Findings and draft emails",
        "h3 Findings",
        "h3 Draft emails",
      ]),
    );
    // The level-2 sections, in the decision order, with Before you sign right after Jurisdiction.
    expect(headingsOf(brief).filter((heading) => heading.startsWith("h2 "))).toEqual([
      "h2 Overview",
      "h2 Coverage",
      "h2 Jurisdiction",
      "h2 Before you sign: what to clarify",
      "h2 Payments and fees",
      "h2 Term, renewal and how it ends",
      "h2 Obligations in the contract",
      "h2 Key dates",
      "h2 Findings and draft emails",
    ]);
    expect(headingsOf(brief)).toEqual(expected);

    // Report identity, coverage and jurisdiction.
    expect(brief).toHaveTextContent("Contract: Gym membership");
    expect(brief).toHaveTextContent("Analyzed: Oct 30, 2026 00:00");
    expect(brief).toHaveTextContent("Risk level: MEDIUM");
    expect(brief).toHaveTextContent(`Source revision: ${REVISION}`);
    expect(brief).toHaveTextContent("Text extraction: Scanned pages were read with OCR.");
    expect(brief).toHaveTextContent("Only part of this contract was analysed.");
    expect(brief).toHaveTextContent("Confirmed: England and Wales (confirmed when this analysis ran).");
    // The finding's source quotation, as a quotation.
    expect(brief).toHaveTextContent("Verified quotation");
    const quote = brief.querySelector("blockquote");
    expect(quote).toHaveTextContent("shall renew automatically");
    // Draft email bodies keep their line breaks.
    expect(brief.querySelector("pre")).toHaveTextContent("Dear club, I wish to cancel.");
    expect(brief).toHaveTextContent("No new analysis was run to produce this brief.");
    expect(brief).not.toHaveTextContent("Earlier analysis.");
  });

  it("prints each fee under Payments and fees with its own quotation, or marks it", async () => {
    const lateClause = "A late fee of £10 applies to payments made after the 5th.";
    const withFees = {
      ...ANALYSIS,
      resultJson: {
        ...RESULT,
        summary: {
          ...RESULT.summary!,
          payments: {
            amount: "£45",
            frequency: "Monthly",
            fees: ["Late fee of £10", "Joining fee of £20"],
            fee_citations: [
              {
                fee: "Late fee of £10",
                citation: { ...SOURCE, status: "verified" as const, quote: lateClause, start: 300, end: 357 },
              },
            ],
          },
        },
      },
    };
    render(<PrintBrief contract={CONTRACT} analysis={withFees} />);
    const brief = await loadedBrief();
    const fees = Array.from(brief.querySelectorAll("li")).find((item) =>
      item.firstChild?.textContent?.startsWith("Fees:"),
    );
    expect(fees).toBeDefined();
    const [late, joining] = Array.from(fees!.querySelectorAll(":scope > ul > li"));
    expect(late).toHaveTextContent("Late fee of £10");
    expect(late!.querySelector("blockquote")).toHaveTextContent(lateClause);
    expect(joining).toHaveTextContent("Joining fee of £20 (No verified quotation)");
    expect(joining!.querySelector("blockquote")).toBeNull();
  });

  it("prints SignLoop's template question under each Unclear item in Before you sign", async () => {
    const exitRight = "End the membership on one month's notice";
    const exitClause = "This membership may be ended on one month's notice.";
    const withUnclear = {
      ...ANALYSIS,
      resultJson: {
        ...RESULT,
        parties: ["Riverside Club", "The Member"],
        summary: {
          ...RESULT.summary!,
          cancellation: {
            ...RESULT.summary!.cancellation,
            exit_rights: [exitRight],
            exit_right_citations: [
              {
                exit_right: exitRight,
                citation: { ...SOURCE, status: "verified" as const, quote: exitClause, start: 400, end: 451 },
              },
            ],
            exit_right_holders: [{ exit_right: exitRight, held_by: null }],
          },
        },
      } as Partial<AnalysisResult>,
    };
    render(<PrintBrief contract={CONTRACT} analysis={withUnclear} />);
    const heading = Array.from((await loadedBrief()).querySelectorAll("h3")).find(
      (item) => item.textContent === "Unclear who owes, pays or holds this",
    );
    const [item] = Array.from(heading!.nextElementSibling!.querySelectorAll(":scope > li"));
    expect(item).toHaveTextContent(`Exit right: ${exitRight}`);
    expect(item!.querySelector(":scope > ul > li")).toHaveTextContent(
      "Question to send (SignLoop's template): Which party holds this right to end the agreement?",
    );
    // Only the question: the template's message never reaches the brief, nor the draft emails.
    expect(printedBrief()).not.toHaveTextContent("I'm reviewing the draft agreement");
    expect(printedBrief().querySelector("pre")).toHaveTextContent("Dear club, I wish to cancel.");
  });

  it("prints each obligation with its own quotation, or marks it", async () => {
    const payClause = "The Member pays the monthly dues by direct debit.";
    const withObligations = {
      ...ANALYSIS,
      resultJson: {
        ...RESULT,
        obligations: ["Pay monthly dues", "Return club kit when leaving"],
        obligation_citations: [
          {
            obligation: "Pay monthly dues",
            citation: { ...SOURCE, status: "verified" as const, quote: payClause, start: 200, end: 249 },
          },
        ],
      },
    };
    render(<PrintBrief contract={CONTRACT} analysis={withObligations} />);
    const heading = Array.from((await loadedBrief()).querySelectorAll("h2")).find(
      (item) => item.textContent === "Obligations in the contract",
    );
    // A note that the analysis does not say who owes each obligation, then the list.
    const note = heading?.nextElementSibling;
    expect(note).toHaveTextContent("This analysis does not record which party owes each obligation.");
    expect(note?.nextElementSibling?.tagName).toBe("UL");
    const [pay, kit] = Array.from(note!.nextElementSibling!.querySelectorAll(":scope > li"));
    expect(pay).toHaveTextContent("Pay monthly dues");
    expect(pay!.querySelector("blockquote")).toHaveTextContent(payClause);
    expect(kit).toHaveTextContent("Return club kit when leaving (No verified quotation)");
    expect(kit!.querySelector("blockquote")).toBeNull();
  });

  it("prints each key date with its own quotation, or marks it", async () => {
    const renewalClause = "The membership renews on 31 December 2026 for a further year.";
    const withDates = {
      ...ANALYSIS,
      resultJson: {
        ...RESULT,
        key_dates: [
          { type: "RENEWAL" as const, date: "2026-12-31", derived_from: null },
          { type: "NOTICE_CUTOFF" as const, date: "2026-12-31", derived_from: "Same day as renewal" },
        ],
        key_date_citations: [
          {
            type: "RENEWAL" as const,
            date: "2026-12-31",
            citation: { ...SOURCE, status: "verified" as const, quote: renewalClause, start: 200, end: 200 + renewalClause.length },
          },
        ],
      },
    };
    render(<PrintBrief contract={CONTRACT} analysis={withDates} />);
    const heading = Array.from((await loadedBrief()).querySelectorAll("h2")).find(
      (item) => item.textContent === "Key dates",
    );
    expect(heading?.nextElementSibling?.tagName).toBe("UL");
    const [renewal, cutoff] = Array.from(heading!.nextElementSibling!.querySelectorAll(":scope > li"));
    expect(renewal).toHaveTextContent("Renewal: 2026-12-31");
    expect(renewal!.querySelector("blockquote")).toHaveTextContent(renewalClause);
    expect(cutoff).toHaveTextContent(
      "Notice cutoff: 2026-12-31 (from: Same day as renewal) (No verified quotation)",
    );
    expect(cutoff!.querySelector("blockquote")).toBeNull();
  });

  it("prints the term's quotation under Term, or marks a stated term without one", async () => {
    const termClause = "This membership starts on joining and lasts at least 12 months.";
    const withTerm = (term: AnalysisResult["summary"]["term"]) => ({
      ...ANALYSIS,
      resultJson: { ...RESULT, summary: { ...RESULT.summary!, term } },
    });
    const termItem = () =>
      // The Term group's item, which holds its lines; the checklist's Term entry has none.
      Array.from(printedBrief().querySelectorAll("li")).find(
        (item) =>
          item.firstChild?.textContent?.startsWith("Term:") &&
          item.querySelector("ul") !== null,
      );

    const { unmount } = render(
      <PrintBrief
        contract={CONTRACT}
        analysis={withTerm({
          start: "On joining",
          end: null,
          minimum_term: "12 months",
          term_citation: { ...SOURCE, status: "verified" as const, quote: termClause, start: 400, end: 463 },
        })}
      />,
    );
    await loadedBrief();
    const quoted = termItem();
    expect(quoted).toBeDefined();
    const minimum = Array.from(quoted!.querySelectorAll(":scope > ul > li")).find((item) =>
      item.textContent?.startsWith("Minimum term:"),
    );
    expect(minimum).toHaveTextContent("Minimum term: 12 months");
    expect(minimum!.querySelector("blockquote")).toHaveTextContent(termClause);
    expect(quoted).not.toHaveTextContent("No verified quotation");
    unmount();

    // A report stored before term quotations.
    render(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} />);
    await loadedBrief();
    expect(termItem()).toHaveTextContent("Minimum term: 12 months (No verified quotation)");
    expect(termItem()!.querySelector("blockquote")).toBeNull();
  });

  it("prints Changes from the earlier draft with a comparison, and leaves it out without one", async () => {
    const side = (contractId: string) => ({
      contractId,
      analysisId: `analysis-${contractId.slice(0, 4)}`,
      analysisCreatedAt: "2026-11-20T10:00:00.000Z",
      sourceRevision: REVISION,
      coverageGaps: [],
      stale: false,
      canCarryDecisions: true,
    });
    const comparison: DraftComparison = {
      earlier: side("22222222-3333-4444-8555-666666666666"),
      later: side(CONTRACT_ID),
      revisionsDiffer: true,
      partial: true,
      facts: [],
      findings: {
        paired: [],
        textRemoved: [],
        notReflagged: [],
        new: [
          {
            number: 1,
            type: "Late fees",
            severity: 5,
            explanation: "Late payment costs £20.",
            quotation: null,
            itemKey: null,
            decision: null,
          },
        ],
        ambiguous: [],
      },
      questions: { unchanged: [], new: [], noLongerAsked: [] },
      questionItems: { unchanged: [], new: [], noLongerAsked: [] },
      unclear: {
        paired: [],
        textRemoved: [],
        noLongerUnclear: [],
        new: [
          {
            kind: "exit-right",
            value: "Ends if services are suspended",
            quotation: "This agreement may be terminated if services are suspended.",
            itemKey: null,
            decision: null,
          },
        ],
      },
      attributionMoves: [],
    };
    const { rerender } = render(
      <PrintBrief
        contract={CONTRACT}
        analysis={ANALYSIS}
        comparison={{ status: "loaded", earlierTitle: "Gym membership v1", comparison }}
      />,
    );
    const headings = headingsOf(await loadedBrief());
    const sections = headings.filter((heading) => heading.startsWith("h2 "));
    expect(sections.indexOf("h2 Changes from the earlier draft")).toBe(
      sections.indexOf("h2 Before you sign: what to clarify") + 1,
    );
    expect(sections.indexOf("h2 Payments and fees")).toBe(
      sections.indexOf("h2 Changes from the earlier draft") + 1,
    );
    expect(headings).toContain("h4 New in this draft (1)");
    // The Unclear items' own section, between the findings and the cited facts.
    expect(
      headings
        .slice(
          headings.indexOf("h2 Changes from the earlier draft"),
          headings.indexOf("h2 Payments and fees"),
        )
        .filter((heading) => heading.startsWith("h3 ")),
    ).toEqual([
      "h3 Findings",
      "h3 Unclear who owes, pays or holds this",
      "h3 Cited facts",
      "h3 Questions to ask",
    ]);
    expect(printedBrief()).toHaveTextContent("Exit right: Ends if services are suspended");
    expect(printedBrief()).toHaveTextContent("Changes since Gym membership v1, the earlier draft");
    expect(printedBrief()).toHaveTextContent(`Partial comparison. ${PARTIAL_COMPARISON_DETAIL}`);
    expect(printedBrief()).toHaveTextContent(NOT_A_REDLINE);

    rerender(
      <PrintBrief contract={CONTRACT} analysis={ANALYSIS} comparison={{ status: "loading" }} />,
    );
    expect(printedBrief()).toHaveTextContent(
      "The comparison with the earlier draft is not included: it had not finished loading",
    );
    expect(headingsOf(printedBrief())).not.toContain("h4 New in this draft (1)");

    rerender(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} />);
    expect(headingsOf(printedBrief())).not.toContain("h2 Changes from the earlier draft");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prints Against your project for a report with project differences", async () => {
    const differences = {
      project_differences: [
        {
          topic: "Renewal",
          contract_says: "The contract renews automatically.",
          project_says: "The client brief asks for a fixed term.",
          contract_citation: RESULT.red_flags![0]!.citation!,
          project_citation: { document_id: "brief-id", title: "Client brief", quote: "A fixed term." },
        },
      ],
      project_differences_unverified: 1,
    };
    const analysis = { ...ANALYSIS, resultJson: { ...RESULT, ...differences } };
    const { rerender } = render(
      <PrintBrief
        contract={CONTRACT}
        analysis={analysis}
        latest
        projectContextChange={{ added: 0, removed: [{ id: "brief-id", title: "Client brief" }] }}
      />,
    );
    const brief = await loadedBrief();
    const headings = headingsOf(brief);
    expect(headings.slice(-2)).toEqual(["h2 Against your project", "h3 Renewal"]);
    expect(headings.indexOf("h2 Against your project")).toBeGreaterThan(
      headings.indexOf("h2 Findings and draft emails"),
    );
    expect(brief).toHaveTextContent("The contract says: The contract renews automatically.");
    expect(brief).toHaveTextContent("Your project says: The client brief asks for a fixed term.");
    expect(brief).toHaveTextContent(
      "From your project: Client brief (deleted from the project since)",
    );
    expect(brief).toHaveTextContent(
      "1 more possible difference wasn't shown because its quotations couldn't be verified.",
    );
    // The contract quotation is verified; the project quotation is its own, never contract text.
    const quotes = Array.from(brief.querySelectorAll("blockquote")).map((quote) => quote.textContent?.trim());
    expect(quotes.slice(-2)).toEqual(["shall renew automatically", "A fixed term."]);
    const projectQuote = brief.querySelectorAll("blockquote")[quotes.length - 1]!;
    expect(projectQuote.previousElementSibling).toHaveTextContent(
      /^From your project: Client brief/,
    );

    // Without `latest`, the deleted marker is left out; the section stays.
    rerender(<PrintBrief contract={CONTRACT} analysis={analysis} />);
    expect(printedBrief()).not.toHaveTextContent("deleted from the project since");
    expect(headingsOf(printedBrief())).toContain("h2 Against your project");
  });

  it("marks an earlier analysis as historical", async () => {
    render(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} historical />);
    expect(await loadedBrief()).toHaveTextContent(
      "Earlier analysis. A newer analysis of this contract exists.",
    );
  });

  it("marks a sample brief as a fictional sample, with the party as chosen on the sample page", async () => {
    const { rerender } = render(
      <PrintBrief contract={CONTRACT} analysis={ANALYSIS} party="The Member" latest sample />,
    );
    const brief = await loadedBrief();
    expect(brief).toHaveTextContent(
      "Fictional sample. Every name and clause is invented. This brief was built in your browser from SignLoop's fixed sample analysis; nothing was uploaded or saved, and no model ran. It is not legal advice.",
    );
    expect(brief).toHaveTextContent("Your party: The Member (chosen on the sample page)");
    expect(brief).toHaveTextContent(
      "Exported from SignLoop's fixed sample analysis. No model ran to produce this brief.",
    );
    expect(brief).toHaveTextContent("Disclaimer: This is an AI analysis, not legal advice.");
    expect(brief).not.toHaveTextContent("confirmed by you");
    expect(brief).not.toHaveTextContent("stored analysis");

    // The printed brief follows the party, and the sample flag.
    rerender(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} party={null} latest sample />);
    expect(printedBrief()).not.toHaveTextContent("Your party");
    expect(printedBrief()).toHaveTextContent("Fictional sample.");
    rerender(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} party="The Member" latest />);
    expect(printedBrief()).not.toHaveTextContent("Fictional sample.");
    expect(printedBrief()).toHaveTextContent("Your party: The Member (confirmed by you)");
  });

  it("renders contract and model text as text, never as HTML, links or images", async () => {
    const hostileImage = "<img src=x onerror=alert(1)>";
    const hostileLink = "[click me](javascript:alert(1))";
    const hostileScript = "<script>alert(1)</script>";
    const autolink = "https://evil.example/track";
    const imageMarkdown = "![pixel](https://evil.example/pixel.png)";
    render(
      <PrintBrief
        contract={{ ...CONTRACT, title: `Lease ${hostileImage}` }}
        analysis={{
          ...ANALYSIS,
          resultJson: {
            ...RESULT,
            key_points: [`See ${autolink}`, imageMarkdown],
            red_flags: [
              {
                ...RESULT.red_flags![0]!,
                type: `**Bold** ${hostileScript}`,
                explanation: `Read ${hostileLink} now.`,
                evidence: { quote: `${hostileImage}\n# Not a heading`, segment: "section-2" },
                citation: null,
              },
            ],
          },
        }}
      />,
    );
    const brief = await loadedBrief();

    expect(brief.querySelector("img, script, a, iframe, strong > strong")).toBeNull();
    expect(brief.querySelector("[onerror], [href], [src]")).toBeNull();
    expect(brief).toHaveTextContent(`Decision brief: Lease ${hostileImage}`);
    expect(brief).toHaveTextContent(`**Bold** ${hostileScript}`);
    expect(brief).toHaveTextContent(`Read ${hostileLink} now.`);
    expect(brief).toHaveTextContent(imageMarkdown);
    expect(brief).toHaveTextContent(`See ${autolink}`);
    expect(within(brief).queryByRole("heading", { name: "Not a heading" })).toBeNull();
    expect(brief.querySelector("blockquote")).toHaveTextContent(`${hostileImage} # Not a heading`);
  });

  it("opens the browser's print dialog without a network request", async () => {
    const user = userEvent.setup({ delay: null });
    render(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} />);

    await user.click(screen.getByRole("button", BUTTON));

    expect(printMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("has the latest brief in the article when the print dialog opens, from either print path", async () => {
    const user = userEvent.setup({ delay: null });
    const { rerender } = render(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} />);
    await loadedBrief();
    let printed = "";
    printMock.mockImplementation(() => {
      printed = printedBrief().textContent ?? "";
    });

    rerender(
      <PrintBrief contract={CONTRACT} analysis={ANALYSIS} decisions={{ status: "loaded", decisions: [] }} />,
    );
    await user.click(screen.getByRole("button", BUTTON));
    expect(printMock).toHaveBeenCalledTimes(1);
    expect(printed).toContain("You haven't recorded any decisions.");

    // Ctrl/Cmd+P: the browser's own beforeprint, with no click on the page.
    rerender(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} historical />);
    window.dispatchEvent(new Event("beforeprint"));
    expect(printedBrief()).toHaveTextContent("Earlier analysis. A newer analysis of this contract exists.");
    window.dispatchEvent(new Event("afterprint"));
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("prints the person's decisions right after Before you sign, with hostile reasons as plain text", async () => {
    const keys = clarifyChecklistKeys(
      clarifyBeforeSigning({ contractId: CONTRACT_ID, resultJson: RESULT }),
      { contractId: CONTRACT_ID, resultJson: RESULT },
    );
    const hostile = "# Not a heading\n- not an item\n<script>alert(1)</script> <b>bold</b>";
    render(
      <PrintBrief
        contract={CONTRACT}
        analysis={ANALYSIS}
        decisions={{
          status: "loaded",
          decisions: [
            {
              itemKey: keys.questions[0]!.key,
              sourceRevision: REVISION,
              state: "open",
              reason: "Waiting for the club to reply.",
              itemLabel: "Can I cancel early?",
              updatedAt: "2026-11-20T12:00:00.000Z",
            },
            {
              itemKey: keys.findings[0]!.key,
              sourceRevision: REVISION,
              state: "accepted",
              reason: hostile,
              itemLabel: "Finding: Auto-renewal",
              updatedAt: "2026-11-20T12:00:00.000Z",
            },
            {
              itemKey: keys.findings[0]!.key,
              sourceRevision: `sha256:${"b".repeat(64)}`,
              state: "resolved",
              reason: "Settled before the contract changed.",
              itemLabel: "Finding: Old clause",
              updatedAt: "2026-11-01T12:00:00.000Z",
            },
          ],
        }}
      />,
    );
    const brief = await loadedBrief();

    const headings = headingsOf(brief);
    const sections = headings.filter((heading) => heading.startsWith("h2 "));
    expect(sections.indexOf("h2 Your decisions")).toBe(
      sections.indexOf("h2 Before you sign: what to clarify") + 1,
    );
    expect(headings).toContain("h3 From earlier analyses");
    expect(headings).not.toContain("h1 Not a heading");

    // The decisions' own items: each item's line, then its decision.
    const items = Array.from(brief.querySelectorAll("li"))
      .map((item) => item.textContent?.trim() ?? "")
      .filter((text) => /^(Finding|Question) \d+: .*\n\nYour decision: /.test(text));
    expect(items).toHaveLength(2);
    const finding = items.findIndex((text) => text.startsWith("Finding 1: Auto-renewal\n"));
    const question = items.findIndex((text) => text.startsWith("Question 1: Can I cancel early?\n"));
    // Checklist order: findings before questions.
    expect([finding, question]).toEqual([0, 1]);
    expect(items[finding]).toContain("Your decision: Accepted");
    // Kiritimati is UTC+14, so noon UTC is the next day there.
    expect(items[question]).toContain("Your decision: Still open");
    expect(items[question]).toContain("Last updated: Nov 21, 2026");
    expect(items[question]).toContain("Waiting for the club to reply.");
    expect(brief).toHaveTextContent("Item when saved: Finding: Old clause");
    expect(brief).toHaveTextContent("No longer matches an item in this analysis.");
    expect(brief).toHaveTextContent("Settled before the contract changed.");

    // The hostile reason is one quote of plain text: no heading, list item, script or bold of its own.
    expect(brief).toHaveTextContent("# Not a heading - not an item <script>alert(1)</script> <b>bold</b>");
    expect(brief.querySelector("script, b")).toBeNull();
    const listItems = Array.from(brief.querySelectorAll("li"), (item) => item.textContent?.trim());
    expect(listItems.some((text) => text?.startsWith("not an item"))).toBe(false);
  });

  it("states that decisions are not included while they load, and prints no section without them", async () => {
    const { rerender } = render(
      <PrintBrief contract={CONTRACT} analysis={ANALYSIS} decisions={{ status: "loading" }} />,
    );
    expect(headingsOf(await loadedBrief())).toContain("h2 Your decisions");
    expect(printedBrief()).toHaveTextContent(
      "Your decisions are not included: they had not finished loading when this brief was made.",
    );

    rerender(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} decisions={{ status: "loaded", decisions: [] }} />);
    expect(printedBrief()).toHaveTextContent("You haven't recorded any decisions.");

    rerender(<PrintBrief contract={CONTRACT} analysis={ANALYSIS} />);
    expect(headingsOf(printedBrief())).not.toContain("h2 Your decisions");
  });
});
