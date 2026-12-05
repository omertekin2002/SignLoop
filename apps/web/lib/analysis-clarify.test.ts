import { describe, expect, it } from "vitest";
import {
  clarifyBeforeSigning,
  quotationStatusLine,
  type ClarifyInput,
} from "@/lib/analysis-clarify";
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

/** Every stated fact quoted, full coverage, two findings and a question. */
function quotedResult(): Partial<AnalysisResult> & Record<string, unknown> {
  return {
    source: SOURCE,
    coverage_notices: [],
    summary: {
      what_it_is: "A gym membership agreement.",
      payments: {
        amount: "£45",
        frequency: "Monthly",
        fees: ["Joining fee of £20"],
        payment_citation: citation("pay £45 each month"),
        fee_citations: [{ fee: "Joining fee of £20", citation: citation("a joining fee of £20") }],
      },
      term: {
        start: "2026-01-01",
        end: null,
        minimum_term: "12 months",
        term_citation: citation("for a minimum of twelve months"),
      },
      renewal: {
        auto_renew: true,
        renewal_period: "12 months",
        renewal_citation: citation("renews automatically"),
      },
      cancellation: {
        how: "Write to the club.",
        notice_period_days: 30,
        notice_period_text: null,
        penalties: ["Early exit fee"],
        notice_citation: citation("30 days' notice"),
        penalty_citations: [{ penalty: "Early exit fee", citation: citation("an early exit fee") }],
      },
    } as AnalysisResult["summary"],
    red_flags: [
      {
        type: "Price increase",
        severity: 4,
        explanation: "Fees may rise.",
        where: null,
        evidence: null,
        citation: null,
        confidence: 70,
      },
      {
        type: "Auto-renewal",
        severity: 8,
        explanation: "Renews for a year.",
        where: null,
        evidence: null,
        citation: null,
        confidence: 80,
      },
    ],
    key_dates: [{ type: "NOTICE_CUTOFF", date: "2026-11-30", derived_from: "A month before renewal" }],
    key_date_citations: [
      { type: "NOTICE_CUTOFF", date: "2026-11-30", citation: citation("one month before") },
    ],
    obligations: ["Pay monthly dues"],
    obligation_citations: [{ obligation: "Pay monthly dues", citation: citation("pay your dues") }],
    parties: ["Example Gym Ltd", "Member"],
    key_points: ["Renews automatically every year."],
    next_actions: {
      questions_to_ask: ["Can the renewal be switched off?"],
      email_templates: [],
    },
  };
}

function clarify(
  resultJson: ClarifyInput["resultJson"] | Record<string, unknown>,
  extractionWarning: string | null = null,
) {
  return clarifyBeforeSigning({
    contractId: CONTRACT_ID,
    extractionWarning,
    resultJson: resultJson as ClarifyInput["resultJson"],
  });
}

/** A report from before quotations existed: no source and no citation fields. */
function preQuotationResult() {
  const result = quotedResult();
  const stripped = JSON.parse(
    JSON.stringify(result, (key, value) =>
      key === "source" || key.endsWith("citation") || key.endsWith("citations")
        ? undefined
        : value,
    ),
  ) as Record<string, unknown>;
  return stripped;
}

/**
 * `quotedResult()` with every kind of attribution recorded and two exit rights, each item quoted.
 * `owner`, `payer` and `holder` set what every stored attribution says (null for Unclear).
 */
function attributedResult({
  owner = null,
  payer = null,
  holder = null,
}: {
  owner?: string | null;
  payer?: string | null;
  holder?: string | null;
} = {}): Partial<AnalysisResult> & Record<string, unknown> {
  const result = quotedResult();
  const summary = result.summary as unknown as Record<string, Record<string, unknown>>;
  const parties = (paid_by: string | null) => ({
    paid_by,
    paid_to: paid_by === "Member" ? "Example Gym Ltd" : null,
  });
  summary.payments!.fee_parties = [{ fee: "Joining fee of £20", ...parties(payer) }];
  summary.cancellation!.penalty_parties = [{ penalty: "Early exit fee", ...parties(payer) }];
  summary.cancellation!.exit_rights = ["Cancel with 30 days' notice", "End it if the club closes"];
  summary.cancellation!.exit_right_citations = [
    { exit_right: "Cancel with 30 days' notice", citation: citation("may cancel on notice") },
    { exit_right: "End it if the club closes", citation: citation("if the club closes") },
  ];
  summary.cancellation!.exit_right_holders = [
    { exit_right: "Cancel with 30 days' notice", held_by: holder },
    { exit_right: "End it if the club closes", held_by: holder },
  ];
  result.obligations = ["Pay monthly dues", "Keep the gym open"];
  result.obligation_citations = [
    { obligation: "Pay monthly dues", citation: citation("pay your dues") },
    { obligation: "Keep the gym open", citation: citation("keep the gym open") },
  ] as unknown as AnalysisResult["obligation_citations"];
  result.obligation_attributions = [
    { obligation: "Pay monthly dues", owed_by: owner },
    { obligation: "Keep the gym open", owed_by: owner },
  ];
  result.payment_parties = parties(payer);
  return result;
}

