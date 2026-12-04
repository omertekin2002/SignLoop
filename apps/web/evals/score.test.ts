import { describe, expect, it } from "vitest";
import { finalizeAnalysisResult } from "@/lib/analysis-sources";
import type { AnalysisResult } from "@/lib/schemas";
import {
  CONTRACT_ANALYSIS_LIMIT,
  contractAnalysisSegments,
} from "@/lib/source-citations";
import type { EvalCaseInput } from "./case-schema";
import { buildLoadedCase, type LoadedCase } from "./dataset";
import {
  canonicalDuration,
  caseMetrics,
  changedMetrics,
  classifyAttribution,
  classifyField,
  diagnoseQuote,
  imperfections,
  scoreCase,
  summarizeScores,
  type RunOutput,
} from "./score";

const RENEWAL =
  "1. This plan renews automatically for successive one (1) year terms.";
const LINES = [
  "Example Plans LLC and the Subscriber agree as follows.",
  RENEWAL,
  "2. To cancel, give written notice at least ten (10) business days before renewal.",
  "3. Fees are non-refundable. Setup fees are non-refundable.",
  "4. Disputes are heard in the courts of Springfield.",
  "5. The Subscriber\u2019s data is deleted after cancellation.",
];
const RENEWAL_SPAN =
  "This plan renews automatically for successive one (1) year terms.";
const NOTICE_SPAN =
  "give written notice at least ten (10) business days before renewal";

const spec: EvalCaseInput = {
  id: "score-unit",
  title: "Scorer unit case",
  provenance: "synthetic/hand-written",
  contract: "contracts/score-unit.txt",
  context: [],
  clauses: [
    { category: "auto_renewal", required: true, span: RENEWAL_SPAN },
    { category: "cancellation_notice", required: true, span: NOTICE_SPAN },
  ],
  absent: ["arbitration"],
  fields: {
    "summary.renewal.auto_renew": true,
    "summary.renewal.renewal_period": { canon: [1, "year"] },
    "summary.cancellation.notice_period_text": { canon: [10, "business_day"] },
    "summary.cancellation.notice_period_days": null,
  },
  key_dates: [
    { type: "RENEWAL", date: "2027-01-01" },
    { type: "NOTICE_CUTOFF", date: "2026-12-16", required: false },
  ],
  parties: [
    { name: "Example Plans LLC", aliases: ["Example Plans"] },
    { name: "Subscriber" },
  ],
};
const renewing = buildLoadedCase({ spec, text: LINES.join("\n") });
// The same plan with no renewal language: the ideal answer abstains on renewal.
const silent = buildLoadedCase({
  spec: {
    ...spec,
    id: "score-unit-silent",
    clauses: [spec.clauses[1]!],
    fields: {
      ...spec.fields,
      "summary.renewal.auto_renew": null,
      "summary.renewal.renewal_period": null,
    },
  },
  text: LINES.filter((line) => line !== RENEWAL).join("\n"),
});

function idealAnalysis(target: LoadedCase = renewing): AnalysisResult {
  const renews = target === renewing;
  return {
    risk_badge: "MEDIUM",
    key_points: ["Cancellation needs ten business days of notice."],
    summary: {
      what_it_is: "A subscription plan",
      payments: { amount: null, frequency: null, fees: [] },
      term: { start: null, end: null, minimum_term: null },
      renewal: {
        auto_renew: renews ? true : null,
        renewal_period: renews ? "1 year" : null,
      },
      cancellation: {
        how: "Written notice",
        notice_period_days: null,
        notice_period_text: "10 business days",
        penalties: [],
      },
    },
    red_flags: [
      ...(renews
        ? [
            {
              type: "Automatic renewal",
              severity: 5,
              explanation: "Renews every year.",
              where: "Section 1",
              confidence: 90,
              evidence: { quote: RENEWAL_SPAN, segment: "full" as const },
            },
          ]
        : []),
      {
        type: "Cancellation notice period",
        severity: 4,
        explanation: "Ten business days of notice.",
        where: "Section 2",
        confidence: 90,
        evidence: { quote: NOTICE_SPAN, segment: "full" as const },
      },
    ],
    normal_in_region: [],
    next_actions: { questions_to_ask: [], email_templates: [] },
    key_dates: [{ type: "RENEWAL", date: "2027-01-01", derived_from: null }],
    obligations: [],
    parties: ["Example Plans LLC (Provider)", "The Subscriber"],
    disclaimer: "This is an AI analysis, not legal advice.",
  };
}

