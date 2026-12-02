import { describe, expect, it } from "vitest";
import { contractSourceRevision } from "@/lib/analysis-sources";
import {
  compareDrafts,
  type DraftComparison,
  type DraftComparisonSide,
  type FactChange,
} from "@/lib/draft-comparison";

const EARLIER_ID = "11111111-2222-4333-8444-555555555555";
const LATER_ID = "66666666-7777-4888-9999-aaaaaaaaaaaa";

const EARLIER_TEXT = [
  "1. Fees. The Client shall pay £2,000 per month.",
  "2. Notice. Either party may terminate on 30 days' written notice.",
  "3. Liability. The Client's liability under this agreement is unlimited.",
  "4. Exclusivity. The Client may not engage any other supplier.",
  "5. Late payment. A late fee of £50 applies to each overdue invoice.",
  "6. Renewal. This agreement renews automatically for 12 months.",
  "",
].join("\n");

type Quoted = { quote?: string };
type DraftSpec = {
  notice?: { days: number | null; text?: string | null } & Quoted;
  renewal?: { autoRenew: boolean | null; period: string | null } & Quoted;
  payment?: { amount: string | null; frequency: string | null } & Quoted;
  term?: { start: string | null; end: string | null; minimumTerm: string | null } & Quoted;
  fees?: ({ text: string } & Quoted)[];
  penalties?: ({ text: string } & Quoted)[];
  obligations?: ({ text: string } & Quoted)[];
  keyDates?: ({ type: string; date: string } & Quoted)[];
  findings?: ({ type: string; severity?: number | null; explanation?: string } & Quoted)[];
  questions?: string[];
  coverage?: string[];
  /** Leave out `source`, as an analysis from before quotations existed. */
  noSource?: boolean;
};

/** A verified citation at the quotation's real offsets in `text`, as the analysis stores it. */
function cite(contractId: string, text: string, quote: string) {
  const at = text.indexOf(quote);
  if (at < 0) throw new Error(`Quotation not in the text: ${quote}`);
  const start = Array.from(text.slice(0, at)).length;
  return {
    contract_id: contractId,
    revision: contractSourceRevision(text),
    index_unit: "unicode-code-points" as const,
    status: "verified" as const,
    quote,
    start,
    end: start + Array.from(quote).length,
  };
}

function analysisJson(contractId: string, text: string, spec: DraftSpec) {
  const quoted = (item: Quoted | undefined) =>
    item?.quote ? cite(contractId, text, item.quote) : null;
  const listed = <K extends string>(key: K, items: ({ text: string } & Quoted)[] = []) =>
    items
      .filter((item) => item.quote)
      .map((item) => ({ [key]: item.text, citation: quoted(item) }));
  return {
    ...(spec.noSource
      ? {}
      : {
          source: {
            contract_id: contractId,
            revision: contractSourceRevision(text),
            index_unit: "unicode-code-points",
          },
        }),
    coverage_notices: spec.coverage ?? [],
    summary: {
      what_it_is: "A services agreement.",
      payments: {
        amount: spec.payment?.amount ?? null,
        frequency: spec.payment?.frequency ?? null,
        fees: (spec.fees ?? []).map((fee) => fee.text),
        fee_citations: listed("fee", spec.fees),
        payment_citation: quoted(spec.payment),
      },
      term: {
        start: spec.term?.start ?? null,
        end: spec.term?.end ?? null,
        minimum_term: spec.term?.minimumTerm ?? null,
        term_citation: quoted(spec.term),
      },
      renewal: {
        auto_renew: spec.renewal?.autoRenew ?? null,
        renewal_period: spec.renewal?.period ?? null,
        renewal_citation: quoted(spec.renewal),
      },
      cancellation: {
        how: "In writing.",
        notice_period_days: spec.notice?.days ?? null,
        notice_period_text: spec.notice?.text ?? null,
        notice_citation: quoted(spec.notice),
        penalties: (spec.penalties ?? []).map((penalty) => penalty.text),
        penalty_citations: listed("penalty", spec.penalties),
      },
    },
    red_flags: (spec.findings ?? []).map((finding) => ({
      type: finding.type,
      severity: finding.severity ?? 5,
      explanation: finding.explanation ?? `About ${finding.type}.`,
      where: null,
      citation: quoted(finding),
      confidence: 80,
    })),
    key_dates: (spec.keyDates ?? []).map(({ type, date }) => ({
      type,
      date,
      derived_from: null,
    })),
    key_date_citations: (spec.keyDates ?? [])
      .filter((keyDate) => keyDate.quote)
      .map((keyDate) => ({ type: keyDate.type, date: keyDate.date, citation: quoted(keyDate) })),
    obligations: (spec.obligations ?? []).map((obligation) => obligation.text),
    obligation_citations: listed("obligation", spec.obligations),
    next_actions: { questions_to_ask: spec.questions ?? [], email_templates: [] },
  };
}

