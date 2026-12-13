// Zod-free, so the contract page, the sample and the dashboard can name decision states without
// bundling the request schemas in `lib/clarify-decisions.ts`, which re-exports everything here.

/**
 * The owner's decisions on "Before you sign" items. A decision is the owner's own record: it is
 * never sent to a model and never changes an analysis or its checklist. Limits are in Unicode code
 * points, matching migration 025's char_length checks.
 */
export const CLARIFY_DECISION_STATES = ["resolved", "accepted", "open"] as const;
export type ClarifyDecisionState = (typeof CLARIFY_DECISION_STATES)[number];

/** How each state is named on the page and in the decision brief. */
export const CLARIFY_DECISION_STATE_LABELS: Record<ClarifyDecisionState, string> = {
  resolved: "Resolved",
  accepted: "Accepted",
  open: "Still open",
};

export const CLARIFY_DECISION_REASON_MAX_CHARACTERS = 2_000;
export const CLARIFY_DECISION_LABEL_MAX_CHARACTERS = 500;
export const CLARIFY_DECISION_KEY_MAX_CHARACTERS = 200;

/** Whether a value is one of the decision states. */
export function isClarifyDecisionState(value: unknown): value is ClarifyDecisionState {
  return CLARIFY_DECISION_STATES.some((state) => state === value);
}