describe("clarifyBeforeSigning: Unclear attributions", () => {
  it("lists each quoted item whose stored attribution is Unclear, for all five kinds, in order", () => {
    const checklist = clarify(attributedResult());

    expect(checklist.unclear).toEqual([
      { kind: "obligation", value: "Pay monthly dues", ref: "obligation-0", question: "Unclear who owes this" },
      { kind: "obligation", value: "Keep the gym open", ref: "obligation-1", question: "Unclear who owes this" },
      { kind: "payment", value: "£45, Monthly", ref: "payment", question: "Unclear who pays this" },
      { kind: "fee", value: "Joining fee of £20", ref: "fee-0", question: "Unclear who pays this" },
      { kind: "penalty", value: "Early exit fee", ref: "penalty-0", question: "Unclear who pays this" },
      {
        kind: "exit-right",
        value: "Cancel with 30 days' notice",
        ref: "exit-right-0",
        question: "Unclear who holds this right",
      },
      {
        kind: "exit-right",
        value: "End it if the club closes",
        ref: "exit-right-1",
        question: "Unclear who holds this right",
      },
    ]);
    // Each is quoted, so none is also unverified, and the quotation line still holds.
    expect(checklist.unverified).toEqual([]);
    expect(checklist.everyStatedFactQuoted).toBe(true);
  });

  it("lists nothing when every attribution names a party, and never an either-party right", () => {
    const checklist = clarify(
      attributedResult({ owner: "Member", payer: "Member", holder: "either" }),
    );
    expect(checklist.unclear).toEqual([]);

    const named = clarify(attributedResult({ owner: "Example Gym Ltd", holder: "Member" }));
    // Only the payment, the fee and the penalty are still Unclear.
    expect(named.unclear.map((item) => item.kind)).toEqual(["payment", "fee", "penalty"]);
  });

  it("treats a party the report does not list as Unclear, as the page labels it", () => {
    const checklist = clarify(
      attributedResult({ owner: "Someone Else", payer: "Someone Else", holder: "Someone Else" }),
    );
    expect(checklist.unclear).toHaveLength(7);
  });

  it("never lists an item without a verified quotation: it stays unverified", () => {
    const result = attributedResult();
    result.obligation_citations = [
      { obligation: "Pay monthly dues", citation: citation("pay your dues") },
    ] as unknown as AnalysisResult["obligation_citations"];
    const summary = result.summary as unknown as Record<string, Record<string, unknown>>;
    summary.cancellation!.exit_right_citations = [
      { exit_right: "Cancel with 30 days' notice", citation: citation("may cancel on notice") },
    ];
    summary.payments!.payment_citation = null;
    summary.payments!.fee_citations = [];
    summary.cancellation!.penalty_citations = [];

    const checklist = clarify(result);
    expect(checklist.unclear.map((item) => item.ref)).toEqual(["obligation-0", "exit-right-0"]);
    expect(checklist.unverified.map(({ fact, ref }) => [fact, ref])).toEqual([
      ["Payment", "payment"],
      ["Fee", "fee-0"],
      ["Penalty", "penalty-0"],
      ["Obligation", "obligation-1"],
      ["Exit right", "exit-right-1"],
    ]);
  });

  it("lists nothing for a report stored before attributions", () => {
    const result = attributedResult();
    const summary = result.summary as unknown as Record<string, Record<string, unknown>>;
    delete result.obligation_attributions;
    delete result.payment_parties;
    delete summary.payments!.fee_parties;
    delete summary.cancellation!.penalty_parties;
    delete summary.cancellation!.exit_right_holders;

    expect(clarify(result).unclear).toEqual([]);
    expect(clarify(quotedResult()).unclear).toEqual([]);
    expect(clarify(preQuotationResult()).unclear).toEqual([]);
  });

  it("is the same whatever party the reader confirmed: it takes none", () => {
    const result = attributedResult();
    const withParty = clarifyBeforeSigning({
      contractId: CONTRACT_ID,
      resultJson: result,
      party: "Member",
    } as ClarifyInput);
    expect(withParty).toEqual(clarifyBeforeSigning({ contractId: CONTRACT_ID, resultJson: result }));
  });
});

