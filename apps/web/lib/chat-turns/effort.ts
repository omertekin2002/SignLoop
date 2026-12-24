import {
  servedEffortLevel,
  type ChatProviderCandidate,
} from "@repo/chat-engine/routing";
import { chatProviderCandidates } from "@/lib/chat-engine-config";
import { EFFORT_LEVELS, type EffortLevel } from "@/lib/chat-turn-events";
import { resolvePrimaryModel } from "@/lib/llm-client";
import type { TurnSetup } from "./types";

// How hard a turn thinks (plan section 7). What it asks for is part of its saved work and of the chat;
// what a provider then gives it is shown on the reply (effortTrail) and never fed back.

/** chat_runs.work_json.effort */
export type TurnEffort = {
  /** What the next step asks for. */
  level: EffortLevel;
  start: EffortLevel;
  /** Levels the model has changed to, each at most once in a turn. */
  changed: EffortLevel[];
  /** A higher level it would have used, for its owner to decide on once the reply has ended. */
  offer?: { to: EffortLevel; reason: string };
};

export const newEffort = (level: EffortLevel): TurnEffort => ({
  level,
  start: level,
  changed: [],
});

const rank = (level: EffortLevel) => EFFORT_LEVELS.indexOf(level);

export type EffortDecision =
  | { type: "change" | "offer"; next: TurnEffort }
  | { type: "fixed" | "same" | "used" };

/** What becomes of the model's wish for another level. */
export function decideEffort(
  effort: TurnEffort,
  wish: { level: EffortLevel; reason: string },
  owner: {
    /** They chose this message's level themselves. */
    fixed: boolean;
    /** "Think longer automatically" is on. */
    auto: boolean;
  },
): EffortDecision {
  const { level, reason } = wish;
  if (owner.fixed) return { type: "fixed" };
  if (level === effort.level) return { type: "same" };
  // Up to where the turn began the model may move by itself. Offers therefore always lead above that:
  // accepting one costs nothing, so each must lead higher than the last, and they run out.
  if (!owner.auto && rank(level) > rank(effort.start))
    return { type: "offer", next: { ...effort, offer: { to: level, reason } } };
  if (effort.changed.includes(level)) return { type: "used" };
  return {
    type: "change",
    next: { ...effort, level, changed: [...effort.changed, level] },
  };
}

/**
 * The level the reader will probably get, to show before the step has ended: some providers have no
 * setting of their own for a level. `last` is who served the step before.
 */
export function expectedLevel(
  setup: Pick<TurnSetup, "primaryModel" | "imageInput">,
  level: EffortLevel,
  last?: { provider: string; model: string },
): EffortLevel {
  const candidates: ChatProviderCandidate[] = chatProviderCandidates(
    resolvePrimaryModel(setup.primaryModel),
    setup.imageInput,
  );
  const next =
    candidates.find(
      ({ provider, model }) => provider === last?.provider && model === last.model,
    ) ?? candidates[0];
  return (next && servedEffortLevel(next, level)) ?? level;
}
