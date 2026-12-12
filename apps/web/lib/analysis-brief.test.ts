import { marked, type Token, type Tokens } from "marked";
import { describe, expect, it } from "vitest";
import {
  renderAnalysisBriefMarkdown,
  type AnalysisBriefInput,
  type BriefComparison,
  type BriefDecision,
} from "@/lib/analysis-brief";
import { clarifyBeforeSigning, UNCLEAR_ATTRIBUTIONS_HEADING } from "@/lib/analysis-clarify";
import { clarifyChecklistKeys } from "@/lib/clarify-keys";
import type {
  AttributionMove,
  ComparedDecision,
  DraftComparison,
  FindingSide,
  QuestionSide,
  UnclearSide,
} from "@/lib/draft-comparison";
import {
  ATTRIBUTION_MOVES_HEADING,
  ATTRIBUTION_MOVES_NOTE,
  COMPARISON_GROUPS,
  NOT_A_REDLINE,
} from "@/lib/draft-comparison-labels";
import type { AnalysisResult } from "@/lib/schemas";

const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
const REVISION = `sha256:${"a".repeat(64)}`;
const SOURCE = {
  contract_id: CONTRACT_ID,
  revision: REVISION,
  index_unit: "unicode-code-points" as const,
};

function citation(quote: string, start = 100) {
  return {
    ...SOURCE,
    status: "verified" as const,
    quote,
    start,
    end: start + Array.from(quote).length,
  };
}

type RedFlag = AnalysisResult["red_flags"][number];

function flag(overrides: Partial<RedFlag> = {}): RedFlag {
  return {
    type: "Auto-renewal",
    severity: 7,
    explanation: "The contract renews for a further year unless cancelled.",
    where: "Clause 9.2",
    evidence: null,
    citation: null,
    confidence: 80,
    ...overrides,
  };
}

const FULL_RESULT: AnalysisResult = {
  source: SOURCE,
  coverage_notices: [
    "Only part of this contract was analysed: the middle pages were skipped.",
    "Scanned pages were read with OCR and may contain errors.",
  ],
  comparisons_withheld: false,
  comparison_jurisdiction: "England and Wales",
  proposed_jurisdiction: {
    jurisdiction: "England and Wales",
    evidence: { quote: "governed by the laws of England and Wales", segment: "section-3" },
    citation: citation("governed by the laws of England and Wales", 900),
  },
  risk_badge: "HIGH",
  key_points: [
    "Renews automatically every year.",
    "Only part of this contract was analysed: the middle pages were skipped.",
  ],
  summary: {
    what_it_is: "A gym membership agreement.",
    payments: { amount: "£45", frequency: "Monthly", fees: ["Joining fee of £20"] },
    term: { start: "2026-01-01", end: "2026-12-31", minimum_term: "12 months" },
    renewal: { auto_renew: true, renewal_period: "12 months" },
    cancellation: {
      how: "Write to the club.",
      notice_period_days: null,
      notice_period_text: "one calendar month",
      penalties: ["Early exit fee of two months' dues"],
    },
  },
  red_flags: [
    flag({
      evidence: { quote: "shall renew automatically", segment: "section-2" },
      citation: citation("shall renew automatically"),
    }),
    flag({
      type: "Price increase",
      severity: null,
      confidence: null,
      where: null,
      explanation: "Fees may rise once a year.",
      evidence: { quote: "may increase fees annually", segment: "section-1" },
    }),
    flag({ type: "Liability", explanation: "Liability is capped at one month's fees." }),
  ],
  normal_in_region: [
    {
      topic: "Notice period",
      jurisdiction: "England and Wales",
      typical_range: "30 days",
      yours: "one calendar month",
      label: "typical",
    },
  ],
  next_actions: {
    questions_to_ask: ["Can the renewal be switched off?"],
    email_templates: [
      { subject: "Cancelling my membership", body: "Hello,\n\nPlease cancel my membership.\n\nThanks" },
    ],
  },
  key_dates: [
    { type: "NOTICE_CUTOFF", date: "2026-11-30", derived_from: "One month before renewal" },
  ],
  obligations: ["Pay monthly dues"],
  parties: ["Example Gym Ltd", "Member"],
  disclaimer: "This is an AI analysis, not legal advice.",
};

function brief(
  result: Partial<AnalysisResult> | Record<string, unknown>,
  overrides: Omit<Partial<AnalysisBriefInput>, "contract"> & {
    contract?: Partial<AnalysisBriefInput["contract"]>;
  } = {},
) {
  return renderAnalysisBriefMarkdown({
    timeZone: "UTC",
    ...overrides,
    contract: {
      id: CONTRACT_ID,
      title: "Gym membership",
      status: "ANALYZED",
      extractionWarning: null,
      ...overrides.contract,
    },
    analysis: {
      createdAt: "2026-10-29T14:05:00.000Z",
      riskBadge: "HIGH",
      resultJson: result as Partial<AnalysisResult>,
      ...overrides.analysis,
    },
  });
}

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n## ${heading}\n`);
  if (start < 0) throw new Error(`No ${heading} section`);
  const next = markdown.indexOf("\n## ", start + 1);
  const end = next < 0 ? markdown.indexOf("\n---\n", start) : next;
  return markdown.slice(start, end < 0 ? undefined : end);
}

function allTokens(tokens: Token[]): Token[] {
  return tokens.flatMap((token) => {
    const children = [
      ...("tokens" in token && Array.isArray(token.tokens) ? token.tokens : []),
      ...("items" in token && Array.isArray(token.items) ? token.items : []),
    ] as Token[];
    return [token, ...allTokens(children)];
  });
}

