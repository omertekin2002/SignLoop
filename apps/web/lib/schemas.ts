import { z } from "zod";
import {
  CitationSchema,
  EvidenceProposalSchema,
  MAX_EVIDENCE_QUOTE,
  SourceIdentitySchema,
} from "@/lib/source-citations";
import { calendarNoticeDays } from "@/lib/notice-period";
import { isSubstantiveText } from "@/lib/substantive-text";

export { isSubstantiveText };

const CoverageNoticesSchema = z.array(z.string()).optional();
// Server-owned like `source`: finalizeAnalysisResult overwrites whatever the model sends.
const ComparisonsWithheldSchema = z.boolean().optional().catch(undefined);
// The jurisdiction a comparison assumes. The prompt asks for it only once a region is confirmed.
const ComparisonJurisdictionSchema = z.string().nullable().optional();
// Server-owned: the confirmed jurisdiction this analysis ran with, or null when none was confirmed.
const ComparisonRegionSchema = z.string().nullable().optional().catch(undefined);
// The jurisdiction a governing-law clause names. The model proposes it with evidence; stored
// reports keep it only with a server-verified citation (finalizeAnalysisResult), otherwise null.
// A malformed proposal is dropped rather than failing the analysis.
const ProposedJurisdictionSchema = z
  .object({
    jurisdiction: z.string().trim().min(1).max(200),
    evidence: EvidenceProposalSchema.nullable().optional().catch(null),
    citation: CitationSchema.nullable().optional().catch(null),
  })
  .nullable()
  .optional()
  .catch(null);
/**
 * Server-owned, like `source`: which project context documents the analysis prompt held and how
 * many of each one's characters it read (`buildProjectContextSection` in `lib/analysis.ts` builds it
 * from the same computation as the prompt). Present only for a contract in a project, with
 * `documents: []` when the project had none to read. It never holds context text, and
 * finalizeAnalysisResult replaces whatever the model sends under this name. A malformed record is
 * dropped rather than failing the analysis.
 */
export const ProjectContextDocumentReadSchema = z.object({
  /** The context document's id, or null when the caller gave none (the evaluation harness). */
  id: z.string().nullable(),
  title: z.string(),
  /** The stored type, such as "prior_contract", or "other". */
  documentType: z.string(),
  /** Characters of the document placed in the prompt, omission markers excluded. */
  charactersRead: z.number().int().nonnegative(),
  /** The whole document's characters. */
  charactersTotal: z.number().int().nonnegative(),
  /** The prompt holds an omission marker for this document: it read less than the whole. */
  truncated: z.boolean(),
});
export type ProjectContextDocumentRead = z.infer<typeof ProjectContextDocumentReadSchema>;
export const ProjectContextRecordSchema = z.object({
  documents: z.array(ProjectContextDocumentReadSchema),
  /** Readable documents the prompt held none of: past the document cap or the shared budget. */
  notRead: z.number().int().nonnegative(),
});
export type ProjectContextRecord = z.infer<typeof ProjectContextRecordSchema>;
const ProjectContextFieldSchema = ProjectContextRecordSchema.optional().catch(undefined);

/** How a prompt names one project context document: `project-context-<n>`, numbered from 1. */
export const ProjectContextLabelSchema = z.string().regex(/^project-context-[1-9]\d*$/);
/**
 * The model's quotation of one project context document (`project_evidence`): a verbatim run of
 * the document's text and the label the prompt gave that document.
 */
export const ProjectEvidenceProposalSchema = z.object({
  quote: z.string().min(1).max(MAX_EVIDENCE_QUOTE * 2),
  document: ProjectContextLabelSchema,
});
/**
 * A server-verified project quotation (`project_citation`): the quotation, found inside one piece of
 * text the prompt held for the document, with that document's id (null when the caller gave none,
 * as the evaluation harness does) and title, resolved from the label by the server.
 */
