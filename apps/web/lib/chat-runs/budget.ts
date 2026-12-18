/**
 * Pure resource-budget, time-phase, and stall-detection utilities for persistent chat runs.
 * Database reservations, leases, and clock freezes are coordinated by the caller.
 *
 * All usage dimensions are non-negative safe integers (whole seconds for `sandboxSeconds`).
 */

/**
 * Per-run hard limits for the persistent-chat pilot (8-vendor comparison with
 * steering, verification, and targeted repairs; read-only research and private drafts).
 */
export const TASK_LIMITS = Object.freeze({
  /** Research, synthesis, drafting, repair, and read-only reviewer calls (~2.5x short-chat task cap). */
  modelCalls: 60,
  /** ~25k average input tokens across up to 60 compacted model calls. */
  inputTokens: 1_500_000,
  /** ~4k average output tokens across up to 60 calls (~15x single-step output cap). */
  outputTokens: 240_000,
  /** Pilot ceiling: up to 1 web search per vendor across the 8-product fixture. */
  searches: 8,
  /** Pilot ceiling: ~3 page reads per vendor across 8 products including pricing, trial, and repair reads. */
  pageReads: 24,
  /** Separate structured HTTP fetch ceiling (~2 fetches per vendor). */
  httpFetches: 16,
  /** Draft file revisions metered separately from published downloads (~10 revisions per file). */
  draftRevisions: 20,
  /** 16 MiB total per run for captured sources, draft revisions, and 2 published files. */
  storedBytes: 16 * 1024 * 1024,
  /** 10 minutes cumulative sandbox execution; bounded well below 45-minute Hobby session caps. */
  sandboxSeconds: 600,
  /** Total action, check, and retry attempts (128 operation caps + ~52 margin for checks/retries). */
  attempts: 180,
  /** Pilot permits read-only research and private drafts only; paid actions are refused by default. */
  paidActions: 0,
} as const);

export type TaskDimension = keyof typeof TASK_LIMITS;
export type TaskUsage = Record<TaskDimension, number>;
export type TaskBudgetMinutes = 30 | 60;
export type TaskTimePhase = "work" | "delivery" | "expired";
export type StallDecision = "continue" | "change_strategy" | "blocked";

export type ProgressEntry = {
  goalVersion: number;
  fingerprint: string;
  progress: boolean;
};

const USAGE_KEYS = Object.keys(TASK_LIMITS) as readonly TaskDimension[];
const DELIVERY_RESERVE_RATIO = 0.1;

export const EMPTY_USAGE: TaskUsage = Object.freeze({
  modelCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  searches: 0,
  pageReads: 0,
  httpFetches: 0,
  draftRevisions: 0,
  storedBytes: 0,
  sandboxSeconds: 0,
  attempts: 0,
  paidActions: 0,
});

function assertRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RangeError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function normalizeNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer.`);
  }
  return value === 0 ? 0 : value;
}

function readUsage(usage: Readonly<TaskUsage>, label = "usage"): TaskUsage {
  const record = assertRecord(usage, label);
  const validated = {} as TaskUsage;
  for (const key of USAGE_KEYS) {
    validated[key] = normalizeNonNegativeInt(record[key], `${label}.${key}`);
  }
  return validated;
}

function readOptionalDelta(
  partial: Partial<TaskUsage>,
  key: TaskDimension,
  label: string,
): number | undefined {
  const value = (partial as Record<string, unknown>)[key];
  if (value === undefined) return undefined;
  return normalizeNonNegativeInt(value, `${label}.${key}`);
}

/**
 * Reserve resources before dispatch. Returns the updated usage snapshot if every
 * requested non-zero dimension fits within `limits` (the run's `TASK_LIMITS` unless
 * a smaller share is given), or `null` when a limit would be exceeded. Rejects
 * negative or non-integer values, including in `limits`.
 */
export function reserveUsage(
  usage: TaskUsage,
  amount: Partial<TaskUsage>,
  limits: Readonly<TaskUsage> = TASK_LIMITS,
): TaskUsage | null {
  const current = readUsage(usage);
  assertRecord(amount, "amount");
  const ceiling =
    limits === TASK_LIMITS ? TASK_LIMITS : readUsage(limits, "limits");

  const deltas = {} as Record<TaskDimension, number>;
  for (const key of USAGE_KEYS) {
    deltas[key] = readOptionalDelta(amount, key, "amount") ?? 0;
  }

  const next = { ...current };
  for (const key of USAGE_KEYS) {
    const delta = deltas[key];
    if (delta === 0) continue;
    const limit = ceiling[key];
    if (current[key] > limit || delta > limit - current[key]) {
      return null;
    }
    next[key] = current[key] + delta;
  }
  return next;
}

/** Two partial amounts added per dimension. A dimension absent from both stays absent. */
export function addUsage(
  a: Partial<TaskUsage>,
  b: Partial<TaskUsage>,
): Partial<TaskUsage> {
  assertRecord(a, "a");
  assertRecord(b, "b");
  const sum: Partial<TaskUsage> = {};
  for (const key of USAGE_KEYS) {
    const left = readOptionalDelta(a, key, "a");
    const right = readOptionalDelta(b, key, "b");
    if (left === undefined && right === undefined) continue;
    const total = (left ?? 0) + (right ?? 0);
    if (!Number.isSafeInteger(total)) {
      throw new RangeError(`${key} exceeds safe integer range.`);
    }
    sum[key] = total;
  }
  return sum;
}

/**
 * Reconcile a prior reservation against observed actual usage.
 *
 * - Omitted/`undefined` keys in `actual` mean uncertain usage and are never refunded.
 * - Confirmed lower actuals (including explicit `0`) refund the unused reservation.
 * - Confirmed higher actuals (including unreserved dimensions) record the full overrun.
 * - Rejects negative or invalid values, or a reservation exceeding current `usage`.
 */
export function settleUsage(
  usage: TaskUsage,
  reservation: Partial<TaskUsage>,
  actual: Partial<TaskUsage>,
): TaskUsage {
  const current = readUsage(usage);
  assertRecord(reservation, "reservation");
  assertRecord(actual, "actual");

  const settled = { ...current };
  for (const key of USAGE_KEYS) {
    const reserved = readOptionalDelta(reservation, key, "reservation") ?? 0;
    const observed = readOptionalDelta(actual, key, "actual");

    if (reserved > current[key]) {
      throw new RangeError(
        `reservation.${key} (${reserved}) exceeds current usage.${key} (${current[key]}).`,
      );
    }

    if (observed === undefined) {
      // Uncertain outcome: keep the reservation charged.
      continue;
    }

    const base = current[key] - reserved;
    const updated = base + observed;
    if (!Number.isSafeInteger(updated)) {
      throw new RangeError(`settled usage.${key} exceeds safe integer range.`);
    }
    settled[key] = updated === 0 ? 0 : updated;
  }
  return settled;
}

/** The final 10% of a 30- or 60-minute budget, kept for verification and delivery. */
export function deliveryReserveMs(budgetMinutes: TaskBudgetMinutes): number {
  if (budgetMinutes !== 30 && budgetMinutes !== 60) {
    throw new RangeError("budgetMinutes must be 30 or 60.");
  }
  return budgetMinutes * 60_000 * DELIVERY_RESERVE_RATIO;
}

/**
 * Map remaining active task time to its execution phase, reserving the final 10%
 * of a 30- or 60-minute budget for verification and delivery.
 */
export function taskTimePhase(
  remainingMs: number,
  budgetMinutes: TaskBudgetMinutes,
): TaskTimePhase {
  const reserveMs = deliveryReserveMs(budgetMinutes);
  if (typeof remainingMs !== "number" || !Number.isFinite(remainingMs)) {
    throw new RangeError("remainingMs must be a finite number.");
  }
  if (remainingMs <= 0) return "expired";
  return remainingMs <= reserveMs ? "delivery" : "work";
}

function validateFingerprint(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RangeError(`${label} must be a non-empty string.`);
  }
  return value;
}

/**
 * Maximum consecutive distinct non-progressing steps on one goal version before
 * `detectStall` asks for a strategy change (and blocks on the next non-progressing step).
 * Prevents unbounded cycling across many distinct no-progress calls (e.g. reopening 24
 * captured sources one by one without writing deliverables).
 */
export const MAX_NO_PROGRESS_STREAK = 12;

/**
 * Detect repeated failures, short cycles, and long non-progressing streaks since the
 * last real progress on the current goal version.
 *
 * - First failure for a fingerprint (with no prior strategy change triggered): `"continue"`.
 * - Second equivalent failure (or start of a repeat cycle, or reaching `MAX_NO_PROGRESS_STREAK`
 *   consecutive non-progressing steps) since progress: `"change_strategy"`.
 * - Any further non-progressing failure after a strategy change was already triggered
 *   (repeated failure, failed fallback strategy, completed cycle, or streak exceeded): `"blocked"`.
 */
export function detectStall(
  history: readonly ProgressEntry[],
  goalVersion: number,
  fingerprint: string,
): StallDecision {
  if (!Array.isArray(history)) {
    throw new RangeError("history must be an array.");
  }
  const currentGoal = normalizeNonNegativeInt(goalVersion, "goalVersion");
  const currentFingerprint = validateFingerprint(fingerprint, "fingerprint");

  for (let i = 0; i < history.length; i++) {
    const entry = assertRecord(history[i], `history[${i}]`);
    normalizeNonNegativeInt(entry.goalVersion, `history[${i}].goalVersion`);
    validateFingerprint(entry.fingerprint, `history[${i}].fingerprint`);
    if (typeof entry.progress !== "boolean") {
      throw new RangeError(`history[${i}].progress must be a boolean.`);
    }
  }

  // Collect contiguous non-progressing fingerprints for the current goal since last progress.
  const seenInTail = new Set<string>();
  let tailCount = 0;
  let strategyChangeTriggered = false;

  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i]!;
    if (entry.progress || entry.goalVersion !== currentGoal) {
      break;
    }
    tailCount++;
    if (seenInTail.has(entry.fingerprint)) {
      strategyChangeTriggered = true;
    } else {
      seenInTail.add(entry.fingerprint);
    }
  }

  if (strategyChangeTriggered || tailCount > MAX_NO_PROGRESS_STREAK) {
    return "blocked";
  }
  return seenInTail.has(currentFingerprint) ||
    tailCount >= MAX_NO_PROGRESS_STREAK
    ? "change_strategy"
    : "continue";
}