describe("renderAnalysisBriefMarkdown", () => {
  it("renders every section of a full analysis in order", () => {
    const { filename, markdown } = brief(FULL_RESULT);

    expect(filename).toBe("signloop-brief-gym-membership-2026-10-29.md");
    const headings = markdown.match(/^## .+$/gm);
    expect(headings).toEqual([
      "## Overview",
      "## Coverage",
      "## Jurisdiction",
      "## Before you sign: what to clarify",
      "## Payments and fees",
      "## Term, renewal and how it ends",
      "## Obligations in the contract",
      "## Key dates",
      "## Findings and draft emails",
    ]);
    expect(markdown).toMatch(/^# Decision brief: Gym membership\n/);
    expect(markdown).toContain("- **Analyzed:** Oct 29, 2026 14:05");
    expect(markdown).toContain("- **Risk level:** HIGH");
    expect(markdown).toContain(`- **Source revision:** \`${REVISION}\``);
    expect(markdown).not.toContain("Outdated analysis");

    // The overview comes first, before the coverage notes and the checklist.
    const overview = section(markdown, "Overview");
    expect(overview.trim().split("\n")).toEqual([
      "## Overview",
      "",
      "- **What it is:** A gym membership agreement.",
      "- **Parties:**",
      "  - Example Gym Ltd",
      "  - Member",
      // Key points exclude coverage notices, as on the page.
      "- **Key points:**",
      "  - Renews automatically every year.",
    ]);
    expect(section(markdown, "Payments and fees")).toContain("- **Amount:** £45");
    expect(section(markdown, "Payments and fees")).toContain("  - Joining fee of £20");
    const term = section(markdown, "Term, renewal and how it ends");
    expect(term).toContain("  - Automatic renewal: Auto-renews");
    // The original notice wording, with its units, wins over a day count.
    expect(term).toContain("  - Notice period: one calendar month");
    expect(term).toContain("    - Early exit fee of two months' dues");
    expect(section(markdown, "Key dates")).toContain(
      "- **Notice cutoff:** 2026-11-30 (from: One month before renewal)",
    );
    expect(section(markdown, "Obligations in the contract")).toContain("- Pay monthly dues");

    const findings = section(markdown, "Findings and draft emails");
    expect(findings).toContain("\n### Findings\n");
    expect(findings).toContain("#### 1. Auto-renewal");
    expect(findings).toContain("- **Severity:** 7/10");
    expect(findings).toContain("- **Confidence:** 80%");
    expect(findings).toContain("- **Found in:** Clause 9.2");
    expect(findings).toContain("These are drafts generated by the analysis.");
    // The questions are in the checklist; the drafts are here, after the findings.
    expect(findings).not.toContain("Questions to ask");
    expect(findings).not.toContain("Can the renewal be switched off?");
    expect(findings.indexOf("### Draft emails")).toBeGreaterThan(findings.indexOf("#### 3. Liability"));
    expect(findings).toContain("#### Draft 1: Cancelling my membership");
    expect(findings).toContain("```text\nHello,\n\nPlease cancel my membership.\n\nThanks\n```");

    expect(markdown).toContain("**Disclaimer:** This is an AI analysis, not legal advice.");
    expect(markdown.endsWith("\n")).toBe(true);
  });

  it("renders a partial analysis without null, undefined or empty values", () => {
    const { filename, markdown } = brief(
      {
        risk_badge: "LOW",
        summary: {
          what_it_is: "",
          payments: { amount: null, frequency: null, fees: [] },
          term: { start: null, end: null, minimum_term: null },
          renewal: { auto_renew: false, renewal_period: null },
          cancellation: { how: "By email", notice_period_days: null, penalties: [] },
        },
        red_flags: [{ type: "", severity: null, explanation: "", where: null, confidence: null }],
        key_points: [],
        coverage_notices: [],
        key_dates: [],
        obligations: [null, "  "],
        parties: [],
        next_actions: { questions_to_ask: [], email_templates: [] },
      },
      {
        contract: { title: null },
        analysis: { createdAt: null, riskBadge: null },
      },
    );

    expect(markdown).not.toMatch(/\bnull\b|\bundefined\b|NaN|\[object/);
    expect(filename).toBe("signloop-brief-untitled-contract.md");
    expect(markdown).toContain("# Decision brief: Untitled contract");
    expect(markdown).toContain("- **Analyzed:** Unknown date");
    expect(markdown).toContain("- **Risk level:** LOW");
    expect(markdown).not.toContain("Source revision");
    expect(markdown).toContain("- **What it is:** Not specified");
    expect(markdown).toContain("  - Automatic renewal: Does not auto-renew");
    expect(markdown).toContain("  - Notice period: Not specified");
    expect(markdown).toContain("- **Fees:** None listed");
    expect(markdown).toContain("- **Parties:** None identified in this analysis.");
    expect(markdown).not.toContain("Key points");
    expect(markdown).toContain("#### 1. Risk");
    expect(markdown).toContain("No explanation provided.");
    expect(markdown).toContain("No extraction or coverage notices were recorded");
    expect(markdown).toContain("No draft emails were suggested in this analysis.");
    // A report saved without a disclaimer still carries the default one.
    expect(markdown).toContain("**Disclaimer:** This is an AI analysis, not legal advice.");
    // A missing section of the stored result is skipped, not rendered as an error.
    expect(() => brief({})).not.toThrow();
    expect(brief({}).markdown).not.toMatch(/\bnull\b|\bundefined\b/);
  });

  it("shows the notice period's verified quotation, marks a stated period without one, and leaves an unknown one", () => {
    const withNotice = (cancellation: Record<string, unknown>) =>
      section(
        brief({
          ...FULL_RESULT,
          summary: {
            ...FULL_RESULT.summary,
            cancellation: { how: "Write to the club.", penalties: [], ...cancellation },
          },
        }).markdown,
        "Term, renewal and how it ends",
      );
    const clause = "Either party may end this agreement on 10 business days' *written* notice.";

    const quoted = withNotice({
      notice_period_days: null,
      notice_period_text: "10 business days",
      notice_citation: citation(clause, 400),
    });
    expect(quoted).toContain(
      [
        "  - Notice period: 10 business days",
        "    - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        "      > Either party may end this agreement on 10 business days' \\*written\\* notice.",
      ].join("\n"),
    );
    expect(quoted).not.toContain("10 business days (**No verified quotation**)");
    // The quotation renders inside the notice period's list item as a block quote.
    const tokens = allTokens(marked.lexer(quoted));
    expect(tokens.filter((token) => token.type === "blockquote")).toHaveLength(1);

    // A report stored before notice quotations, an unverified one, and one for another contract.
    for (const cancellation of [
      { notice_period_days: 60 },
      { notice_period_days: 60, notice_period_text: "60 days", notice_citation: null },
      {
        notice_period_days: 60,
        notice_citation: { ...citation(clause), contract_id: "99999999-2222-4333-8444-555555555555" },
      },
    ]) {
      const marked = withNotice(cancellation);
      expect(marked).toContain("  - Notice period: 60 days (**No verified quotation**)");
      expect(marked).not.toContain("Verified quotation");
    }

    const unknown = withNotice({
      notice_period_days: null,
      notice_period_text: null,
      notice_citation: citation(clause),
    });
    expect(unknown).toContain("  - Notice period: Not specified\n");
    expect(unknown).not.toContain("Either party may end this agreement");
  });

  it("shows renewal's verified quotation, marks stated renewal without one, and leaves unknown renewal", () => {
    const withRenewal = (renewal: Record<string, unknown>) =>
      section(
        brief({
          ...FULL_RESULT,
          summary: { ...FULL_RESULT.summary, renewal },
        }).markdown,
        "Term, renewal and how it ends",
      );
    const clause = "This membership renews *automatically* for further 12-month terms.";

    const quoted = withRenewal({
      auto_renew: true,
      renewal_period: "12 months",
      renewal_citation: citation(clause, 300),
    });
    expect(quoted).toContain(
      [
        "- **Renewal:**",
        "  - Automatic renewal: Auto-renews",
        "  - Renewal period: 12 months",
        "    - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        "      > This membership renews \\*automatically\\* for further 12-month terms.",
        "- **Cancellation:**",
      ].join("\n"),
    );
    expect(quoted).not.toContain("Renewal period: 12 months (**No verified quotation**)");
    // The quotation renders inside the renewal period's list item as a block quote.
    const tokens = allTokens(marked.lexer(quoted));
    expect(tokens.filter((token) => token.type === "blockquote")).toHaveLength(1);

    // A report stored before renewal quotations, an unverified one, one for another contract, and
    // renewal stated only as not automatic or only by its period.
    for (const [renewal, lines] of [
      [{ auto_renew: true, renewal_period: "12 months" }, ["Auto-renews", "12 months"]],
      [
        { auto_renew: true, renewal_period: "12 months", renewal_citation: null },
        ["Auto-renews", "12 months"],
      ],
      [
        {
          auto_renew: true,
          renewal_period: "12 months",
          renewal_citation: { ...citation(clause), contract_id: "99999999-2222-4333-8444-555555555555" },
        },
        ["Auto-renews", "12 months"],
      ],
      [{ auto_renew: false, renewal_period: null }, ["Does not auto-renew", "Not specified"]],
      [{ auto_renew: null, renewal_period: "Monthly" }, ["Unknown", "Monthly"]],
    ] as const) {
      const marked = withRenewal(renewal);
      expect(marked).toContain(
        `  - Automatic renewal: ${lines[0]}\n  - Renewal period: ${lines[1]} (**No verified quotation**)\n`,
      );
      expect(marked).not.toContain("Verified quotation** (");
    }

    const unknown = withRenewal({
      auto_renew: null,
      renewal_period: null,
      renewal_citation: citation(clause),
    });
    expect(unknown).toContain(
      "  - Automatic renewal: Unknown\n  - Renewal period: Not specified\n",
    );
    expect(unknown).not.toContain(clause);
    expect(unknown).not.toContain("Renewal period: Not specified (");
  });

  it("shows the payment's verified quotation, marks stated payment without one, and leaves unknown payment", () => {
    const withPayments = (payments: Record<string, unknown>) =>
      section(
        brief({
          ...FULL_RESULT,
          summary: { ...FULL_RESULT.summary, payments: { fees: [], ...payments } },
        }).markdown,
        "Payments and fees",
      );
    const clause = "Members pay *£45* each month by direct debit.";

    const quoted = withPayments({
      amount: "£45",
      frequency: "Monthly",
      fees: ["Joining fee of £20"],
      payment_citation: citation(clause, 200),
    });
    expect(quoted.trim()).toBe(
      [
        "## Payments and fees",
        "",
        "- **Amount:** £45",
        "- **Frequency:** Monthly",
        "  - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        "    > Members pay \\*£45\\* each month by direct debit.",
        "- **Fees:**",
        // Reports analysed before fee quotations mark each listed fee.
        "  - Joining fee of £20 (**No verified quotation**)",
      ].join("\n"),
    );
    expect(quoted).not.toContain("Monthly (**No verified quotation**)");
    // The quotation renders inside the frequency's list item as a block quote.
    const tokens = allTokens(marked.lexer(quoted));
    expect(tokens.filter((token) => token.type === "blockquote")).toHaveLength(1);

    // A report stored before payment quotations, an unverified one, one for another contract, and
    // payment stated only by its amount or only by its frequency.
    for (const [payments, lines] of [
      [{ amount: "£45", frequency: "Monthly" }, ["£45", "Monthly"]],
      [{ amount: "£45", frequency: "Monthly", payment_citation: null }, ["£45", "Monthly"]],
      [
        {
          amount: "£45",
          frequency: "Monthly",
          payment_citation: { ...citation(clause), contract_id: "99999999-2222-4333-8444-555555555555" },
        },
        ["£45", "Monthly"],
      ],
      [{ amount: "£45", frequency: null }, ["£45", "Not specified"]],
      [{ amount: null, frequency: "Yearly" }, ["Not specified", "Yearly"]],
    ] as const) {
      const marked = withPayments(payments);
      expect(marked).toContain(
        `- **Amount:** ${lines[0]}\n- **Frequency:** ${lines[1]} (**No verified quotation**)\n- **Fees:** None listed\n`,
      );
      expect(marked).not.toContain("Verified quotation** (");
    }

    for (const unknown of [
      { amount: null, frequency: null },
      { amount: "Not specified", frequency: "Unknown" },
    ]) {
      const marked = withPayments({ ...unknown, payment_citation: citation(clause) });
      expect(marked).toContain(
        `- **Amount:** ${unknown.amount ?? "Not specified"}\n- **Frequency:** ${unknown.frequency ?? "Not specified"}\n- **Fees:** None listed\n`,
      );
      expect(marked).not.toContain("direct debit");
      expect(marked).not.toMatch(/Frequency: [^\n]*\(/);
    }
  });

  it("shows the term's verified quotation, marks a stated term without one, and leaves an unknown term", () => {
    const withTerm = (term: Record<string, unknown>) =>
      section(
        brief({
          ...FULL_RESULT,
          summary: { ...FULL_RESULT.summary, term },
        }).markdown,
        "Term, renewal and how it ends",
      );
    const clause = "Membership starts on *1 January 2026* and lasts at least 12 months.";

    const quoted = withTerm({
      start: "2026-01-01",
      end: "2026-12-31",
      minimum_term: "12 months",
      term_citation: citation(clause, 300),
    });
    expect(quoted).toContain(
      [
        "- **Term:**",
        "  - Start: 2026-01-01",
        "  - End: 2026-12-31",
        "  - Minimum term: 12 months",
        "    - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        "      > Membership starts on \\*1 January 2026\\* and lasts at least 12 months.",
        "- **Renewal:**",
      ].join("\n"),
    );
    expect(quoted).not.toContain("Minimum term: 12 months (**No verified quotation**)");
    // The quotation renders inside the minimum term's list item as a block quote.
    const tokens = allTokens(marked.lexer(quoted));
    expect(tokens.filter((token) => token.type === "blockquote")).toHaveLength(1);

    // A report stored before term quotations, an unverified one, one for another contract, and a
    // term stated only by its start, only by its end, or only by its minimum term.
    for (const [term, lines] of [
      [
        { start: "2026-01-01", end: "2026-12-31", minimum_term: "12 months" },
        ["2026-01-01", "2026-12-31", "12 months"],
      ],
      [
        { start: "2026-01-01", end: "2026-12-31", minimum_term: "12 months", term_citation: null },
        ["2026-01-01", "2026-12-31", "12 months"],
      ],
      [
        {
          start: "2026-01-01",
          end: "2026-12-31",
          minimum_term: "12 months",
          term_citation: { ...citation(clause), contract_id: "99999999-2222-4333-8444-555555555555" },
        },
        ["2026-01-01", "2026-12-31", "12 months"],
      ],
      [{ start: "2026-01-01", end: null, minimum_term: null }, ["2026-01-01", "Not specified", "Not specified"]],
      [{ start: null, end: "2026-12-31", minimum_term: null }, ["Not specified", "2026-12-31", "Not specified"]],
      [{ start: null, end: null, minimum_term: "12 months" }, ["Not specified", "Not specified", "12 months"]],
    ] as const) {
      const marked = withTerm(term);
      expect(marked).toContain(
        `- **Term:**\n  - Start: ${lines[0]}\n  - End: ${lines[1]}\n  - Minimum term: ${lines[2]} (**No verified quotation**)\n- **Renewal:**`,
      );
      expect(marked).not.toContain("lasts at least");
    }

    for (const unknown of [
      { start: null, end: null, minimum_term: null },
      { start: "Not specified", end: "Unknown", minimum_term: "N/A" },
    ]) {
      const marked = withTerm({ ...unknown, term_citation: citation(clause) });
      expect(marked).toContain(
        `- **Term:**\n  - Start: ${unknown.start ?? "Not specified"}\n  - End: ${unknown.end ?? "Not specified"}\n  - Minimum term: ${unknown.minimum_term ?? "Not specified"}\n- **Renewal:**`,
      );
      expect(marked).not.toContain("lasts at least");
    }
  });

  it("shows each penalty's own verified quotation, marks a penalty without one, and leaves none listed", () => {
    const withCancellation = (cancellation: Record<string, unknown>) =>
      section(
        brief({
          ...FULL_RESULT,
          summary: {
            ...FULL_RESULT.summary,
            cancellation: { how: "Write to the club.", notice_period_days: null, ...cancellation },
          },
        }).markdown,
        "Term, renewal and how it ends",
      );
    const earlyExit = "Early exit fee of two months' dues";
    const kit = "Unreturned kit is charged at *cost*";
    const earlyExitClause = "Leaving before the end of the term costs two months' dues.";
    const kitClause = "Kit not returned within 30 days is charged at cost.";

    const quoted = withCancellation({
      penalties: [earlyExit, kit],
      penalty_citations: [
        { penalty: kit, citation: citation(kitClause, 300) },
        { penalty: earlyExit, citation: citation(earlyExitClause, 200) },
      ],
    });
    expect(quoted).toContain(
      [
        "  - Penalties:",
        "    - Early exit fee of two months' dues",
        "      - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        `        > ${earlyExitClause}`,
        "    - Unreturned kit is charged at \\*cost\\*",
        "      - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        `        > ${kitClause}`,
      ].join("\n"),
    );
    expect(quoted.split("\n### ")[0]).not.toMatch(/Penalties:[\s\S]*No verified quotation/);
    // Each quotation renders inside its own penalty's list item as a block quote.
    const tokens = allTokens(marked.lexer(quoted));
    expect(tokens.filter((token) => token.type === "blockquote")).toHaveLength(2);

    // One penalty quoted and the other not: the other is marked, never given its neighbour's quote.
    const one = withCancellation({
      penalties: [earlyExit, kit],
      penalty_citations: [{ penalty: kit, citation: citation(kitClause, 300) }],
    });
    expect(one).toContain(
      `  - Penalties:\n    - ${earlyExit} (**No verified quotation**)\n    - Unreturned kit`,
    );
    expect(one).not.toContain(earlyExitClause);

    // A report stored before penalty quotations, a citation for another contract, and one keyed by
    // different text.
    for (const cancellation of [
      { penalties: [earlyExit] },
      {
        penalties: [earlyExit],
        penalty_citations: [
          {
            penalty: earlyExit,
            citation: { ...citation(earlyExitClause), contract_id: "99999999-2222-4333-8444-555555555555" },
          },
        ],
      },
      {
        penalties: [earlyExit],
        penalty_citations: [{ penalty: earlyExit.toLowerCase(), citation: citation(earlyExitClause) }],
      },
    ]) {
      const marked = withCancellation(cancellation);
      expect(marked).toContain(`  - Penalties:\n    - ${earlyExit} (**No verified quotation**)\n`);
      expect(marked).not.toContain(earlyExitClause);
    }

    for (const none of [{ penalties: [] }, {}]) {
      const marked = withCancellation(none);
      expect(marked).toContain("  - Penalties: None listed");
      expect(marked.split("\n### ")[0]).not.toMatch(/Penalties:[\s\S]*No verified quotation/);
    }
  });

  it("shows each fee's own verified quotation beside the payment's, marks a fee without one, and leaves none listed", () => {
    const withPayments = (payments: Record<string, unknown>) =>
      section(
        brief({
          ...FULL_RESULT,
          summary: { ...FULL_RESULT.summary, payments },
        }).markdown,
        "Payments and fees",
      );
    const late = "Late payment fee of *£10*";
    const joining = "Joining fee of £20";
    const lateClause = "Payments received after the 5th are charged a £10 late fee.";
    const joiningClause = "New members pay a one-off joining fee of £20.";
    const paymentClause = "Members pay £45 each month by direct debit.";

    const quoted = withPayments({
      amount: "£45",
      frequency: "Monthly",
      payment_citation: citation(paymentClause, 50),
      fees: [joining, late],
      fee_citations: [
        { fee: late, citation: citation(lateClause, 300) },
        { fee: joining, citation: citation(joiningClause, 200) },
      ],
    });
    expect(quoted.trim()).toBe(
      [
        "## Payments and fees",
        "",
        "- **Amount:** £45",
        "- **Frequency:** Monthly",
        "  - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        `    > ${paymentClause}`,
        "- **Fees:**",
        `  - ${joining}`,
        "    - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        `      > ${joiningClause}`,
        "  - Late payment fee of \\*£10\\*",
        "    - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        `      > ${lateClause}`,
      ].join("\n"),
    );
    expect(quoted).not.toContain("No verified quotation");
    // The payment's and each fee's quotation render as their own block quotes.
    const tokens = allTokens(marked.lexer(quoted));
    expect(tokens.filter((token) => token.type === "blockquote")).toHaveLength(3);

    // One fee quoted and the other not: the other is marked, never given its neighbour's quote.
    const one = withPayments({
      amount: "£45",
      frequency: "Monthly",
      fees: [joining, late],
      fee_citations: [{ fee: late, citation: citation(lateClause, 300) }],
    });
    expect(one).toContain(`- **Fees:**\n  - ${joining} (**No verified quotation**)\n  - Late payment fee`);
    expect(one).not.toContain(joiningClause);

    // A report stored before fee quotations, a citation for another contract, one keyed by
    // different text, and one stored under the penalties' key.
    for (const payments of [
      { fees: [joining] },
      {
        fees: [joining],
        fee_citations: [
          {
            fee: joining,
            citation: { ...citation(joiningClause), contract_id: "99999999-2222-4333-8444-555555555555" },
          },
        ],
      },
      { fees: [joining], fee_citations: [{ fee: joining.toLowerCase(), citation: citation(joiningClause) }] },
      { fees: [joining], fee_citations: [{ penalty: joining, citation: citation(joiningClause) }] },
    ]) {
      const marked = withPayments({ amount: null, frequency: null, ...payments });
      expect(marked).toContain(`- **Fees:**\n  - ${joining} (**No verified quotation**)\n`);
      expect(marked).not.toContain(joiningClause);
    }

    for (const none of [{ fees: [] }, {}]) {
      const marked = withPayments({ amount: null, frequency: null, ...none });
      expect(marked).toContain("- **Fees:** None listed");
      expect(marked).not.toMatch(/Fees:[^\n]*No verified quotation/);
    }
  });

  it("shows each obligation's own verified quotation, marks an obligation without one, and leaves none identified", () => {
    const obligationsOf = (fields: Record<string, unknown>) =>
      section(brief({ ...FULL_RESULT, ...fields }).markdown, "Obligations in the contract");
    const intro = [
      "",
      "## Obligations in the contract",
      "",
      "This analysis does not record which party owes each obligation.",
      "",
    ].join("\n");
    const pay = "Pay monthly dues by *direct debit*";
    const kit = "Return club kit when leaving";
    const payClause = "The Member pays the monthly dues by direct debit.";
    const kitClause = "On leaving, the Member returns all club kit within 30 days.";

    const quoted = obligationsOf({
      obligations: [pay, kit],
      obligation_citations: [
        { obligation: kit, citation: citation(kitClause, 300) },
        { obligation: pay, citation: citation(payClause, 200) },
      ],
    });
    expect(quoted).toBe(
      [
        intro,
        "- Pay monthly dues by \\*direct debit\\*",
        "  - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        `    > ${payClause}`,
        `- ${kit}`,
        "  - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        `    > ${kitClause}`,
        "",
      ].join("\n"),
    );
    // Each quotation renders inside its own obligation's list item as a block quote.
    const tokens = allTokens(marked.lexer(quoted));
    expect(tokens.filter((token) => token.type === "blockquote")).toHaveLength(2);
    expect(tokens.filter((token) => token.type === "list_item")).toHaveLength(4);

    // One obligation quoted and the other not: the other is marked, never given its neighbour's quote.
    const one = obligationsOf({
      obligations: [kit, pay],
      obligation_citations: [{ obligation: pay, citation: citation(payClause, 200) }],
    });
    expect(one).toContain(`- ${kit} (**No verified quotation**)\n- Pay monthly dues`);
    expect(one).not.toContain(kitClause);

    // A report stored before obligation quotations, a citation for another contract, one keyed by
    // different text, and one stored under the fees' key.
    for (const fields of [
      { obligations: [kit] },
      {
        obligations: [kit],
        obligation_citations: [
          {
            obligation: kit,
            citation: { ...citation(kitClause), contract_id: "99999999-2222-4333-8444-555555555555" },
          },
        ],
      },
      { obligations: [kit], obligation_citations: [{ obligation: kit.toLowerCase(), citation: citation(kitClause) }] },
      { obligations: [kit], obligation_citations: [{ fee: kit, citation: citation(kitClause) }] },
    ]) {
      const marked = obligationsOf(fields);
      expect(marked).toBe(`${intro}\n- ${kit} (**No verified quotation**)\n`);
    }

    for (const none of [{ obligations: [] }, { obligations: undefined }]) {
      expect(obligationsOf(none)).toBe(`${intro}\nNone identified in this analysis.\n`);
    }
  });

  it("labels who owes each obligation when the analysis records it, and keeps the earlier line when it does not", () => {
    const obligationsOf = (fields: Record<string, unknown>) =>
      section(brief({ ...FULL_RESULT, ...fields }).markdown, "Obligations in the contract");
    const pay = "Pay monthly dues";
    const kit = "Return club kit when leaving";
    const payClause = "The Member pays the monthly dues by direct debit.";
    const attributed = obligationsOf({
      parties: ["Riverside Club", "The Member"],
      obligations: [pay, kit],
      obligation_citations: [{ obligation: pay, citation: citation(payClause, 200) }],
      obligation_attributions: [
        { obligation: pay, owed_by: "The Member" },
        { obligation: kit, owed_by: null },
      ],
    });
    expect(attributed).toBe(
      [
        "",
        "## Obligations in the contract",
        "",
        "Who owes each obligation is this analysis's reading of the quoted clause; check it against the quotation.",
        "",
        `- ${pay}`,
        "  - **Owed by The Member**",
        "  - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        `    > ${payClause}`,
        `- ${kit} (**No verified quotation**)`,
        "  - **Unclear who owes this**",
        "",
      ].join("\n"),
    );
    expect(attributed).not.toMatch(/\byou(r)?\b/i);
    expect(attributed).not.toMatch(/verified (party|attribution)/i);
    expect(attributed).not.toContain("does not record which party");

    // A party the report does not list is Unclear, and markup in a party's name is escaped.
    expect(
      obligationsOf({
        parties: ["*Club*"],
        obligations: [pay, kit],
        obligation_attributions: [
          { obligation: pay, owed_by: "*Club*" },
          { obligation: kit, owed_by: "Somebody else" },
        ],
      }),
    ).toContain(`- ${pay} (**No verified quotation**)\n  - **Owed by \\*Club\\***\n- ${kit} (**No verified quotation**)\n  - **Unclear who owes this**\n`);

    // An analysis stored before attributions keeps exactly the earlier line, with no labels.
    const legacy = obligationsOf({ obligations: [pay] });
    expect(legacy).toContain("This analysis does not record which party owes each obligation.");
    expect(legacy).not.toMatch(/Owed by|Unclear who owes/);
  });

  it("groups the obligations by the confirmed party, and names it under the brief's title", () => {
    const pay = "Pay monthly dues";
    const kit = "Return club kit when leaving";
    const open = "Open the gym every day";
    const towels = "Provide towels";
    const payClause = "The Member pays the monthly dues by direct debit.";
    const attributed = {
      ...FULL_RESULT,
      parties: ["Riverside Club", "The Member"],
      obligations: [open, pay, kit],
      obligation_citations: [{ obligation: pay, citation: citation(payClause, 200) }],
      obligation_attributions: [
        { obligation: open, owed_by: "Riverside Club" },
        { obligation: pay, owed_by: "The Member" },
        { obligation: kit, owed_by: null },
      ],
    };
    const grouped = brief(attributed, { party: "The Member" }).markdown;
    expect(section(grouped, "Obligations in the contract")).toBe(
      [
        "",
        "## Obligations in the contract",
        "",
        "Who owes each obligation is this analysis's reading of the quoted clause; check it against the quotation.",
        "",
        "Grouped by the party you confirmed: The Member.",
        "",
        "### What you deliver",
        "",
        `- ${pay}`,
        "  - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        `    > ${payClause}`,
        "",
        "### What you receive",
        "",
        "**Owed by Riverside Club**",
        "",
        `- ${open} (**No verified quotation**)`,
        "",
        "### Unclear who owes this",
        "",
        `- ${kit} (**No verified quotation**)`,
        "",
      ].join("\n"),
    );
    expect(section(grouped, "Overview")).not.toContain("Your party");
    expect(grouped.split("\n## ")[0]).toContain(
      "- **Risk level:** HIGH\n- **Your party:** The Member (confirmed by you)\n",
    );

    // Three parties: one sub-list per other party, in the analysis's order.
    const three = section(
      brief(
        {
          ...attributed,
          parties: ["Riverside Club", "The Member", "Towel Co"],
          obligations: [towels, open, pay],
          obligation_attributions: [
            { obligation: towels, owed_by: "Towel Co" },
            { obligation: open, owed_by: "Riverside Club" },
            { obligation: pay, owed_by: "The Member" },
          ],
        },
        { party: "The Member" },
      ).markdown,
      "Obligations in the contract",
    );
    expect(three).toContain(
      [
        "### What the other parties owe",
        "",
        "#### Owed by Riverside Club",
        "",
        `- ${open} (**No verified quotation**)`,
        "",
        "#### Owed by Towel Co",
        "",
        `- ${towels} (**No verified quotation**)`,
        "",
      ].join("\n"),
    );
    expect(three).not.toContain("What you receive");
    expect(three.indexOf("### What you deliver")).toBeLessThan(three.indexOf("### What the other parties owe"));

    // Markup in a party's name stays inert in the note, the headings and the identity line.
    const marked = brief(
      {
        ...attributed,
        parties: ["*Club*", "The_Member"],
        obligation_attributions: [
          { obligation: open, owed_by: "*Club*" },
          { obligation: pay, owed_by: "The_Member" },
        ],
      },
      { party: "The_Member" },
    ).markdown;
    expect(marked).toContain("- **Your party:** The\\_Member (confirmed by you)");
    expect(marked).toContain("Grouped by the party you confirmed: The\\_Member.");
    expect(marked).toContain("**Owed by \\*Club\\***");
  });

  it("says what other parties owe, never what you receive, when three parties are listed", () => {
    const pay = "Pay monthly dues";
    const open = "Open the gym every day";
    const kit = "Lend club kit";
    const three = {
      ...FULL_RESULT,
      parties: ["Riverside Club", "The Member", "Towel Co"],
      obligations: [open, pay, kit],
      obligation_attributions: [
        { obligation: open, owed_by: "Riverside Club" },
        { obligation: pay, owed_by: "Riverside Club" },
        { obligation: kit, owed_by: "Riverside Club" },
      ],
    };
    const { markdown } = brief(three, { party: "The Member", latest: true });
    const obligations = section(markdown, "Obligations in the contract");
    expect(obligations).toContain(
      ["### What the other parties owe", "", "#### Owed by Riverside Club", ""].join("\n"),
    );
    expect(obligations).not.toMatch(/What you (deliver|receive)/);
    // Your side agrees.
    const side = section(markdown, "Your side");
    expect(side).toContain(["### What other parties owe", "", "#### Owed by Riverside Club"].join("\n"));
    expect(side).not.toContain("What you receive");
    // With the third party gone, the same obligations are what you receive.
    expect(
      section(
        brief({ ...three, parties: ["Riverside Club", "The Member"] }, { party: "The Member" }).markdown,
        "Obligations in the contract",
      ),
    ).toContain(["### What you receive", "", "**Owed by Riverside Club**"].join("\n"));
  });

  it("keeps the flat list for an earlier analysis that does not list the confirmed party", () => {
    const pay = "Pay monthly dues";
    const open = "Open the gym every day";
    // The latest analysis lists "The Member"; this earlier one named the same side "Member".
    const earlier = {
      ...FULL_RESULT,
      parties: ["Riverside Club", "Member"],
      obligations: [open, pay],
      obligation_attributions: [
        { obligation: open, owed_by: "Riverside Club" },
        { obligation: pay, owed_by: "Member" },
      ],
    };
    for (const options of [{ historical: true, latest: false }, { latest: true }]) {
      const { markdown } = brief(earlier, { party: "The Member", ...options });
      const obligations = section(markdown, "Obligations in the contract");
      expect(obligations).not.toMatch(/Grouped by|What you (deliver|receive)|What the other parties owe/);
      expect(obligations).toContain(`- ${open}`);
      expect(obligations).toContain("Owed by Riverside Club");
      expect(obligations).toContain("Owed by Member");
      // The flat list is the same as with no confirmed party.
      expect(obligations).toBe(
        section(brief(earlier, { ...options, party: null }).markdown, "Obligations in the contract"),
      );
      expect(markdown).not.toContain("## Your side");
    }
  });

  it("is unchanged without a confirmed party, and keeps the flat list for a legacy analysis", () => {
    const attributed = {
      ...FULL_RESULT,
      parties: ["Riverside Club", "The Member"],
      obligations: ["Pay monthly dues"],
      obligation_attributions: [{ obligation: "Pay monthly dues", owed_by: "The Member" }],
    };
    const before = brief(attributed);
    expect(brief(attributed, { party: null })).toEqual(before);
    expect(brief(attributed, { party: undefined })).toEqual(before);
    expect(before.markdown).not.toMatch(/Your party|Grouped by|What you (deliver|receive)/);

    // An analysis stored before attributions keeps its flat list; only the identity line is added.
    const legacy = brief(FULL_RESULT, { party: "Member" }).markdown;
    expect(section(legacy, "Obligations in the contract")).toBe(
      section(brief(FULL_RESULT).markdown, "Obligations in the contract"),
    );
    expect(legacy).toContain("- **Your party:** Member (confirmed by you)");
  });

  it("says who pays whom under the payment, with You for the confirmed party", () => {
    const clause = "The Member pays Riverside Club £45 each month by direct debit.";
    const paying = (fields: Record<string, unknown> = {}) => ({
      ...FULL_RESULT,
      parties: ["Riverside Club", "The Member"],
      summary: {
        ...FULL_RESULT.summary,
        payments: {
          amount: "£45",
          frequency: "Monthly",
          fees: [],
          payment_citation: citation(clause, 200),
        },
      },
      payment_parties: { paid_by: "The Member", paid_to: "Riverside Club" },
      ...fields,
    });
    const paymentsOf = (
      result: Record<string, unknown>,
      party: string | null = null,
    ) => section(brief(result, { party }).markdown, "Payments and fees");
    const NOTE =
      "  - Who pays is this analysis's reading of the quoted clause; check it against the quotation.";

    expect(paymentsOf(paying()).trim()).toBe(
      [
        "## Payments and fees",
        "",
        "- **Amount:** £45",
        "- **Frequency:** Monthly",
        "  - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        `    > ${clause}`,
        "- **Who pays:** Paid by The Member to Riverside Club",
        NOTE,
        "- **Fees:** None listed",
      ].join("\n"),
    );
    expect(paymentsOf(paying(), "The Member")).toContain(
      `- **Who pays:** You pay Riverside Club\n${NOTE}\n`,
    );
    expect(paymentsOf(paying(), "Riverside Club")).toContain(
      `- **Who pays:** The Member pays you\n${NOTE}\n`,
    );
    const payerOnly = paying({ payment_parties: { paid_by: "The Member", paid_to: null } });
    expect(paymentsOf(payerOnly)).toContain("- **Who pays:** Paid by The Member\n");
    expect(paymentsOf(payerOnly, "The Member")).toContain("- **Who pays:** You pay this\n");
    expect(paymentsOf(payerOnly, "Riverside Club")).toContain("- **Who pays:** Paid by The Member\n");
    const unclear = paying({ payment_parties: { paid_by: null, paid_to: null } });
    expect(paymentsOf(unclear, "The Member")).toContain(`- **Who pays:** Unclear who pays this\n${NOTE}\n`);
    // "You" never appears without a confirmed party, and the note appears once.
    expect(paymentsOf(paying())).not.toMatch(/\bYou\b|\byou\b/);
    expect(paymentsOf(paying()).split("Who pays is this analysis's reading").length).toBe(2);

    // Markup in a party's name stays inert.
    expect(
      paymentsOf(
        paying({
          parties: ["*Club*", "The_Member"],
          payment_parties: { paid_by: "The_Member", paid_to: "*Club*" },
        }),
      ),
    ).toContain("- **Who pays:** Paid by The\\_Member to \\*Club\\*\n");
  });

  it("adds no who-pays line to a report stored before it, or to an unstated payment", () => {
    // FULL_RESULT has no payment_parties, like every report analysed before this change.
    for (const party of [null, "Member"]) {
      expect(section(brief(FULL_RESULT, { party }).markdown, "Payments and fees")).toBe(
        section(brief(FULL_RESULT).markdown, "Payments and fees"),
      );
    }
    expect(brief(FULL_RESULT, { party: "Member" }).markdown).not.toContain("Who pays");
    const unstated = {
      ...FULL_RESULT,
      summary: {
        ...FULL_RESULT.summary,
        payments: { amount: "Not specified", frequency: null, fees: [] },
      },
    };
    const before = section(brief(unstated).markdown, "Payments and fees");
    const recorded = { ...unstated, payment_parties: { paid_by: null, paid_to: null } };
    expect(section(brief(recorded, { party: "Member" }).markdown, "Payments and fees")).toBe(before);
    expect(before).not.toContain("Who pays");
  });

  it("says who pays each extra fee under it, before its quotation, with the note once", () => {
    const late = "Late payment fee of £10";
    const joining = "Joining fee of £20";
    const lateClause = "The Member must pay Riverside Club a £10 late fee.";
    const joiningClause = "New members pay a one-off joining fee of £20.";
    const QUOTED =
      "**Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):";
    const NOTE =
      "Who pays is this analysis's reading of the quoted clause; check it against the quotation.";
    const charging = (payments: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) => ({
      ...FULL_RESULT,
      parties: ["Riverside Club", "The Member"],
      summary: {
        ...FULL_RESULT.summary,
        payments: {
          amount: null,
          frequency: null,
          fees: [late, joining],
          fee_citations: [
            { fee: late, citation: citation(lateClause, 300) },
            { fee: joining, citation: citation(joiningClause, 200) },
          ],
          fee_parties: [
            { fee: late, paid_by: "The Member", paid_to: "Riverside Club" },
            { fee: joining, paid_by: null, paid_to: null },
          ],
          ...payments,
        },
      },
      ...fields,
    });
    const paymentsOf = (result: Record<string, unknown>, party: string | null = null) =>
      section(brief(result, { party }).markdown, "Payments and fees");

    expect(paymentsOf(charging()).trim()).toBe(
      [
        "## Payments and fees",
        "",
        "- **Amount:** Not specified",
        "- **Frequency:** Not specified",
        `- **Fees:** ${NOTE}`,
        `  - ${late}`,
        "    - **Paid by The Member to Riverside Club**",
        `    - ${QUOTED}`,
        `      > ${lateClause}`,
        `  - ${joining}`,
        "    - **Unclear who pays this**",
        `    - ${QUOTED}`,
        `      > ${joiningClause}`,
      ].join("\n"),
    );
    expect(paymentsOf(charging(), "The Member")).toContain(`  - ${late}\n    - **You pay Riverside Club**\n`);
    expect(paymentsOf(charging(), "Riverside Club")).toContain(`  - ${late}\n    - **The Member pays you**\n`);
    expect(paymentsOf(charging())).not.toMatch(/\bYou\b|\byou\b/);

    // With the payment's own line, the note stays under it, once.
    const paying = charging(
      {
        amount: "£45",
        frequency: "Monthly",
        payment_citation: citation("The Member pays Riverside Club £45 each month.", 50),
      },
      { payment_parties: { paid_by: "The Member", paid_to: "Riverside Club" } },
    );
    const both = paymentsOf(paying);
    expect(both).toContain(`- **Who pays:** Paid by The Member to Riverside Club\n  - ${NOTE}\n- **Fees:**\n`);
    expect(both.split(NOTE).length).toBe(2);

    // A fee with no verified quotation has no entry, so no line and never "Unclear".
    const unquoted = paymentsOf(
      charging({
        fee_citations: [{ fee: late, citation: citation(lateClause, 300) }],
        fee_parties: [{ fee: late, paid_by: "The Member", paid_to: "Riverside Club" }],
      }),
    );
    expect(unquoted).toContain(`  - ${joining} (**No verified quotation**)`);
    expect(unquoted).not.toContain("Unclear who pays");

    // Markup in a party's name stays inert.
    expect(
      paymentsOf(
        charging(
          { fee_parties: [{ fee: late, paid_by: "The_Member", paid_to: "*Club*" }] },
          { parties: ["*Club*", "The_Member"] },
        ),
      ),
    ).toContain("    - **Paid by The\\_Member to \\*Club\\***\n");
  });

  it("adds no fee who-pays line to a report stored before fee_parties", () => {
    const late = "Late payment fee of £10";
    const lateClause = "The Member must pay Riverside Club a £10 late fee.";
    const legacy = {
      ...FULL_RESULT,
      summary: {
        ...FULL_RESULT.summary,
        payments: {
          amount: null,
          frequency: null,
          fees: [late],
          fee_citations: [{ fee: late, citation: citation(lateClause, 300) }],
        },
      },
    };
    const before = section(brief(legacy).markdown, "Payments and fees");
    expect(section(brief(legacy, { party: "Member" }).markdown, "Payments and fees")).toBe(before);
    expect(before).not.toMatch(/Who pays|Paid by|Unclear who pays/);
    expect(before.trim().split("\n").slice(4, 6)).toEqual(["- **Fees:**", `  - ${late}`]);
  });

  it("says who pays each cancellation penalty under it, before its quotation, with the note once", () => {
    const early = "Early exit fee of two months' dues";
    const kit = "Unreturned kit charged at cost";
    const lost = "Lost card fee of £5";
    const earlyClause = "If the Member leaves early, the Member must pay Riverside Club two months' dues.";
    const kitClause = "Kit not returned within 30 days is charged at cost.";
    const QUOTED =
      "**Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):";
    const NOTE =
      "Who pays is this analysis's reading of the quoted clause; check it against the quotation.";
    const ending = (cancellation: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) => ({
      ...FULL_RESULT,
      parties: ["Riverside Club", "The Member"],
      summary: {
        ...FULL_RESULT.summary,
        payments: { amount: null, frequency: null, fees: [] },
        cancellation: {
          how: "Write to the club.",
          notice_period_days: null,
          penalties: [early, kit, lost],
          penalty_citations: [
            { penalty: early, citation: citation(earlyClause, 300) },
            { penalty: kit, citation: citation(kitClause, 200) },
          ],
          penalty_parties: [
            { penalty: early, paid_by: "The Member", paid_to: "Riverside Club" },
            { penalty: kit, paid_by: null, paid_to: null },
          ],
          ...cancellation,
        },
      },
      ...fields,
    });
    const termOf = (result: Record<string, unknown>, party: string | null = null) =>
      section(brief(result, { party }).markdown, "Term, renewal and how it ends");

    const plain = termOf(ending());
    expect(plain).toContain(
      [
        `  - Penalties: ${NOTE}`,
        `    - ${early}`,
        "      - **Paid by The Member to Riverside Club**",
        `      - ${QUOTED}`,
        `        > ${earlyClause}`,
        `    - ${kit}`,
        "      - **Unclear who pays this**",
        `      - ${QUOTED}`,
        `        > ${kitClause}`,
        `    - ${lost} (**No verified quotation**)`,
      ].join("\n"),
    );
    // A penalty without a verified quotation has no entry, so no line and never "Unclear".
    expect(plain.split(lost)[1]).not.toMatch(/Paid by|Unclear who pays/);
    expect(plain.split(NOTE)).toHaveLength(2);
    expect(plain).not.toMatch(/\bYou\b|\byou\b/);

    expect(termOf(ending(), "The Member")).toContain(`    - ${early}\n      - **You pay Riverside Club**\n`);
    expect(termOf(ending(), "Riverside Club")).toContain(`    - ${early}\n      - **The Member pays you**\n`);
    expect(
      termOf(
        ending({ penalty_parties: [{ penalty: early, paid_by: "The Member", paid_to: null }] }),
        "The Member",
      ),
    ).toContain(`    - ${early}\n      - **You pay this**\n`);

    // The Payments and fees note is unchanged by penalty lines: none there, without its own line.
    expect(section(brief(ending()).markdown, "Payments and fees")).not.toContain(NOTE);

    // Markup in a party's name stays inert.
    expect(
      termOf(
        ending(
          { penalty_parties: [{ penalty: early, paid_by: "The_Member", paid_to: "*Club*" }] },
          { parties: ["*Club*", "The_Member"] },
        ),
      ),
    ).toContain("      - **Paid by The\\_Member to \\*Club\\***\n");
  });

  it("adds no penalty who-pays line to a report stored before penalty_parties", () => {
    const early = "Early exit fee of two months' dues";
    const earlyClause = "If the Member leaves early, the Member must pay Riverside Club two months' dues.";
    const legacy = {
      ...FULL_RESULT,
      parties: ["Riverside Club", "The Member"],
      summary: {
        ...FULL_RESULT.summary,
        cancellation: {
          how: "Write to the club.",
          notice_period_days: null,
          penalties: [early],
          penalty_citations: [{ penalty: early, citation: citation(earlyClause, 300) }],
        },
      },
    };
    const termOf = (result: Record<string, unknown>, party: string | null = null) =>
      section(brief(result, { party }).markdown, "Term, renewal and how it ends");
    const before = termOf(legacy);
    // Exactly the lines a report rendered before penalty parties existed.
    expect(before).toContain(
      [
        "- **Cancellation:**",
        "  - How to cancel: Write to the club.",
        "  - Notice period: Not specified",
        "  - Penalties:",
        `    - ${early}`,
        "      - **Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):",
        `        > ${earlyClause}`,
      ].join("\n"),
    );
    expect(before).not.toMatch(/Who pays|Paid by|Unclear who pays|You pay|pays you/);
    expect(termOf(legacy, "The Member")).toBe(before);
    // So does a printed brief: it renders the same Markdown (renderAnalysisBriefMarkdown).
    expect(brief(legacy, { party: "The Member" }).markdown).not.toMatch(/Paid by|You pay|pays you/);
  });

  it("lists the ways to end it under How to cancel, each with its holder line and quotation", () => {
    const leave = "The Member may leave on 30 days' notice";
    const breach = "Either party may end the membership for a serious breach";
    const club = "The club may close the membership if fees go unpaid";
    const unquoted = "The Member may leave if the club moves";
    const leaveClause = "The Member may end this membership by giving 30 days' notice.";
    const breachClause = "Either party may end this membership after a serious breach.";
    const clubClause = "Membership may be closed if fees remain unpaid.";
    const QUOTED =
      "**Verified quotation** (matched in the extracted contract text; it shows where this value comes from, not that this reading is correct):";
    const NOTE =
      "Who holds each right is this analysis's reading of the quoted clause, not legal advice; check it against the quotation.";
    const ending = (cancellation: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) => ({
      ...FULL_RESULT,
      parties: ["Riverside Club", "The Member"],
      summary: {
        ...FULL_RESULT.summary,
        cancellation: {
          how: "Write to the club.",
          notice_period_days: null,
          penalties: [],
          exit_rights: [leave, breach, club, unquoted],
          exit_right_citations: [
            { exit_right: leave, citation: citation(leaveClause, 300) },
            { exit_right: breach, citation: citation(breachClause, 400) },
            { exit_right: club, citation: citation(clubClause, 500) },
          ],
          exit_right_holders: [
            { exit_right: leave, held_by: "The Member" },
            { exit_right: breach, held_by: "either" },
            { exit_right: club, held_by: null },
          ],
          ...cancellation,
        },
      },
      ...fields,
    });
    const termOf = (result: Record<string, unknown>, party: string | null = null) =>
      section(brief(result, { party }).markdown, "Term, renewal and how it ends");

    const plain = termOf(ending());
    expect(plain).toContain(
      [
        "  - How to cancel: Write to the club.",
        `  - Ways to end it: ${NOTE}`,
        `    - ${leave}`,
        "      - **Held by The Member**",
        `      - ${QUOTED}`,
        `        > ${leaveClause}`,
        `    - ${breach}`,
        "      - **Either party**",
        `      - ${QUOTED}`,
        `        > ${breachClause}`,
        `    - ${club}`,
        "      - **Unclear who holds this right**",
        `      - ${QUOTED}`,
        `        > ${clubClause}`,
        `    - ${unquoted} (**No verified quotation**)`,
        "  - Notice period: Not specified",
      ].join("\n"),
    );
    // A right without a verified quotation has no holder entry, so no line and never "Unclear".
    expect(plain.split(unquoted)[1]).not.toMatch(/Held by|Either party|Unclear who holds/);
    expect(plain.split(NOTE)).toHaveLength(2);
    expect(plain).not.toMatch(/\bYou\b|\byou\b/);

    const member = termOf(ending(), "The Member");
    expect(member).toContain(`    - ${leave}\n      - **You hold this right**\n`);
    expect(member).toContain(`    - ${breach}\n      - **Either party, including you**\n`);
    expect(member).toContain(`    - ${club}\n      - **Unclear who holds this right**\n`);
    expect(termOf(ending(), "Riverside Club")).toContain(
      `    - ${leave}\n      - **The Member holds this right**\n`,
    );

    // Markup in a party's name stays inert.
    expect(
      termOf(
        ending(
          { exit_right_holders: [{ exit_right: leave, held_by: "The_Member" }] },
          { parties: ["*Club*", "The_Member"] },
        ),
      ),
    ).toContain("      - **Held by The\\_Member**\n");
  });

  it("renders a report stored before exit rights exactly as before", () => {
    const legacy = {
      ...FULL_RESULT,
      parties: ["Riverside Club", "The Member"],
      summary: {
        ...FULL_RESULT.summary,
        cancellation: { how: "Write to the club.", notice_period_days: null, penalties: [] },
      },
    };
    const termOf = (result: Record<string, unknown>, party: string | null = null) =>
      section(brief(result, { party }).markdown, "Term, renewal and how it ends");
    const before = termOf(legacy);
    // Exactly the lines a report rendered before exit rights existed.
    expect(before).toContain(
      [
        "- **Cancellation:**",
        "  - How to cancel: Write to the club.",
        "  - Notice period: Not specified",
        "  - Penalties: None listed",
      ].join("\n"),
    );
    expect(before).not.toMatch(/Ways to end it|Held by|Either party|holds this right|hold this right/);
    expect(termOf(legacy, "The Member")).toBe(before);
    // An empty list shows nothing either.
    expect(
      termOf({
        ...legacy,
        summary: {
          ...legacy.summary,
          cancellation: { ...legacy.summary.cancellation, exit_rights: [], exit_right_holders: [] },
        },
      }),
    ).toBe(before);
    // So does a printed brief: it renders the same Markdown (renderAnalysisBriefMarkdown).
    expect(brief(legacy, { party: "The Member" }).markdown).not.toMatch(/Ways to end it/);
  });

  it("shows each key date's own verified quotation, marks a date without one, and leaves none identified", () => {
    const datesOf = (fields: Record<string, unknown>) =>
      section(brief({ ...FULL_RESULT, ...fields }).markdown, "Key dates");
    const renewal = { type: "RENEWAL", date: "2026-12-31", derived_from: "End of the first year" };
    const cutoff = { type: "NOTICE_CUTOFF", date: "2026-11-30", derived_from: "One month before renewal" };
    const renewalClause = "The membership renews on 31 December 2026 for a further year.";
    const cutoffClause = "The Member may cancel with one calendar month's notice before renewal.";
    const caveat =
      "  - **Verified quotation** (matched in the extracted contract text; it shows which clause this date comes from, not that the date was worked out correctly):";

    const quoted = datesOf({
      key_dates: [renewal, cutoff],
      key_date_citations: [
        { type: cutoff.type, date: cutoff.date, citation: citation(cutoffClause, 300) },
        { type: renewal.type, date: renewal.date, citation: citation(renewalClause, 200) },
      ],
    });
    expect(quoted).toBe(
      [
        "",
        "## Key dates",
        "",
        "- **Renewal:** 2026-12-31 (from: End of the first year)",
        caveat,
        `    > ${renewalClause}`,
        "- **Notice cutoff:** 2026-11-30 (from: One month before renewal)",
        caveat,
        `    > ${cutoffClause}`,
        "",
      ].join("\n"),
    );
    // Each quotation renders inside its own date's list item as a block quote.
    const tokens = allTokens(marked.lexer(quoted));
    expect(tokens.filter((token) => token.type === "blockquote")).toHaveLength(2);
    expect(tokens.filter((token) => token.type === "list_item")).toHaveLength(4);

    // Two dates of the same type, or the same date of two types: only the exact date is quoted.
    const later = { type: "RENEWAL", date: "2027-12-31", derived_from: null };
    const sameDay = { type: "OTHER", date: renewal.date, derived_from: null };
    const one = datesOf({
      key_dates: [later, sameDay, renewal],
      key_date_citations: [
        { type: renewal.type, date: renewal.date, citation: citation(renewalClause, 200) },
      ],
    });
    expect(one).toContain(
      "- **Renewal:** 2027-12-31 (**No verified quotation**)\n- **Other:** 2026-12-31 (**No verified quotation**)\n- **Renewal:** 2026-12-31 (from: End of the first year)\n",
    );
    expect(one.match(/> /g)).toHaveLength(1);

    // A report stored before key-date quotations, a citation for another contract, one keyed by
    // another type or date, and one stored under the obligations' key.
    for (const fields of [
      { key_dates: [cutoff] },
      {
        key_dates: [cutoff],
        key_date_citations: [
          {
            type: cutoff.type,
            date: cutoff.date,
            citation: { ...citation(cutoffClause), contract_id: "99999999-2222-4333-8444-555555555555" },
          },
        ],
      },
      {
        key_dates: [cutoff],
        key_date_citations: [
          { type: "RENEWAL", date: cutoff.date, citation: citation(cutoffClause) },
          { type: cutoff.type, date: "2026-11-29", citation: citation(cutoffClause) },
        ],
      },
      {
        key_dates: [cutoff],
        obligation_citations: [{ obligation: cutoff.date, citation: citation(cutoffClause) }],
      },
    ]) {
      const marked = datesOf(fields);
      expect(marked).toContain(
        "- **Notice cutoff:** 2026-11-30 (from: One month before renewal) (**No verified quotation**)",
      );
      expect(marked).not.toContain(cutoffClause);
    }

    // No key dates keeps the unchanged text.
    expect(datesOf({ key_dates: [] })).toBe("\n## Key dates\n\nNone identified in this analysis.\n");
  });

  it("renders an unknown auto-renewal as unknown, not as no", () => {
    const { markdown } = brief({
      ...FULL_RESULT,
      summary: {
        ...FULL_RESULT.summary,
        renewal: { auto_renew: null, renewal_period: null },
      },
    });
    expect(markdown).toContain("  - Automatic renewal: Unknown");
    expect(markdown).not.toContain("Does not auto-renew");
  });

  it("labels verified, unverified and missing quotations", () => {
    const findings = section(brief(FULL_RESULT).markdown, "Findings and draft emails").split(
      "\n### Draft emails\n",
    )[0]!;
    const [first, second, third] = findings.split(/\n#### \d+\. /).slice(1);

    expect(first).toContain("**Verified quotation**");
    expect(first).toContain("> shall renew automatically");
    expect(second).toContain("**Unverified quotation**");
    expect(second).not.toContain("Verified quotation");
    expect(second).toContain("> may increase fees annually");
    expect(second).toContain("- **Severity:** Not provided");
    expect(second).toContain("- **Confidence:** Not provided");
    expect(second).not.toContain("Found in");
    expect(third).not.toMatch(/quotation\*\*|^>/m);
    expect(third).toContain("No source quotation.");
  });

  it("does not call a citation verified unless it matches this contract's analysed revision", () => {
    const stale = flag({
      evidence: { quote: "shall renew automatically", segment: "full" },
      citation: { ...citation("shall renew automatically"), revision: `sha256:${"b".repeat(64)}` },
    });
    const otherContract = flag({
      citation: {
        ...citation("shall renew automatically"),
        contract_id: "99999999-2222-4333-8444-555555555555",
      },
    });
    const findings = section(
      brief({ ...FULL_RESULT, red_flags: [stale, otherContract] }).markdown,
      "Findings and draft emails",
    );
    expect(findings).not.toContain("Verified quotation");
    expect(findings).toContain("**Unverified quotation**");
    // A citation that fails the check, without a proposal of its own, shows no quote at all.
    expect(findings.split(/\n#### \d+\. /)[2]).toContain("No source quotation.");
  });

  it("states confirmed, proposed-only and absent jurisdictions", () => {
    const confirmed = section(brief(FULL_RESULT).markdown, "Jurisdiction");
    expect(confirmed).toContain("**Confirmed:** England and Wales (confirmed when this analysis ran).");
    expect(confirmed).toContain("**Verified quotation**");
    expect(confirmed).toContain("> governed by the laws of England and Wales");

    const proposedOnly = section(
      brief({
        ...FULL_RESULT,
        comparison_jurisdiction: null,
        comparisons_withheld: true,
        normal_in_region: [],
        proposed_jurisdiction: {
          jurisdiction: "Scotland",
          evidence: { quote: "the laws of Scotland", segment: "section-3" },
          citation: null,
        },
      }).markdown,
      "Jurisdiction",
    );
    expect(proposedOnly).toContain("**Proposed, not confirmed:** Scotland");
    expect(proposedOnly).not.toContain("**Confirmed:**");
    expect(proposedOnly).toContain("**Unverified quotation**");

    const absent = section(
      brief({
        ...FULL_RESULT,
        comparison_jurisdiction: null,
        proposed_jurisdiction: null,
        comparisons_withheld: true,
        normal_in_region: [],
      }).markdown,
      "Jurisdiction",
    );
    expect(absent).toContain("**Not confirmed.**");
    expect(absent).not.toContain("quotation");
  });

  it("includes regional comparisons only when the page would show them", () => {
    const shown = section(brief(FULL_RESULT).markdown, "Jurisdiction");
    expect(shown).toContain("### Regional comparisons");
    expect(shown).toContain("Compared with typical practice in the confirmed jurisdiction.");
    expect(shown).toContain("- **Notice period** (typical)");
    expect(shown).toContain("  - Typical: 30 days");

    // Withheld reports never list comparisons, even if stored data still carries some.
    const withheld = section(
      brief({ ...FULL_RESULT, comparisons_withheld: true }).markdown,
      "Jurisdiction",
    );
    expect(withheld).not.toContain("### Regional comparisons");
    expect(withheld).not.toContain("30 days");
    expect(withheld).toContain("Regional comparisons are not included");

    // Reports saved before withholding existed keep their comparisons, marked unconfirmed.
    const legacy = section(
      brief({ ...FULL_RESULT, comparisons_withheld: undefined }).markdown,
      "Jurisdiction",
    );
    expect(legacy).toContain("Generated without a confirmed jurisdiction.");
  });

  it("always keeps the extraction warning and coverage notices, listing each once", () => {
    const warning = "Scanned pages were read with OCR and may contain errors.";
    const coverage = section(
      brief(
        {
          ...FULL_RESULT,
          coverage_notices: [...FULL_RESULT.coverage_notices!, FULL_RESULT.coverage_notices![0]!],
        },
        { contract: { extractionWarning: warning } },
      ).markdown,
      "Coverage",
    );
    expect(coverage).toContain(`- **Text extraction:** ${warning}`);
    expect(coverage).toContain(
      "  - Only part of this contract was analysed: the middle pages were skipped.",
    );
    expect(coverage.split(warning)).toHaveLength(2);
    expect(coverage.split("middle pages were skipped")).toHaveLength(2);

    // Without a current warning, the report's own copy of it stays listed.
    const withoutWarning = section(brief(FULL_RESULT).markdown, "Coverage");
    expect(withoutWarning).toContain(`  - ${warning}`);
    expect(withoutWarning).not.toContain("Text extraction");
  });

  it("marks an outdated or earlier analysis", () => {
    const outdated = brief(FULL_RESULT, { contract: { status: "UPLOADED" } }).markdown;
    expect(outdated).toContain(
      "**Outdated analysis.** This analysis uses older evidence. The contract or project context has changed; analyze again for a current result.",
    );
    expect(brief(FULL_RESULT, { contract: { status: null } }).markdown).toContain(
      "**Outdated analysis.**",
    );
    expect(brief(FULL_RESULT, { historical: true }).markdown).toContain(
      "**Earlier analysis.** A newer analysis of this contract exists.",
    );
    expect(brief(FULL_RESULT).markdown).not.toContain("Earlier analysis");
  });

  it("keeps Markdown in titles, quotes and model text inert", () => {
    const hostile = [
      "# Injected heading",
      "> fake quote",
      "```js",
      "alert(1)",
      "```",
      "- injected item",
      "1. injected step",
      "| a | b |",
      "| - | - |",
      "    indented code",
      "<script>alert(1)</script> [click](https://evil.example) ![x](https://evil.example/x.png)",
      "**bold** _em_ ~~strike~~ $x$ &copy;",
    ].join("\n");
    const title = "# Lease `v2` <b>bold</b> [link](https://evil.example) |x|";
    const { filename, markdown } = brief(
      {
        ...FULL_RESULT,
        coverage_notices: [hostile],
        key_points: [hostile],
        red_flags: [
          flag({
            type: hostile,
            explanation: hostile,
            where: hostile,
            evidence: { quote: hostile, segment: "full" },
            citation: citation(hostile),
          }),
          flag({ evidence: { quote: hostile, segment: "full" } }),
        ],
        next_actions: {
          questions_to_ask: [hostile],
          email_templates: [{ subject: hostile, body: `${hostile}\n\`\`\`\`\nafter fence` }],
        },
        obligations: [hostile],
        disclaimer: hostile,
      },
      { contract: { title, extractionWarning: hostile } },
    );

    expect(filename).toBe("signloop-brief-lease-v2-b-bold-b-link-https-evil-example-x-2026-10-29.md");
    const tokens = allTokens(marked.lexer(markdown));
    const types = new Set(tokens.map((token) => token.type));
    for (const type of ["html", "image", "table", "em", "del"]) {
      expect(types, type).not.toContain(type);
    }
    // A bare URL may still autolink, but only as itself: no text can hide where a link goes.
    for (const link of tokens.filter((token) => token.type === "link")) {
      expect("href" in link && link.href).toMatch(/^https:\/\/evil\.example/);
      expect("text" in link && link.text).toBe(link.raw);
    }
    const headings = tokens.filter((token) => token.type === "heading");
    expect(headings.filter((token) => "depth" in token && token.depth === 1)).toHaveLength(1);
    for (const heading of headings) {
      expect(heading.raw).not.toMatch(/^#+ Injected heading/);
    }
    // Only the source revision is a code span, and only the email drafts are code blocks.
    const codeSpans = tokens.filter((token) => token.type === "codespan");
    expect(codeSpans.map((token) => "text" in token && token.text)).toEqual([REVISION]);
    const codeBlocks = tokens.filter((token) => token.type === "code");
    expect(codeBlocks).toHaveLength(1);
    expect(codeBlocks[0]).toMatchObject({ lang: "text" });
    expect("text" in codeBlocks[0]! && codeBlocks[0].text).toContain("after fence");
    // The brief's strong labels never contain contract text.
    for (const strong of tokens.filter((token) => token.type === "strong")) {
      expect("text" in strong && strong.text).not.toMatch(/bold|Injected/);
    }

    const html = marked.parse(markdown, { async: false });
    expect(html).not.toMatch(/<script|<b>|<img|<table|<del|<em>|>click</);
    expect(html).toContain("# Injected heading");
    expect(html).toContain("&lt;script&gt;");
    // The jurisdiction's and the two findings' quotations stay single blockquotes; the injected
    // "> fake quote" neither nests nor starts one of its own.
    const quotes = tokens.filter((token) => token.type === "blockquote");
    expect(quotes).toHaveLength(3);
    for (const quote of quotes) {
      expect(allTokens("tokens" in quote ? (quote.tokens as Token[]) : []).map((t) => t.type))
        .not.toContain("blockquote");
    }
  });
});

describe("renderAnalysisBriefMarkdown: Before you sign", () => {
  const CLARIFY = "Before you sign: what to clarify";

  it("lists coverage gaps, unverified and unstated facts, findings by severity and the questions, in that order", () => {
    const { markdown } = brief(
      {
        ...FULL_RESULT,
        summary: {
          ...FULL_RESULT.summary,
          // Payment is not stated; the rest of the summary has no citations.
          payments: { amount: null, frequency: null, fees: ["Joining fee of £20"] },
        },
      },
      { contract: { extractionWarning: "Scanned pages were read with OCR and may contain errors." } },
    );
    const clarify = section(markdown, CLARIFY);

    expect(clarify.trim().split("\n")).toEqual([
      `## ${CLARIFY}`,
      "",
      "Built from this analysis. Each entry points to the full fact or finding in the sections below.",
      "",
      "### Coverage gaps",
      "",
      "- **Text extraction:** Scanned pages were read with OCR and may contain errors.",
      "- **Analysis coverage:** Only part of this contract was analysed: the middle pages were skipped.",
      "",
      "### Stated without a verified quotation",
      "",
      "- **Notice period:** one calendar month (No verified quotation)",
      "- **Renewal:** Auto-renews, period 12 months (No verified quotation)",
      "- **Term:** 12 months, starts 2026-01-01, ends 2026-12-31 (No verified quotation)",
      "- **Fee:** Joining fee of £20 (No verified quotation)",
      "- **Penalty:** Early exit fee of two months' dues (No verified quotation)",
      "- **Obligation:** Pay monthly dues (No verified quotation)",
      "- **Key date:** Notice cutoff: 2026-11-30 (No verified quotation)",
      "",
      "### Not stated",
      "",
      "- **Payment:** Not specified",
      "",
      "### Findings",
      "",
      "- **Finding 1:** Auto-renewal (severity 7/10)",
      "- **Finding 3:** Liability (severity 7/10)",
      "- **Finding 2:** Price increase (severity not provided)",
      "",
      "### Questions to ask",
      "",
      "Suggested by the analysis. Review and adapt them before you use them.",
      "",
      "1. Can the renewal be switched off?",
    ]);
    // The findings it points to keep their numbers.
    expect(section(markdown, "Findings and draft emails")).toContain("#### 3. Liability");
  });

  it("says every stated fact is quoted only when coverage is full, and never that there is nothing to clarify", () => {
    const quoted = {
      source: SOURCE,
      summary: {
        what_it_is: "A gym membership agreement.",
        payments: { amount: "£45", frequency: "Monthly", fees: [], payment_citation: citation("£45 a month") },
        term: { start: null, end: null, minimum_term: "12 months", term_citation: citation("twelve months") },
        renewal: { auto_renew: true, renewal_period: null, renewal_citation: citation("renews") },
        cancellation: {
          how: "Write to the club.",
          notice_period_days: 30,
          notice_period_text: null,
          penalties: [],
          notice_citation: citation("30 days"),
        },
      },
      red_flags: [],
      key_dates: [],
      obligations: [],
      parties: [],
      key_points: [],
      coverage_notices: [],
      next_actions: { questions_to_ask: [], email_templates: [] },
    };
    const full = section(brief(quoted).markdown, CLARIFY);
    expect(full).toContain("\nEvery stated fact has a verified quotation.\n");
    expect(full).not.toContain("### Stated without a verified quotation");
    expect(full).not.toContain("### Not stated");
    expect(full).not.toMatch(/nothing to clarify/i);

    const partial = section(
      brief({ ...quoted, coverage_notices: ["Only part of this contract was analysed."] }).markdown,
      CLARIFY,
    );
    expect(partial).toContain("- **Analysis coverage:** Only part of this contract was analysed.");
    expect(partial).toContain(
      "Every stated fact has a verified quotation in the text this analysis read. The coverage gaps above may hide facts it did not see.",
    );
    expect(partial).not.toContain("\nEvery stated fact has a verified quotation.\n");
  });

  it("lists each stated fact of an analysis from before quotations without throwing", () => {
    const legacy = { ...FULL_RESULT } as Record<string, unknown>;
    delete legacy.source;
    let markdown = "";
    expect(() => {
      markdown = brief(legacy).markdown;
    }).not.toThrow();
    const clarify = section(markdown, CLARIFY);
    expect(clarify.match(/\(No verified quotation\)$/gm)).toHaveLength(8);
    expect(clarify).not.toContain("Every stated fact has a verified quotation");
  });

  it("escapes model text and lists the questions exactly once", () => {
    const { markdown } = brief({
      ...FULL_RESULT,
      next_actions: {
        questions_to_ask: ["# Is the **renewal** optional?", "Who pays [fees](https://evil.example)?"],
        email_templates: [],
      },
    });
    const clarify = section(markdown, CLARIFY);
    expect(clarify).toContain("1. \\# Is the \\*\\*renewal\\*\\* optional?");
    expect(clarify).toContain("2. Who pays \\[fees\\](https://evil.example)?");
    expect(markdown.match(/Questions to ask/g)).toHaveLength(1);
    expect(markdown.match(/Is the \\\*\\\*renewal/g)).toHaveLength(1);

    const tokens = allTokens(marked.lexer(clarify));
    expect(tokens.filter((token) => token.type === "heading").map((token) => "text" in token && token.text))
      .not.toContain("Is the **renewal** optional?");
    for (const strong of tokens.filter((token) => token.type === "strong")) {
      expect("text" in strong && strong.text).not.toMatch(/renewal\b/);
    }
    // A bare URL may still autolink, but only as itself: the bracketed text never becomes a link.
    for (const link of tokens.filter((token) => token.type === "link")) {
      expect("text" in link && link.text).toBe("https://evil.example");
    }
  });
});

describe("renderAnalysisBriefMarkdown: Unclear attributions in Before you sign", () => {
  const CLARIFY = "Before you sign: what to clarify";
  const UNCLEAR = "### Unclear who owes, pays or holds this";
  const tidy = "Keep the *locker* tidy";
  const dues = "Pay monthly dues";
  const exit = "End the membership on one month's notice";
  const early = "End it early if the club closes";
  /**
   * Every attribution recorded and every item quoted except the obligation `dues`; `who` sets what
   * the stored attributions say (null for Unclear). `dues` is always Unclear and unquoted, so it
   * stays under "Stated without a verified quotation".
   */
  const attributed = (who: string | null, holder: string | null = who) => ({
    ...FULL_RESULT,
    coverage_notices: [],
    parties: ["Riverside Club", "The Member"],
    obligations: [tidy, dues],
    obligation_citations: [{ obligation: tidy, citation: citation("lockers are kept tidy", 200) }],
    obligation_attributions: [
      { obligation: tidy, owed_by: who },
      { obligation: dues, owed_by: null },
    ],
    payment_parties: { paid_by: who, paid_to: null },
    summary: {
      ...FULL_RESULT.summary,
      payments: {
        amount: "£45",
        frequency: "Monthly",
        fees: ["Joining fee of £20"],
        payment_citation: citation("£45 each month", 300),
        fee_citations: [{ fee: "Joining fee of £20", citation: citation("a joining fee", 320) }],
        fee_parties: [{ fee: "Joining fee of £20", paid_by: who, paid_to: null }],
      },
      cancellation: {
        ...FULL_RESULT.summary.cancellation,
        penalty_citations: [
          { penalty: "Early exit fee of two months' dues", citation: citation("an exit fee", 340) },
        ],
        penalty_parties: [
          { penalty: "Early exit fee of two months' dues", paid_by: who, paid_to: null },
        ],
        exit_rights: [exit, early],
        exit_right_citations: [
          { exit_right: exit, citation: citation("on one month's notice", 400) },
          { exit_right: early, citation: citation("if the club closes", 440) },
        ],
        exit_right_holders: [
          { exit_right: exit, held_by: holder === null ? null : "either" },
          { exit_right: early, held_by: holder },
        ],
      },
    },
  });

  it("lists each quoted Unclear item after the unverified list, with its kind, label and section", () => {
    const clarify = section(brief(attributed(null)).markdown, CLARIFY);
    const lines = clarify.trim().split("\n");
    const start = lines.indexOf(UNCLEAR);
    expect(start).toBeGreaterThan(lines.indexOf("### Stated without a verified quotation"));
    // Each item carries the question of SignLoop's own template, labelled as SignLoop's.
    const question = (text: string) => `  - Question to send (SignLoop's template): ${text}`;
    expect(lines.slice(start, start + 16)).toEqual([
      UNCLEAR,
      "",
      "- **Obligation:** Keep the \\*locker\\* tidy (Unclear who owes this; quoted under Obligations in the contract)",
      question("Which party is responsible for this?"),
      "- **Payment:** £45, Monthly (Unclear who pays this; quoted under Payments and fees)",
      question("Which party pays this, and to whom?"),
      "- **Fee:** Joining fee of £20 (Unclear who pays this; quoted under Payments and fees)",
      question("Which party pays this fee?"),
      "- **Penalty:** Early exit fee of two months' dues (Unclear who pays this; quoted under Term, renewal and how it ends)",
      question("Which party pays this penalty?"),
      `- **Exit right:** ${exit} (Unclear who holds this right; quoted under Term, renewal and how it ends)`,
      question("Which party holds this right to end the agreement?"),
      `- **Exit right:** ${early} (Unclear who holds this right; quoted under Term, renewal and how it ends)`,
      question("Which party holds this right to end the agreement?"),
      "",
      "### Findings",
    ]);
    // The unquoted Unclear obligation is listed once, as unverified.
    expect(clarify).toContain(`- **Obligation:** ${dues} (No verified quotation)`);
    expect(clarify.split(dues)).toHaveLength(2);
  });

  it("keeps SignLoop's template out of the analysis's draft emails", () => {
    const { markdown } = brief(attributed(null));
    const draftEmails = markdown.slice(markdown.indexOf("### Draft emails"));
    expect(draftEmails).not.toContain("SignLoop's template");
    expect(draftEmails).not.toContain("Which party");
    expect(draftEmails).not.toContain("Question before signing");
    // Only the question reaches the brief, never the template's message or subject.
    expect(markdown).not.toContain("I'm reviewing the draft agreement before signing");
    expect(markdown).not.toContain("Question before signing");
  });

  it("lists the group even when every stated fact is quoted", () => {
    const result = attributed(null);
    result.obligations = [tidy];
    result.key_dates = [];
    result.summary.cancellation = {
      ...result.summary.cancellation,
      notice_citation: citation("one calendar month", 500),
    } as typeof result.summary.cancellation;
    result.summary.renewal = { ...result.summary.renewal, renewal_citation: citation("renews", 520) };
    result.summary.term = { ...result.summary.term, term_citation: citation("twelve months", 540) };
    const clarify = section(brief(result).markdown, CLARIFY);
    expect(clarify).not.toContain("### Stated without a verified quotation");
    const lines = clarify.trim().split("\n");
    expect(lines.indexOf(UNCLEAR)).toBe(
      lines.indexOf("Every stated fact has a verified quotation.") + 2,
    );
  });

  it("is the same with or without a confirmed party", () => {
    const without = section(brief(attributed(null)).markdown, CLARIFY);
    const withParty = section(
      brief(attributed(null), { party: "The Member", latest: true }).markdown,
      CLARIFY,
    );
    expect(withParty).toBe(without);
    expect(withParty).not.toContain("The Member");
  });

  it("lists a stated exit right without a verified quotation as unverified, after key dates", () => {
    const result = attributed("The Member");
    result.summary.cancellation.exit_right_citations = [];
    result.summary.cancellation.exit_right_holders = [];
    const clarify = section(brief(result).markdown, CLARIFY);
    expect(clarify).not.toContain(UNCLEAR);
    const lines = clarify.trim().split("\n");
    const keyDate = lines.indexOf("- **Key date:** Notice cutoff: 2026-11-30 (No verified quotation)");
    expect(lines.slice(keyDate + 1, keyDate + 3)).toEqual([
      `- **Exit right:** ${exit} (No verified quotation)`,
      `- **Exit right:** ${early} (No verified quotation)`,
    ]);
  });

  it("renders a brief with no Unclear items byte-for-byte as before", async () => {
    // Every attribution names a party; the snapshot was rendered by the code before this group.
    const { markdown } = brief(attributed("The Member", "The Member"));
    expect(markdown).not.toContain(UNCLEAR);
    await expect(markdown).toMatchFileSnapshot("__snapshots__/before-you-sign-no-unclear.md");
  });

  describe("Your decisions", () => {
    function keysOf(result: Partial<AnalysisResult>) {
      const checklist = clarifyBeforeSigning({ contractId: CONTRACT_ID, resultJson: result });
      return clarifyChecklistKeys(checklist, { contractId: CONTRACT_ID, resultJson: result });
    }
    function decision(itemKey: string, overrides: Partial<BriefDecision> = {}): BriefDecision {
      return {
        itemKey,
        sourceRevision: REVISION,
        state: "open",
        reason: "Asked the club.",
        itemLabel: "Saved label",
        updatedAt: "2026-12-04T09:30:00.000Z",
        ...overrides,
      };
    }
    const decisionsOf = (result: Partial<AnalysisResult>, decisions: BriefDecision[]) =>
      section(
        brief(result, { decisions: { status: "loaded", decisions } }).markdown,
        "Your decisions",
      );

    it("lists a decision under its Unclear item, after unverified items and before findings", () => {
      const result = attributed(null);
      const keys = keysOf(result);
      expect(keys.unclear).toHaveLength(6);
      const lines = decisionsOf(result, [
        decision(keys.findings[0]!.key, { reason: "Finding reason." }),
        decision(keys.unclear[5]!.key, { reason: "Who holds the early exit?" }),
        decision(keys.unverified[0]!.key, { reason: "Unverified reason." }),
      ])
        .trim()
        .split("\n")
        .filter((line) => line.startsWith("- **"));
      expect(lines).toHaveLength(3);
      expect(lines[1]).toBe(`- **Exit right:** ${early}`);
      expect(lines[2]).toMatch(/^- \*\*Finding \d+:\*\* /);
      const markdown = decisionsOf(result, [
        decision(keys.unclear[0]!.key, { reason: "Who keeps it tidy?" }),
      ]);
      expect(markdown.trim().split("\n").slice(4)).toEqual([
        "- **Obligation:** Keep the \\*locker\\* tidy",
        "  - Your decision: Still open",
        "  - Last updated: Dec 4, 2026",
        "  - Your reason:",
        "    > Who keeps it tidy?",
      ]);
      expect(markdown).not.toContain("From earlier analyses");
    });

    it("lists an Unclear item's decision under From earlier analyses once its party is named", () => {
      const key = keysOf(attributed(null)).unclear[0]!.key;
      const markdown = decisionsOf(attributed("The Member"), [
        decision(key, { itemLabel: `Obligation: ${tidy}` }),
      ]);
      expect(markdown).toContain("### From earlier analyses");
      expect(markdown).toContain(`- **Item when saved:** Obligation: Keep the \\*locker\\* tidy`);
    });

    it("renders a brief whose decisions touch no Unclear item byte-for-byte as before", async () => {
      // The snapshot was rendered by the code before Unclear items took decisions.
      const result = attributed(null);
      const keys = keysOf(result);
      const { markdown } = brief(result, {
        decisions: {
          status: "loaded",
          decisions: [
            decision(keys.questions[0]!.key, { state: "resolved", reason: "They said no." }),
            decision(keys.findings[1]!.key, { state: "accepted", reason: "" }),
            decision(keys.unverified[0]!.key),
            decision(keys.findings[0]!.key, {
              sourceRevision: `sha256:${"b".repeat(64)}`,
              itemLabel: "Finding: an older one",
            }),
          ],
        },
      });
      expect(markdown).toContain(UNCLEAR);
      await expect(markdown).toMatchFileSnapshot(
        "__snapshots__/your-decisions-no-unclear-decision.md",
      );
    });
  });
});

describe("renderAnalysisBriefMarkdown: decision order", () => {
  const VALUE_CAVEAT =
    "matched in the extracted contract text; it shows where this value comes from, not that this reading is correct";
  const DATE_CAVEAT =
    "matched in the extracted contract text; it shows which clause this date comes from, not that the date was worked out correctly";
  const PAYMENTS = "Payments and fees";
  const TERM = "Term, renewal and how it ends";
  const OBLIGATIONS = "Obligations in the contract";
  const DATES = "Key dates";

  // Every fact with a citation slot: its group, its line, the indent of its quotation, the
  // quotation's caveat, and the clause quoted in the fully cited fixture.
  const CITED_FACTS = [
    [PAYMENTS, "- **Frequency:** Monthly", "  ", VALUE_CAVEAT, "Members pay £45 each month."],
    [PAYMENTS, "  - Joining fee of £20", "    ", VALUE_CAVEAT, "A one-off joining fee of £20 applies."],
    [TERM, "  - Minimum term: 12 months", "    ", VALUE_CAVEAT, "Membership lasts at least 12 months."],
    [TERM, "  - Renewal period: 12 months", "    ", VALUE_CAVEAT, "It renews for further 12-month terms."],
    [TERM, "  - Notice period: one calendar month", "    ", VALUE_CAVEAT, "Cancel on one calendar month's notice."],
    [TERM, "    - Early exit fee of two months' dues", "      ", VALUE_CAVEAT, "Leaving early costs two months' dues."],
    [OBLIGATIONS, "- Pay monthly dues", "  ", VALUE_CAVEAT, "The Member pays the monthly dues."],
    [
      DATES,
      "- **Notice cutoff:** 2026-11-30 (from: One month before renewal)",
      "  ",
      DATE_CAVEAT,
      "Notice must arrive by 30 November 2026.",
    ],
  ] as const;
  // Facts without a citation slot of their own, which never carry a quotation or marker.
  const PLAIN_FACTS = [
    [PAYMENTS, "- **Amount:** £45"],
    [TERM, "  - Start: 2026-01-01"],
    [TERM, "  - End: 2026-12-31"],
    [TERM, "  - Automatic renewal: Auto-renews"],
    [TERM, "  - How to cancel: Write to the club."],
  ] as const;

  const quote = (index: number) => citation(CITED_FACTS[index]![4], 100 + index * 100);
  const CITED: AnalysisResult = {
    ...FULL_RESULT,
    summary: {
      ...FULL_RESULT.summary,
      payments: {
        ...FULL_RESULT.summary.payments,
        payment_citation: quote(0),
        fee_citations: [{ fee: "Joining fee of £20", citation: quote(1) }],
      },
      term: { ...FULL_RESULT.summary.term, term_citation: quote(2) },
      renewal: { ...FULL_RESULT.summary.renewal, renewal_citation: quote(3) },
      cancellation: {
        ...FULL_RESULT.summary.cancellation,
        notice_citation: quote(4),
        penalty_citations: [{ penalty: "Early exit fee of two months' dues", citation: quote(5) }],
      },
    },
    obligation_citations: [{ obligation: "Pay monthly dues", citation: quote(6) }],
    key_date_citations: [{ type: "NOTICE_CUTOFF", date: "2026-11-30", citation: quote(7) }],
  };

  function count(markdown: string, text: string): number {
    return markdown.split(text).length - 1;
  }

  it("puts each fact once, in its group, with its verified quotation", () => {
    const { markdown } = brief(CITED);
    for (const [heading, line, indent, caveat, clause] of CITED_FACTS) {
      const quoted = `\n${line}\n${indent}- **Verified quotation** (${caveat}):\n${indent}  > ${clause}\n`;
      expect(section(markdown, heading), line).toContain(quoted);
      expect(count(markdown, `\n${line}\n`), line).toBe(1);
      expect(count(markdown, clause), line).toBe(1);
    }
    for (const [heading, line] of PLAIN_FACTS) {
      expect(section(markdown, heading), line).toContain(`\n${line}\n`);
      expect(count(markdown, `\n${line}`), line).toBe(1);
    }
    for (const heading of [PAYMENTS, TERM, OBLIGATIONS, DATES]) {
      expect(section(markdown, heading)).not.toContain("No verified quotation");
    }
    expect(section(markdown, "Before you sign: what to clarify")).toContain(
      "Every stated fact has a verified quotation in the text this analysis read.",
    );
    expect(section(markdown, "Overview")).not.toMatch(/quotation/i);
  });

  it("puts each fact once, in its group, marked when it has no verified quotation", () => {
    const { markdown } = brief(FULL_RESULT);
    for (const [heading, line] of CITED_FACTS) {
      expect(section(markdown, heading), line).toContain(`\n${line} (**No verified quotation**)\n`);
      expect(count(markdown, `\n${line}`), line).toBe(1);
    }
    for (const [heading, line] of PLAIN_FACTS) {
      expect(section(markdown, heading), line).toContain(`\n${line}\n`);
      expect(count(markdown, `\n${line}`), line).toBe(1);
    }
    expect(markdown).not.toContain("**Verified quotation** (matched in the extracted contract text; it shows");
    // The overview's facts have no citation slot, so they are never marked.
    expect(section(markdown, "Overview")).not.toMatch(/quotation/i);
  });

  it("keeps questions in the checklist and draft emails under the findings", () => {
    const { markdown } = brief(FULL_RESULT);
    const clarify = section(markdown, "Before you sign: what to clarify");
    const findings = section(markdown, "Findings and draft emails");
    expect(count(markdown, "Can the renewal be switched off?")).toBe(1);
    expect(clarify).toContain("1. Can the renewal be switched off?");
    expect(count(markdown, "### Draft emails")).toBe(1);
    expect(count(markdown, "#### Draft 1: Cancelling my membership")).toBe(1);
    expect(findings).toContain("#### Draft 1: Cancelling my membership");
    expect(findings).toContain("Please cancel my membership.");
    expect(markdown).not.toMatch(/^## (Summary|Findings|Next steps)$/m);
  });

  it("keeps every group, with today's wording, when the analysis states nothing", () => {
    for (const result of [{}, { summary: {}, red_flags: [], key_dates: [], obligations: [], parties: [] }]) {
      const { markdown } = brief(result);
      expect(markdown.match(/^## .+$/gm)).toEqual([
        "## Overview",
        "## Coverage",
        "## Jurisdiction",
        "## Before you sign: what to clarify",
        `## ${PAYMENTS}`,
        `## ${TERM}`,
        `## ${OBLIGATIONS}`,
        `## ${DATES}`,
        "## Findings and draft emails",
      ]);
      expect(section(markdown, "Overview").trim().split("\n")).toEqual([
        "## Overview",
        "",
        "- **What it is:** Not specified",
        "- **Parties:** None identified in this analysis.",
      ]);
      expect(section(markdown, PAYMENTS).trim().split("\n").slice(2)).toEqual([
        "- **Amount:** Not specified",
        "- **Frequency:** Not specified",
        "- **Fees:** None listed",
      ]);
      expect(section(markdown, TERM).trim().split("\n").slice(2)).toEqual([
        "- **Term:**",
        "  - Start: Not specified",
        "  - End: Not specified",
        "  - Minimum term: Not specified",
        "- **Renewal:**",
        "  - Automatic renewal: Unknown",
        "  - Renewal period: Not specified",
        "- **Cancellation:**",
        "  - How to cancel: Not specified",
        "  - Notice period: Not specified",
        "  - Penalties: None listed",
      ]);
      expect(section(markdown, OBLIGATIONS)).toContain("\n\nNone identified in this analysis.\n");
      expect(section(markdown, DATES)).toContain("\n\nNone identified in this analysis.\n");
      expect(section(markdown, "Findings and draft emails").trim().split("\n")).toEqual([
        "## Findings and draft emails",
        "",
        "### Findings",
        "",
        "No red flags were identified in this analysis.",
        "",
        "### Draft emails",
        "",
        "No draft emails were suggested in this analysis.",
      ]);
    }
  });

  it("keeps contract and model text inert in every moved section", () => {
    const hostile = "# Heading\n- item\n<b>x</b> [link](https://evil.example)\n```js";
    const { markdown } = brief({
      ...FULL_RESULT,
      parties: [hostile],
      key_points: [hostile],
      obligations: [hostile],
      key_dates: [{ type: "OTHER", date: hostile, derived_from: hostile }],
      summary: {
        what_it_is: hostile,
        payments: { amount: hostile, frequency: hostile, fees: [hostile] },
        term: { start: hostile, end: hostile, minimum_term: hostile },
        renewal: { auto_renew: true, renewal_period: hostile },
        cancellation: { how: hostile, notice_period_days: null, notice_period_text: hostile, penalties: [hostile] },
      },
      red_flags: [flag({ type: hostile, explanation: hostile, where: hostile })],
      next_actions: { questions_to_ask: [], email_templates: [{ subject: hostile, body: "Hi" }] },
    });
    const tokens = allTokens(marked.lexer(markdown));
    expect(tokens.map((token) => token.type)).not.toContain("html");
    // Only the one email body is a code block.
    expect(tokens.filter((token) => token.type === "code")).toHaveLength(1);
    for (const heading of tokens.filter((token) => token.type === "heading")) {
      expect("text" in heading && heading.text).not.toMatch(/^Heading/);
    }
    for (const link of tokens.filter((token) => token.type === "link")) {
      expect("text" in link && link.text).toBe("https://evil.example");
    }
    // Every list item is one of the brief's own: no contract text starts a list of its own.
    expect(markdown).not.toMatch(/^\s*- item/m);
  });
});

describe("renderAnalysisBriefMarkdown: Your decisions", () => {
  const DECISIONS = "Your decisions";
  const OTHER_REVISION = `sha256:${"b".repeat(64)}`;

  /** The keys of FULL_RESULT's checklist items, as the page builds them. */
  function keysOf(result: Partial<AnalysisResult> = FULL_RESULT) {
    const checklist = clarifyBeforeSigning({ contractId: CONTRACT_ID, resultJson: result });
    return clarifyChecklistKeys(checklist, { contractId: CONTRACT_ID, resultJson: result });
  }

  function decision(overrides: Partial<BriefDecision> = {}): BriefDecision {
    return {
      itemKey: keysOf().findings[0]!.key,
      sourceRevision: REVISION,
      state: "accepted",
      reason: "The gym agreed to send a reminder.",
      itemLabel: "Finding: Auto-renewal",
      updatedAt: "2026-11-20T09:30:00.000Z",
      ...overrides,
    };
  }

  function withDecisions(
    decisions: BriefDecision[],
    result: Partial<AnalysisResult> = FULL_RESULT,
    overrides: Parameters<typeof brief>[1] = {},
  ) {
    return brief(result, { ...overrides, decisions: { status: "loaded", decisions } }).markdown;
  }

  /** The brief with its Your decisions section taken out. */
  function withoutSection(markdown: string): string {
    return markdown.replace(section(markdown, DECISIONS), "");
  }

  it("lists attached decisions right after Before you sign, in checklist order, with label, state, reason and date", () => {
    const keys = keysOf();
    const markdown = withDecisions([
      // Input order is not checklist order: the question comes last in the checklist.
      decision({
        itemKey: keys.questions[0]!.key,
        state: "open",
        reason: "Asked by email; no answer yet.",
        itemLabel: "Can the renewal be switched off?",
        updatedAt: "2026-11-21T10:00:00.000Z",
      }),
      decision({ itemKey: keys.findings[2]!.key, state: "resolved", reason: "", itemLabel: "Finding: Price increase" }),
      decision(),
    ]);

    expect(markdown.match(/^## .+$/gm)).toEqual([
      "## Overview",
      "## Coverage",
      "## Jurisdiction",
      "## Before you sign: what to clarify",
      "## Your decisions",
      "## Payments and fees",
      "## Term, renewal and how it ends",
      "## Obligations in the contract",
      "## Key dates",
      "## Findings and draft emails",
    ]);
    expect(section(markdown, DECISIONS).trim().split("\n")).toEqual([
      "## Your decisions",
      "",
      "These are your own notes on the items in Before you sign, in your own words. They are not part of the analysis.",
      "",
      "- **Finding 1:** Auto-renewal",
      "  - Your decision: Accepted",
      "  - Last updated: Nov 20, 2026",
      "  - Your reason:",
      "    > The gym agreed to send a reminder.",
      "",
      // The checklist lists findings by severity: finding 2 has none, so it comes after finding 3.
      "- **Finding 2:** Price increase",
      "  - Your decision: Resolved",
      "  - Last updated: Nov 20, 2026",
      "  - Your reason: None given.",
      "",
      "- **Question 1:** Can the renewal be switched off?",
      "  - Your decision: Still open",
      "  - Last updated: Nov 21, 2026",
      "  - Your reason:",
      "    > Asked by email; no answer yet.",
    ]);
  });

  it("lists every decision that does not match this analysis under From earlier analyses, with its saved label", () => {
    const markdown = withDecisions([
      decision({ sourceRevision: OTHER_REVISION, itemLabel: "Finding: Auto-renewal (old text)" }),
      decision({ itemKey: "v1:question:0123456789abcdef", itemLabel: "Is parking included?", state: "resolved" }),
    ]);
    const decisions = section(markdown, DECISIONS);

    expect(decisions).not.toContain("- **Finding 1:**");
    expect(decisions.trim().split("\n").slice(4)).toEqual([
      "### From earlier analyses",
      "",
      "You recorded these on an earlier analysis or an earlier version of the contract's text. Each is shown with the item's wording when you saved it.",
      "",
      "- **Item when saved:** Finding: Auto-renewal (old text)",
      "  - No longer matches an item in this analysis.",
      "  - Your decision: Accepted",
      "  - Last updated: Nov 20, 2026",
      "  - Your reason:",
      "    > The gym agreed to send a reminder.",
      "",
      "- **Item when saved:** Is parking included?",
      "  - No longer matches an item in this analysis.",
      "  - Your decision: Resolved",
      "  - Last updated: Nov 20, 2026",
      "  - Your reason:",
      "    > The gym agreed to send a reminder.",
    ]);
  });

  it("matches against the exported analysis's own revision and keys, so an earlier analysis gets its own decisions", () => {
    const earlierResult: AnalysisResult = {
      ...FULL_RESULT,
      source: { ...SOURCE, revision: OTHER_REVISION },
      red_flags: [flag({ type: "Late fees" })],
      next_actions: { ...FULL_RESULT.next_actions, questions_to_ask: [] },
    };
    const onEarlier = decision({
      itemKey: keysOf(earlierResult).findings[0]!.key,
      sourceRevision: OTHER_REVISION,
      itemLabel: "Finding: Late fees",
      reason: "Capped at £5.",
    });
    const onLatest = decision();

    const historical = section(
      withDecisions([onEarlier, onLatest], earlierResult, { historical: true }),
      DECISIONS,
    );
    expect(historical).toMatch(/- \*\*Finding 1:\*\* Late fees\n {2}- Your decision: Accepted\n.*\n {2}- Your reason:\n {4}> Capped at £5\./);
    expect(historical).toContain("- **Item when saved:** Finding: Auto-renewal");

    const latest = section(withDecisions([onEarlier, onLatest]), DECISIONS);
    expect(latest).toContain("- **Finding 1:** Auto-renewal\n  - Your decision: Accepted");
    expect(latest).toContain("- **Item when saved:** Finding: Late fees");
  });

  it("puts every decision under From earlier analyses when the analysis has no source revision", () => {
    const legacy = { ...FULL_RESULT } as Record<string, unknown>;
    delete legacy.source;
    const decisions = section(withDecisions([decision()], legacy as AnalysisResult), DECISIONS);
    expect(decisions).toContain("### From earlier analyses");
    expect(decisions).toContain("- **Item when saved:** Finding: Auto-renewal");
    expect(decisions).not.toContain("- **Finding 1:**");
  });

  it("dates each decision in the brief's time zone", () => {
    const late = decision({ updatedAt: "2026-11-27T22:30:00.000Z" });
    expect(section(withDecisions([late]), DECISIONS)).toContain("  - Last updated: Nov 27, 2026");
    expect(
      section(withDecisions([late], FULL_RESULT, { timeZone: "Europe/Istanbul" }), DECISIONS),
    ).toContain("  - Last updated: Nov 28, 2026");
  });

  it("states when there are no decisions, or when they are still loading or could not be loaded", () => {
    const lines = (decisions: NonNullable<AnalysisBriefInput["decisions"]>) =>
      section(brief(FULL_RESULT, { decisions }).markdown, DECISIONS).trim().split("\n");

    expect(lines({ status: "loaded", decisions: [] })).toEqual([
      "## Your decisions",
      "",
      "You haven't recorded any decisions.",
    ]);
    expect(lines({ status: "loading" })).toEqual([
      "## Your decisions",
      "",
      "Your decisions are not included: they had not finished loading when this brief was made. Try again in a moment.",
    ]);
    expect(lines({ status: "error" })).toEqual([
      "## Your decisions",
      "",
      "Your decisions are not included: they could not be loaded. They have not been lost.",
    ]);
  });

  it("leaves the section out without decisions, and changes no other section with them", () => {
    const without = brief(FULL_RESULT).markdown;
    expect(without).not.toContain("## Your decisions");
    expect(brief(FULL_RESULT, { decisions: undefined }).markdown).toBe(without);

    const keys = keysOf();
    for (const decisions of [
      { status: "loaded" as const, decisions: [decision(), decision({ itemKey: keys.questions[0]!.key })] },
      { status: "loaded" as const, decisions: [decision({ sourceRevision: OTHER_REVISION })] },
      { status: "loaded" as const, decisions: [] },
      { status: "loading" as const },
      { status: "error" as const },
    ]) {
      const withThem = brief(FULL_RESULT, { decisions });
      expect(withoutSection(withThem.markdown)).toBe(without);
      expect(withThem.filename).toBe("signloop-brief-gym-membership-2026-10-29.md");
    }
  });

  it("keeps a reason with Markdown, HTML, headings, list markers or newlines as plain text", () => {
    const hostile = [
      "# Injected heading",
      "## Payments and fees",
      "- injected item",
      "1. injected step",
      "> fake quote",
      "```js",
      "    indented code",
      "<script>alert(1)</script> <b>bold</b> [click](https://evil.example) ![x](https://evil.example/x.png)",
      "| a | b |",
      "| - | - |",
      "**bold** _em_ ~~strike~~ $x$ &copy;",
      "",
      "---",
    ].join("\n");
    const markdown = withDecisions([
      decision({ reason: hostile }),
      decision({ sourceRevision: OTHER_REVISION, reason: hostile, itemLabel: hostile }),
    ]);
    const decisions = section(markdown, DECISIONS);
    expect(withoutSection(markdown)).toBe(brief(FULL_RESULT).markdown);

    const tokens = allTokens(marked.lexer(decisions));
    for (const type of ["html", "image", "table", "em", "del", "code", "hr"]) {
      expect(tokens.map((token) => token.type), type).not.toContain(type);
    }
    expect(
      tokens.filter((token) => token.type === "heading").map((token) => "text" in token && token.text),
    ).toEqual(["Your decisions", "From earlier analyses"]);
    // Each reason stays one blockquote, with no quote nested inside it.
    const quotes = tokens.filter((token) => token.type === "blockquote");
    expect(quotes).toHaveLength(2);
    for (const quote of quotes) {
      expect(allTokens("tokens" in quote ? (quote.tokens as Token[]) : []).map((t) => t.type))
        .not.toContain("blockquote");
    }
    for (const link of tokens.filter((token) => token.type === "link")) {
      expect("text" in link && link.text).toBe(link.raw);
    }
    for (const strong of tokens.filter((token) => token.type === "strong")) {
      expect("text" in strong && strong.text).not.toMatch(/bold|Injected/);
    }
    // Only the brief's own list items: two decisions, with three and four sub-items. Nothing in a
    // reason adds one.
    expect(tokens.filter((token) => token.type === "list_item")).toHaveLength(2 + 3 + 4);
    expect(decisions).not.toMatch(/^\s*- injected item/m);
    expect(decisions).not.toMatch(/^\s*1\. injected step/m);

    const html = marked.parse(decisions, { async: false });
    expect(html).not.toMatch(/<script|<b>|<img|<table|<del|<em>|<pre|<hr|>click</);
    expect(html).toContain("# Injected heading");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("renderAnalysisBriefMarkdown: Changes from the earlier draft", () => {
  const CHANGES = "Changes from the earlier draft";
  const EARLIER_ID = "22222222-3333-4444-8555-666666666666";

  function finding(number: number, type: string, extra: Partial<FindingSide> = {}): FindingSide {
    return {
      number,
      type,
      severity: 6,
      explanation: `About ${type.toLowerCase()}.`,
      quotation: null,
      itemKey: null,
      decision: null,
      ...extra,
    };
  }

  function question(text: string, extra: Partial<QuestionSide> = {}): QuestionSide {
    return { text, itemKey: null, decision: null, ...extra };
  }

  function earlierDecision(extra: Partial<ComparedDecision> = {}): ComparedDecision {
    return {
      id: "decision-1",
      state: "accepted",
      reason: "The landlord agreed to cap it.",
      updatedAt: "2026-11-20T10:00:00.000Z",
      ...extra,
    };
  }

  function side(contractId: string, extra: Partial<DraftComparison["earlier"]> = {}) {
    return {
      contractId,
      analysisId: `analysis-${contractId.slice(0, 4)}`,
      analysisCreatedAt: "2026-11-20T10:00:00.000Z",
      sourceRevision: `sha256:${contractId.slice(0, 8)}`,
      coverageGaps: [],
      stale: false,
      canCarryDecisions: true,
      ...extra,
    };
  }

  function emptyComparison(extra: Partial<DraftComparison> = {}): DraftComparison {
    return {
      earlier: side(EARLIER_ID),
      later: side(CONTRACT_ID),
      revisionsDiffer: true,
      partial: false,
      facts: [],
      findings: { paired: [], textRemoved: [], notReflagged: [], new: [], ambiguous: [] },
      questions: { unchanged: [], new: [], noLongerAsked: [] },
      questionItems: { unchanged: [], new: [], noLongerAsked: [] },
      unclear: { paired: [], textRemoved: [], noLongerUnclear: [], new: [] },
      attributionMoves: [],
      ...extra,
    };
  }

  /** One item in every bucket, with an earlier decision on each kind of earlier item. */
  const FULL: DraftComparison = emptyComparison({
    facts: [
      {
        kind: "payment",
        status: "changed",
        before: { value: { amount: "£10", frequency: "Monthly" }, quotation: "pay £10 per month" },
        after: { value: { amount: "£100", frequency: "Monthly" }, quotation: null },
      },
      {
        kind: "fee",
        status: "added",
        before: null,
        after: { value: { text: "Setup fee of £30" }, quotation: "a setup fee of £30" },
      },
      {
        kind: "penalty",
        status: "removed",
        before: { value: { text: "Early exit fee of £200" }, quotation: null },
        after: null,
      },
      {
        kind: "notice",
        status: "wordingChanged",
        before: { value: { days: 30, text: null }, quotation: "30 days' notice" },
        after: { value: { days: 30, text: null }, quotation: "thirty days' notice" },
      },
      {
        kind: "term",
        status: "unchanged",
        before: { value: { start: null, end: null, minimumTerm: "18 months" }, quotation: null },
        after: { value: { start: null, end: null, minimumTerm: "18 months" }, quotation: null },
      },
    ],
    findings: {
      paired: [
        {
          status: "changed",
          earlier: finding(2, "Auto-renewal", {
            severity: 8,
            explanation: "Renews for 3 years.",
            decision: earlierDecision({ id: "d-changed", reason: "Fine for three years." }),
          }),
          later: finding(1, "Auto-renewal", { severity: 3, explanation: "Renews for 1 year." }),
        },
        {
          status: "unchanged",
          earlier: finding(5, "Governing law", {
            decision: earlierDecision({ id: "d-unchanged", state: "open", reason: "" }),
          }),
          later: finding(4, "Governing law", {
            decision: earlierDecision({ id: "d-later", reason: "LATER DRAFT ONLY REASON" }),
          }),
        },
      ],
      textRemoved: [
        finding(1, "Unlimited liability", {
          severity: 9,
          quotation: "liability is unlimited",
          decision: earlierDecision({ id: "d-removed" }),
        }),
      ],
      notReflagged: [finding(3, "Exclusivity", { quotation: "no other supplier", severity: null })],
      new: [finding(2, "Late fees")],
      ambiguous: [
        {
          type: "Termination",
          earlier: [finding(4, "Termination", { decision: earlierDecision({ id: "d-amb", state: "resolved", reason: "Not acceptable." }) })],
          later: [finding(3, "Termination"), finding(5, "Termination")],
        },
      ],
    },
    questions: {
      unchanged: ["Who owns the work product?"],
      new: ["Can the setup fee be waived?"],
      noLongerAsked: ["Can liability be capped?"],
    },
    questionItems: {
      unchanged: [
        {
          earlier: question("Who owns the work product?", {
            decision: earlierDecision({ id: "d-q1", reason: "We do." }),
          }),
          later: question("Who owns the work product?"),
        },
      ],
      new: [question("Can the setup fee be waived?")],
      noLongerAsked: [
        question("Can liability be capped?", {
          decision: earlierDecision({ id: "d-q2", state: "open", reason: "Still asking." }),
        }),
      ],
    },
  });

  function loaded(
    comparison: DraftComparison = FULL,
    earlierTitle: string | null = "Gym membership v1",
  ): BriefComparison {
    return { status: "loaded", earlierTitle, comparison };
  }

  function changes(comparison: BriefComparison, overrides: Parameters<typeof brief>[1] = {}) {
    return section(brief(FULL_RESULT, { ...overrides, comparison }).markdown, CHANGES);
  }

  it("follows Your decisions, or Before you sign without them, and comes before Payments and fees", () => {
    const headings = (markdown: string): string[] => markdown.match(/^## .+$/gm) ?? [];
    const withDecisions = headings(
      brief(FULL_RESULT, {
        decisions: { status: "loaded", decisions: [] },
        comparison: loaded(),
      }).markdown,
    );
    expect(withDecisions.indexOf(`## ${CHANGES}`)).toBe(withDecisions.indexOf("## Your decisions") + 1);
    expect(withDecisions.indexOf("## Payments and fees")).toBe(withDecisions.indexOf(`## ${CHANGES}`) + 1);

    const without = headings(brief(FULL_RESULT, { comparison: loaded() }).markdown);
    expect(without.indexOf(`## ${CHANGES}`)).toBe(
      without.indexOf("## Before you sign: what to clarify") + 1,
    );
    expect(without.indexOf("## Payments and fees")).toBe(without.indexOf(`## ${CHANGES}`) + 1);
  });

  it("names the earlier draft and lists every bucket under the page's labels, in the page's order", () => {
    const markdown = changes(loaded());
    expect(markdown).toContain("Changes since Gym membership v1, the earlier draft");
    const order = [
      NOT_A_REDLINE,
      "### Findings",
      `#### ${COMPARISON_GROUPS.findingsTextRemoved.title} (1)`,
      COMPARISON_GROUPS.findingsTextRemoved.description,
      `#### ${COMPARISON_GROUPS.findingsNotReflagged.title} (1)`,
      COMPARISON_GROUPS.findingsNotReflagged.description,
      `#### ${COMPARISON_GROUPS.findingsNew.title} (1)`,
      `#### ${COMPARISON_GROUPS.findingsChanged.title} (1)`,
      `#### ${COMPARISON_GROUPS.findingsAmbiguous.title} (1)`,
      "#### Unchanged findings (1)",
      "### Cited facts",
      `#### ${COMPARISON_GROUPS.factsChanged.title} (1)`,
      `#### ${COMPARISON_GROUPS.factsAdded.title} (1)`,
      `#### ${COMPARISON_GROUPS.factsRemoved.title} (1)`,
      `#### ${COMPARISON_GROUPS.factsWordingChanged.title} (1)`,
      "1 unchanged fact: the same value on both drafts, not listed here.",
      "### Questions to ask",
      `#### ${COMPARISON_GROUPS.questionsNew.title} (1)`,
      "- Can the setup fee be waived?",
      `#### ${COMPARISON_GROUPS.questionsNoLongerAsked.title} (1)`,
      "- Can liability be capped?",
      "#### Unchanged questions (1)",
      "- Who owns the work product?",
    ];
    const positions = order.map((needle) => markdown.indexOf(needle));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    // Each finding with its severity, explanation and verified quotation, or the marker.
    expect(markdown).toContain(
      "- **Unlimited liability** (severity 9/10)\n  - About unlimited liability.\n  - Verified quotation:\n    > liability is unlimited\n",
    );
    expect(markdown).toContain("- **Exclusivity** (severity not provided)");
    expect(markdown).toContain("- **Late fees** (severity 6/10)\n  - About late fees.\n  - No verified quotation\n");
    expect(markdown).toContain(
      "- **Auto-renewal**\n  - Earlier draft: **Auto-renewal** (severity 8/10)\n    - Renews for 3 years.\n",
    );
    expect(markdown).toContain("  - This draft: **Auto-renewal** (severity 3/10)\n    - Renews for 1 year.\n");
    expect(markdown).toContain("  - This draft: **Termination** (severity 6/10)");

    // Each fact with each side's value and verified quotation, or the marker.
    expect(markdown).toContain(
      [
        "- **Payment**",
        "  - Earlier draft: £10 · Monthly",
        "    - Verified quotation:",
        "      > pay £10 per month",
        "  - This draft: £100 · Monthly",
        "    - No verified quotation",
      ].join("\n"),
    );
    expect(markdown).toContain("- **Fee**\n  - Earlier draft: Not stated\n  - This draft: Setup fee of £30\n");
    expect(markdown).toContain("- **Cancellation penalty**\n  - Earlier draft: Early exit fee of £200\n    - No verified quotation\n  - This draft: Not stated");
    expect(markdown).toContain("- **Notice period**\n  - Earlier draft: 30 days");
    // Unchanged facts are counted, not listed.
    expect(markdown).not.toContain("18 months");
  });

  it("puts the partial, stale, coverage and source notices, then the not-a-redline line, before any change", () => {
    const markdown = changes(
      loaded(
        emptyComparison({
          ...FULL,
          partial: true,
          earlier: side(EARLIER_ID, {
            stale: true,
            coverageGaps: [{ label: "Analysis coverage", text: "Pages 3 to 5 were skipped." }],
          }),
          later: side(CONTRACT_ID, {
            stale: true,
            sourceRevision: null,
            coverageGaps: [{ label: "Text extraction", text: "Scanned pages were read with OCR." }],
          }),
          revisionsDiffer: null,
        }),
      ),
    );
    const firstChange = markdown.indexOf("### Findings");
    const notices = [
      "**Partial comparison.** This comparison may miss changes. Check the notes below before relying on it.",
      "- Gym membership v1's analysis is out of date. Re-run its analysis before relying on this comparison.",
      "- Gym membership's analysis is out of date. Re-run its analysis before relying on this comparison.",
      "- **Gym membership v1 · Analysis coverage:** Pages 3 to 5 were skipped.",
      "- **Gym membership · Text extraction:** Scanned pages were read with OCR.",
      "- Gym membership's analysis has no verified source, so its quotations could not be checked.",
      `**${NOT_A_REDLINE}**`,
    ];
    const positions = notices.map((notice) => markdown.indexOf(notice));
    expect(positions.every((position) => position >= 0 && position < firstChange)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(markdown).not.toContain("Both analyses read the same text.");

    // A full comparison says neither partial nor stale, but still says it is not a redline.
    const plain = changes(loaded(emptyComparison({ ...FULL, revisionsDiffer: false })));
    expect(plain).not.toContain("Partial comparison");
    expect(plain).not.toContain("out of date");
    expect(plain.indexOf("- Both analyses read the same text.")).toBeLessThan(plain.indexOf(NOT_A_REDLINE));
    expect(plain.indexOf(NOT_A_REDLINE)).toBeLessThan(plain.indexOf("### Findings"));
  });

  it("keeps removed-quotation and not-flagged findings apart, and never says nothing else changed", () => {
    const markdown = changes(loaded());
    const removed = markdown.indexOf(`#### ${COMPARISON_GROUPS.findingsTextRemoved.title}`);
    const notFlagged = markdown.indexOf(`#### ${COMPARISON_GROUPS.findingsNotReflagged.title}`);
    expect(markdown.slice(removed, notFlagged)).toContain("Unlimited liability");
    expect(markdown.slice(removed, notFlagged)).not.toContain("Exclusivity");
    expect(markdown.slice(notFlagged)).toContain("That isn't evidence of a fix");

    const none = changes(
      loaded(
        emptyComparison({
          facts: [FULL.facts[4]!],
          findings: { ...emptyComparison().findings, paired: [FULL.findings.paired[1]!] },
        }),
      ),
    );
    expect(none).toContain(
      "The two stored analyses list no differences. This compares the analyses, not the text, so it does not show that the text is unchanged.",
    );
    expect(none).toContain("#### Unchanged findings (1)");
    expect(none).toContain("1 unchanged fact");
    expect(none).toContain("Neither analysis suggests a question.");
    for (const markdown of [changes(loaded()), none]) {
      expect(markdown).not.toMatch(/nothing else changed|no other changes|No differences between/i);
    }
  });

  it("shows only the earlier draft's decisions, labelled as the person's on the earlier draft", () => {
    const markdown = changes(loaded());
    for (const expected of [
      // Quotation removed, with its reason.
      "  - Your decision on the earlier draft: Accepted\n    - Your reason:\n      > The landlord agreed to cap it.\n",
      // A changed pair: under the earlier finding.
      "    - Your decision on the earlier draft: Accepted\n      - Your reason:\n        > Fine for three years.\n",
      // An unchanged pair, with no reason.
      "- Governing law\n  - Your decision on the earlier draft: Still open\n    - Your reason: None given.\n",
      // An ambiguous earlier finding.
      "    - Your decision on the earlier draft: Resolved\n      - Your reason:\n        > Not acceptable.\n",
      // Questions.
      "- Can liability be capped?\n  - Your decision on the earlier draft: Still open\n    - Your reason:\n      > Still asking.\n",
      "- Who owns the work product?\n  - Your decision on the earlier draft: Accepted\n    - Your reason:\n      > We do.\n",
    ]) {
      expect(markdown).toContain(expected);
    }
    expect(markdown.match(/Your decision on the earlier draft/g)).toHaveLength(6);
    // A decision already on this draft is not the comparison's to show; Your decisions lists it.
    expect(markdown).not.toContain("LATER DRAFT ONLY REASON");
    expect(markdown).not.toMatch(/Decided on this draft|Your decision: /);
  });

  it("states loading, error and unavailable in one line each, and still makes the brief", () => {
    const cases: [BriefComparison, string][] = [
      [
        { status: "loading", earlierTitle: "Gym membership v1" },
        "The comparison with Gym membership v1 is not included: it had not finished loading when this brief was made. Try again in a moment.",
      ],
      [
        { status: "error" },
        "The comparison with the earlier draft is not included: it could not be loaded.",
      ],
      [
        { status: "unavailable", earlierTitle: "Gym membership v1" },
        "The comparison with Gym membership v1 is not included: that earlier draft was deleted, or it no longer has an analysis.",
      ],
    ];
    for (const [comparison, line] of cases) {
      const whole = brief(FULL_RESULT, { comparison }).markdown;
      expect(section(whole, CHANGES)).toBe(`\n## ${CHANGES}\n\n${line}\n`);
      expect(whole).toContain("## Payments and fees");
      expect(whole).toContain("**Disclaimer:**");
    }
  });

  it("leaves the brief byte-for-byte unchanged without a comparison, and changes no other section with one", () => {
    const without = brief(FULL_RESULT).markdown;
    expect(without).not.toContain(CHANGES);
    expect(brief(FULL_RESULT, { comparison: undefined }).markdown).toBe(without);
    for (const comparison of [
      loaded(),
      loaded(emptyComparison()),
      { status: "loading" as const },
      { status: "error" as const },
      { status: "unavailable" as const },
    ]) {
      const withIt = brief(FULL_RESULT, { comparison });
      expect(withIt.markdown.replace(section(withIt.markdown, CHANGES), "")).toBe(without);
      expect(withIt.filename).toBe("signloop-brief-gym-membership-2026-10-29.md");
    }
  });

  it("keeps hostile titles, model text, quotations and reasons inert", () => {
    const hostile = "# Heading\n## Payments and fees\n- item <b>x</b> [link](https://x.test) `code` |a|b|";
    const markdown = changes(
      loaded(
        emptyComparison({
          earlier: side(EARLIER_ID, { coverageGaps: [{ label: "Analysis coverage", text: hostile }] }),
          facts: [
            {
              kind: "obligation",
              status: "removed",
              before: { value: { text: hostile }, quotation: hostile },
              after: null,
            },
          ],
          findings: {
            ...emptyComparison().findings,
            textRemoved: [
              finding(1, hostile, {
                explanation: hostile,
                quotation: hostile,
                decision: earlierDecision({ reason: hostile }),
              }),
            ],
          },
          questions: { unchanged: [], new: [hostile], noLongerAsked: [] },
          questionItems: { unchanged: [], new: [question(hostile)], noLongerAsked: [] },
        }),
        hostile,
      ),
    );
    const tokens = allTokens(marked.lexer(markdown));
    const headings = tokens
      .filter((token): token is Tokens.Heading => token.type === "heading")
      .map((token) => token.text);
    expect(headings).toEqual([
      CHANGES,
      "Findings",
      `${COMPARISON_GROUPS.findingsTextRemoved.title} (1)`,
      "Cited facts",
      `${COMPARISON_GROUPS.factsRemoved.title} (1)`,
      "Questions to ask",
      `${COMPARISON_GROUPS.questionsNew.title} (1)`,
    ]);
    for (const type of ["html", "codespan", "table", "image"]) {
      expect(tokens.some((token) => token.type === type), type).toBe(false);
    }
    // A bare URL may still autolink, but only as itself: no text can hide where a link goes.
    for (const link of tokens.filter((token) => token.type === "link")) {
      expect("text" in link && link.text).toBe(link.raw);
    }
    expect(markdown).toContain("Changes since \\# Heading \\#\\# Payments and fees");
  });

  it("leaves a comparison with no Unclear item on either side byte-for-byte as before", async () => {
    // The snapshot was rendered by the code before Unclear items were compared.
    const markdown = brief(FULL_RESULT, { comparison: loaded() }).markdown;
    await expect(markdown).toMatchFileSnapshot("__snapshots__/comparison-no-unclear.md");
    const empty = { paired: [], textRemoved: [], noLongerUnclear: [], new: [] };
    expect(brief(FULL_RESULT, { comparison: loaded({ ...FULL, unclear: empty }) }).markdown).toBe(
      markdown,
    );
    const none = emptyComparison();
    expect(changes(loaded({ ...none, unclear: empty }))).toBe(
      changes(loaded({ ...none, unclear: undefined } as unknown as DraftComparison)),
    );
  });

  it("lists Unclear items after Findings in the page's groups, with earlier decisions, never as resolved", () => {
    const item = (kind: UnclearSide["kind"], value: string, quotation: string, extra: Partial<UnclearSide> = {}): UnclearSide => ({
      kind,
      value,
      quotation,
      itemKey: null,
      decision: null,
      ...extra,
    });
    const markdown = changes(
      loaded({
        ...FULL,
        unclear: {
          paired: [
            {
              earlier: item("exit-right", "Ends on transfer", "This membership ends on transfer.", {
                decision: earlierDecision({ id: "d-u1", state: "open", reason: "Who ends it?" }),
              }),
              later: item("exit-right", "Ends on transfer", "This membership ends on transfer."),
            },
          ],
          textRemoved: [
            item("fee", "Locker fee of £5", "A locker fee of £5 is payable.", {
              decision: earlierDecision({ id: "d-u2", reason: "Paid at the desk." }),
            }),
          ],
          noLongerUnclear: [
            item("obligation", "Keep the *locker* tidy", "Lockers must be kept tidy.", {
              decision: earlierDecision({ id: "d-u3", state: "resolved", reason: "" }),
            }),
          ],
          new: [item("penalty", "Late return fee", "A late return fee applies.")],
        },
      }),
    );
    const order = [
      "### Findings",
      "#### Unchanged findings (1)",
      `### ${UNCLEAR_ATTRIBUTIONS_HEADING}`,
      `#### ${COMPARISON_GROUPS.unclearTextRemoved.title} (1)`,
      COMPARISON_GROUPS.unclearTextRemoved.description,
      "- **Fee:** Locker fee of £5\n  - Verified quotation:\n    > A locker fee of £5 is payable.\n  - Your decision on the earlier draft: Accepted\n    - Your reason:\n      > Paid at the desk.",
      `#### ${COMPARISON_GROUPS.unclearNoLongerListed.title} (1)`,
      COMPARISON_GROUPS.unclearNoLongerListed.description,
      "- **Obligation:** Keep the \\*locker\\* tidy\n  - Verified quotation:\n    > Lockers must be kept tidy.\n  - Your decision on the earlier draft: Resolved\n    - Your reason: None given.",
      `#### ${COMPARISON_GROUPS.unclearNew.title} (1)`,
      "- **Penalty:** Late return fee\n  - Verified quotation:\n    > A late return fee applies.",
      "#### Still Unclear on both drafts (1)",
      "- **Exit right:** Ends on transfer\n  - Your decision on the earlier draft: Still open\n    - Your reason:\n      > Who ends it?",
      "### Cited facts",
    ];
    // Each in turn after the last: the group titles repeat the findings' own.
    let from = 0;
    for (const needle of order) {
      const at = markdown.indexOf(needle, from);
      expect(at, needle).toBeGreaterThanOrEqual(from);
      from = at + needle.length;
    }
    const unclear = markdown.slice(
      markdown.indexOf(`### ${UNCLEAR_ATTRIBUTIONS_HEADING}`),
      markdown.indexOf("### Cited facts"),
    );
    expect(unclear).not.toMatch(/resolved by|now attributed|is resolved/i);
  });

  it("counts Unclear items that moved as differences, but not those still Unclear on both drafts", () => {
    const item: UnclearSide = {
      kind: "obligation",
      value: "Keep it tidy",
      quotation: "Keep it tidy.",
      itemKey: null,
      decision: null,
    };
    const none = emptyComparison();
    const paired = changes(
      loaded({ ...none, unclear: { paired: [{ earlier: item, later: item }], textRemoved: [], noLongerUnclear: [], new: [] } }),
    );
    expect(paired).toContain("The two stored analyses list no differences.");
    expect(paired).toContain("#### Still Unclear on both drafts (1)");
    const added = changes(
      loaded({ ...none, unclear: { paired: [], textRemoved: [], noLongerUnclear: [], new: [item] } }),
    );
    expect(added).not.toContain("The two stored analyses list no differences.");
  });

  it("leaves a comparison with no moved party byte-for-byte as before", async () => {
    // The snapshot was rendered by the code before moved parties were compared.
    const markdown = brief(FULL_RESULT, { comparison: loaded() }).markdown;
    await expect(markdown).toMatchFileSnapshot("__snapshots__/comparison-no-unclear.md");
    expect(markdown).not.toContain(ATTRIBUTION_MOVES_HEADING);
    const { attributionMoves: _moves, ...older } = FULL;
    expect(brief(FULL_RESULT, { comparison: loaded(older as DraftComparison) }).markdown).toBe(
      markdown,
    );
  });

  it("lists moved parties after Cited facts with both labels and quotations, never as better or worse", () => {
    const moves: AttributionMove[] = [
      {
        kind: "obligation",
        move: "toOtherParty",
        earlier: { text: "Keep the *gym* tidy", quotation: "The Member keeps the gym tidy.", reading: { owed_by: "The Member" } },
        later: { text: "Keep the *gym* tidy", quotation: "The Club keeps the gym tidy.", reading: { owed_by: "The Club" } },
      },
      {
        kind: "payment",
        move: "toOtherParty",
        earlier: { text: "£40 · Monthly", quotation: "The Member pays the Club £40 a month.", reading: { paid_by: "The Member", paid_to: "The Club" } },
        later: { text: "£40 · Monthly", quotation: "The Member pays £40 a month.", reading: { paid_by: "The Member", paid_to: null } },
      },
      {
        kind: "exit-right",
        move: "toUnclear",
        earlier: { text: "End it on a month's notice", quotation: "Either party may end it.", reading: { held_by: "either" } },
        later: { text: "End it on a month's notice", quotation: null, reading: { held_by: null } },
      },
    ];
    const markdown = changes(loaded({ ...emptyComparison(), attributionMoves: moves }));
    expect(markdown).not.toContain("The two stored analyses list no differences.");
    const block = markdown.slice(
      markdown.indexOf(`### ${ATTRIBUTION_MOVES_HEADING}`),
      markdown.indexOf("### Questions to ask"),
    );
    expect(markdown.indexOf("### Cited facts")).toBeLessThan(markdown.indexOf(`### ${ATTRIBUTION_MOVES_HEADING}`));
    expect(block).toBe(
      [
        `### ${ATTRIBUTION_MOVES_HEADING}`,
        "",
        ATTRIBUTION_MOVES_NOTE,
        "",
        "- **Obligation:** Keep the \\*gym\\* tidy",
        "  - Earlier draft: Owed by The Member",
        "    - Verified quotation:",
        "      > The Member keeps the gym tidy.",
        "  - This draft: Owed by The Club",
        "    - Verified quotation:",
        "      > The Club keeps the gym tidy.",
        "- **Payment:** £40 · Monthly",
        "  - Earlier draft: Paid by The Member to The Club",
        "    - Verified quotation:",
        "      > The Member pays the Club £40 a month.",
        "  - This draft: Paid by The Member",
        "    - Verified quotation:",
        "      > The Member pays £40 a month.",
        "- **Exit right:** End it on a month's notice",
        "  - Earlier draft: Either party",
        "    - Verified quotation:",
        "      > Either party may end it.",
        "  - This draft: Unclear who holds this right",
        "    - No verified quotation",
        "",
        "",
      ].join("\n"),
    );
    expect(block).not.toMatch(/\byou\b|resolved|better|worse/i);
  });

  it("does not throw on a comparison with missing parts", () => {
    const broken = {
      earlier: side(EARLIER_ID),
      later: side(CONTRACT_ID),
      partial: false,
      revisionsDiffer: null,
    } as unknown as DraftComparison;
    const markdown = changes(loaded(broken, null));
    expect(markdown).toContain("Changes since the earlier draft");
    expect(markdown).toContain("Neither analysis lists a finding.");
    expect(markdown).toContain("Neither analysis states a cited fact.");
    expect(markdown).toContain("Neither analysis suggests a question.");
  });
});

describe("renderAnalysisBriefMarkdown: Your side", () => {
  const open = "Open the gym every day";
  const pay = "Pay monthly dues";
  const kit = "Return club kit when leaving";
  const exit = "Either party may end the membership on one month's notice";
  const payClause = "The Member pays the monthly dues by direct debit.";
  const paymentClause = "The Member pays Riverside Club £45 each month.";
  const exitClause = "Either party may end this membership on one month's notice.";
  const SIDE = {
    ...FULL_RESULT,
    coverage_notices: [],
    key_points: [],
    parties: ["Riverside Club", "The Member"],
    obligations: [open, pay, kit],
    obligation_citations: [{ obligation: pay, citation: citation(payClause, 200) }],
    obligation_attributions: [
      { obligation: open, owed_by: "Riverside Club" },
      { obligation: pay, owed_by: "The Member" },
      { obligation: kit, owed_by: null },
    ],
    payment_parties: { paid_by: "The Member", paid_to: "Riverside Club" },
    summary: {
      ...FULL_RESULT.summary,
      payments: {
        amount: "£45",
        frequency: "Monthly",
        fees: ["Joining fee of £20"],
        payment_citation: citation(paymentClause, 300),
        fee_parties: [{ fee: "Joining fee of £20", paid_by: "The Member", paid_to: null }],
      },
      cancellation: {
        ...FULL_RESULT.summary.cancellation,
        exit_rights: [exit],
        exit_right_citations: [{ exit_right: exit, citation: citation(exitClause, 400) }],
        exit_right_holders: [{ exit_right: exit, held_by: "either" }],
      },
    },
  };

  it("sums up the confirmed party's side after Jurisdiction and before Before you sign", () => {
    const { markdown } = brief(SIDE, { party: "The Member", latest: true });
    expect(section(markdown, "Your side")).toBe(
      [
        "",
        "## Your side",
        "",
        "Who owes, pays or holds each item is this analysis's reading of the quoted clause; check it against the quotation.",
        "",
        "### What you deliver",
        "",
        `- ${pay} (quoted under Obligations in the contract)`,
        "",
        "### What you receive",
        "",
        "**Owed by Riverside Club**",
        "",
        `- ${open} (**No verified quotation**)`,
        "",
        "### What you pay",
        "",
        "- Payment: £45, Monthly (quoted under Payments and fees)",
        "  - **You pay Riverside Club**",
        "- Joining fee of £20 (**No verified quotation**)",
        "  - **You pay this**",
        "",
        "### How you can exit",
        "",
        `- ${exit} (quoted under Term, renewal and how it ends)`,
        "  - **Either party, including you**",
        "",
        // The Unclear obligation (kit) has no verified quotation, so it is not called Unclear.
        "1 item has no verified quotation, so who owes, pays or holds it wasn't checked; see Before you sign.",
        "",
      ].join("\n"),
    );
    const headings = markdown.split("\n").filter((line) => line.startsWith("## "));
    expect(headings.slice(headings.indexOf("## Jurisdiction"), headings.indexOf("## Jurisdiction") + 3)).toEqual([
      "## Jurisdiction",
      "## Your side",
      "## Before you sign: what to clarify",
    ]);
    // It refers to the quotations; each is still quoted once, in its own section.
    expect(markdown.split(`> ${payClause}`)).toHaveLength(2);
    expect(markdown.split(`> ${paymentClause}`)).toHaveLength(2);
  });

  it("opens with caution lines for a stale analysis and one with coverage gaps", () => {
    const { markdown } = brief(SIDE, {
      party: "The Member",
      latest: true,
      contract: { status: "PENDING", extractionWarning: "Page 3 could not be read." },
    });
    expect(section(markdown, "Your side")).toContain(
      [
        "## Your side",
        "",
        "**The contract or its context changed after this analysis.**",
        "",
        "**This analysis has coverage or extraction warnings for the contract or its context; your side may include more.**",
        "",
        "Who owes",
      ].join("\n"),
    );
    const notices = brief(
      { ...SIDE, coverage_notices: ["Only part of this contract was analysed."] },
      { party: "The Member", latest: true },
    ).markdown;
    expect(section(notices, "Your side")).toContain(
      "**This analysis has coverage or extraction warnings for the contract or its context; your side may include more.**",
    );
  });

  it("lists other parties per party and escapes stored text", () => {
    const { markdown } = brief(
      {
        ...SIDE,
        parties: ["*Club*", "The_Member", "Towel Co"],
        obligations: [open, pay, "Provide [towels](https://example.com)"],
        obligation_attributions: [
          { obligation: open, owed_by: "*Club*" },
          { obligation: pay, owed_by: "The_Member" },
          { obligation: "Provide [towels](https://example.com)", owed_by: "Towel Co" },
        ],
        payment_parties: { paid_by: "*Club*", paid_to: "The_Member" },
      },
      { party: "The_Member", latest: true },
    );
    const side = section(markdown, "Your side");
    expect(side).toContain(
      [
        "### What other parties owe",
        "",
        "#### Owed by \\*Club\\*",
        "",
        `- ${open} (**No verified quotation**)`,
        "",
        "#### Owed by Towel Co",
        "",
        "- Provide \\[towels\\](https://example.com) (**No verified quotation**)",
      ].join("\n"),
    );
    expect(side).toContain("### What you're paid\n\n- Payment: £45, Monthly (quoted under Payments and fees)\n  - **\\*Club\\* pays you**");
    expect(side).not.toContain("What you receive");
    // The stored link syntax stays inert: no link is named "towels".
    expect(
      allTokens(marked.lexer(side)).some(
        (token) => token.type === "link" && (token as Tokens.Link).text === "towels",
      ),
    ).toBe(false);
  });

  it("leaves a brief for an earlier analysis or without a confirmed party byte-for-byte unchanged", async () => {
    const historical = brief(SIDE, { party: "The Member", historical: true, latest: false });
    expect(historical.markdown).not.toContain("## Your side");
    await expect(historical.markdown).toMatchFileSnapshot("__snapshots__/your-side-historical.md");
    // `latest` left out is the same as false: `party` alone never adds the section.
    expect(brief(SIDE, { party: "The Member", historical: true })).toEqual(historical);

    const unconfirmed = brief(SIDE, { party: null, latest: true });
    expect(unconfirmed.markdown).not.toContain("## Your side");
    await expect(unconfirmed.markdown).toMatchFileSnapshot("__snapshots__/your-side-unconfirmed.md");
    expect(brief(SIDE)).toEqual(unconfirmed);

    // A legacy report with a confirmed party on its latest analysis is unchanged too.
    expect(brief(FULL_RESULT, { party: "Member", latest: true })).toEqual(
      brief(FULL_RESULT, { party: "Member" }),
    );
  });
});

describe("renderAnalysisBriefMarkdown: sample", () => {
  const NOTICE =
    "**Fictional sample.** Every name and clause is invented. This brief was built in your browser from SignLoop's fixed sample analysis; nothing was uploaded or saved, and no model ran. It is not legal advice.";
  const SAMPLE_CLOSING =
    "Exported from SignLoop's fixed sample analysis. No model ran to produce this brief.";
  const STORED_CLOSING =
    "Exported from SignLoop's stored analysis. No new analysis was run to produce this brief.";

  it("leaves a real contract's brief byte-for-byte unchanged without `sample`", async () => {
    // The snapshot was rendered by the code before the `sample` flag existed.
    const real = brief(FULL_RESULT, { party: "Member", latest: true });
    await expect(real.markdown).toMatchFileSnapshot("__snapshots__/brief-not-sample.md");
    expect(real.filename).toBe("signloop-brief-gym-membership-2026-10-29.md");
    expect(brief(FULL_RESULT, { party: "Member", latest: true, sample: false })).toEqual(real);
    expect(real.markdown).not.toContain("Fictional sample");
    expect(real.markdown).toContain(STORED_CLOSING);
  });

  it("marks a sample brief after its identity list, names the party as chosen there, and closes with the sample line", () => {
    const { filename, markdown } = brief(FULL_RESULT, { party: "Member", latest: true, sample: true });
    expect(filename).toBe("signloop-sample-brief-gym-membership-2026-10-29.md");
    const identity = markdown.split("\n## ")[0]!;
    expect(identity).toBe(
      [
        "# Decision brief: Gym membership",
        "",
        "- **Contract:** Gym membership",
        "- **Analyzed:** Oct 29, 2026 14:05",
        "- **Risk level:** HIGH",
        "- **Your party:** Member (chosen on the sample page)",
        `- **Source revision:** \`${REVISION}\``,
        "",
        NOTICE,
        "",
      ].join("\n"),
    );
    expect(markdown.endsWith(
      `---\n\n**Disclaimer:** This is an AI analysis, not legal advice.\n\n${SAMPLE_CLOSING}\n`,
    )).toBe(true);
    expect(markdown).not.toContain("confirmed by you");
    expect(markdown).not.toContain(STORED_CLOSING);
    expect(markdown).not.toContain("stored analysis");

    // Only the identity list, the closing line and the filename change.
    const real = brief(FULL_RESULT, { party: "Member", latest: true }).markdown;
    expect(markdown.slice(markdown.indexOf("\n## "), markdown.indexOf("\n---\n"))).toBe(
      real.slice(real.indexOf("\n## "), real.indexOf("\n---\n")),
    );
  });

  it("adds no party line to a sample brief without a party, and keeps its notices", () => {
    const { markdown } = brief(FULL_RESULT, { sample: true, historical: true });
    expect(markdown).not.toContain("Your party");
    expect(markdown).toContain(`\n\n${NOTICE}\n\n**Earlier analysis.**`);
  });
});

describe("renderAnalysisBriefMarkdown: Project context used", () => {
  const PROJECT_CONTEXT = {
    documents: [
      {
        id: "brief-id",
        title: "Client brief",
        documentType: "brief",
        charactersRead: 3_000,
        charactersTotal: 41_200,
        truncated: true,
      },
      {
        id: "prior-id",
        title: "Prior *agreement*",
        documentType: "prior_contract",
        charactersRead: 1_234,
        charactersTotal: 1_234,
        truncated: false,
      },
    ],
    notRead: 3,
  };

  it("lists each document and how much of it was read, after Coverage", () => {
    const { markdown } = brief({ ...FULL_RESULT, project_context: PROJECT_CONTEXT });

    expect(markdown.match(/^## .+$/gm)?.slice(0, 4)).toEqual([
      "## Overview",
      "## Coverage",
      "## Project context used",
      "## Jurisdiction",
    ]);
    expect(section(markdown, "Project context used").trim().split("\n")).toEqual([
      "## Project context used",
      "",
      "Used as background for the analysis. SignLoop doesn't quote project documents as contract evidence.",
      "",
      "- **Client brief** (brief): read 3,000 of 41,200 characters",
      "- **Prior \\*agreement\\*** (prior contract): whole document, 1,234 characters",
      "- 3 more documents weren't read",
    ]);
  });

  it("leaves the brief byte-for-byte unchanged without a record, or with nothing to show", () => {
    const without = brief(FULL_RESULT).markdown;
    expect(without).not.toContain("Project context used");
    for (const project_context of [
      { documents: [], notRead: 0 },
      { documents: "not a list", notRead: 1 },
      null,
    ]) {
      expect(brief({ ...FULL_RESULT, project_context }).markdown).toBe(without);
    }
  });

  const CHANGE = { added: 1, removed: [{ id: "prior-id", title: "Prior *agreement*" }] };
  const CAUTION =
    "Your project's documents changed after this analysis: 1 document added, 1 document it read was deleted. The analysis used the documents listed under Project context used.";

  it("carries the caution and marks the deleted document for the latest analysis with a change", () => {
    const { markdown } = brief(
      { ...FULL_RESULT, project_context: PROJECT_CONTEXT },
      { latest: true, projectContextChange: CHANGE },
    );
    expect(section(markdown, "Project context used").trim().split("\n")).toEqual([
      "## Project context used",
      "",
      "Used as background for the analysis. SignLoop doesn't quote project documents as contract evidence.",
      "",
      CAUTION,
      "",
      "- **Client brief** (brief): read 3,000 of 41,200 characters",
      "- **Prior \\*agreement\\*** (prior contract): whole document, 1,234 characters (deleted from the project since)",
      "- 3 more documents weren't read",
    ]);
    // The page's call to re-run is not the brief's.
    expect(markdown).not.toContain("Re-run");
  });

  it("gives an analysis that read no project documents the section for the caution alone", () => {
    const { markdown } = brief(
      { ...FULL_RESULT, project_context: { documents: [], notRead: 0 } },
      { latest: true, projectContextChange: { added: 2, removed: [] } },
    );
    expect(section(markdown, "Project context used").trim().split("\n")).toEqual([
      "## Project context used",
      "",
      "Your project's documents changed after this analysis: 2 documents added. The analysis read none of the project's documents.",
    ]);
  });

  it("leaves the brief unchanged without a change, or for an earlier analysis", () => {
    const result = { ...FULL_RESULT, project_context: PROJECT_CONTEXT };
    const unchanged = brief(result, { latest: true }).markdown;
    expect(brief(result, { latest: true, projectContextChange: null }).markdown).toBe(unchanged);
    expect(
      brief(result, { latest: true, projectContextChange: { added: 0, removed: [] } }).markdown,
    ).toBe(unchanged);
    // Only the latest analysis gets the caution.
    expect(brief(result, { projectContextChange: CHANGE }).markdown).toBe(brief(result).markdown);
    expect(
      brief(result, { historical: true, latest: false, projectContextChange: CHANGE }).markdown,
    ).not.toContain("changed after this analysis");
    // A contract with no project record gets no section, change or not.
    expect(
      brief(FULL_RESULT, { latest: true, projectContextChange: null }).markdown,
    ).not.toContain("Project context used");
  });
});

describe("renderAnalysisBriefMarkdown: Against your project", () => {
  const PROJECT_CONTEXT = {
    documents: [
      {
        id: "brief-id",
        title: "Client brief",
        documentType: "brief",
        charactersRead: 120,
        charactersTotal: 120,
        truncated: false,
      },
    ],
    notRead: 0,
  };
  const WITH_CONTEXT = { ...FULL_RESULT, project_context: PROJECT_CONTEXT };
  const NOTE =
    "SignLoop compared the contract with the parts of your project documents it read (see Project context used). It lists differences it could quote on both sides; it doesn't say which version is right, and it can't show what either document leaves out.";
  const VERIFIED =
    "**Verified quotation** (matched in the extracted contract text; this confirms the wording, not the interpretation):";

  function difference(overrides: Record<string, unknown> = {}) {
    return {
      topic: "Renewal",
      contract_says: "The contract renews automatically.",
      project_says: "The client brief asks for a fixed one-year term.",
      contract_citation: citation("shall renew automatically"),
      project_citation: {
        document_id: "brief-id",
        title: "Client brief",
        quote: "A fixed one-year term.",
      },
      ...overrides,
    };
  }

  it("lists each difference after Findings and draft emails, with both quotations, the note and the unverified count", () => {
    const { markdown } = brief({
      ...WITH_CONTEXT,
      project_differences: [
        difference(),
        difference({
          topic: "Payment terms",
          contract_says: "Invoices are due in 60 days.",
          project_says: "The proposal says 30 days.",
          contract_citation: citation("within sixty days", 400),
          project_citation: { document_id: null, title: "Proposal", quote: "Payment within 30 days." },
        }),
      ],
      project_differences_unverified: 2,
    });

    expect(markdown.match(/^## .+$/gm)?.slice(-2)).toEqual([
      "## Findings and draft emails",
      "## Against your project",
    ]);
    const against = section(markdown, "Against your project");
    expect(against.trim().split("\n")).toEqual([
      "## Against your project",
      "",
      NOTE,
      "",
      "### Renewal",
      "",
      "**The contract says:** The contract renews automatically.",
      "",
      VERIFIED,
      "",
      "> shall renew automatically",
      "",
      "**Your project says:** The client brief asks for a fixed one-year term.",
      "",
      "**From your project: Client brief**",
      "",
      "> A fixed one-year term.",
      "",
      "### Payment terms",
      "",
      "**The contract says:** Invoices are due in 60 days.",
      "",
      VERIFIED,
      "",
      "> within sixty days",
      "",
      "**Your project says:** The proposal says 30 days.",
      "",
      "**From your project: Proposal**",
      "",
      "> Payment within 30 days.",
      "",
      "2 more possible differences weren't shown because their quotations couldn't be verified.",
    ]);
    // The section sits right before the disclaimer, and the project quotation is never contract text.
    expect(markdown).toContain("> Payment within 30 days.\n\n2 more possible differences");
    expect(markdown.indexOf("## Against your project")).toBeLessThan(markdown.indexOf("\n---\n"));
    expect(against.match(/Verified quotation/g)).toHaveLength(2);
    expect(against).not.toMatch(/Verified quotation[^\n]*\n\n> A fixed one-year term/);
  });

  it("renders a difference whose contract citation doesn't resolve, without verifying its project quotation", () => {
    const { markdown } = brief({
      ...WITH_CONTEXT,
      project_differences: [
        // A citation of another revision of the text does not resolve against this report.
        difference({
          contract_citation: {
            ...citation("shall renew automatically"),
            revision: `sha256:${"b".repeat(64)}`,
          },
        }),
      ],
    });
    const against = section(markdown, "Against your project");
    expect(against).toContain(
      "**The contract says:** The contract renews automatically.\n\n**No verified quotation**\n\n**Your project says:**",
    );
    expect(against).not.toContain("Verified quotation**");
    expect(against).not.toContain("Unverified quotation");
    expect(against).toContain("**From your project: Client brief**\n\n> A fixed one-year term.");
  });

  it("says no differences were found for an empty list, never that the contract matches, and skips malformed entries", () => {
    const empty = section(
      brief({ ...WITH_CONTEXT, project_differences: [] }).markdown,
      "Against your project",
    );
    expect(empty.trim().split("\n")).toEqual([
      "## Against your project",
      "",
      NOTE,
      "",
      "SignLoop found no differences it could quote on both sides.",
    ]);
    expect(empty).not.toMatch(/match/i);

    const malformed = section(
      brief({
        ...WITH_CONTEXT,
        project_differences: [
          "not a difference",
          // A model's proposal, never verified: no project_citation.
          { topic: "Fees", contract_says: "a", project_says: "b", contract_evidence: { quote: "x" } },
          difference({ topic: "" }),
          difference({ topic: "Kept" }),
        ],
        project_differences_unverified: 1,
      }).markdown,
      "Against your project",
    );
    expect(malformed.match(/^### .+$/gm)).toEqual(["### Kept"]);
    // The difference keeps its stored index, so its contract quotation still resolves.
    expect(malformed).toContain(VERIFIED);
    expect(malformed).not.toContain("Fees");
    expect(malformed).toContain(
      "1 more possible difference wasn't shown because its quotations couldn't be verified.",
    );
    expect(malformed).not.toContain("SignLoop found no differences");
  });

  it("marks a quotation from a deleted document for the latest analysis with a change, and only then", () => {
    const result = { ...WITH_CONTEXT, project_differences: [difference()] };
    const change = { added: 0, removed: [{ id: "BRIEF-ID", title: "Client brief" }] };
    const latest = brief(result, { latest: true, projectContextChange: change }).markdown;
    expect(section(latest, "Against your project")).toContain(
      "**From your project: Client brief** (deleted from the project since)\n\n> A fixed one-year term.",
    );
    for (const options of [
      { projectContextChange: change },
      { historical: true, latest: false, projectContextChange: change },
      { latest: true, projectContextChange: null },
      { latest: true, projectContextChange: { added: 1, removed: [{ id: "other", title: "Other" }] } },
    ]) {
      expect(section(brief(result, options).markdown, "Against your project")).not.toContain(
        "(deleted from the project since)",
      );
    }
  });

  it("leaves briefs without a project_differences list byte-for-byte unchanged", async () => {
    for (const options of [{}, { latest: true }, { historical: true, latest: false }]) {
      const without = brief(FULL_RESULT, options).markdown;
      expect(without).not.toMatch(/Against your project|From your project/);
      for (const value of [undefined, null, "not a list", { 0: difference() }]) {
        const result = { ...FULL_RESULT, project_differences: value, project_differences_unverified: 3 };
        expect(brief(result, options).markdown).toBe(without);
      }
      // A record of the project documents read, but no list: only Project context used is added.
      const contextOnly = brief(WITH_CONTEXT, options).markdown;
      expect(contextOnly).not.toMatch(/Against your project|From your project/);
      expect(contextOnly.replace(/\n## Project context used\n[\s\S]*?(?=\n## )/, "")).toBe(without);
    }
    // The snapshot predates the section.
    await expect(brief(FULL_RESULT, { party: "Member", latest: true }).markdown).toMatchFileSnapshot(
      "__snapshots__/brief-not-sample.md",
    );
  });

  it("leaves Before you sign, Your side, the decisions and the other sections unchanged", () => {
    const options = { party: "Member", latest: true, decisions: { status: "loaded", decisions: [] } } as const;
    const without = brief(WITH_CONTEXT, options).markdown;
    const withDifferences = brief(
      { ...WITH_CONTEXT, project_differences: [difference()], project_differences_unverified: 1 },
      options,
    ).markdown;
    const before = withDifferences.slice(0, withDifferences.indexOf("\n## Against your project"));
    expect(before).toBe(without.slice(0, without.indexOf("\n---\n")));
    expect(withDifferences.slice(withDifferences.indexOf("\n---\n"))).toBe(
      without.slice(without.indexOf("\n---\n")),
    );
  });

  it("escapes contract and project text so it can't add headings or break the section", () => {
    const hostile = "# Injected heading\n> fake quote\n- fake item\n*bold* `code` <b>x</b>";
    const { markdown } = brief({
      ...WITH_CONTEXT,
      project_differences: [
        difference({
          topic: "## Injected topic\n- item",
          contract_says: hostile,
          project_says: hostile,
          contract_citation: citation("# contract heading\n> nested\n- item `x`"),
          project_citation: {
            document_id: "brief-id",
            title: "- Brief **bold** # `t`",
            quote: "# project heading\n> nested\n- item `x`\n\n## Another",
          },
        }),
      ],
    });
    const against = section(markdown, "Against your project");
    const tokens = allTokens(marked.lexer(against));
    const headings = tokens.filter((token) => token.type === "heading");
    expect(headings.map((token) => "text" in token && token.text)).toEqual([
      "Against your project",
      "\\#\\# Injected topic - item",
    ]);
    const types = new Set(tokens.map((token) => token.type));
    for (const type of ["html", "codespan", "code", "list", "em"]) {
      expect(types, type).not.toContain(type);
    }
    // One contract quotation and one project quotation, neither nested.
    const quotes = tokens.filter((token) => token.type === "blockquote");
    expect(quotes).toHaveLength(2);
    for (const quote of quotes) {
      expect(allTokens("tokens" in quote ? (quote.tokens as Token[]) : []).map((t) => t.type))
        .not.toContain("blockquote");
    }
    const html = marked.parse(against, { async: false });
    expect(html).not.toMatch(/<b>|<code>|<em>|<li>/);
    expect(html).toContain("From your project: - Brief **bold** # `t`");
  });
});