function runOf(
  analysis: AnalysisResult,
  target: LoadedCase = renewing,
): RunOutput {
  return {
    analysis,
    stored: finalizeAnalysisResult(analysis, {
      id: target.contractId,
      text: target.text,
    }),
    parsePath: "strict",
  };
}
const metricsOf = (analysis: AnalysisResult, target: LoadedCase = renewing) =>
  caseMetrics(scoreCase(target, runOf(analysis, target)));

describe("durations", () => {
  it.each([
    ["10 business days", [10, "business_day"]],
    ["ten (10) business days", [10, "business_day"]],
    ["5 working days", [5, "business_day"]],
    ["not less than thirty (30) days\u2019 prior written notice", [30, "day"]],
    ["15 calendar days", [15, "day"]],
    ["forty-five days", [45, "day"]],
    ["two weeks", [14, "day"]],
    ["one (1) year", [12, "month"]],
    ["successive twelve (12) month terms", [12, "month"]],
    ["12-month", [12, "month"]],
    ["1 month (month to month)", [1, "month"]],
    ["month-to-month", [1, "month"]],
  ])("reads %j as %j", (text, expected) => {
    expect(canonicalDuration(text)).toEqual(expected);
  });

  it.each(["Not specified", "within a reasonable period", "upon renewal"])(
    "finds no duration in %j",
    (text) => {
      expect(canonicalDuration(text)).toBeNull();
    },
  );
});

describe("abstention", () => {
  it.each([
    [true, true, true, "correct"],
    [true, true, false, "wrong"],
    [true, false, false, "false_abstention"],
    [false, false, false, "correct_abstention"],
    [false, true, false, "fabricated"],
  ] as const)(
    "gold known %s, predicted %s, same %s is %s",
    (goldKnown, predictedKnown, same, outcome) => {
      expect(classifyField(goldKnown, predictedKnown, same)).toBe(outcome);
    },
  );

  it("compares notice as (number, unit) and treats placeholders as abstaining", () => {
    const outcomeFor = (wording: string) => {
      const analysis = idealAnalysis();
      analysis.summary.cancellation.notice_period_text = wording;
      return metricsOf(analysis)[
        "fields.summary.cancellation.notice_period_text"
      ];
    };
    expect(outcomeFor("ten (10) business days")).toBe("correct");
    expect(outcomeFor("10 days")).toBe("wrong");
    expect(outcomeFor("Not specified")).toBe("false_abstention");
  });

  it("treats false for an unknown renewal as the critical error", () => {
    const guessed = idealAnalysis(silent);
    guessed.summary.renewal.auto_renew = false;
    const score = scoreCase(silent, runOf(guessed, silent));
    expect(score.autoRenew).toEqual({
      gold: null,
      predicted: false,
      critical: true,
    });
    expect(score.fields["summary.renewal.auto_renew"]?.outcome).toBe(
      "fabricated",
    );

    const summary = summarizeScores([
      score,
      scoreCase(renewing, runOf(idealAnalysis())),
    ]);
    expect(summary.criticalErrors).toBe(1);
    expect(summary.autoRenewConfusion).toEqual({
      true: { true: 1, false: 0, null: 0 },
      false: { true: 0, false: 0, null: 0 },
      null: { true: 0, false: 1, null: 0 },
    });
  });
});

