import { TURN_ACCOUNT_CONCURRENCY } from "@/lib/inference-policy";

// Ceilings of a unified turn: runaway protection, never a choice the owner makes. limits.test.ts
// checks every value against the table in docs/agent-loop-capacity.md; change them together.

export const TURN_LIMITS = {
  /** Wall time less the time the turn waited (chat_runs.frozen_at). */
  activeMs: 60 * 60_000,
  steps: 240,
  /** Provider steps started, counting ones whose result was lost. */
  modelCalls: 300,
  inputTokens: 6_000_000,
  outputTokens: 400_000,
  searches: 40,
  pageReads: 120,
  httpFetches: 80,
  images: 10,
  /** Steps in a row that add no evidence, file or plan change before the model is told. */
  flatSteps: 12,
  /** Further flat steps before the turn must answer. */
  flatStepsAfterNote: 4,
  /** The same call of one of SignLoop's own tools; the next one is refused. */
  identicalCalls: 3,
  segments: 40,
  /** Hosts lost and steps abandoned before the turn ends with what it has. */
  faults: 3,
  /** How long "Keep working" stays on a reply that stopped at a limit. */
  continuationMs: 7 * 24 * 60 * 60_000,
} as const;

/** Of the active time, the share after which the model is asked to finish. */
export const WRAP_UP_AT = 0.8;

/** The replay a resumed segment may send, in place of the short excerpts of earlier turns. */
export const TURN_REPLAY = { messages: 240, characters: 400_000 } as const;

export const TURN_ADMISSION = {
  /** Turns not yet finished, waiting ones included. */
  accountTurns: 3,
  serviceTurns: 32,
  /** Turns being worked on, shared with replies, analyses and tasks. */
  accountSlots: TURN_ACCOUNT_CONCURRENCY,
  backgroundSlots: 2,
} as const;

/** The request host: pause at the next step after `softMs`, abort whatever runs at `hardMs`. Vercel
 * ends the function at 300 seconds. */
export const INLINE_HOST = {
  softMs: 150_000,
  hardMs: 270_000,
  /** Longer than any request, so a slot never needs renewing. */
  slotSeconds: 330,
} as const;

/** Lease renewals, and how often a host checks that it still holds its turn. */
export const TURN_LEASE = {
  seconds: 120,
  renewMs: 30_000,
  watchMs: 2_000,
  /** Recovery is due this long after a lease runs out. */
  graceSeconds: 15,
} as const;

export const EVENT_FLUSH_MS = 400;
export const HEARTBEAT_MS = 15_000;

/** A viewer's stream (GET /api/chat/runs/[id]/events). It ends before the route's 300 seconds. */
export const TURN_FOLLOW = {
  pollMs: 1_000,
  /** While the turn waits for its owner nothing can happen on its own. */
  waitingPollMs: 5_000,
  streamMs: 270_000,
  batch: 500,
} as const;