function draft(
  contractId: string,
  text: string,
  spec: DraftSpec,
  extractionWarning: string | null = null,
): DraftComparisonSide {
  return {
    contractId,
    text,
    extractionWarning,
    analysis: {
      id: contractId === EARLIER_ID ? "analysis-earlier" : "analysis-later",
      createdAt: contractId === EARLIER_ID ? "2026-11-01T10:00:00.000Z" : "2026-11-20T10:00:00.000Z",
      resultJson: analysisJson(contractId, text, spec),
    },
  };
}

const earlierDraft = (spec: DraftSpec, text = EARLIER_TEXT, warning: string | null = null) =>
  draft(EARLIER_ID, text, spec, warning);
const laterDraft = (spec: DraftSpec, text = EARLIER_TEXT, warning: string | null = null) =>
  draft(LATER_ID, text, spec, warning);

const fact = (comparison: DraftComparison, kind: FactChange["kind"]) =>
  comparison.facts.filter((change) => change.kind === kind);

const LIABILITY = "The Client's liability under this agreement is unlimited.";
const EXCLUSIVITY = "The Client may not engage any other supplier.";
const LATE_FEE = "A late fee of £50 applies to each overdue invoice.";
const NOTICE_30 = "may terminate on 30 days' written notice";

/** A full analysis of EARLIER_TEXT, every stated fact and finding quoted. */
const FULL_SPEC: DraftSpec = {
  notice: { days: 30, text: "30 days' written notice", quote: NOTICE_30 },
  renewal: { autoRenew: true, period: "12 months", quote: "renews automatically for 12 months" },
  payment: { amount: "£2,000", frequency: "Monthly", quote: "shall pay £2,000 per month" },
  fees: [{ text: "Late fee of £50", quote: LATE_FEE }],
  obligations: [{ text: "Use no other supplier", quote: EXCLUSIVITY }],
  keyDates: [{ type: "RENEWAL", date: "2027-01-01", quote: "renews automatically" }],
  findings: [
    { type: "Unlimited liability", severity: 9, quote: LIABILITY },
    { type: "Exclusivity", severity: 6, quote: EXCLUSIVITY },
  ],
  questions: ["Can liability be capped?"],
};