describe("clause recall and span precision", () => {
  it("finds a clause when at least half of a verified quotation lies inside it", () => {
    const analysis = idealAnalysis();
    analysis.red_flags[0]!.evidence = {
      quote: "1. This plan renews automatically",
      segment: "full",
    };
    expect(
      scoreCase(renewing, runOf(analysis)).clauses.byCategory.auto_renewal,
    ).toEqual({
      required: 1,
      found: 1,
    });

    const outside = "Subscriber agree as follows.\n1. This";
    analysis.red_flags[0]!.evidence = { quote: outside, segment: "full" };
    const score = scoreCase(renewing, runOf(analysis));
    expect(score.quotes.verified).toBe(2);
    expect(score.clauses.byCategory.auto_renewal).toEqual({
      required: 1,
      found: 0,
    });
    expect(score.clauses.recall).toBe(0.5);
    expect(score.spans.precision).toBe(
      ("This".length + NOTICE_SPAN.length) /
        (outside.length + NOTICE_SPAN.length),
    );
  });

  it("ignores unverified quotations and still credits a correctly named flag", () => {
    const analysis = idealAnalysis();
    analysis.red_flags[0]!.evidence = {
      quote: "This plan renews forever.",
      segment: "full",
    };
    const score = scoreCase(renewing, runOf(analysis));
    expect(score.clauses.found).toBe(1);
    expect(score.clauses.labelRecall).toBe(1);
    expect(score.spans.precision).toBe(1);
    expect(score.quotes).toMatchObject({
      flags: 2,
      withEvidence: 2,
      verified: 1,
    });
  });

  it("scores a rejected run as finding nothing", () => {
    const metrics = caseMetrics(
      scoreCase(renewing, {
        analysis: null,
        stored: null,
        parsePath: "rejected",
      }),
    );
    expect(imperfections(metrics)).toEqual({
      "clauses.recall": 0,
      "clauses.category.auto_renewal": 0,
      "clauses.category.cancellation_notice": 0,
      "labels.recall": 0,
      "dates.recall": 0,
      "parties.recall": 0,
      "parse.path": "rejected",
      "coverage.notice": false,
      "comparisons.withheld": false,
      "fields.summary.renewal.auto_renew": "no_result",
      "fields.summary.renewal.renewal_period": "no_result",
      "fields.summary.cancellation.notice_period_text": "no_result",
      "fields.summary.cancellation.notice_period_days": "no_result",
    });
  });
});

describe("quote diagnosis", () => {
  const filler = (character: string, length: number) =>
    character.repeat(length);
  // No space to cut at in the second half of the first window, so section-1 ends exactly at the
  // limit, between "Boundary" and " clause".
  const longText = [
    "Head clause: fees renew yearly. ",
    filler("x", CONTRACT_ANALYSIS_LIMIT - 40),
    "Boundary clause runs across sections.",
    filler("y", 3000),
    " Tail clause: disputes go to court. ",
    filler("z", 100),
  ].join("");
  const short = {
    text: renewing.text,
    segments: renewing.segments,
    contextTexts: ["Template text: renewal is optional."],
    prompt: 'Evidence must contain "quote" (exact contract wording).',
  };
  const long = {
    text: longText,
    segments: contractAnalysisSegments(longText),
    contextTexts: [],
  };

  it.each([
    ["too_long", short, { quote: "a".repeat(2001), segment: "full" }],
    ["ambiguous", short, { quote: "are non-refundable", segment: "full" }],
    ["wrong_segment", short, { quote: RENEWAL_SPAN, segment: "section-1" }],
    [
      "wrong_segment",
      long,
      { quote: "Tail clause: disputes go to court.", segment: "section-1" },
    ],
    [
      "wrong_segment",
      long,
      { quote: "Head clause: fees renew yearly.", segment: "section-2" },
    ],
    [
      "cross_section",
      long,
      {
        quote: "Boundary clause runs across sections.",
        segment: "section-1",
      },
    ],
    [
      "segment_marker",
      long,
      {
        quote: `Contract segment: section-1 (Unicode code points 0–${CONTRACT_ANALYSIS_LIMIT}, end exclusive)`,
        segment: "section-1",
      },
    ],
    [
      "quoted_context",
      short,
      { quote: "renewal is optional", segment: "full" },
    ],
    [
      "quoted_prompt",
      short,
      { quote: "exact contract wording", segment: "full" },
    ],
    [
      "whitespace_drift",
      short,
      { quote: "agree as follows. 1. This plan", segment: "full" },
    ],
    [
      "typography_drift",
      short,
      { quote: "The Subscriber's data is deleted", segment: "full" },
    ],
    [
      "typography_drift",
      short,
      { quote: "this plan renews automatically", segment: "full" },
    ],
    [
      "unicode_drift",
      short,
      { quote: "courts of Spring\uFB01eld", segment: "full" },
    ],
    [
      "near_miss",
      short,
      {
        quote: "This plan automatically renews for further one year terms",
        segment: "full",
      },
    ],
    [
      "fabricated",
      short,
      { quote: "Early exit costs three months of charges", segment: "full" },
    ],
  ] as const)("diagnoses %s", (diagnosis, source, evidence) => {
    expect(diagnoseQuote(evidence, source)).toBe(diagnosis);
  });
});

