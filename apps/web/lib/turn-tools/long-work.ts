import { isPlanOpen, type ChatPlan } from "@/lib/chat-plan";
import { canonicalDigest } from "@/lib/chat-runs/store";
import { LONG_WORK } from "@/lib/chat-turns/limits";
import type { TurnWork } from "@/lib/chat-turns/types";

// "Ask before long work" (Settings). A reply may look a few things up by itself. Before it does more,
// its owner starts its plan. The server counts and refuses the calls, so a model that says nothing
// about long work, or has no plan, cannot begin it.

export const PLAN_FIRST_ERROR =
  "The user wants to approve long work before it starts. Call update_plan with the steps you intend to take, and nothing else. The user is then asked, and you can go on once they start it.";

export const planDigest = (plan: Pick<ChatPlan, "items">): string =>
  canonicalDigest(plan.items.map(({ text }) => text));

type LongWork = TurnWork["longWork"];

/** Counts one protected call. Null lets it run. */
export function countLongWork(state: LongWork): string | null {
  if (state.started) return null;
  if (state.calls < LONG_WORK.freeCalls) {
    state.calls += 1;
    return null;
  }
  state.refused = true;
  return PLAN_FIRST_ERROR;
}

/** Whether the plan saved by this reply should be put to its owner now. One they did not start is
 * asked about again only when the model has saved it again. */
export function shouldAskToStart(
  state: LongWork,
  plan: ChatPlan | null,
  saved: boolean,
): plan is ChatPlan {
  return Boolean(
    plan &&
      !state.started &&
      isPlanOpen(plan) &&
      (state.refused || plan.items.length >= LONG_WORK.planItems) &&
      (saved || planDigest(plan) !== state.declined),
  );
}