export const ProjectCitationSchema = z.object({
  document_id: z.string().nullable(),
  title: z.string(),
  quote: z.string().min(1).max(MAX_EVIDENCE_QUOTE * 2),
});
const differenceText = (max: number) => z.string().trim().min(1).max(max);
/**
 * The model's claim that the contract and a project document both state something about one topic
 * and differ: one plain sentence for each side, a quotation of the contract and a quotation of the
 * project document. `lib/project-differences.ts` reads these from the model's answer.
 */
export const ProjectDifferenceProposalSchema = z.object({
  topic: differenceText(200),
  contract_says: differenceText(1_000),
  project_says: differenceText(1_000),
  contract_evidence: EvidenceProposalSchema,
  project_evidence: ProjectEvidenceProposalSchema,
});
export type ProjectDifferenceProposal = z.infer<typeof ProjectDifferenceProposalSchema>;
/**
 * A stored difference: both quotations verified by the server (finalizeAnalysisResult). Only items
 * whose two quotations verify are stored; the rest are counted in `project_differences_unverified`.
 */
export const ProjectDifferenceSchema = z.object({
  topic: differenceText(200),
  contract_says: differenceText(1_000),
  project_says: differenceText(1_000),
  contract_citation: CitationSchema,
  project_citation: ProjectCitationSchema,
});
export type ProjectDifference = z.infer<typeof ProjectDifferenceSchema>;
/**
 * `project_differences` holds the model's proposals until finalizeAnalysisResult replaces them with
 * verified items, as `red_flags[].evidence` becomes `citation`. Present only for a contract in a
 * project whose prompt held at least one document; reports stored before it have no key at all. A
 * malformed entry is dropped, never fatal.
 */
const ProjectDifferenceEntrySchema = z.union([
  ProjectDifferenceSchema,
  ProjectDifferenceProposalSchema,
]);
// Server-owned: how many proposed differences were dropped as malformed, unverifiable or repeated.
const ProjectDifferencesUnverifiedSchema = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .catch(undefined);

// The model's quotation of the clause stating a summary fact (`notice_evidence`, `renewal_evidence`,
// `payment_evidence`, `term_evidence`); attachAnalysisSources replaces it with a server-verified
// citation (`notice_citation`, `renewal_citation`, `payment_citation`, `term_citation`), or null.
// Malformed values are dropped, never fatal.
const FactEvidenceSchema = EvidenceProposalSchema.nullable().optional().catch(null);
const FactCitationSchema = CitationSchema.nullable().optional().catch(null);

/** A model's claim naming a party, or the words naming it: dropped when malformed, never fatal. */
const PartyClaimSchema = z.string().trim().min(1).max(500).nullable().optional().catch(undefined);
/**
 * The payment's quotation (`summary.payments.payment_evidence`), with the model's claim of who pays
 * whom: `paid_by` and `paid_to` are each exactly one `parties` entry, or null for passive wording,
 * a joint payment or an unclear clause, and `paid_by_term` / `paid_to_term` the words in the
 * quotation naming that party. paymentParties (`lib/payment-parties.ts`) checks the claim against
 * the verified quotation.
 */
export const PaymentEvidenceSchema = EvidenceProposalSchema.extend({
  paid_by: PartyClaimSchema,
  paid_by_term: PartyClaimSchema,
  paid_to: PartyClaimSchema,
  paid_to_term: PartyClaimSchema,
});
export type PaymentEvidence = z.infer<typeof PaymentEvidenceSchema>;
const PaymentFactEvidenceSchema = PaymentEvidenceSchema.nullable().optional().catch(null);
/**
 * Server-derived: who pays whom on the stated payment (`payment_parties`, at the report's root),
 * each an exact `parties` entry or null. Reports stored before it have no key at all.
 */
const PaymentPartiesSchema = z
  .object({
    paid_by: z.string().min(1).nullable(),
    paid_to: z.string().min(1).nullable(),
  })
  .optional()
  .catch(undefined);

