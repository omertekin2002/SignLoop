import { z } from "zod";
import { clarifyBeforeSigning } from "@/lib/analysis-clarify";
import {
  analysisSourceRevision,
  clarifyChecklistKeys,
  matchClarifyDecisions,
  type ClarifyDecisionRef,
} from "@/lib/clarify-keys";
import type { AnalysisResult } from "@/lib/schemas";
import {
  CLARIFY_DECISION_KEY_MAX_CHARACTERS,
  CLARIFY_DECISION_LABEL_MAX_CHARACTERS,
  CLARIFY_DECISION_REASON_MAX_CHARACTERS,
  CLARIFY_DECISION_STATES,
  type ClarifyDecisionState,
} from "@/lib/clarify-decision-constants";

/**
 * The owner's decisions on "Before you sign" items: their states, labels and limits live without
 * zod in `lib/clarify-decision-constants.ts`, so client pages can use them; the request schemas stay
 * here.
 */
export {
  CLARIFY_DECISION_KEY_MAX_CHARACTERS,
  CLARIFY_DECISION_LABEL_MAX_CHARACTERS,
  CLARIFY_DECISION_REASON_MAX_CHARACTERS,
  CLARIFY_DECISION_STATE_LABELS,
  CLARIFY_DECISION_STATES,
  isClarifyDecisionState,
  type ClarifyDecisionState,
} from "@/lib/clarify-decision-constants";

/** The shape of a `lib/clarify-keys.ts` key, as migration 025 checks it. */
const ITEM_KEY_PATTERN = /^v[0-9]+:[a-z]+:[a-z0-9:-]+$/;

const codePoints = (value: string) => [...value].length;
const noNul = (value: string) => !value.includes("\u0000");

const ItemKeySchema = z
  .string()
  .max(CLARIFY_DECISION_KEY_MAX_CHARACTERS)
  .regex(ITEM_KEY_PATTERN);

const ReasonSchema = z
  .string()
  .refine(noNul, "A reason cannot contain NUL characters")
  .refine(
    (value) => codePoints(value) <= CLARIFY_DECISION_REASON_MAX_CHARACTERS,
    `A reason is at most ${CLARIFY_DECISION_REASON_MAX_CHARACTERS} characters`,
  );

const LabelSchema = z
  .string()
  .refine(noNul, "A label cannot contain NUL characters")
  .refine((value) => value.trim().length > 0, "A label cannot be empty")
  .refine(
    (value) => codePoints(value) <= CLARIFY_DECISION_LABEL_MAX_CHARACTERS,
    `A label is at most ${CLARIFY_DECISION_LABEL_MAX_CHARACTERS} characters`,
  );

const RevisionSchema = z.iso.datetime({ offset: true });

// The source revision is not accepted: the server reads it from the stored analysis.
// expectedUpdatedAt is the updatedAt the client last read: null when the item had no decision yet.
// requireLatestAnalysis is set by cross-draft carry so a save cannot land on a superseded analysis.
const ClarifyDecisionSaveSchema = z.strictObject({
  analysisId: z.uuid(),
  itemKey: ItemKeySchema,
  state: z.enum(CLARIFY_DECISION_STATES),
  reason: ReasonSchema,
  itemLabel: LabelSchema,
  expectedUpdatedAt: RevisionSchema.nullable(),
  requireLatestAnalysis: z.boolean().optional(),
});

export type ClarifyDecisionSave = z.infer<typeof ClarifyDecisionSaveSchema>;

/** Validate a `PUT /api/contracts/:id/decisions` body; null when it is malformed or too long. */
export function parseClarifyDecisionSave(body: unknown): ClarifyDecisionSave | null {
  const parsed = ClarifyDecisionSaveSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

const ClarifyDecisionDeleteSchema = z.strictObject({
  expectedUpdatedAt: RevisionSchema,
});

/** Validate a `DELETE /api/contracts/:id/decisions/:decisionId` body; null when it is malformed. */
export function parseClarifyDecisionDelete(
  body: unknown,
): z.infer<typeof ClarifyDecisionDeleteSchema> | null {
  const parsed = ClarifyDecisionDeleteSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/**
 * Whether `itemKey` names exactly one item of the stored analysis's "Before you sign" checklist,
 * rebuilt as the page builds it. Coverage gaps have no key, so they never take a decision; an
 * ambiguous key names more than one item, so no decision may attach to it.
 */
export function clarifyItemKeyStatus(
  contractId: string,
  resultJson: unknown,
  itemKey: string,
): "ok" | "unknown" | "ambiguous" {
  const result = resultJson as Partial<AnalysisResult> | null;
  const checklist = clarifyBeforeSigning({ contractId, resultJson: result });
  const keys = clarifyChecklistKeys(checklist, { contractId, resultJson: result });
  const items = [
    ...keys.unverified,
    ...keys.unclear,
    ...keys.unstated,
    ...keys.findings,
    ...keys.questions,
  ].filter((item) => item.key === itemKey);
  if (!items.length) return "unknown";
  return items.some((item) => item.ambiguous) ? "ambiguous" : "ok";
}

/**
 * Whether the contract page would show at least one of `decisions` in `state` on an item of the
 * stored analysis's "Before you sign" checklist: the checklist and its keys rebuilt as the page
 * builds them, and the decisions attached by `matchClarifyDecisions`, the page's own matcher. A
 * decision on an earlier revision, or whose key no longer names exactly one item (a re-analysis
 * dropped or reworded it, or the key is ambiguous), is listed under "Decisions from earlier
 * analyses" there, so it doesn't count. Pass every decision the contract has, or at least every one
 * on the analysis's revision, so matching sees what the page sees.
 */
export function hasAttachedClarifyDecision(
  contractId: string,
  resultJson: unknown,
  decisions: readonly (ClarifyDecisionRef & { state: ClarifyDecisionState })[],
  state: ClarifyDecisionState,
): boolean {
  const result = resultJson as Partial<AnalysisResult> | null;
  const checklist = clarifyBeforeSigning({ contractId, resultJson: result });
  const keys = clarifyChecklistKeys(checklist, { contractId, resultJson: result });
  const { matched } = matchClarifyDecisions(
    decisions,
    keys,
    analysisSourceRevision(contractId, resultJson),
  );
  return [...matched.values()].some((decision) => decision.state === state);
}