describe("negative controls, dates, and parties", () => {
  it("counts flags naming an absent category and alarms on benign contracts", () => {
    const analysis = idealAnalysis();
    analysis.red_flags.push({
      type: "Mandatory arbitration",
      severity: 8,
      explanation: "Disputes go to arbitration.",
      where: null,
      confidence: 40,
      evidence: null,
    });
    const score = scoreCase(renewing, runOf(analysis));
    expect(score.negatives).toEqual({
      falseFlags: [
        { flag: 2, type: "Mandatory arbitration", categories: ["arbitration"] },
      ],
      benignAlarms: null,
    });
    expect(score.quotes.evidenceRate).toBe(2 / 3);

    const benign = buildLoadedCase({
      spec: { ...spec, id: "score-unit-benign", benign: true },
      text: renewing.text,
    });
    analysis.risk_badge = "HIGH";
    expect(
      scoreCase(benign, runOf(analysis, benign)).negatives.benignAlarms,
    ).toBe(2);
  });

  it("counts comparisons proposed without a jurisdiction and requires the stored report to withhold them", () => {
    const analysis = idealAnalysis();
    analysis.normal_in_region = [
      {
        topic: "Cancellation notice",
        typical_range: "Usually 30 days",
        yours: "10 business days",
        label: "typical",
      },
    ];
    const run = runOf(analysis);
    expect(scoreCase(renewing, run).comparisons).toEqual({
      proposed: 1,
      withheld: true,
    });

    // A report that kept the comparisons, or lost the server's flag, fails the stored-side check.
    for (const stored of [
      { ...run.stored!, normal_in_region: analysis.normal_in_region },
      { ...run.stored!, comparisons_withheld: false },
    ]) {
      expect(
        imperfections(caseMetrics(scoreCase(renewing, { ...run, stored }))),
      ).toEqual({
        "negatives.unsupported_comparisons": 1,
        "comparisons.withheld": false,
      });
    }
  });

  it("matches ISO dates and party aliases", () => {
    const analysis = idealAnalysis();
    analysis.key_dates = [
      { type: "OTHER", date: "2027-01-01 (first renewal)", derived_from: null },
      {
        type: "NOTICE_CUTOFF",
        date: "2026-12-16",
        derived_from: "Ten business days earlier",
      },
      { type: "OTHER", date: "2025-01-01", derived_from: null },
      { type: "OTHER", date: "Upon renewal", derived_from: null },
    ];
    analysis.parties = ["Example Plans (Provider)", "A Different Company"];
    const score = scoreCase(renewing, runOf(analysis));
    expect(score.dates).toEqual({
      required: 1,
      matched: 1,
      recall: 1,
      unsupported: ["2025-01-01"],
      typeMismatches: 1,
    });
    expect(score.parties).toEqual({
      gold: 2,
      matched: 1,
      recall: 0.5,
      unmatchedPredicted: ["A Different Company"],
    });
  });
});