/**
 * The model's quotation of the clause stating one item of a summary list (`ListedFact`), keyed by
 * the item's exact text rather than its position, since list items are filtered, split and
 * de-duplicated.
 */
const listedEvidenceSchema = <K extends string>(item: K) =>
  EvidenceProposalSchema.extend(
    { [item]: z.string().min(1).max(2_000) } as Record<K, z.ZodString>,
  );
/** A server-verified quotation of the clause stating one listed item (`listedCitation`). */
const listedCitationSchema = <K extends string>(item: K) =>
  z.object({ [item]: z.string().min(1) } as Record<K, z.ZodString>).extend({
    citation: CitationSchema,
  });
/**
 * The model's claim of who pays one listed item (an extra fee, a cancellation penalty) to whom, on
 * the same rules as the payment's (`PaymentEvidenceSchema`). listedPartiesFrom
 * (`lib/payment-parties.ts`) checks the claim against the item's verified quotation. A malformed
 * claim is dropped, never fatal, and older proposals without one still parse.
 */
const paidClaimFields = {
  paid_by: PartyClaimSchema,
  paid_by_term: PartyClaimSchema,
  paid_to: PartyClaimSchema,
  paid_to_term: PartyClaimSchema,
};
/**
 * Server-derived: who pays one listed item to whom, one entry per item with a verified quotation,
 * each party an exact `parties` entry or null. Reports stored before it have no list at all.
 */
const listedPartiesSchema = <K extends string>(item: K) =>
  z.object({ [item]: z.string().min(1) } as Record<K, z.ZodString>).extend({
    paid_by: z.string().min(1).nullable(),
    paid_to: z.string().min(1).nullable(),
  });
/**
 * One cancellation penalty's quotation (`summary.cancellation.penalty_evidence`), with the model's
 * claim of who pays that penalty to whom (`paidClaimFields`).
 */
export const PenaltyEvidenceSchema = listedEvidenceSchema("penalty").extend(paidClaimFields);
export type PenaltyEvidence = z.infer<typeof PenaltyEvidenceSchema>;
export const PenaltyCitationSchema = listedCitationSchema("penalty");
/** Server-derived: who pays one cancellation penalty (`summary.cancellation.penalty_parties`). */
export const PenaltyPartiesSchema = listedPartiesSchema("penalty");
/**
 * One extra fee's quotation (`summary.payments.fee_evidence`), with the model's claim of who pays
 * that fee to whom (`paidClaimFields`).
 */
export const FeeEvidenceSchema = listedEvidenceSchema("fee").extend(paidClaimFields);
export type FeeEvidence = z.infer<typeof FeeEvidenceSchema>;
export const FeeCitationSchema = listedCitationSchema("fee");
/** Server-derived: who pays one extra fee (`summary.payments.fee_parties`). */
export const FeePartiesSchema = listedPartiesSchema("fee");
/**
 * One exit right's quotation (`summary.cancellation.exit_right_evidence`), with the model's claim of
 * who holds it: `held_by` is exactly one `parties` entry, `"either"` when the quotation gives the
 * right to either, each or both parties, or null for passive or unclear wording, and `held_by_term`
 * the words in the quotation naming that party. exitRightHolderFrom (`lib/exit-rights.ts`) checks
 * the claim against the verified quotation. A malformed claim is dropped, never fatal.
 */
export const ExitRightEvidenceSchema = listedEvidenceSchema("exit_right").extend({
  held_by: PartyClaimSchema,
  held_by_term: PartyClaimSchema,
});
export type ExitRightEvidence = z.infer<typeof ExitRightEvidenceSchema>;
export const ExitRightCitationSchema = listedCitationSchema("exit_right");
/**
 * Server-derived: who holds one exit right (`summary.cancellation.exit_right_holders`), one entry
 * per right with a verified quotation: an exact `parties` entry, `"either"`, or null for Unclear.
 */
