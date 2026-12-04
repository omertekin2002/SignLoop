import { describe, expect, it } from "vitest";
import { contractSourceRevision } from "@/lib/analysis-sources";
import {
  findingDecisionKey,
  questionDecisionKey,
  unclearDecisionKey,
} from "@/lib/clarify-keys";
import {
  compareDrafts,
  type DraftComparison,
  type DraftComparisonDecision,
  type DraftComparisonDecisions,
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
  /**
   * Who owes each obligation (`obligation_attributions`), by its position in `obligations`: a
   * party's name, or null for Unclear. Left out, the analysis records no owners at all.
   */
  owedBy?: (string | null)[];
  /** Record every fee's payer as Unclear (`fee_parties`). */
  unclearFees?: boolean;
};

const PARTIES = ["The Client", "The Supplier"];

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
        ...(spec.unclearFees
          ? {
              fee_parties: (spec.fees ?? []).map((fee) => ({
                fee: fee.text,
                paid_by: null,
                paid_to: null,
              })),
            }
          : {}),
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
    ...(spec.owedBy || spec.unclearFees ? { parties: PARTIES } : {}),
    ...(spec.owedBy
      ? {
          obligation_attributions: (spec.obligations ?? []).map((obligation, index) => ({
            obligation: obligation.text,
            owed_by: spec.owedBy![index] ?? null,
          })),
        }
      : {}),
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
          itemKey: expect.stringMatching(/^v1:finding:/),
          decision: null,
        },
        later: {
          number: 1,
          type: "unlimited  LIABILITY",
          severity: 4,
          explanation: "Capped, but high.",
          quotation: "Liability is capped at £1m except for fraud.",
          itemKey: expect.stringMatching(/^v1:finding:/),
          decision: null,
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
      // The checklist keys the null entry as a typeless "Risk" too, so both share one key: ambiguous.
      {
        number: 2,
        type: null,
        severity: 10,
        explanation: "Odd.",
        quotation: null,
        itemKey: null,
        decision: null,
      },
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

describe("compareDrafts decisions", () => {
  const LATER_TEXT = EARLIER_TEXT.replace(
    "renews automatically for 12 months",
    "renews automatically for 24 months",
  );
  const earlierSpec: DraftSpec = {
    findings: [
      { type: "Unlimited liability", quote: LIABILITY },
      { type: "Exclusivity", quote: EXCLUSIVITY },
      { type: "Auto-renewal", quote: "renews automatically for 12 months" },
    ],
    questions: ["Can liability be capped?", "Who owns the work product?"],
  };
  const laterSpec: DraftSpec = {
    findings: [
      { type: "Auto-renewal", quote: "renews automatically for 24 months" },
      { type: "Unlimited liability", quote: LIABILITY },
      { type: "Late fees", quote: LATE_FEE },
    ],
    questions: ["Can liability be capped?", "Is there a cap on late fees?"],
  };
  const LATER_KEYS = {
    renewal: findingDecisionKey(
      "Auto-renewal",
      cite(LATER_ID, LATER_TEXT, "renews automatically for 24 months"),
    ),
    liability: findingDecisionKey("Unlimited liability", cite(LATER_ID, LATER_TEXT, LIABILITY)),
    lateFees: findingDecisionKey("Late fees", cite(LATER_ID, LATER_TEXT, LATE_FEE)),
  };
  const EARLIER_KEYS = {
    liability: findingDecisionKey("Unlimited liability", cite(EARLIER_ID, EARLIER_TEXT, LIABILITY)),
    exclusivity: findingDecisionKey("Exclusivity", cite(EARLIER_ID, EARLIER_TEXT, EXCLUSIVITY)),
    renewal: findingDecisionKey(
      "Auto-renewal",
      cite(EARLIER_ID, EARLIER_TEXT, "renews automatically for 12 months"),
    ),
  };

  let next = 0;
  const stored = (
    itemKey: string,
    text: string,
    state: DraftComparisonDecision["state"] = "resolved",
    extra: Partial<DraftComparisonDecision> = {},
  ): DraftComparisonDecision & { itemLabel: string } => ({
    id: `decision-${++next}`,
    itemKey,
    sourceRevision: contractSourceRevision(text),
    state,
    reason: `Reason ${next}`,
    updatedAt: "2026-11-21T10:00:00.000Z",
    // A stored row carries more than the comparison shows.
    itemLabel: "Label that must not be returned",
    ...extra,
  });
  const shown = (decision: DraftComparisonDecision) => ({
    id: decision.id,
    state: decision.state,
    reason: decision.reason,
    updatedAt: decision.updatedAt,
  });

  const compare = (decisions?: Parameters<typeof compareDrafts>[2]) =>
    compareDrafts(earlierDraft(earlierSpec), laterDraft(laterSpec, LATER_TEXT), decisions);

  it("keys every finding and question as each side's checklist keys them", () => {
    const comparison = compare();
    const { findings } = comparison;

    expect(findings.paired.map((pair) => [pair.earlier.itemKey, pair.later.itemKey])).toEqual([
      [EARLIER_KEYS.liability, LATER_KEYS.liability],
      [EARLIER_KEYS.renewal, LATER_KEYS.renewal],
    ]);
    expect(findings.paired.map((pair) => pair.status)).toEqual(["unchanged", "changed"]);
    expect(findings.notReflagged.map((finding) => finding.itemKey)).toEqual([
      EARLIER_KEYS.exclusivity,
    ]);
    expect(findings.new.map((finding) => finding.itemKey)).toEqual([LATER_KEYS.lateFees]);
    expect(comparison.questionItems).toEqual({
      unchanged: [
        {
          earlier: {
            text: "Can liability be capped?",
            itemKey: questionDecisionKey("Can liability be capped?"),
            decision: null,
          },
          later: {
            text: "Can liability be capped?",
            itemKey: questionDecisionKey("Can liability be capped?"),
            decision: null,
          },
        },
      ],
      new: [
        {
          text: "Is there a cap on late fees?",
          itemKey: questionDecisionKey("Is there a cap on late fees?"),
          decision: null,
        },
      ],
      noLongerAsked: [
        {
          text: "Who owns the work product?",
          itemKey: questionDecisionKey("Who owns the work product?"),
          decision: null,
        },
      ],
    });
    // The existing string lists are unchanged and parallel to the items.
    expect(comparison.questions).toEqual({
      unchanged: ["Can liability be capped?"],
      new: ["Is there a cap on late fees?"],
      noLongerAsked: ["Who owns the work product?"],
    });
  });

  it("attaches each side's decisions to its own items with the page's matcher, showing only state, reason and time", () => {
    const earlierRenewal = stored(EARLIER_KEYS.renewal, EARLIER_TEXT, "open");
    const earlierExclusivity = stored(EARLIER_KEYS.exclusivity, EARLIER_TEXT, "accepted");
    const earlierQuestion = stored(questionDecisionKey("Can liability be capped?"), EARLIER_TEXT);
    const earlierGone = stored(questionDecisionKey("Who owns the work product?"), EARLIER_TEXT);
    const laterLiability = stored(LATER_KEYS.liability, LATER_TEXT, "accepted");

    const comparison = compare({
      earlier: [earlierRenewal, earlierExclusivity, earlierQuestion, earlierGone],
      later: [laterLiability],
    });

    const [liability, renewal] = comparison.findings.paired;
    expect(renewal!.earlier.decision).toEqual(shown(earlierRenewal));
    expect(renewal!.later.decision).toBeNull();
    expect(liability!.earlier.decision).toBeNull();
    expect(liability!.later.decision).toEqual(shown(laterLiability));
    expect(comparison.findings.notReflagged[0]!.decision).toEqual(shown(earlierExclusivity));
    expect(comparison.questionItems.unchanged[0]!.earlier.decision).toEqual(shown(earlierQuestion));
    expect(comparison.questionItems.unchanged[0]!.later.decision).toBeNull();
    expect(comparison.questionItems.noLongerAsked[0]!.decision).toEqual(shown(earlierGone));
    expect(JSON.stringify(comparison)).not.toContain("Label that must not be returned");
  });

  it("never attaches a decision to the other contract's item, even under the same key", () => {
    const question = questionDecisionKey("Can liability be capped?");
    const comparison = compare({
      earlier: [stored(question, EARLIER_TEXT)],
      later: [],
    });
    expect(comparison.questionItems.unchanged[0]!.later.decision).toBeNull();
  });

  it("does not attach a decision made on another revision of the text", () => {
    const comparison = compare({
      earlier: [
        stored(EARLIER_KEYS.renewal, EARLIER_TEXT, "open", {
          sourceRevision: contractSourceRevision("An older version of the text."),
        }),
      ],
      later: [stored(LATER_KEYS.renewal, EARLIER_TEXT)],
    });
    const renewal = comparison.findings.paired.find((pair) => pair.status === "changed")!;
    expect(renewal.earlier.decision).toBeNull();
    expect(renewal.later.decision).toBeNull();
  });

  it("gives no key, and attaches no decision, to an item whose key names more than one item", () => {
    const repeated = "Can liability be capped?";
    const earlier = earlierDraft({ questions: [repeated, repeated] });
    const later = laterDraft({ questions: [repeated] }, LATER_TEXT);

    const comparison = compareDrafts(earlier, later, {
      earlier: [stored(questionDecisionKey(repeated), EARLIER_TEXT)],
      later: [],
    });

    expect(comparison.questionItems.unchanged).toHaveLength(1);
    expect(comparison.questionItems.unchanged[0]!.earlier).toEqual({
      text: repeated,
      itemKey: null,
      decision: null,
    });
    expect(comparison.questionItems.unchanged[0]!.later.itemKey).toBe(questionDecisionKey(repeated));
    expect(comparison.questionItems.noLongerAsked[0]!.itemKey).toBeNull();
  });

  it("lets decisions be carried only to a later side that is current and has a verified source", () => {
    expect(compare().later.canCarryDecisions).toBe(true);
    const staleText = compareDrafts(earlierDraft(earlierSpec), {
      ...laterDraft(laterSpec, LATER_TEXT),
      text: `${LATER_TEXT}8. Added later.\n`,
    });
    expect(staleText.later.stale).toBe(true);
    expect(staleText.later.canCarryDecisions).toBe(false);
    const staleStatus = compareDrafts(earlierDraft(earlierSpec), {
      ...laterDraft(laterSpec, LATER_TEXT),
      status: "DRAFT",
    });
    expect(staleStatus.later.canCarryDecisions).toBe(false);
    const unsourced = compareDrafts(
      earlierDraft(earlierSpec),
      laterDraft({ ...laterSpec, noSource: true }, LATER_TEXT),
      { earlier: [], later: [stored(LATER_KEYS.liability, LATER_TEXT)] },
    );
    expect(unsourced.later.canCarryDecisions).toBe(false);
    // Without a source revision no decision matches, as on the contract page.
    expect(unsourced.findings.paired.every((pair) => pair.later.decision === null)).toBe(true);
  });

  it("compares exactly as before whatever decisions are passed", () => {
    const strip = (comparison: DraftComparison) =>
      JSON.parse(
        JSON.stringify(comparison, (key, value) => (key === "decision" ? undefined : value)),
      );
    expect(
      strip(
        compare({
          earlier: [stored(EARLIER_KEYS.renewal, EARLIER_TEXT)],
          later: [stored(LATER_KEYS.liability, LATER_TEXT)],
        }),
      ),
    ).toEqual(strip(compare()));
  });
});

describe("compareDrafts Unclear items", () => {
  const SHIFTED = `0. Definitions. Words in this agreement mean what they usually mean.\n${EARLIER_TEXT}`;
  const unclearObligation = (text: string, quote: string): DraftSpec => ({
    obligations: [{ text, quote }],
    owedBy: [null],
  });
  const decision = (
    itemKey: string,
    text: string,
    extra: Partial<DraftComparisonDecision> = {},
  ): DraftComparisonDecision => ({
    id: "decision-unclear",
    itemKey,
    sourceRevision: contractSourceRevision(text),
    state: "open",
    reason: "Ask who uses which supplier.",
    updatedAt: "2026-11-21T10:00:00.000Z",
    ...extra,
  });

  it("lists nothing when neither side has an Unclear item", () => {
    expect(compareDrafts(earlierDraft(FULL_SPEC), laterDraft(FULL_SPEC)).unclear).toEqual({
      paired: [],
      textRemoved: [],
      noLongerUnclear: [],
      new: [],
    });
  });

  it("pairs an Unclear item whose clause moved, keyed on each side by its own offsets, with the earlier decision attached", () => {
    const earlierKey = unclearDecisionKey(
      "obligation",
      cite(EARLIER_ID, EARLIER_TEXT, EXCLUSIVITY),
    );
    const laterKey = unclearDecisionKey("obligation", cite(LATER_ID, SHIFTED, EXCLUSIVITY));
    expect(laterKey).not.toBe(earlierKey);

    const comparison = compareDrafts(
      earlierDraft(unclearObligation("Use no other supplier", EXCLUSIVITY)),
      // Reworded by the later analysis: pairing reads the quotation, never the item's wording.
      laterDraft(unclearObligation("Engage no other supplier", EXCLUSIVITY), SHIFTED),
      { earlier: [decision(earlierKey, EARLIER_TEXT)], later: [] },
    );

    expect(comparison.unclear).toEqual({
      paired: [
        {
          earlier: {
            kind: "obligation",
            value: "Use no other supplier",
            quotation: EXCLUSIVITY,
            itemKey: earlierKey,
            decision: {
              id: "decision-unclear",
              state: "open",
              reason: "Ask who uses which supplier.",
              updatedAt: "2026-11-21T10:00:00.000Z",
            },
          },
          later: {
            kind: "obligation",
            value: "Engage no other supplier",
            quotation: EXCLUSIVITY,
            itemKey: laterKey,
            decision: null,
          },
        },
      ],
      textRemoved: [],
      noLongerUnclear: [],
      new: [],
    });
    expect(comparison.later.canCarryDecisions).toBe(true);
  });

  it("shows a decision already recorded on the later item", () => {
    const laterKey = unclearDecisionKey("obligation", cite(LATER_ID, SHIFTED, EXCLUSIVITY));
    const comparison = compareDrafts(
      earlierDraft(unclearObligation("Use no other supplier", EXCLUSIVITY)),
      laterDraft(unclearObligation("Use no other supplier", EXCLUSIVITY), SHIFTED),
      { earlier: [], later: [decision(laterKey, SHIFTED, { state: "resolved" })] },
    );
    expect(comparison.unclear.paired[0]!.later.decision).toMatchObject({ state: "resolved" });
    expect(comparison.unclear.paired[0]!.earlier.decision).toBeNull();
  });

  it("never pairs a different kind with the same quotation", () => {
    const comparison = compareDrafts(
      earlierDraft(unclearObligation("Pay late fees", LATE_FEE)),
      laterDraft({ fees: [{ text: "Late fee of £50", quote: LATE_FEE }], unclearFees: true }),
    );
    expect(comparison.unclear.paired).toEqual([]);
    expect(comparison.unclear.noLongerUnclear).toEqual([
      expect.objectContaining({ kind: "obligation", quotation: LATE_FEE }),
    ]);
    expect(comparison.unclear.new).toEqual([
      expect.objectContaining({ kind: "fee", value: "Late fee of £50", quotation: LATE_FEE }),
    ]);
  });

  it("never pairs the same kind with a different quotation, or by kind alone", () => {
    const comparison = compareDrafts(
      earlierDraft(unclearObligation("Use no other supplier", EXCLUSIVITY)),
      laterDraft(unclearObligation("Use no other supplier", LIABILITY)),
    );
    expect(comparison.unclear.paired).toEqual([]);
    expect(comparison.unclear.noLongerUnclear).toEqual([
      expect.objectContaining({ quotation: EXCLUSIVITY }),
    ]);
    expect(comparison.unclear.new).toEqual([expect.objectContaining({ quotation: LIABILITY })]);
  });

  it("pairs on quotation text as the verifier normalises it, whitespace aside", () => {
    const spaced = SHIFTED.replace(EXCLUSIVITY, "The Client  may not engage any other supplier.");
    const comparison = compareDrafts(
      earlierDraft(unclearObligation("Use no other supplier", EXCLUSIVITY)),
      laterDraft(
        unclearObligation("Use no other supplier", "The Client  may not engage any other supplier."),
        spaced,
      ),
    );
    expect(comparison.unclear.paired).toHaveLength(1);
  });

  it("gives no key, so no carry, to identical (kind, quotation) items on one side, but still pairs them", () => {
    const twice: DraftSpec = {
      obligations: [
        { text: "Use no other supplier", quote: EXCLUSIVITY },
        { text: "Engage no other supplier", quote: EXCLUSIVITY },
      ],
      owedBy: [null, null],
    };
    const earlierKey = unclearDecisionKey(
      "obligation",
      cite(EARLIER_ID, EARLIER_TEXT, EXCLUSIVITY),
    );
    const comparison = compareDrafts(
      earlierDraft(unclearObligation("Use no other supplier", EXCLUSIVITY)),
      laterDraft(twice, SHIFTED),
      { earlier: [decision(earlierKey, EARLIER_TEXT)], later: [] },
    );
    expect(comparison.unclear.paired).toHaveLength(1);
    expect(comparison.unclear.paired[0]!.earlier.decision).not.toBeNull();
    expect(comparison.unclear.paired[0]!.later.itemKey).toBeNull();
    expect(comparison.unclear.new).toEqual([
      expect.objectContaining({ value: "Engage no other supplier", itemKey: null }),
    ]);

    // The same on the earlier side: neither item's key, and so no decision, is attached.
    const reverse = compareDrafts(earlierDraft(twice), laterDraft(twice, SHIFTED), {
      earlier: [decision(earlierKey, EARLIER_TEXT)],
      later: [],
    });
    expect(reverse.unclear.paired).toHaveLength(2);
    for (const pair of reverse.unclear.paired) {
      expect(pair.earlier).toMatchObject({ itemKey: null, decision: null });
      expect(pair.later.itemKey).toBeNull();
    }
  });

  it("puts an earlier item whose quotation left the later text under text removed", () => {
    const laterText = EARLIER_TEXT.replace(EXCLUSIVITY, "The Client may use any supplier.");
    const comparison = compareDrafts(
      earlierDraft(unclearObligation("Use no other supplier", EXCLUSIVITY)),
      laterDraft({}, laterText),
    );
    expect(comparison.unclear.textRemoved).toEqual([
      expect.objectContaining({ kind: "obligation", quotation: EXCLUSIVITY }),
    ]);
    expect(comparison.unclear.noLongerUnclear).toEqual([]);
  });

  it("puts an earlier item whose quotation is still there, but isn't Unclear in the later analysis, under no longer Unclear", () => {
    const comparison = compareDrafts(
      earlierDraft(unclearObligation("Use no other supplier", EXCLUSIVITY)),
      laterDraft({
        obligations: [{ text: "Use no other supplier", quote: EXCLUSIVITY }],
        owedBy: ["The Client"],
      }),
    );
    expect(comparison.unclear.paired).toEqual([]);
    expect(comparison.unclear.textRemoved).toEqual([]);
    expect(comparison.unclear.noLongerUnclear).toEqual([
      expect.objectContaining({ kind: "obligation", quotation: EXCLUSIVITY }),
    ]);
    expect(comparison.unclear.new).toEqual([]);
  });

  it("leaves every other field exactly as without the Unclear items", () => {
    const plain = (spec: DraftSpec): DraftSpec => ({ ...spec, owedBy: undefined, unclearFees: false });
    const earlierSpec: DraftSpec = {
      ...FULL_SPEC,
      obligations: [{ text: "Use no other supplier", quote: EXCLUSIVITY }],
      owedBy: [null],
      unclearFees: true,
    };
    const laterSpec: DraftSpec = { ...earlierSpec, owedBy: ["The Client"] };
    const withUnclear = compareDrafts(earlierDraft(earlierSpec), laterDraft(laterSpec, SHIFTED));
    const without = compareDrafts(
      earlierDraft(plain(earlierSpec)),
      laterDraft(plain(laterSpec), SHIFTED),
    );
    expect(withUnclear.unclear.paired).toHaveLength(1);
    expect(withUnclear.unclear.noLongerUnclear).toHaveLength(1);
    const { unclear: _withUnclear, ...rest } = withUnclear;
    const { unclear: _without, ...restWithout } = without;
    expect(rest).toEqual(restWithout);
  });
});

describe("compareDrafts attribution moves", () => {
  type Parties = { paid_by: string | null; paid_to: string | null };
  /**
   * The attributions an analysis stores, each left out (a report from before it existed) unless
   * given. For fees, penalties and exit rights, `undefined` at an index stores no entry for that item
   * (it had no verified quotation); null is Unclear.
   */
  type Attributions = {
    owedBy?: (string | null)[];
    payment?: Parties;
    fees?: (Parties | undefined)[];
    penalties?: (Parties | undefined)[];
    heldBy?: (string | null | undefined)[];
  };
  const CLIENT = "The Client";
  const SUPPLIER = "The Supplier";
  const EXIT_QUOTE = "Either party may terminate on 30 days' written notice.";
  const RENEWAL_QUOTE = "This agreement renews automatically for 12 months.";
  const EXIT_RIGHTS = [
    { text: "End it on 30 days' notice", quote: EXIT_QUOTE },
    { text: "Stop the renewal", quote: RENEWAL_QUOTE },
  ];
  const SPEC: DraftSpec = {
    ...FULL_SPEC,
    penalties: [{ text: "Exit charge", quote: LIABILITY }],
    obligations: [
      { text: "Use no other supplier", quote: EXCLUSIVITY },
      { text: "Send invoices monthly", quote: "The Client shall pay £2,000 per month." },
    ],
  };
  const NAMED: Attributions = {
    owedBy: [CLIENT, SUPPLIER],
    payment: { paid_by: CLIENT, paid_to: SUPPLIER },
    fees: [{ paid_by: CLIENT, paid_to: null }],
    penalties: [{ paid_by: CLIENT, paid_to: SUPPLIER }],
    heldBy: [CLIENT, "either"],
  };

  /** A draft of `SPEC` (or `spec`), its exit rights quoted, storing `attributions`. */
  function attributed(
    make: typeof earlierDraft,
    attributions: Attributions,
    spec: DraftSpec = SPEC,
    text = EARLIER_TEXT,
  ): DraftComparisonSide {
    const side = make(spec, text);
    const result = structuredClone(side.analysis.resultJson) as ReturnType<typeof analysisJson> &
      Record<string, unknown>;
    const { payments, cancellation } = result.summary as typeof result.summary &
      Record<string, Record<string, unknown>>;
    result.parties = PARTIES;
    if (attributions.owedBy) {
      result.obligation_attributions = result.obligations.map((obligation, index) => ({
        obligation,
        owed_by: attributions.owedBy![index] ?? null,
      }));
    }
    if (attributions.payment) result.payment_parties = attributions.payment;
    const entries = <K extends string>(key: K, items: string[], parties?: (Parties | undefined)[]) =>
      parties?.flatMap((entry, index) => (entry ? [{ [key]: items[index], ...entry }] : []));
    if (attributions.fees) {
      (payments as Record<string, unknown>).fee_parties = entries("fee", payments.fees, attributions.fees);
    }
    if (attributions.penalties) {
      (cancellation as Record<string, unknown>).penalty_parties = entries(
        "penalty",
        cancellation.penalties,
        attributions.penalties,
      );
    }
    const rights = cancellation as Record<string, unknown>;
    rights.exit_rights = EXIT_RIGHTS.map((right) => right.text);
    rights.exit_right_citations = EXIT_RIGHTS.filter((right) => text.includes(right.quote)).map(
      (right) => ({ exit_right: right.text, citation: cite(side.contractId, text, right.quote) }),
    );
    if (attributions.heldBy) {
      rights.exit_right_holders = attributions.heldBy.flatMap((held_by, index) =>
        held_by === undefined ? [] : [{ exit_right: EXIT_RIGHTS[index]!.text, held_by }],
      );
    }
    return { ...side, analysis: { ...side.analysis, resultJson: result } };
  }

  const moves = (earlier: Attributions, later: Attributions, laterSpec: DraftSpec = SPEC) =>
    compareDrafts(attributed(earlierDraft, earlier), attributed(laterDraft, later, laterSpec))
      .attributionMoves;

  it("lists nothing when both analyses read every party the same", () => {
    expect(moves(NAMED, NAMED)).toEqual([]);
    expect(compareDrafts(earlierDraft(FULL_SPEC), laterDraft(FULL_SPEC)).attributionMoves).toEqual([]);
  });

  it("lists an obligation moved to another party, or to Unclear, with both texts, quotations and readings", () => {
    expect(moves(NAMED, { ...NAMED, owedBy: [SUPPLIER, SUPPLIER] })).toEqual([
      {
        kind: "obligation",
        move: "toOtherParty",
        earlier: { text: "Use no other supplier", quotation: EXCLUSIVITY, reading: { owed_by: CLIENT } },
        later: { text: "Use no other supplier", quotation: EXCLUSIVITY, reading: { owed_by: SUPPLIER } },
      },
    ]);
    expect(moves(NAMED, { ...NAMED, owedBy: [null, SUPPLIER] })).toEqual([
      expect.objectContaining({
        kind: "obligation",
        move: "toUnclear",
        later: expect.objectContaining({ reading: { owed_by: null } }),
      }),
    ]);
  });

  it("lists a payment whose payer changes, or whose payee alone changes, even with the same amount", () => {
    const payer = moves(NAMED, { ...NAMED, payment: { paid_by: SUPPLIER, paid_to: CLIENT } });
    expect(payer).toEqual([
      {
        kind: "payment",
        move: "toOtherParty",
        earlier: {
          text: "£2,000 · Monthly",
          quotation: "shall pay £2,000 per month",
          reading: { paid_by: CLIENT, paid_to: SUPPLIER },
        },
        later: {
          text: "£2,000 · Monthly",
          quotation: "shall pay £2,000 per month",
          reading: { paid_by: SUPPLIER, paid_to: CLIENT },
        },
      },
    ]);
    const payee = moves(NAMED, { ...NAMED, payment: { paid_by: CLIENT, paid_to: null } });
    expect(payee).toEqual([expect.objectContaining({ kind: "payment", move: "toOtherParty" })]);
    const unclear = moves(NAMED, { ...NAMED, payment: { paid_by: null, paid_to: null } });
    expect(unclear).toEqual([expect.objectContaining({ kind: "payment", move: "toUnclear" })]);
    // The payment's value changed too: it still pairs, whatever the amount.
    const repriced = moves(
      NAMED,
      { ...NAMED, payment: { paid_by: SUPPLIER, paid_to: CLIENT } },
      { ...SPEC, payment: { amount: "£2,500", frequency: "Monthly", quote: "shall pay £2,000 per month" } },
    );
    expect(repriced).toEqual([
      expect.objectContaining({
        kind: "payment",
        earlier: expect.objectContaining({ text: "£2,000 · Monthly" }),
        later: expect.objectContaining({ text: "£2,500 · Monthly" }),
      }),
    ]);
  });

  it("lists a fee or penalty whose payer changes while the fact itself is unchanged", () => {
    const comparison = compareDrafts(
      attributed(earlierDraft, NAMED),
      attributed(laterDraft, {
        ...NAMED,
        fees: [{ paid_by: SUPPLIER, paid_to: null }],
        penalties: [{ paid_by: null, paid_to: null }],
      }),
    );
    expect(fact(comparison, "fee")).toEqual([expect.objectContaining({ status: "unchanged" })]);
    expect(fact(comparison, "penalty")).toEqual([expect.objectContaining({ status: "unchanged" })]);
    expect(comparison.attributionMoves).toEqual([
      {
        kind: "fee",
        move: "toOtherParty",
        earlier: { text: "Late fee of £50", quotation: LATE_FEE, reading: { paid_by: CLIENT, paid_to: null } },
        later: { text: "Late fee of £50", quotation: LATE_FEE, reading: { paid_by: SUPPLIER, paid_to: null } },
      },
      {
        kind: "penalty",
        move: "toUnclear",
        earlier: { text: "Exit charge", quotation: LIABILITY, reading: { paid_by: CLIENT, paid_to: SUPPLIER } },
        later: { text: "Exit charge", quotation: LIABILITY, reading: { paid_by: null, paid_to: null } },
      },
    ]);
  });

  it("lists an exit right moved from a named party to either, and from either to Unclear", () => {
    expect(moves(NAMED, { ...NAMED, heldBy: ["either", null] })).toEqual([
      {
        kind: "exit-right",
        move: "toOtherParty",
        earlier: { text: "End it on 30 days' notice", quotation: EXIT_QUOTE, reading: { held_by: CLIENT } },
        later: { text: "End it on 30 days' notice", quotation: EXIT_QUOTE, reading: { held_by: "either" } },
      },
      {
        kind: "exit-right",
        move: "toUnclear",
        earlier: { text: "Stop the renewal", quotation: RENEWAL_QUOTE, reading: { held_by: "either" } },
        later: { text: "Stop the renewal", quotation: RENEWAL_QUOTE, reading: { held_by: null } },
      },
    ]);
  });

  it("lists moves in kind order, then the earlier draft's order within each kind", () => {
    const listed = moves(NAMED, {
      owedBy: [SUPPLIER, CLIENT],
      payment: { paid_by: SUPPLIER, paid_to: null },
      fees: [{ paid_by: null, paid_to: null }],
      penalties: [{ paid_by: SUPPLIER, paid_to: CLIENT }],
      heldBy: [SUPPLIER, CLIENT],
    });
    expect(listed.map((move) => [move.kind, move.earlier.text])).toEqual([
      ["obligation", "Use no other supplier"],
      ["obligation", "Send invoices monthly"],
      ["payment", "£2,000 · Monthly"],
      ["fee", "Late fee of £50"],
      ["penalty", "Exit charge"],
      ["exit-right", "End it on 30 days' notice"],
      ["exit-right", "Stop the renewal"],
    ]);
    // The later draft's own order doesn't change it.
    const reordered: DraftSpec = { ...SPEC, obligations: [...SPEC.obligations!].reverse() };
    const swapped = moves(NAMED, { ...NAMED, owedBy: [CLIENT, SUPPLIER] }, reordered);
    expect(swapped.map((move) => [move.earlier.text, move.later.reading])).toEqual([
      ["Use no other supplier", { owed_by: SUPPLIER }],
      ["Send invoices monthly", { owed_by: CLIENT }],
    ]);
  });

  it("pairs listed items in order by normalised text, as the facts do", () => {
    const respelled: DraftSpec = {
      ...SPEC,
      fees: [{ text: "  LATE FEE OF £50 ", quote: LATE_FEE }],
    };
    const listed = moves(NAMED, { ...NAMED, fees: [{ paid_by: SUPPLIER, paid_to: null }] }, respelled);
    expect(listed).toEqual([
      expect.objectContaining({
        kind: "fee",
        later: expect.objectContaining({ text: "LATE FEE OF £50" }),
      }),
    ]);
  });

  it("does not list Unclear on the earlier draft and named on the later one", () => {
    const unclear: Attributions = {
      owedBy: [null, null],
      payment: { paid_by: null, paid_to: null },
      fees: [{ paid_by: null, paid_to: null }],
      penalties: [{ paid_by: null, paid_to: null }],
      heldBy: [null, null],
    };
    expect(moves(unclear, NAMED)).toEqual([]);
  });

  it("lists nothing for a kind either analysis records no attributions for", () => {
    const moved: Attributions = {
      owedBy: [SUPPLIER, CLIENT],
      payment: { paid_by: SUPPLIER, paid_to: null },
      fees: [{ paid_by: SUPPLIER, paid_to: null }],
      penalties: [{ paid_by: SUPPLIER, paid_to: null }],
      heldBy: [SUPPLIER, CLIENT],
    };
    expect(moves({}, moved)).toEqual([]);
    expect(moves(NAMED, {})).toEqual([]);
    for (const key of ["owedBy", "payment", "fees", "penalties", "heldBy"] as const) {
      const { [key]: _left, ...rest } = moved;
      expect(moves(NAMED, rest).length, key).toBe(moves(NAMED, moved).length - (key === "owedBy" || key === "heldBy" ? 2 : 1));
      const { [key]: _gone, ...earlier } = NAMED;
      expect(moves(earlier, moved).length, key).toBe(moves(NAMED, moved).length - (key === "owedBy" || key === "heldBy" ? 2 : 1));
    }
  });

  it("lists nothing for an item either side has no entry for, or no verified quotation", () => {
    const noEntry: Attributions = {
      ...NAMED,
      fees: [undefined],
      penalties: [undefined],
      heldBy: [undefined, undefined],
    };
    const moved: Attributions = {
      ...NAMED,
      fees: [{ paid_by: SUPPLIER, paid_to: null }],
      penalties: [{ paid_by: SUPPLIER, paid_to: null }],
      heldBy: [SUPPLIER, CLIENT],
    };
    expect(moves(noEntry, moved)).toEqual([]);
    expect(moves(moved, noEntry)).toEqual([]);
    // An obligation's entry and the payment's exist without a quotation: neither counts without one.
    const unquoted: DraftSpec = {
      ...SPEC,
      payment: { ...SPEC.payment!, quote: undefined },
      obligations: SPEC.obligations!.map((obligation) => ({ ...obligation, quote: undefined })),
    };
    expect(
      moves(NAMED, { ...NAMED, owedBy: [null, null], payment: { paid_by: null, paid_to: null } }, unquoted),
    ).toEqual([]);
  });

  it("lists nothing for an item added or removed rather than paired", () => {
    const fewer: DraftSpec = {
      ...SPEC,
      fees: [{ text: "Admin fee of £10", quote: LATE_FEE }],
      obligations: [{ text: "Use one supplier only", quote: EXCLUSIVITY }],
      payment: undefined,
    };
    expect(
      moves(NAMED, {
        ...NAMED,
        owedBy: [SUPPLIER],
        fees: [{ paid_by: SUPPLIER, paid_to: null }],
        payment: { paid_by: SUPPLIER, paid_to: null },
      }, fewer),
    ).toEqual([]);
  });

  it("compares readings after trimming", () => {
    const spaced = attributed(laterDraft, NAMED);
    const result = spaced.analysis.resultJson as Record<string, unknown>;
    result.parties = [...PARTIES, ` ${CLIENT} `];
    result.obligation_attributions = [
      { obligation: "Use no other supplier", owed_by: ` ${CLIENT} ` },
      { obligation: "Send invoices monthly", owed_by: SUPPLIER },
    ];
    expect(compareDrafts(attributed(earlierDraft, NAMED), spaced).attributionMoves).toEqual([]);
  });

  it("is deterministic and reads nothing but the analyses", () => {
    const later = attributed(laterDraft, { ...NAMED, owedBy: [SUPPLIER, null] });
    const decisions: DraftComparisonDecisions = {
      earlier: [],
      later: [
        {
          id: "d",
          itemKey: "v1:unclear:obligation:0000000000000000",
          sourceRevision: contractSourceRevision(EARLIER_TEXT),
          state: "resolved",
          reason: "Agreed",
          updatedAt: "2026-11-21T10:00:00.000Z",
        },
      ],
    };
    const first = compareDrafts(attributed(earlierDraft, NAMED), later);
    expect(compareDrafts(attributed(earlierDraft, NAMED), later, decisions).attributionMoves).toEqual(
      first.attributionMoves,
    );
    expect(JSON.stringify(compareDrafts(attributed(earlierDraft, NAMED), later))).toBe(
      JSON.stringify(first),
    );
  });

  it("leaves every other part of the comparison as it was", () => {
    const withMoves = compareDrafts(
      attributed(earlierDraft, NAMED),
      attributed(laterDraft, { ...NAMED, owedBy: [null, CLIENT], heldBy: [null, null] }),
    );
    const without = compareDrafts(attributed(earlierDraft, NAMED), attributed(laterDraft, NAMED));
    expect(withMoves.attributionMoves).toHaveLength(4);
    const strip = ({ attributionMoves: _moves, unclear: _unclear, ...rest }: DraftComparison) => rest;
    expect(strip(withMoves)).toEqual(strip(without));
    // The later draft's new Unclear items are still slice 3b's to list, as before.
    expect(withMoves.unclear.new.map((item) => item.kind)).toEqual([
      "obligation",
      "exit-right",
      "exit-right",
    ]);
  });
});
