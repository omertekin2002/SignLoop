import { z } from "zod";

/** Opaque machine names: "sl-c-" and a UUID. Nothing in a name comes from an upload or model. */
export const sandboxName = /^sl-c-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

/** A long job's wall limit, in whole seconds. Shorter programs use the 12-second synchronous path. */
export const LONG_JOB_MIN_SECONDS = 13;
export const LONG_JOB_MAX_SECONDS = 240;
/** The machine outlives the supervisor's wall limit by this much, so the receipt is written first. */
export const JOB_MARGIN_SECONDS = 30;

export const wallSeconds = z
  .number()
  .int()
  .min(LONG_JOB_MIN_SECONDS)
  .max(LONG_JOB_MAX_SECONDS);

/**
 * Where a submitted long job runs: the machine, its detached supervisor command, when it started
 * and when the supervisor's wall limit ends. Stored in the job's receipt by the handle commit.
 */
export const jobHandle = z
  .strictObject({
    name: z.string().regex(sandboxName),
    command: z.string().min(1).max(128),
    startedAt: z.iso.datetime(),
    deadlineAt: z.iso.datetime(),
    wallSeconds,
    lifetimeSeconds: z.number().int(),
    submitGeneration: z.number().int().positive(),
  })
  .refine(
    (h) =>
      h.lifetimeSeconds === h.wallSeconds + JOB_MARGIN_SECONDS &&
      Date.parse(h.deadlineAt) - Date.parse(h.startedAt) ===
        h.wallSeconds * 1000,
  );
export type JobHandle = z.infer<typeof jobHandle>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The valid handle of a computation receipt that is still running, else undefined. */
export function runningHandle(receipt: unknown): JobHandle | undefined {
  if (
    !isRecord(receipt) ||
    receipt.kind !== "compute-v1" ||
    receipt.status !== "running"
  )
    return undefined;
  const parsed = jobHandle.safeParse(receipt.handle);
  return parsed.success ? parsed.data : undefined;
}

/** A submission's receipt: a running computation job with a valid handle. */
export const isJobSubmissionReceipt = (receipt: unknown) =>
  runningHandle(receipt) !== undefined;

/**
 * A long job that was submitted and not yet collected: run_code or run_tests whose receipt is
 * running with a valid handle, and either pending, or executing while the run holds no live
 * lease (a submit or collect whose lease ended before its save: a crash, an expired lease, or the
 * fence's release). Such an action is probed and collected, never denied as interrupted.
 */
export function isSubmittedJob(
  action: { tool: string; state: string; receipt?: unknown },
  run: { leaseLive: boolean },
) {
  return (
    (action.tool === "run_code" || action.tool === "run_tests") &&
    isJobSubmissionReceipt(action.receipt) &&
    (action.state === "pending" ||
      (action.state === "executing" && !run.leaseLive))
  );
}