describe("clarifyBeforeSigning: exit rights", () => {
  it("lists a stated exit right without a verified quotation after key dates, keeping earlier positions", () => {
    const withoutExitRights = clarify(preQuotationResult());
    const result = preQuotationResult();
    (result.summary as Record<string, Record<string, unknown>>).cancellation!.exit_rights = [
      "Cancel with 30 days' notice",
      "  ",
      "End it if the club closes",
    ];

    const checklist = clarify(result);
    expect(checklist.unverified.slice(0, withoutExitRights.unverified.length)).toEqual(
      withoutExitRights.unverified,
    );
    expect(checklist.unverified.slice(withoutExitRights.unverified.length)).toEqual([
      { fact: "Exit right", value: "Cancel with 30 days' notice", ref: "exit-right-0" },
      { fact: "Exit right", value: "End it if the club closes", ref: "exit-right-2" },
    ]);
  });

  it("counts an unquoted exit right against every stated fact being quoted", () => {
    const result = quotedResult();
    const cancellation = (result.summary as unknown as Record<string, Record<string, unknown>>)
      .cancellation!;
    cancellation.exit_rights = ["Cancel with 30 days' notice"];
    expect(clarify(result).everyStatedFactQuoted).toBe(false);
    expect(quotationStatusLine(clarify(result))).toBeNull();

    cancellation.exit_right_citations = [
      { exit_right: "Cancel with 30 days' notice", citation: citation("may cancel on notice") },
    ];
    expect(clarify(result).everyStatedFactQuoted).toBe(true);
    expect(clarify(result).unverified).toEqual([]);
  });
});