export const ExitRightHolderSchema = z.object({
  exit_right: z.string().min(1),
  held_by: z.string().min(1).nullable(),
});
/**
 * One obligation's quotation (`obligation_evidence`, at the report's root), with the model's claim
 * of who owes it: `owed_by` is exactly one `parties` entry, or null for a joint duty, passive
 * wording or an unclear clause, and `owed_by_term` the words in the quotation naming that party.
 * attributeObligations (`lib/obligation-attribution.ts`) checks the claim against the verified
 * quotation. A malformed claim is dropped, never fatal.
 */
export const ObligationEvidenceSchema = listedEvidenceSchema("obligation").extend({
  owed_by: z.string().trim().min(1).max(500).nullable().optional().catch(undefined),
  owed_by_term: z.string().trim().min(1).max(500).nullable().optional().catch(undefined),
});
export type ObligationEvidence = z.infer<typeof ObligationEvidenceSchema>;
export const ObligationCitationSchema = listedCitationSchema("obligation");
/**
 * Server-derived: who owes one obligation (`obligation_attributions`), an exact `parties` entry,
 * or null for Unclear. Reports stored before attributions have no list at all.
 */
export const ObligationAttributionSchema = z.object({
  obligation: z.string().min(1),
  owed_by: z.string().min(1).nullable(),
});
/** A list whose malformed entries are dropped one by one; a malformed list is dropped whole. */
const entriesOf = <T extends z.ZodType>(entry: T) =>
  z
    .array(z.unknown())
    .transform((items) =>
      items.flatMap((item) => {
        const parsed = entry.safeParse(item);
        return parsed.success ? [parsed.data as z.output<T>] : [];
      }),
    )
    .optional()
    .catch(undefined);
// `penalty_evidence`, `fee_evidence`, `exit_right_evidence` and `obligation_evidence` are the model's
// proposals; attachAnalysisSources replaces them with `penalty_citations`, `fee_citations`,
// `exit_right_citations` and `obligation_citations`, one entry per listed item whose proposal
// verifies.
const PenaltyEvidenceListSchema = entriesOf(PenaltyEvidenceSchema);
const PenaltyCitationListSchema = entriesOf(PenaltyCitationSchema);
const PenaltyPartiesListSchema = entriesOf(PenaltyPartiesSchema);
const FeeEvidenceListSchema = entriesOf(FeeEvidenceSchema);
const FeeCitationListSchema = entriesOf(FeeCitationSchema);
const FeePartiesListSchema = entriesOf(FeePartiesSchema);
const ExitRightEvidenceListSchema = entriesOf(ExitRightEvidenceSchema);
const ExitRightCitationListSchema = entriesOf(ExitRightCitationSchema);
const ExitRightHolderListSchema = entriesOf(ExitRightHolderSchema);
const ObligationEvidenceListSchema = entriesOf(ObligationEvidenceSchema);
const ObligationCitationListSchema = entriesOf(ObligationCitationSchema);
const ObligationAttributionListSchema = entriesOf(ObligationAttributionSchema);
const ProjectDifferenceListSchema = entriesOf(ProjectDifferenceEntrySchema);

export const KeyDateTypeSchema = z.enum([
  "RENEWAL",
  "NOTICE_CUTOFF",
  "PRICE_REVIEW",
  "OTHER",
]);
/**
 * The model's quotation of the clause stating one key date (`key_date_evidence`, at the report's
 * root), keyed by the date's exact `type` and `date` rather than its position (`lib/key-date-citations.ts`).
 */
export const KeyDateEvidenceSchema = EvidenceProposalSchema.extend({
  type: KeyDateTypeSchema,
  date: z.string().min(1).max(2_000),
});
export type KeyDateEvidence = z.infer<typeof KeyDateEvidenceSchema>;
/** A server-verified quotation of the clause stating one key date (`keyDateCitation`). */
export const KeyDateCitationSchema = z.object({
  type: KeyDateTypeSchema,
  date: z.string().min(1),
  citation: CitationSchema,
});
// `key_date_evidence` is the model's proposals; attachAnalysisSources replaces it with
// `key_date_citations`, one entry per listed key date whose proposal verifies.
const KeyDateEvidenceListSchema = entriesOf(KeyDateEvidenceSchema);
const KeyDateCitationListSchema = entriesOf(KeyDateCitationSchema);