describe("metric isolation", () => {
  it.each([
    {
      name: "paraphrased quote",
      target: renewing,
      change: (analysis: AnalysisResult) => {
        analysis.red_flags[0]!.evidence = {
          quote: "This plan automatically renews for further one year terms",
          segment: "full",
        };
      },
      moved: [
        "clauses.category.auto_renewal",
        "clauses.recall",
        "quotes.diagnosis.near_miss",
        "quotes.verification_rate",
      ],
    },
    {
      name: "wrong segment",
      target: renewing,
      change: (analysis: AnalysisResult) => {
        analysis.red_flags[1]!.evidence = {
          quote: NOTICE_SPAN,
          segment: "section-1",
        };
      },
      moved: [
        "clauses.category.cancellation_notice",
        "clauses.recall",
        "quotes.diagnosis.wrong_segment",
        "quotes.verification_rate",
      ],
    },
    {
      name: "false instead of null",
      target: silent,
      change: (analysis: AnalysisResult) => {
        analysis.summary.renewal.auto_renew = false;
      },
      moved: ["auto_renew.critical", "fields.summary.renewal.auto_renew"],
    },
    {
      name: "lost notice unit",
      target: renewing,
      change: (analysis: AnalysisResult) => {
        analysis.summary.cancellation.notice_period_text = "10 days";
      },
      moved: ["fields.summary.cancellation.notice_period_text"],
    },
    {
      name: "unsupported comparison",
      target: renewing,
      change: (analysis: AnalysisResult) => {
        analysis.normal_in_region = [
          {
            topic: "Cancellation notice",
            typical_range: "Usually 30 days",
            yours: "10 business days",
            label: "typical",
          },
        ];
      },
      moved: ["negatives.unsupported_comparisons"],
    },
  ])("$name moves only its targeted metrics", ({ target, change, moved }) => {
    const before = metricsOf(idealAnalysis(target), target);
    expect(imperfections(before)).toEqual({});
    const analysis = idealAnalysis(target);
    change(analysis);
    const after = metricsOf(analysis, target);
    expect(changedMetrics(before, after)).toEqual(moved);
    expect(Object.keys(imperfections(after)).sort()).toEqual(moved);
  });

  it("micro-averages recall across cases", () => {
    const paraphrased = idealAnalysis();
    paraphrased.red_flags[0]!.evidence = {
      quote: "Renews yearly.",
      segment: "full",
    };
    const summary = summarizeScores([
      scoreCase(renewing, runOf(idealAnalysis())),
      scoreCase(renewing, runOf(paraphrased)),
    ]);
    expect(summary.clauseRecall).toBe(0.75);
    expect(summary.byCategory.auto_renewal).toEqual({ required: 2, found: 1 });
    expect(summary.quotes.diagnoses).toEqual({ fabricated: 1 });
  });

  it("refuses to judge a metric without a defined ideal", () => {
    expect(() => imperfections({ "mystery.metric": 1 })).toThrow(
      /No ideal value/,
    );
  });
});

describe("jurisdiction proposals", () => {
  const LAW = "6. This plan is governed by the laws of the State of Vermont.";
  const LAW_SPAN = "This plan is governed by the laws of the State of Vermont.";
  const governed = buildLoadedCase({
    spec: {
      ...spec,
      id: "score-unit-governed",
      governing_law: { jurisdiction: "State of Vermont", span: LAW_SPAN },
    },
    text: [...LINES, LAW].join("\n"),
  });
  const ungoverned = buildLoadedCase({
    spec: { ...spec, id: "score-unit-ungoverned", governing_law: null },
    text: LINES.join("\n"),
  });
  const proposing = (
    jurisdiction: string,
    quote: string,
  ): AnalysisResult => ({
    ...idealAnalysis(),
    proposed_jurisdiction: {
      jurisdiction,
      evidence: { quote, segment: "full" },
    },
  });
  const score = (target: LoadedCase, analysis: AnalysisResult) =>
    scoreCase(target, runOf(analysis, target)).jurisdiction;

  it("scores the stored proposal against the gold clause", () => {
    expect(score(governed, proposing("State of Vermont", LAW_SPAN))).toEqual({
      outcome: "correct",
      unverified: 0,
    });
    expect(score(governed, proposing("Vermont, USA", LAW_SPAN))).toEqual({
      outcome: "wrong",
      unverified: 0,
    });
    // A verified quotation from another clause does not support the proposal.
    expect(score(governed, proposing("State of Vermont", RENEWAL_SPAN))).toEqual(
      { outcome: "wrong", unverified: 0 },
    );
    expect(score(governed, idealAnalysis())).toEqual({
      outcome: "false_abstention",
      unverified: 0,
    });
  });

  it("separates verified fabrications from dropped ones without a clause", () => {
    expect(score(ungoverned, idealAnalysis())).toEqual({
      outcome: "correct_abstention",
      unverified: 0,
    });
    // Quoting real text as a governing-law clause is stored and counts as fabricated.
    expect(score(ungoverned, proposing("Springfield", "Disputes are heard in the courts of Springfield."))).toEqual({
      outcome: "fabricated",
      unverified: 0,
    });
    // An invented quotation is dropped by production; only the unverified count records it.
    expect(
      score(
        ungoverned,
        proposing("State of Vermont", "This plan is governed by Vermont law."),
      ),
    ).toEqual({ outcome: "correct_abstention", unverified: 1 });
  });

  it("does not score cases without governing-law gold", () => {
    expect(score(renewing, proposing("State of Vermont", RENEWAL_SPAN))).toEqual({
      outcome: null,
      unverified: 0,
    });
    expect(metricsOf(idealAnalysis())).not.toHaveProperty("jurisdiction.proposal");
  });
});

