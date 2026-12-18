// The Workflow scheduler's delays (workflows/chat-task.ts). The Workflow bundle loads this module,
// so it must import nothing: no database, model or Node code may reach the bundle through it.

/**
 * The longest single sleep between two steps of a task's Workflow run, and so how often an owner
 * wait (paused, or waiting for an answer) rechecks the run. Every step takes one unit of the daily
 * Workflow allowance (workflow-allowance.ts), so a 24-hour wait costs 24 units. An owner command
 * wakes the run at once through its start Hook, and a lost wake is recovered by the hourly sweep.
 */
export const TASK_SLEEP_CAP_MS = 60 * 60_000;

/**
 * Base delays after the first, second and third failed step in a row; after that the run's
 * generation is released to recovery. Together, even without jitter, they are longer than a
 * worker lease (120 s), so a lost attempt has expired before the last try.
 */
export const STEP_FAILURE_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000];

/**
 * The delay before the next step after `failures` earlier failed steps in a row (0 for the first
 * failure): its base delay plus up to 20 % jitter drawn from `random`, or undefined when the run
 * should be released instead. In a Workflow, `random` is the run's seeded Math.random, so a replay
 * draws the same delays. `random` is called only when a delay is returned.
 */
export function stepFailureDelay(
  failures: number,
  random: () => number,
): number | undefined {
  const base = STEP_FAILURE_DELAYS_MS[failures];
  if (base === undefined) return undefined;
  const drawn = random();
  // Math.random is in [0, 1); anything else from `random` still stays within the 20 %.
  const share = Number.isFinite(drawn) ? Math.min(Math.max(drawn, 0), 1) : 0;
  return base + Math.min(Math.floor(share * 0.2 * base), Math.floor(0.2 * base));
}