const BaseAnalysisResultSchema = z.object({
  source: SourceIdentitySchema.nullable().optional().catch(null),
  coverage_notices: CoverageNoticesSchema,
  comparisons_withheld: ComparisonsWithheldSchema,
  comparison_jurisdiction: ComparisonRegionSchema,
  proposed_jurisdiction: ProposedJurisdictionSchema,
  project_context: ProjectContextFieldSchema,
  project_differences: ProjectDifferenceListSchema,
  project_differences_unverified: ProjectDifferencesUnverifiedSchema,
  risk_badge: z.enum(["LOW", "MEDIUM", "HIGH"]),

  key_points: z.array(z.string()),

  summary: z.object({
    what_it_is: z.string(),
    payments: z.object({
      amount: z.string().nullable(),
      frequency: z.string().nullable(),
      fees: z.array(z.string()),
      fee_evidence: FeeEvidenceListSchema,
      fee_citations: FeeCitationListSchema,
      fee_parties: FeePartiesListSchema,
      payment_evidence: PaymentFactEvidenceSchema,
      payment_citation: FactCitationSchema,
    }),
    term: z.object({
      start: z.string().nullable(),
      end: z.string().nullable(),
      minimum_term: z.string().nullable(),
      term_evidence: FactEvidenceSchema,
      term_citation: FactCitationSchema,
    }),
    renewal: z.object({
      auto_renew: z.boolean().nullable(),
      renewal_period: z.string().nullable(),
      renewal_evidence: FactEvidenceSchema,
      renewal_citation: FactCitationSchema,
    }),
    cancellation: z.object({
      how: z.string().trim().min(1),
      notice_period_days: z.number().int().nonnegative().nullable(),
      notice_period_text: z.string().trim().min(1).nullable().optional(),
      notice_evidence: FactEvidenceSchema,
      notice_citation: FactCitationSchema,
      penalties: z.array(z.string()),
      penalty_evidence: PenaltyEvidenceListSchema,
      penalty_citations: PenaltyCitationListSchema,
      penalty_parties: PenaltyPartiesListSchema,
      // Each way a party may end the agreement or stop it renewing. Reports stored before it have
      // none of these keys.
      exit_rights: z.array(z.string()).optional(),
      exit_right_evidence: ExitRightEvidenceListSchema,
      exit_right_citations: ExitRightCitationListSchema,
      exit_right_holders: ExitRightHolderListSchema,
    }),
  }),

  red_flags: z.array(
    z.object({
      type: z.string(),
      // null when the model didn't supply a value — we don't fabricate a score/level.
      severity: z.number().min(1).max(10).nullable(),
      explanation: z.string(),
      where: z.string().nullable(),
      evidence: EvidenceProposalSchema.nullable().optional().catch(null),
      citation: CitationSchema.nullable().optional().catch(null),
      confidence: z.number().min(0).max(100).nullable(),
    }),
  ),

  normal_in_region: z.array(
    z.object({
      topic: z.string(),
      jurisdiction: ComparisonJurisdictionSchema,
      typical_range: z.string(),
      yours: z.string().nullable(),
      label: z.enum(["typical", "unusual"]),
    }),
  ),

  next_actions: z.object({
    questions_to_ask: z.array(z.string()),
    email_templates: z.array(
      z.object({
        subject: z.string(),
        body: z.string(),
      }),
    ),
  }),

  key_dates: z.array(
    z.object({
      type: KeyDateTypeSchema,
      date: z.string(),
      derived_from: z.string().nullable(),
    }),
  ),
  key_date_evidence: KeyDateEvidenceListSchema,
  key_date_citations: KeyDateCitationListSchema,

  obligations: z.array(z.string()),
  obligation_evidence: ObligationEvidenceListSchema,
  obligation_citations: ObligationCitationListSchema,
  obligation_attributions: ObligationAttributionListSchema,
  payment_parties: PaymentPartiesSchema,

  parties: z.array(z.string()),

  disclaimer: z.string(),
});

