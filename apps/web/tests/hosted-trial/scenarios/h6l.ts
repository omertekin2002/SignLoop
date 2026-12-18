/**
 * H6L, a live long job (X18; profile `tools-long` = `tools` + `CHAT_TASK_LONG_JOBS=1`): one offline
 * Python job of about 100 seconds is submitted, probed at least twice without model calls,
 * collected, and its machine removed; no decision attempt runs while it waits, its seconds are
 * charged once and its cleanup row is cleared. A failure keeps `CHAT_TASK_LONG_JOBS` off.
 *
 * The wait and the charge are judged from the database's attempt times (WP3 §2.3: submit, probes
 * with no attempt, then one collect attempt that goes straight on to the next decision), never
 * from when the driver's follower happened to poll.
 */
import type { Options, TrialContext } from "../context";
import type { JobAttemptRow } from "../db";
import { follow, record, startTask } from "../task";
import { sandboxesRemoved } from "./h6";

export const LONG_JOB_REQUEST =
  "Write and run an offline Python program that counts from 1 to 10, sleeping 10 seconds before each number and printing it, then prints done. It takes about 100 seconds. Give me its output as a TXT file.";
/** WP3 §2.3: the probe's progress message while a submitted job runs. */
const STILL_RUNNING = /still running/i;
/** WP3 §2.3: LONG_JOB_MAX_SECONDS; a job's seconds are reserved once at submit. */
const LONG_JOB_MAX_SECONDS = 240;
/** WP3 §2.3: JOB_MARGIN_SECONDS (30) plus a few seconds of clock skew between attempts. */
const CHARGE_MARGIN_SECONDS = 35;

const at = (value: Date | string) => new Date(value).getTime();

/**
 * Per submitted job (a `run_code` or `run_tests` action with two attempts or more: the submit and,
 * last, the collect):
 * - the wait is the database window from the submit attempt's finish to the collect attempt's
 *   start; a decision attempt that starts inside it is a model call while waiting;
 * - the job's seconds are charged once: in total at most its measured lifetime (submit start to
 *   collect start) plus the margin, or an earlier attempt's whole charge when that attempt was
 *   lost after the handle commit and retired with its reservation (the collect then charges 0).
 */
export function longJobChecks(attempts: readonly JobAttemptRow[]): { checks: string[]; collected: number } {
  const jobs = new Map<string, JobAttemptRow[]>();
  for (const attempt of attempts)
    if (attempt.actionId && (attempt.tool === "run_code" || attempt.tool === "run_tests"))
      jobs.set(attempt.actionId, [...(jobs.get(attempt.actionId) ?? []), attempt]);
  const decisions = attempts.filter((a) => a.operation === "decision");
  const checks: string[] = [];
  let collected = 0;
  for (const list of jobs.values()) {
    const sorted = [...list].sort((a, b) => at(a.startedAt) - at(b.startedAt));
    const submit = sorted[0]!;
    const collect = sorted.at(-1)!;
    if (sorted.length < 2 || submit.finishedAt === null) continue;
    collected++;
    const from = at(submit.finishedAt);
    const to = at(collect.startedAt);
    const during = decisions.filter((d) => at(d.startedAt) > from && at(d.startedAt) < to).length;
    if (during) checks.push(`h6l.decisions-while-waiting:${during}`);
    const charged = sorted.reduce((n, a) => n + a.sandboxSeconds, 0);
    const lifetime = (to - at(submit.startedAt)) / 1_000;
    const earlier = Math.max(0, ...sorted.slice(0, -1).map((a) => a.sandboxSeconds));
    if (charged > Math.max(lifetime + CHARGE_MARGIN_SECONDS, earlier)) checks.push(`h6l.charged-twice:${Math.round(charged)}`);
  }
  if (!collected) checks.push("h6l.no-collect-attempt");
  return { checks, collected };
}

export async function run(ctx: TrialContext, _options: Options) {
  const handle = await startTask(ctx, {
    scenario: "H6L",
    profile: "tools-long",
    owner: "A",
    text: LONG_JOB_REQUEST,
    budget: 30,
    compute: true,
    exclusive: true,
  });
  const db = await ctx.db();
  let submitted = false;
  await follow(ctx, handle, {
    pollMs: 5_000,
    until: async (h) => {
      if (!submitted) submitted = (await db.actions(h.runId)).some((a) => (a.tool === "run_code" || a.tool === "run_tests") && a.submitted);
      return false;
    },
  });
  const checks: string[] = [];
  const probes = handle.events.filter((e) => STILL_RUNNING.test(e.message)).length;
  if (!submitted) checks.push("h6l.not-submitted");
  if (probes < 2) checks.push(`h6l.probes:${probes}`);
  const snapshot = await handle.client.run(handle.runId);
  if (!snapshot?.jobs?.some((j) => j.status === "passed")) checks.push("h6l.not-collected");
  checks.push(...longJobChecks(await db.jobAttempts(handle.runId)).checks);
  const row = await db.run(handle.runId);
  const seconds = Number(row?.usage.sandboxSeconds ?? 0);
  if (seconds > LONG_JOB_MAX_SECONDS + 45) checks.push(`h6l.seconds:${seconds}`);
  checks.push(...(await sandboxesRemoved(ctx, handle)));
  const entry = await record(ctx, handle, { checks });
  ctx.log("h6l", { runId: handle.runId, probes, seconds, units: entry.resources.workflowUnits });
  ctx.say(`H6L ${entry.status}; ${probes} probes, ${seconds} s charged; ${entry.invariants.join(", ") || "all checks hold"}.`);
  if (entry.invariants.length) ctx.say("H6L failed: keep CHAT_TASK_LONG_JOBS off (X18).");
}
