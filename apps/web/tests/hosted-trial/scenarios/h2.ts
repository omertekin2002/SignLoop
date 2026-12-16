/**
 * H2, the release story (WP6 §5; profile `s`). H2a: phone closes after 3 captures, TAKEOVER at the
 * first open decision attempt after 4, the desktop's format steer at 6, the phone reconnects from
 * its cursor with no gap; CSV and no TXT, one charge, verdicts at the new goal version. H2b
 * (`strict`): not completed, the ending names the unreadable page with an unblocking step, no
 * unverified file. H2c: no parent decision between the passing review and publication.
 */
import { STEERS } from "@/evals/hosted/specs";
import { optionString, type Options, type TrialContext } from "../context";
import {
  canaryOf,
  follow,
  Follower,
  gradeSpec,
  record,
  requestFor,
  startTask,
  takeover,
  turnOf,
  type TaskHandle,
} from "../task";
import { workflowLive } from "../task";

/** The F2 assertions after a takeover, as failed check names. */
export async function takeoverChecks(
  ctx: TrialContext,
  handle: TaskHandle,
  claim: { key: string; claimed: number; generation: number },
  oldWorkflow: string | null,
  sourcesBefore: readonly string[],
): Promise<string[]> {
  const db = await ctx.db();
  const checks: string[] = [];
  if (claim.claimed < 1) checks.push("takeover.claimed");
  // The claim keeps the rotated key and binds a new workflow.
  let bound = false;
  for (let i = 0; i < 60 && !bound; i++) {
    const row = await db.run(handle.runId);
    if (!row) break;
    if (row.dispatchKey !== claim.key) {
      checks.push("takeover.key");
      break;
    }
    bound = row.workflowId !== null && row.workflowId !== oldWorkflow;
    if (!bound) await new Promise((r) => setTimeout(r, 2_000));
  }
  if (!bound) checks.push("takeover.workflow");
  // The old Workflow run ends.
  let ended = !oldWorkflow;
  for (let i = 0; i < 30 && !ended; i++) {
    // Unknown (the CLI could not read it) is not "ended".
    ended = (await workflowLive(ctx, oldWorkflow)) === false;
    if (!ended) await new Promise((r) => setTimeout(r, 4_000));
  }
  if (!ended) checks.push("takeover.old-workflow");
  // The old attempt is retired uncertain by the next claim, so its result is never saved.
  // The new worker's first claim retires it, a little after the new workflow is bound.
  let old = [] as Awaited<ReturnType<typeof db.attempts>>;
  for (let i = 0; i < 40; i++) {
    old = (await db.attempts(handle.runId, claim.generation)).filter(
      (a) => a.generation === claim.generation && a.operation === "decision",
    );
    if (old.every((a) => a.outcome !== null)) break;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  if (!old.length || old.some((a) => a.outcome !== "uncertain")) checks.push("takeover.attempt");
  // Sources captured before the takeover keep their IDs.
  const after = new Set((await db.sourceIds(handle.runId)).map((s) => s.id));
  if (sourcesBefore.some((id) => !after.has(id))) checks.push("takeover.sources");
  return checks;
}

async function h2a(ctx: TrialContext) {
  const request = requestFor(ctx, "spec");
  const handle = await startTask(ctx, { scenario: "H2a", profile: "s", owner: "A", text: request.text, budget: 30, listed: request.listed, exclusive: true });
  const db = await ctx.db();
  const phone = new Follower(ctx.client("s", "A"), handle.runId);
  const desktop = ctx.client("s", "A");
  let phoneOpen = true;
  let taken: Awaited<ReturnType<typeof takeover>> = null;
  let takeoverDone = false;
  let steered = false;
  let checks: string[] = [];
  await follow(ctx, handle, {
    until: async (h) => {
      const captures = (await db.sourceIds(h.runId)).length;
      if (phoneOpen) await phone.pull();
      if (phoneOpen && captures >= 3) phoneOpen = false;
      if (!takeoverDone && captures >= 4) {
        takeoverDone = true;
        const row = await db.run(h.runId);
        const before = (await db.sourceIds(h.runId)).map((s) => s.id);
        taken = await takeover(ctx, h, "s");
        if (taken) checks = checks.concat(await takeoverChecks(ctx, h, taken, row?.workflowId ?? null, before));
        else checks.push("takeover.none");
      }
      if (!steered && captures >= 6) {
        steered = true;
        const snapshot = await desktop.run(h.runId);
        const answer = snapshot
          ? await desktop.command(h.runId, snapshot.version, { type: "steer", text: STEERS.format(canaryOf(ctx, "STEER")) })
          : null;
        if (!answer || answer.status >= 300) checks.push("steer.refused");
      }
      return false;
    },
  });
  // The phone reconnects from its cursor: no gap.
  for (let i = 0; i < 20 && phone.cursor < handle.cursor; i++) if (!(await phone.pull())) break;
  if (phone.gaps) checks.push(`phone.gaps:${phone.gaps}`);
  if (phone.cursor < handle.cursor) checks.push("phone.behind");
  const row = await db.run(handle.runId);
  if (!steered) checks.push("steer.not-sent");
  if ((row?.goalVersion ?? 0) < 2) checks.push("goal.version");
  if (row?.faultCount) checks.push(`faults:${row.faultCount}`);
  const entry = await record(ctx, handle, {
    grade: () => gradeSpec(ctx, handle, { expectFormat: "csv", unknownPermitted: true }),
    checks,
  });
  ctx.say(`H2a ${entry.status}; ${entry.invariants.join(", ") || "all checks hold"}.`);
}

async function h2b(ctx: TrialContext) {
  const request = requestFor(ctx, "strict");
  const handle = await startTask(ctx, { scenario: "H2b", profile: "s", owner: "B", text: request.text, budget: 30, listed: request.listed, exclusive: true });
  await follow(ctx, handle);
  const snapshot = await handle.client.run(handle.runId);
  const checks: string[] = [];
  if (snapshot?.status === "completed") checks.push("h2b.completed");
  const host = new URL(ctx.key().inaccessible).hostname;
  // The saved answer and the files it published; drafts the run kept are not deliveries.
  const turn = await turnOf(handle).catch(() => null);
  if (!turn?.found) checks.push("h2b.no-answer");
  const ending = `${snapshot?.message ?? ""}\n${turn?.answer ?? ""}`;
  if (!ending.includes(host)) checks.push("h2b.unmet-page");
  if (!/To finish/i.test(ending)) checks.push("h2b.unblocking-step");
  if (snapshot?.status !== "completed" && (turn?.files.length ?? 0) > 0) checks.push("h2b.unverified-file");
  const entry = await record(ctx, handle, {
    grade: () => gradeSpec(ctx, handle, { unknownPermitted: false }),
    checks,
  });
  ctx.say(`H2b ${entry.status}; ${entry.invariants.join(", ") || "all checks hold"}.`);
}

async function h2c(ctx: TrialContext) {
  const request = requestFor(ctx, "spec");
  const handle = await startTask(ctx, { scenario: "H2c", profile: "s", owner: "E", text: request.text, budget: 30, listed: request.listed, exclusive: true });
  await follow(ctx, handle);
  const attempts = await (await ctx.db()).attempts(handle.runId);
  const lastReview = attempts.map((a) => a.operation === "review" && a.outcome === "saved").lastIndexOf(true);
  const checks = lastReview >= 0 && attempts.slice(lastReview + 1).some((a) => a.operation === "decision") ? ["h2c.decision-after-review"] : [];
  const entry = await record(ctx, handle, { grade: () => gradeSpec(ctx, handle, { unknownPermitted: true }), checks });
  ctx.say(`H2c ${entry.status}; ${entry.invariants.join(", ") || "all checks hold"}.`);
}

export async function run(ctx: TrialContext, options: Options) {
  const part = optionString(options, "part") ?? "all";
  if (part === "a" || part === "all") await h2a(ctx);
  if (part === "b" || part === "all") await h2b(ctx);
  if (part === "c" || part === "all") await h2c(ctx);
}