describe("compareDrafts", () => {
  it("is deterministic and JSON-serialisable", () => {
    const later = laterDraft(
      { ...FULL_SPEC, findings: [{ type: "Late fees", quote: LATE_FEE }], questions: ["Why?"] },
      EARLIER_TEXT.replace(LIABILITY, ""),
    );
    const first = compareDrafts(earlierDraft(FULL_SPEC), later);
    const second = compareDrafts(earlierDraft(FULL_SPEC), later);

    expect(second).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("reports both analyses' ids, dates and source revisions", () => {
    const changedText = `${EARLIER_TEXT}7. Governing law. England.\n`;
    const comparison = compareDrafts(earlierDraft(FULL_SPEC), laterDraft(FULL_SPEC, changedText));

    expect(comparison.earlier).toMatchObject({
      contractId: EARLIER_ID,
      analysisId: "analysis-earlier",
      analysisCreatedAt: "2026-11-01T10:00:00.000Z",
      sourceRevision: contractSourceRevision(EARLIER_TEXT),
    });
    expect(comparison.later).toMatchObject({
      contractId: LATER_ID,
      analysisId: "analysis-later",
      analysisCreatedAt: "2026-11-20T10:00:00.000Z",
      sourceRevision: contractSourceRevision(changedText),
    });
    expect(comparison.revisionsDiffer).toBe(true);
    expect(
      compareDrafts(earlierDraft(FULL_SPEC), laterDraft(FULL_SPEC)).revisionsDiffer,
    ).toBe(false);
  });

  it("keeps a finding paired as unchanged when text inserted before its clause shifts every offset", () => {
    const shifted = `0. Definitions. Words in this agreement mean what they usually mean.\n${EARLIER_TEXT}`;
    const later = laterDraft(FULL_SPEC, shifted);
    const earlierStart = cite(EARLIER_ID, EARLIER_TEXT, LIABILITY).start;
    const laterStart = cite(LATER_ID, shifted, LIABILITY).start;
    expect(laterStart).not.toBe(earlierStart);

    const comparison = compareDrafts(earlierDraft(FULL_SPEC), later);

    expect(comparison.findings.paired).toEqual([
      expect.objectContaining({
        status: "unchanged",
        earlier: expect.objectContaining({ number: 1, type: "Unlimited liability" }),
        later: expect.objectContaining({ number: 1, quotation: LIABILITY }),
      }),
      expect.objectContaining({ status: "unchanged", earlier: expect.objectContaining({ number: 2 }) }),
    ]);
    expect(comparison.findings).toMatchObject({
      textRemoved: [],
      notReflagged: [],
      new: [],
      ambiguous: [],
    });
    expect(comparison.facts.every((change) => change.status === "unchanged")).toBe(true);
    expect(comparison.questions).toEqual({
      unchanged: ["Can liability be capped?"],
      new: [],
      noLongerAsked: [],
    });
  });

  it("splits unpaired earlier findings into text removed and not flagged again", () => {
    const earlier = earlierDraft({
      findings: [
        { type: "Unlimited liability", quote: LIABILITY },
        { type: "Exclusivity", quote: EXCLUSIVITY },
        { type: "Vague scope" },
      ],
    });
    const laterText = EARLIER_TEXT.replace(LIABILITY, "Each party's liability is capped at the fees paid.");
    const later = laterDraft({ findings: [{ type: "Late fees", quote: LATE_FEE }] }, laterText);

    const { findings } = compareDrafts(earlier, later);

    expect(findings.paired).toEqual([]);
    expect(findings.textRemoved.map((finding) => finding.type)).toEqual(["Unlimited liability"]);
    expect(findings.notReflagged.map((finding) => finding.type)).toEqual(["Exclusivity", "Vague scope"]);
    expect(findings.new).toEqual([
      expect.objectContaining({ number: 1, type: "Late fees", quotation: LATE_FEE }),
    ]);
  });

  it("checks that a quotation is still in the text with the verifier's exact match, whitespace and quote marks aside", () => {
    const earlier = earlierDraft({ findings: [{ type: "Unlimited liability", quote: LIABILITY }] });
    const respaced = EARLIER_TEXT.replace(
      LIABILITY,
      "The Client’s liability under   this agreement\nis unlimited.",
    );
    expect(compareDrafts(earlier, laterDraft({}, respaced)).findings.notReflagged).toHaveLength(1);

    // One word changed is no longer word for word: no fuzzy matching.
    const reworded = EARLIER_TEXT.replace(LIABILITY, "The Client's liability under this contract is unlimited.");
    expect(compareDrafts(earlier, laterDraft({}, reworded)).findings.textRemoved).toHaveLength(1);
  });

  it("pairs findings by type alone only when exactly one finding on each side has that type", () => {
    const earlier = earlierDraft({
      findings: [{ type: "Unlimited liability", severity: 9, explanation: "No cap.", quote: LIABILITY }],
    });
    const laterText = EARLIER_TEXT.replace(LIABILITY, "Liability is capped at £1m except for fraud.");
    const later = laterDraft(
      {
        findings: [
          {
            type: "unlimited  LIABILITY",
            severity: 4,
            explanation: "Capped, but high.",
            quote: "Liability is capped at £1m except for fraud.",
          },
        ],
      },
      laterText,
    );

    const { findings } = compareDrafts(earlier, later);

    expect(findings.paired).toEqual([
      {
        status: "changed",
        earlier: {
          number: 1,
          type: "Unlimited liability",
          severity: 9,
          explanation: "No cap.",
          quotation: LIABILITY,
        },
        later: {
          number: 1,
          type: "unlimited  LIABILITY",
          severity: 4,
          explanation: "Capped, but high.",
          quotation: "Liability is capped at £1m except for fraud.",
        },
      },
    ]);
    expect(findings.textRemoved).toEqual([]);
    expect(findings.new).toEqual([]);
  });

  it("puts findings of a repeated type without a quotation match in ambiguous and never pairs them", () => {
    const earlier = earlierDraft({
      findings: [
        { type: "Liability", quote: LIABILITY },
        { type: "Liability", quote: EXCLUSIVITY },
        { type: "Late fees", quote: LATE_FEE },
      ],
    });
    const laterText = `${EARLIER_TEXT}7. Indemnity. The Client indemnifies the Supplier for all losses.\n`;
    const later = laterDraft(
      {
        findings: [
          { type: "Late fees", quote: LATE_FEE },
          { type: "Liability", quote: "The Client indemnifies the Supplier for all losses." },
        ],
      },
      laterText,
    );

    const { findings } = compareDrafts(earlier, later);

    expect(findings.paired).toEqual([
      expect.objectContaining({ status: "unchanged", earlier: expect.objectContaining({ number: 3 }) }),
    ]);
    expect(findings.ambiguous).toEqual([
      {
        type: "Liability",
        earlier: [
          expect.objectContaining({ number: 1, quotation: LIABILITY }),
          expect.objectContaining({ number: 2, quotation: EXCLUSIVITY }),
        ],
        later: [expect.objectContaining({ number: 2, type: "Liability" })],
      },
    ]);
    expect(findings).toMatchObject({ textRemoved: [], notReflagged: [], new: [] });
  });

  it("keeps a repeated type ambiguous when one of its findings paired by quotation and one is left on each side", () => {
    const earlier = earlierDraft({
      findings: [
        { type: "Liability", quote: LIABILITY },
        { type: "Liability", quote: EXCLUSIVITY },
      ],
    });
    const laterText = `${EARLIER_TEXT}7. Indemnity. The Client indemnifies the Supplier for all losses.\n`;
    const later = laterDraft(
      {
        findings: [
          { type: "Liability", quote: LIABILITY },
          { type: "Liability", quote: "The Client indemnifies the Supplier for all losses." },
        ],
      },
      laterText,
    );

    const { findings } = compareDrafts(earlier, later);

    expect(findings.paired).toHaveLength(1);
    expect(findings.paired[0]).toMatchObject({
      status: "unchanged",
      earlier: { number: 1 },
      later: { number: 1 },
    });
    expect(findings.ambiguous).toEqual([
      {
        type: "Liability",
        earlier: [expect.objectContaining({ number: 2 })],
        later: [expect.objectContaining({ number: 2 })],
      },
    ]);
  });

  it("does not call a repeated type ambiguous when the other side has none of it left to pair with", () => {
    const earlier = earlierDraft({
      findings: [
        { type: "Liability", quote: LIABILITY },
        { type: "Liability", quote: EXCLUSIVITY },
      ],
    });
    const later = laterDraft({}, EARLIER_TEXT.replace(LIABILITY, ""));

    const { findings } = compareDrafts(earlier, later);

    expect(findings.ambiguous).toEqual([]);
    expect(findings.textRemoved.map((finding) => finding.number)).toEqual([1]);
    expect(findings.notReflagged.map((finding) => finding.number)).toEqual([2]);
  });

  it("marks a notice period changed from 30 to 60 days with both values", () => {
    const laterText = EARLIER_TEXT.replace("30 days'", "60 days'");
    const later = laterDraft(
      { notice: { days: 60, text: "60 days' written notice", quote: "may terminate on 60 days' written notice" } },
      laterText,
    );

    const [notice] = fact(compareDrafts(earlierDraft(FULL_SPEC), later), "notice");

    expect(notice).toEqual({
      kind: "notice",
      status: "changed",
      before: { value: { days: 30, text: "30 days' written notice" }, quotation: NOTICE_30 },
      after: {
        value: { days: 60, text: "60 days' written notice" },
        quotation: "may terminate on 60 days' written notice",
      },
    });
  });

  it("marks the same notice period in reworded clause text as wordingChanged, never unchanged", () => {
    const reworded = "may end this agreement by giving thirty (30) days' notice in writing";
    const laterText = EARLIER_TEXT.replace(NOTICE_30, reworded);
    const later = laterDraft({ notice: { days: 30, text: "thirty (30) days' notice", quote: reworded } }, laterText);

    const [notice] = fact(compareDrafts(earlierDraft(FULL_SPEC), later), "notice");

    expect(notice).toMatchObject({
      status: "wordingChanged",
      before: { value: { days: 30 }, quotation: NOTICE_30 },
      after: { value: { days: 30 }, quotation: reworded },
    });
  });

  it("marks a fact unchanged when its value is the same and its earlier quotation is still there", () => {
    const later = laterDraft({
      notice: { days: 30, text: "30 days' written notice" },
      payment: { amount: "£2,000", frequency: "  monthly " },
    });

    const comparison = compareDrafts(earlierDraft(FULL_SPEC), later);

    expect(fact(comparison, "notice")[0]).toMatchObject({ status: "unchanged", after: { quotation: null } });
    expect(fact(comparison, "payment")[0]).toMatchObject({
      status: "unchanged",
      after: { value: { frequency: "monthly" } },
    });
  });

  it("marks singular facts stated on one side only as added or removed, and leaves out facts neither states", () => {
    const earlier = earlierDraft({ renewal: { autoRenew: true, period: "12 months" } });
    const later = laterDraft({
      term: { start: "2027-01-01", end: null, minimumTerm: "Not specified" },
      payment: { amount: "Not specified", frequency: null },
    });

    const comparison = compareDrafts(earlier, later);

    expect(comparison.facts).toEqual([
      {
        kind: "renewal",
        status: "removed",
        before: { value: { autoRenew: true, period: "12 months" }, quotation: null },
        after: null,
      },
      {
        kind: "term",
        status: "added",
        before: null,
        after: { value: { start: "2027-01-01", end: null, minimumTerm: null }, quotation: null },
      },
    ]);
  });

  it("matches listed facts by normalised text and key dates by type and date", () => {
    const laterText = EARLIER_TEXT.replace(LATE_FEE, "A late fee of £50 is charged on overdue invoices.");
    const earlier = earlierDraft({
      fees: [{ text: "Late fee of £50", quote: LATE_FEE }, { text: "Setup fee" }],
      penalties: [{ text: "Early exit charge" }],
      obligations: [{ text: "Use no other supplier", quote: EXCLUSIVITY }],
      keyDates: [
        { type: "RENEWAL", date: "2027-01-01" },
        { type: "NOTICE_CUTOFF", date: "2026-12-01" },
      ],
    });
    const later = laterDraft(
      {
        fees: [{ text: "late fee of  £50" }, { text: "Admin fee" }],
        obligations: [{ text: "Use no other supplier", quote: EXCLUSIVITY }],
        keyDates: [
          { type: "RENEWAL", date: "2027-01-01" },
          { type: "PRICE_REVIEW", date: "2026-12-01" },
        ],
      },
      laterText,
    );

    const comparison = compareDrafts(earlier, later);

    expect(fact(comparison, "fee").map((change) => [change.status, change.before?.value, change.after?.value])).toEqual([
      ["wordingChanged", { text: "Late fee of £50" }, { text: "late fee of  £50" }],
      ["removed", { text: "Setup fee" }, undefined],
      ["added", undefined, { text: "Admin fee" }],
    ]);
    expect(fact(comparison, "penalty").map((change) => change.status)).toEqual(["removed"]);
    expect(fact(comparison, "obligation").map((change) => change.status)).toEqual(["unchanged"]);
    expect(fact(comparison, "key-date").map((change) => [change.status, change.before?.value ?? change.after?.value])).toEqual([
      ["unchanged", { type: "RENEWAL", date: "2027-01-01" }],
      ["removed", { type: "NOTICE_CUTOFF", date: "2026-12-01" }],
      ["added", { type: "PRICE_REVIEW", date: "2026-12-01" }],
    ]);
  });

  it("lists the facts in a fixed kind order", () => {
    const comparison = compareDrafts(earlierDraft(FULL_SPEC), laterDraft({ ...FULL_SPEC, term: { start: "2027-01-01", end: null, minimumTerm: null }, penalties: [{ text: "Exit fee" }] }));

    expect(comparison.facts.map((change) => change.kind)).toEqual([
      "notice",
      "renewal",
      "payment",
      "term",
      "fee",
      "penalty",
      "obligation",
      "key-date",
    ]);
  });

  it("lists reworded questions as no longer asked and new, never as the same question", () => {
    const earlier = earlierDraft({
      questions: ["Can liability be capped?", "Who owns the work product?", "Is the late fee negotiable?"],
    });
    const later = laterDraft({
      questions: ["Is the late fee  negotiable?", "Can the liability cap be raised?", "Who owns the work product?"],
    });

    expect(compareDrafts(earlier, later).questions).toEqual({
      unchanged: ["Who owns the work product?", "Is the late fee  negotiable?"],
      new: ["Can the liability cap be raised?"],
      noLongerAsked: ["Can liability be capped?"],
    });
  });

  it("is partial when either side has a coverage gap or an extraction warning, or lacks a verified source revision", () => {
    const full = compareDrafts(earlierDraft(FULL_SPEC), laterDraft(FULL_SPEC));
    expect(full.partial).toBe(false);
    expect(full.earlier.coverageGaps).toEqual([]);
    expect(full.later.coverageGaps).toEqual([]);

    const gap = compareDrafts(
      earlierDraft(FULL_SPEC),
      laterDraft({ ...FULL_SPEC, coverage: ["Sections 17 to 20 were not analysed."] }),
    );
    expect(gap.partial).toBe(true);
    expect(gap.later.coverageGaps).toEqual([
      { label: "Analysis coverage", text: "Sections 17 to 20 were not analysed." },
    ]);

    const warning = compareDrafts(
      earlierDraft(FULL_SPEC, EARLIER_TEXT, "Page 3 could not be read."),
      laterDraft(FULL_SPEC),
    );
    expect(warning.partial).toBe(true);
    expect(warning.earlier.coverageGaps).toEqual([
      { label: "Text extraction", text: "Page 3 could not be read." },
    ]);

    const unsourced = compareDrafts(earlierDraft({ ...FULL_SPEC, noSource: true }), laterDraft(FULL_SPEC));
    expect(unsourced.partial).toBe(true);
    expect(unsourced.earlier.sourceRevision).toBeNull();
    expect(unsourced.revisionsDiffer).toBeNull();
  });

  it("marks a side stale, and the comparison partial, when its analysis read an earlier version of its text", () => {
    const fresh = compareDrafts(earlierDraft(FULL_SPEC), laterDraft(FULL_SPEC));
    expect(fresh.earlier.stale).toBe(false);
    expect(fresh.later.stale).toBe(false);

    // The earlier contract's text was replaced after its analysis ran: the analysis still says
    // £2,000, but the current text says £20,000.
    const replaced = EARLIER_TEXT.replace("£2,000", "£20,000");
    const staleEarlier = compareDrafts(
      { ...earlierDraft(FULL_SPEC), text: replaced },
      laterDraft(FULL_SPEC),
    );
    expect(staleEarlier.earlier.stale).toBe(true);
    expect(staleEarlier.later.stale).toBe(false);
    expect(staleEarlier.partial).toBe(true);
    // Its findings and facts still compare; only the labels change.
    expect(fact(staleEarlier, "payment")[0]?.status).toBe("unchanged");

    const staleLater = compareDrafts(earlierDraft(FULL_SPEC), {
      ...laterDraft(FULL_SPEC),
      text: replaced,
    });
    expect(staleLater.earlier.stale).toBe(false);
    expect(staleLater.later.stale).toBe(true);
    expect(staleLater.partial).toBe(true);
  });

  it("marks a side stale when its contract's status is not ANALYZED, as the contract page does", () => {
    const analyzed = compareDrafts(
      { ...earlierDraft(FULL_SPEC), status: "ANALYZED" },
      { ...laterDraft(FULL_SPEC), status: "ANALYZED" },
    );
    expect(analyzed.earlier.stale).toBe(false);
    expect(analyzed.later.stale).toBe(false);
    expect(analyzed.partial).toBe(false);

    const earlierDraftStatus = compareDrafts(
      { ...earlierDraft(FULL_SPEC), status: "DRAFT" },
      { ...laterDraft(FULL_SPEC), status: "ANALYZED" },
    );
    expect(earlierDraftStatus.earlier.stale).toBe(true);
    expect(earlierDraftStatus.later.stale).toBe(false);
    expect(earlierDraftStatus.partial).toBe(true);

    const laterDraftStatus = compareDrafts(
      { ...earlierDraft(FULL_SPEC), status: "ANALYZED" },
      { ...laterDraft(FULL_SPEC), status: "DRAFT" },
    );
    expect(laterDraftStatus.earlier.stale).toBe(false);
    expect(laterDraftStatus.later.stale).toBe(true);
    expect(laterDraftStatus.partial).toBe(true);
  });

  it("cannot tell a side without a verified source revision is stale, and is partial for that reason alone", () => {
    const comparison = compareDrafts(
      { ...earlierDraft({ ...FULL_SPEC, noSource: true }), text: `${EARLIER_TEXT}Extra.\n` },
      laterDraft(FULL_SPEC),
    );
    expect(comparison.earlier.stale).toBe(false);
    expect(comparison.partial).toBe(true);
  });

  it("does not trust a source naming another contract", () => {
    const earlier = earlierDraft(FULL_SPEC);
    const foreign = { ...earlier, contractId: LATER_ID };

    const comparison = compareDrafts(foreign, laterDraft(FULL_SPEC));

    expect(comparison.earlier.sourceRevision).toBeNull();
    expect(comparison.partial).toBe(true);
    // Its quotations are not verified for this contract, so none is reported.
    expect(comparison.findings.paired.every((pair) => pair.status === "changed")).toBe(true);
  });

  it.each([
    ["null", null],
    ["a string", "not json"],
    ["an array", [1, 2, 3]],
    ["an empty object", {}],
    [
      "malformed parts",
      {
        source: "x",
        coverage_notices: "none",
        summary: { payments: "£5", term: null, renewal: [], cancellation: { notice_period_days: "30", penalties: "x" } },
        red_flags: [null, "Liability", { type: 5, severity: "high" }, { citation: { quote: 1 } }],
        key_dates: [{}, null, { type: "RENEWAL" }, { date: 7 }],
        obligations: "Pay",
        next_actions: { questions_to_ask: "Why?" },
      },
    ],
  ])("treats %s as stating nothing, without throwing", (_label, resultJson) => {
    const broken: DraftComparisonSide = {
      contractId: EARLIER_ID,
      text: EARLIER_TEXT,
      analysis: { id: "a", createdAt: "2026-11-01T10:00:00.000Z", resultJson },
    };

    const forward = compareDrafts(broken, laterDraft(FULL_SPEC));
    const backward = compareDrafts(earlierDraft(FULL_SPEC), { ...broken, contractId: LATER_ID });

    expect(forward.facts.every((change) => change.status === "added")).toBe(true);
    expect(forward.questions.noLongerAsked).toEqual([]);
    expect(forward.partial).toBe(true);
    expect(backward.facts.every((change) => change.status === "removed")).toBe(true);
    expect(backward.findings.paired).toEqual([]);
    expect(backward.questions.new).toEqual([]);
  });

  it("keeps findings without a type or quotation and numbers them by stored position", () => {
    const broken: DraftComparisonSide = {
      contractId: EARLIER_ID,
      text: EARLIER_TEXT,
      analysis: {
        id: "a",
        createdAt: "2026-11-01T10:00:00.000Z",
        resultJson: { red_flags: [null, { severity: 42, explanation: "  Odd.  " }] },
      },
    };

    const { findings } = compareDrafts(broken, laterDraft({}));

    expect(findings.notReflagged).toEqual([
      { number: 2, type: null, severity: 10, explanation: "Odd.", quotation: null },
    ]);
  });

  it("treats missing later text as partial, with every earlier quotation gone", () => {
    const later = { ...laterDraft({}), text: null };

    const comparison = compareDrafts(
      earlierDraft({ findings: [{ type: "Liability", quote: LIABILITY }] }),
      later,
    );

    expect(comparison.partial).toBe(true);
    expect(comparison.findings.textRemoved).toHaveLength(1);
  });
});