export type AnalysisResult = z.infer<typeof BaseAnalysisResultSchema>;
export type ProposedJurisdiction = NonNullable<
  AnalysisResult["proposed_jurisdiction"]
>;

/**
 * Defaults make partial provider output safe to render, but defaults alone are not an analysis.
 * Require at least one concrete observation before the payload can be accepted or persisted.
 * Risk level and the legal-advice disclaimer intentionally do not count as observations. Neither
 * do regional comparisons: they describe outside norms rather than this contract, and stored
 * reports withhold them unless a jurisdiction was confirmed.
 */
export function hasSubstantiveAnalysisContent(result: AnalysisResult): boolean {
  const { summary } = result;

  return Boolean(
    result.key_points.some(isSubstantiveText) ||
    isSubstantiveText(summary.what_it_is) ||
    isSubstantiveText(summary.payments.amount) ||
    isSubstantiveText(summary.payments.frequency) ||
    summary.payments.fees.some(isSubstantiveText) ||
    isSubstantiveText(summary.term.start) ||
    isSubstantiveText(summary.term.end) ||
    isSubstantiveText(summary.term.minimum_term) ||
    summary.renewal.auto_renew ||
    isSubstantiveText(summary.renewal.renewal_period) ||
    isSubstantiveText(summary.cancellation.how) ||
    (summary.cancellation.notice_period_days ?? 0) > 0 ||
    isSubstantiveText(summary.cancellation.notice_period_text) ||
    summary.cancellation.penalties.some(isSubstantiveText) ||
    (summary.cancellation.exit_rights ?? []).some(isSubstantiveText) ||
    result.red_flags.some(
      (flag) =>
        isSubstantiveText(flag.type) || isSubstantiveText(flag.explanation),
    ) ||
    result.next_actions.questions_to_ask.some(isSubstantiveText) ||
    result.next_actions.email_templates.some(
      (template) =>
        isSubstantiveText(template.subject) || isSubstantiveText(template.body),
    ) ||
    result.key_dates.some(
      (date) =>
        isSubstantiveText(date.date) || isSubstantiveText(date.derived_from),
    ) ||
    result.obligations.some(isSubstantiveText) ||
    result.parties.some(isSubstantiveText),
  );
}

function addSubstantiveContentIssue(
  result: AnalysisResult,
  context: z.RefinementCtx,
): void {
  const notice = result.summary.cancellation;
  if (notice.notice_period_days !== null && notice.notice_period_text &&
      calendarNoticeDays(notice.notice_period_text) !== notice.notice_period_days) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["summary", "cancellation", "notice_period_days"],
      message: "Calendar days must agree with the original notice wording",
    });
  }
  if (hasSubstantiveAnalysisContent(result)) return;

  context.addIssue({
    code: z.ZodIssueCode.custom,
    message: "Analysis contains no substantive contract observations",
  });
}

export const AnalysisResultSchema = BaseAnalysisResultSchema.superRefine(
  addSubstantiveContentIssue,
);