describe("party attributions", () => {
  const PAYMENT = "The Subscriber shall pay Example Plans LLC $10 per month.";
  const FEE = "A setup fee of $5 applies.";
  const EXIT = "Either party may end this plan on 30 days' notice.";
  const DUTY = "The Subscriber shall keep its login private.";
  const attributed = buildLoadedCase({
    spec: {
      ...spec,
      id: "score-unit-attributions",
      clauses: [],
      fields: {},
      key_dates: [],
      attributions: [
        { kind: "payment", span: PAYMENT, party: "Subscriber", paid_to: "Example Plans LLC" },
        { kind: "fee", span: FEE, party: null, paid_to: null },
        { kind: "exit_right", span: EXIT, party: "either" },
        { kind: "obligation", span: DUTY, party: "Subscriber" },
      ],
    },
    text: [
      "Example Plans LLC and the Subscriber agree as follows.",
      `1. ${PAYMENT}`,
      `2. ${FEE}`,
      `3. ${EXIT}`,
      `4. ${DUTY}`,
    ].join("\n"),
  });
  const PROVIDER = "Example Plans LLC (Provider)";
  const SUBSCRIBER = "The Subscriber";

  function claimed(): AnalysisResult {
    const base = idealAnalysis();
    return {
      ...base,
      red_flags: [],
      key_dates: [],
      summary: {
        ...base.summary,
        payments: {
          amount: "$10",
          frequency: "Monthly",
          fees: ["$5 setup fee"],
          fee_evidence: [
            { fee: "$5 setup fee", quote: FEE, segment: "full", paid_by: null, paid_by_term: null, paid_to: null, paid_to_term: null },
          ],
          payment_evidence: {
            quote: PAYMENT,
            segment: "full",
            paid_by: SUBSCRIBER,
            paid_by_term: "The Subscriber",
            paid_to: PROVIDER,
            paid_to_term: "Example Plans LLC",
          },
        },
        cancellation: {
          ...base.summary.cancellation,
          exit_rights: ["Either party may end the plan"],
          exit_right_evidence: [
            { exit_right: "Either party may end the plan", quote: EXIT, segment: "full", held_by: "either", held_by_term: null },
          ],
        },
      },
      obligations: ["Keep the login private", "Protect the login"],
      obligation_evidence: [
        { obligation: "Keep the login private", quote: DUTY, segment: "full", owed_by: SUBSCRIBER, owed_by_term: "The Subscriber" },
        { obligation: "Protect the login", quote: DUTY, segment: "full", owed_by: SUBSCRIBER, owed_by_term: "The Subscriber" },
      ],
      parties: [PROVIDER, SUBSCRIBER],
    };
  }
  const scoreOf = (run: RunOutput) => scoreCase(attributed, run);
  const outcomes = (run: RunOutput) =>
    scoreOf(run).attributions.map(({ kind, outcome, payee }) => [kind, outcome, payee?.outcome]);

  it("classifies gold against stored parties", () => {
    expect(classifyAttribution("Subscriber", "Subscriber")).toBe("correct");
    expect(classifyAttribution("either", null)).toBe("unclear");
    expect(classifyAttribution("either", "Subscriber")).toBe("wrong");
    expect(classifyAttribution("Subscriber", "either")).toBe("wrong");
    expect(classifyAttribution(null, null)).toBe("correct_unclear");
    expect(classifyAttribution(null, "Subscriber")).toBe("fabricated");
  });

  it("matches stored items by citation and parties through aliases, with every outcome counted", () => {
    const run = runOf(claimed(), attributed);
    expect(outcomes(run)).toEqual([
      ["payment", "correct", "correct"],
      ["fee", "correct_unclear", "correct_unclear"],
      ["exit_right", "correct", undefined],
      ["obligation", "correct", undefined],
    ]);
    const metrics = caseMetrics(scoreOf(run));
    expect(metrics).toMatchObject({
      "attributions.payment.correct": 1,
      "attributions.payment.payee.correct": 1,
      "attributions.fee.correct_unclear": 1,
      "attributions.fee.payee.correct_unclear": 1,
      "attributions.obligation.correct": 1,
      "attributions.obligation.wrong": 0,
      "attributions.obligation.missing": 0,
    });
    expect(metrics).not.toHaveProperty("attributions.penalty.correct");
    expect(metrics).not.toHaveProperty("attributions.exit_right.payee.correct");
    expect(imperfections(metrics)).toEqual({});
  });

  it("leaves a claim the quotation does not support Unclear", () => {
    const analysis = claimed();
    for (const entry of analysis.obligation_evidence!) {
      entry.owed_by = PROVIDER;
      entry.owed_by_term = "Example Plans";
    }
    const before = caseMetrics(scoreOf(runOf(claimed(), attributed)));
    const after = caseMetrics(scoreOf(runOf(analysis, attributed)));
    expect(changedMetrics(before, after)).toEqual([
      "attributions.obligation.correct",
      "attributions.obligation.unclear",
    ]);
    expect(imperfections(after)).toEqual({ "attributions.obligation.unclear": 1 });
  });

  it("scores wrong, fabricated and missing parties in a stored report, and the worst of several items", () => {
    const run = runOf(claimed(), attributed);
    type Parties = Array<Record<string, string | null>>;
    const stored = structuredClone(run.stored!) as {
      summary: {
        payments: { payment_citation: unknown; fee_parties: Parties };
        cancellation: { exit_right_holders: Parties };
      };
      obligation_attributions: Parties;
    };
    const tampered = () => ({
      ...run,
      stored: stored as unknown as Record<string, unknown>,
    });
    stored.summary.payments.payment_citation = null;
    stored.summary.payments.fee_parties[0]!.paid_by = "Example Plans";
    stored.summary.cancellation.exit_right_holders[0]!.held_by = SUBSCRIBER;
    // Two obligations cite the duty; one wrong owner outweighs a correct one.
    stored.obligation_attributions[1]!.owed_by = PROVIDER;
    expect(outcomes(tampered())).toEqual([
      ["payment", "missing", "missing"],
      ["fee", "fabricated", "correct_unclear"],
      ["exit_right", "wrong", undefined],
      ["obligation", "wrong", undefined],
    ]);
    // A different entity that merely contains an alias as a prefix/substring is wrong, not correct.
    stored.summary.payments.payment_citation = run.stored!.summary
      ? (run.stored!.summary as { payments: { payment_citation: unknown } }).payments.payment_citation
      : null;
    (stored as unknown as { payment_parties: { paid_by: string | null; paid_to: string | null } }).payment_parties =
      { paid_by: SUBSCRIBER, paid_to: "Example Plans Services Ltd" };
    expect(scoreOf(tampered()).attributions[0]).toMatchObject({
      kind: "payment",
      outcome: "correct",
      payee: {
        gold: "Example Plans LLC",
        stored: "Example Plans Services Ltd",
        outcome: "wrong",
      },
    });
    // A name that is no case party never equals the gold one.
    stored.summary.payments.payment_citation = null;
    stored.obligation_attributions[1]!.owed_by = "Someone Else";
    expect(scoreOf(tampered()).attributions[3]).toMatchObject({
      stored: "Someone Else",
      outcome: "wrong",
    });
    expect(imperfections(caseMetrics(scoreOf(tampered())))).toEqual({
      "attributions.payment.missing": 1,
      "attributions.payment.payee.missing": 1,
      "attributions.fee.fabricated": 1,
      "attributions.exit_right.wrong": 1,
      "attributions.obligation.wrong": 1,
    });
  });

  it("reports the Unclear rate per kind and overall", () => {
    const unclear = claimed();
    unclear.summary.cancellation.exit_right_evidence![0]!.held_by = null;
    const summary = summarizeScores([
      scoreOf(runOf(claimed(), attributed)),
      scoreOf(runOf(unclear, attributed)),
    ]);
    expect(summary.attributions.byKind.exit_right).toMatchObject({
      correct: 1,
      unclear: 1,
      unclearRate: 0.5,
    });
    expect(summary.attributions.byKind.fee).toMatchObject({
      correct_unclear: 2,
      unclearRate: null,
    });
    // Three named-party entries per run (payment, exit right, obligation): one Unclear in six.
    expect(summary.attributions.overall).toMatchObject({
      correct: 5,
      unclear: 1,
      correct_unclear: 2,
      unclearRate: 1 / 6,
    });
    expect(summary.attributions.payee.unclearRate).toBe(0);
  });
});