describe("clarifyBeforeSigning", () => {
  it("says every stated fact is quoted when coverage is full, then lists findings and questions", () => {
    const checklist = clarify(quotedResult());

    expect(checklist).toEqual({
      coverageGaps: [],
      unverified: [],
      unclear: [],
      everyStatedFactQuoted: true,
      unstated: [],
      findings: [
        { number: 2, type: "Auto-renewal", severity: 8 },
        { number: 1, type: "Price increase", severity: 4 },
      ],
      questions: ["Can the renewal be switched off?"],
    });
    expect(quotationStatusLine(checklist)).toBe("Every stated fact has a verified quotation.");
  });

  it("lists every stated fact of an analysis from before quotations as unverified, in a fixed order", () => {
    let checklist: ReturnType<typeof clarify> | undefined;
    expect(() => {
      checklist = clarify(preQuotationResult());
    }).not.toThrow();

    expect(checklist!.everyStatedFactQuoted).toBe(false);
    expect(quotationStatusLine(checklist!)).toBeNull();
    expect(checklist!.unverified.map(({ fact, value, ref }) => [fact, value, ref])).toEqual([
      ["Notice period", "30 days", "notice"],
      ["Renewal", "Auto-renews, period 12 months", "renewal"],
      ["Payment", "£45, Monthly", "payment"],
      ["Term", "12 months, starts 2026-01-01", "term"],
      ["Fee", "Joining fee of £20", "fee-0"],
      ["Penalty", "Early exit fee", "penalty-0"],
      ["Obligation", "Pay monthly dues", "obligation-0"],
      ["Key date", "Notice cutoff: 2026-11-30", "key-date-0"],
    ]);
    expect(checklist!.unstated).toEqual([]);
  });

  it("treats a citation for another contract or revision as unverified, like the page", () => {
    const result = quotedResult();
    result.source = { ...SOURCE, revision: `sha256:${"b".repeat(64)}` };
    expect(clarify(result).unverified).toHaveLength(8);

    expect(
      clarifyBeforeSigning({
        contractId: "99999999-2222-4333-8444-555555555555",
        resultJson: quotedResult(),
      }).unverified,
    ).toHaveLength(8);
  });

  it("lists only the four singular facts as not specified, and adds nothing for empty lists", () => {
    const checklist = clarify({
      source: SOURCE,
      summary: {
        what_it_is: "",
        payments: { amount: "Not specified", frequency: null, fees: [] },
        term: { start: null, end: "  ", minimum_term: "Unknown" },
        renewal: { auto_renew: null, renewal_period: null },
        cancellation: { how: "", notice_period_days: null, notice_period_text: null, penalties: [] },
      },
      red_flags: [],
      key_dates: [],
      obligations: [],
      parties: [],
      key_points: [],
    });

    expect(checklist.unstated).toEqual([
      { fact: "Notice period" },
      { fact: "Renewal" },
      { fact: "Payment" },
      { fact: "Term" },
    ]);
    expect(checklist.unverified).toEqual([]);
    // Nothing is stated, so nothing may be called quoted.
    expect(checklist.everyStatedFactQuoted).toBe(false);
    expect(quotationStatusLine(checklist)).toBeNull();
    expect(checklist.findings).toEqual([]);
    expect(checklist.questions).toEqual([]);
  });

  it("never lists fields that have no citation slot", () => {
    const result = preQuotationResult();
    const checklist = clarify(result);
    const listed = JSON.stringify(checklist);
    // How to cancel, what it is, the parties and the key points have no quotation to miss.
    for (const value of [
      "Write to the club.",
      "A gym membership agreement.",
      "Example Gym Ltd",
      "Member",
      "Renews automatically every year.",
    ]) {
      expect(listed).not.toContain(value);
    }
  });

  it("lists the extraction warning and each coverage notice once, and never hides them", () => {
    const result = quotedResult();
    result.coverage_notices = [
      "Only part of this contract was analysed: sections 4 to 6 were skipped.",
      "Scanned pages were read with OCR.",
      "Only part of this contract was analysed: sections 4 to 6 were skipped.",
    ];
    const checklist = clarify(result, "Scanned pages were read with OCR.");

    expect(checklist.coverageGaps).toEqual([
      { label: "Text extraction", text: "Scanned pages were read with OCR." },
      {
        label: "Analysis coverage",
        text: "Only part of this contract was analysed: sections 4 to 6 were skipped.",
      },
    ]);
    // Every stated fact is quoted, but only in the text the analysis read.
    expect(checklist.everyStatedFactQuoted).toBe(true);
    expect(quotationStatusLine(checklist)).toMatch(
      /^Every stated fact has a verified quotation in the text this analysis read\. .*coverage gaps/,
    );
  });

  it("orders findings by severity, missing severities last and ties in stored order", () => {
    const flag = (type: string, severity: unknown) => ({ type, severity, explanation: "" });
    const checklist = clarify({
      red_flags: [
        flag("A", null),
        flag("B", 5),
        flag("", 12),
        flag("D", 5),
        flag("E", Number.NaN),
      ],
    });
    expect(checklist.findings).toEqual([
      { number: 3, type: "Risk", severity: 10 },
      { number: 2, type: "B", severity: 5 },
      { number: 4, type: "D", severity: 5 },
      { number: 1, type: "A", severity: null },
      { number: 5, type: "E", severity: null },
    ]);
  });

  it("reads only its input: malformed values neither throw nor change it", () => {
    const result = quotedResult();
    const before = JSON.stringify(result);
    clarify(result, "Warning");
    expect(JSON.stringify(result)).toBe(before);

    for (const malformed of [null, undefined, {}, [], "text", { summary: "x", red_flags: "y" }]) {
      expect(() => clarify(malformed as ClarifyInput["resultJson"])).not.toThrow();
    }
    expect(clarify(null).unstated).toHaveLength(4);
    expect(clarify(null).questions).toEqual([]);
  });

  it("keeps the analysis's questions, dropping blank ones", () => {
    const result = quotedResult();
    result.next_actions = {
      questions_to_ask: ["  First?  ", "", "# Second **bold**?"],
      email_templates: [],
    };
    expect(clarify(result).questions).toEqual(["First?", "# Second **bold**?"]);
  });
});