export const PartialAnalysisResultSchema = z
  .object({
    source: SourceIdentitySchema.nullable().optional().catch(null),
    coverage_notices: CoverageNoticesSchema,
    comparisons_withheld: ComparisonsWithheldSchema,
    comparison_jurisdiction: ComparisonRegionSchema,
    proposed_jurisdiction: ProposedJurisdictionSchema,
    project_context: ProjectContextFieldSchema,
  project_differences: ProjectDifferenceListSchema,
  project_differences_unverified: ProjectDifferencesUnverifiedSchema,
    risk_badge: z.enum(["LOW", "MEDIUM", "HIGH"]),
    key_points: z.array(z.string()).optional().default([]),
    summary: z.object({
      what_it_is: z.string().optional().default("Contract analysis"),
      payments: z
        .object({
          amount: z.string().nullable().optional().default(null),
          frequency: z.string().nullable().optional().default(null),
          fees: z.array(z.string()).optional().default([]),
          fee_evidence: FeeEvidenceListSchema,
          fee_citations: FeeCitationListSchema,
          fee_parties: FeePartiesListSchema,
          payment_evidence: PaymentFactEvidenceSchema,
          payment_citation: FactCitationSchema,
        })
        .optional()
        .default({ amount: null, frequency: null, fees: [] }),
      term: z
        .object({
          start: z.string().nullable().optional().default(null),
          end: z.string().nullable().optional().default(null),
          minimum_term: z.string().nullable().optional().default(null),
          term_evidence: FactEvidenceSchema,
          term_citation: FactCitationSchema,
        })
        .optional()
        .default({ start: null, end: null, minimum_term: null }),
      renewal: z.object({
        auto_renew: z.boolean().nullable(),
        renewal_period: z.string().nullable().optional().default(null),
        renewal_evidence: FactEvidenceSchema,
        renewal_citation: FactCitationSchema,
      }),
      cancellation: z.object({
        how: z.string().trim().min(1),
        notice_period_days: z.number().int().nonnegative().nullable(),
        notice_period_text: z.string().trim().min(1).nullable().optional(),
        notice_evidence: FactEvidenceSchema,
        notice_citation: FactCitationSchema,
        penalties: z.array(z.string()).optional().default([]),
        penalty_evidence: PenaltyEvidenceListSchema,
        penalty_citations: PenaltyCitationListSchema,
        penalty_parties: PenaltyPartiesListSchema,
        exit_rights: z.array(z.string()).optional(),
        exit_right_evidence: ExitRightEvidenceListSchema,
        exit_right_citations: ExitRightCitationListSchema,
        exit_right_holders: ExitRightHolderListSchema,
      }),
    }),
    red_flags: z
      .array(
        z.object({
          type: z.string(),
          severity: z
            .number()
            .min(1)
            .max(10)
            .nullable()
            .optional()
            .default(null),
          explanation: z.string(),
          where: z.string().nullable().optional().default(null),
          evidence: EvidenceProposalSchema.nullable().optional().catch(null),
          citation: CitationSchema.nullable().optional().catch(null),
          confidence: z
            .number()
            .min(0)
            .max(100)
            .nullable()
            .optional()
            .default(null),
        }),
      )
      .optional()
      .default([]),
    normal_in_region: z
      .array(
        z.object({
          topic: z.string(),
          jurisdiction: ComparisonJurisdictionSchema,
          typical_range: z.string(),
          yours: z.string().nullable().optional().default(null),
          label: z.enum(["typical", "unusual"]),
        }),
      )
      .optional()
      .default([]),
    next_actions: z
      .object({
        questions_to_ask: z.array(z.string()).optional().default([]),
        email_templates: z
          .array(
            z.object({
              subject: z.string(),
              body: z.string(),
            }),
          )
          .optional()
          .default([]),
      })
      .optional()
      .default({ questions_to_ask: [], email_templates: [] }),
    key_dates: z
      .array(
        z.object({
          type: KeyDateTypeSchema,
          date: z.string(),
          derived_from: z.string().nullable().optional().default(null),
        }),
      )
      .optional()
      .default([]),
    key_date_evidence: KeyDateEvidenceListSchema,
    key_date_citations: KeyDateCitationListSchema,
    obligations: z.array(z.string()).optional().default([]),
    obligation_evidence: ObligationEvidenceListSchema,
    obligation_citations: ObligationCitationListSchema,
    obligation_attributions: ObligationAttributionListSchema,
    payment_parties: PaymentPartiesSchema,
    parties: z.array(z.string()).optional().default([]),
    disclaimer: z
      .string()
      .optional()
      .default("This is an AI analysis, not legal advice."),
  })
  .superRefine(addSubstantiveContentIssue);
