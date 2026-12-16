import type { ChatDecisionAttempt } from "@repo/chat-engine/chat-decision";
import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import type { TaskTimePhase } from "./budget";

// One policy for every automatic retry and wait of a background task (Phase F, WP3 2.1). It is
// pure: callers pass the random draw (retry-draw.ts's nodeDraw in production) and the phase check.
// Each delay reproduces the expression it replaced with the same draw calls, one- or two-argument
// as before, so seeded and mocked draws give the same delays. Writes (contract changes, calendar
// sends) and computation jobs are never retried automatically, so they have no class here.
//
// Classes, and who uses them:
// - decision: a failed model decision or independent review (progress.ts retryDecision);
// - read: a page read or fetch, serial (decide.ts), grouped (read-groups.ts) or a researcher's
//   (specialists/delegate.ts);
// - inline: a calendar read retried once inside its step (calendar/delivery.ts);
// - capacity: a busy background slot or a spent daily operation cap (operations.ts
//   deferForCapacity);
// - step: a failed Workflow step (schedule-policy.ts, re-exported below).

export {
  STEP_FAILURE_DELAYS_MS,
  stepFailureDelay,
  TASK_SLEEP_CAP_MS,
} from "./schedule-policy";

/** A uniform random integer: in [0, max) with one argument, in [min, max) with two. */
export type Draw = {
  (max: number): number;
  (min: number, max: number): number;
};

export const RETRY = {
  /** Retries per checkpoint after the first attempt; each wait is 1 s · 2^retries + jitter. */
  decision: { retries: 2, jitterMs: 1000, maxMs: 90_000 },
  /** Sends per page; each wait is 1 s · 2^(sends so far + 1) + jitter, or the reader's hint. */
  read: { sends: 3, jitterMs: 1000, maxHintMs: 89_000 },
  /** One retry inside the step after a pause drawn from [min, max). */
  inline: { retries: 1, minMs: 800, maxMs: 1_601 },
  /** A wait drawn from [min, max), or a quarter of the time already waited, up to maxMs. */
  capacity: { minMs: 8_000, maxMs: 15_001, maxWaitMs: 90_000 },
} as const;

/** The exponential part shared by decisions and reads: 1 s · 2^n. */
const backoff = (n: number) => 1000 * 2 ** n;

const isHint = (ms: number | undefined): ms is number =>
  typeof ms === "number" && Number.isFinite(ms) && ms >= 0;

/**
 * The wait before retry number `retries` (1 or 2) of a model decision or review:
 * min(90 s, max(hint, 1 s · 2^retries) + draw(1000)), one draw. Without a hint this is the
 * delay tasks always had. A hinted delay is used only when `usable` accepts it (the retry still
 * starts in the phase it needs); otherwise the same draw gives the hint-free delay.
 */
export function decisionRetryDelay(
  retries: number,
  draw: Draw,
  hintMs?: number,
  usable: (delayMs: number) => boolean = () => true,
): number {
  const floor = backoff(retries);
  const jitter = draw(RETRY.decision.jitterMs);
  const base = Math.min(RETRY.decision.maxMs, floor + jitter);
  if (!isHint(hintMs)) return base;
  const hinted = Math.min(RETRY.decision.maxMs, Math.max(hintMs, floor) + jitter);
  return hinted === base || usable(hinted) ? hinted : base;
}

/**
 * Whether a retry that starts in `phase` (the run's phase once the wait is over) may use a
 * provider's hint: a decision needs work time, and a review may also run in the delivery phase.
 */
export function retryPhaseFits(phase: TaskTimePhase, review: boolean) {
  return review ? phase !== "expired" : phase === "work";
}

/**
 * The provider's delay hint for the next retry: the largest `retryAfterMs` among failed attempts
 * of the candidate that retry will call (model.ts retryCandidate), matched by provider and model.
 * A hint from any other candidate says nothing about the retry and is ignored.
 */
export function decisionHint(
  attempts: readonly ChatDecisionAttempt[],
  candidate: Pick<ChatProviderCandidate, "provider" | "model"> | undefined,
): number | undefined {
  if (!candidate) return undefined;
  let hint: number | undefined;
  for (const attempt of attempts)
    if (
      attempt.outcome === "failed" &&
      attempt.provider === candidate.provider &&
      attempt.model === candidate.model &&
      isHint(attempt.retryAfterMs)
    )
      hint = Math.max(hint ?? 0, attempt.retryAfterMs);
  return hint;
}

/**
 * The wait before re-sending a page read or fetch that has been sent `sent` times:
 * ceil(max(hint, 1 s · 2^(sent + 1)) + draw(1000)), at most `capMs` (researchers pass 89,999 so a
 * wait always fits a wave). `hintMs` is the reader's own hint (retryHint), 0 without a header.
 */
export function readRetryDelay(
  sent: number,
  hintMs: number,
  draw: Draw,
  { capMs = Number.POSITIVE_INFINITY }: { capMs?: number } = {},
): number {
  return Math.min(
    capMs,
    Math.ceil(Math.max(hintMs, backoff(sent + 1)) + draw(RETRY.read.jitterMs)),
  );
}

/** The pause before a step's single inline retry of a transient read. */
export function inlinePause(draw: Draw): number {
  return draw(RETRY.inline.minMs, RETRY.inline.maxMs);
}

/**
 * The wait after finding no capacity (a busy slot or a spent daily cap), when the current wait
 * for a slot has already lasted `waitedMs` (0 when it starts; operations.ts deferForCapacity
 * measures it): the 8-15 s draw tasks always had, or a quarter of the time waited when that is
 * longer, at most 90 s. Within 32 seconds it is always the draw.
 */
export function capacityWait(draw: Draw, waitedMs: number): number {
  const drawn = draw(RETRY.capacity.minMs, RETRY.capacity.maxMs);
  const waited = Number.isFinite(waitedMs) && waitedMs > 0 ? waitedMs : 0;
  return Math.max(
    drawn,
    Math.min(RETRY.capacity.maxWaitMs, Math.floor(waited / 4)),
  );
}

/** A later worker step owns every retry. Never pass through header text or
 * ignore a delay longer than the maximum automatic wait. */
export function retryHint(
  status: number,
  header?: string | null,
  now = Date.now(),
): number | undefined {
  if (![408, 425, 429, 500, 502, 503, 504].includes(status)) return undefined;
  if (!header) return 0;
  const delay = /^\d+$/.test(header.trim())
    ? Number(header) * 1000
    : Date.parse(header) - now;
  return !Number.isFinite(delay)
    ? 0
    : delay > RETRY.read.maxHintMs
      ? undefined
      : Math.max(0, delay);
}
