/**
 * H10, recovery with no help (WP6 §5 H10, §6.2; profile `s`). H10a: B's 60-minute notes run loses
 * its Workflow run at 15 % of the active budget (`workflow cancel`); the driver sends no command
 * and no sweep, a phone only reads the snapshot each minute, and one sweep arrives at the laptop
 * timer's next :50 mark. H10b: E's 30-minute run starts 5 minutes after a :50 mark and loses its
 * Workflow run at minute 8, so the emulated sweep comes after the deadline and must settle it.
 */
import { nextTimerFire } from "@/evals/hosted/schedule";
import type { Owner } from "../config";
import { optionString, type Options, type TrialContext } from "../context";
import { gradeNotes, noteRow, record, requestFor, sleep, startTask, TERMINAL, uploadNotes, type TaskHandle } from "../task";
import { workflowCancel } from "../vercel";

/** Waits (reading only) until `at`, the phone polling the snapshot each minute. */
async function readOnlyUntil(handle: TaskHandle, at: Date) {
  while (Date.now() < at.getTime()) {
    await handle.client.run(handle.runId);
    await sleep(Math.min(60_000, Math.max(0, at.getTime() - Date.now())));
  }
}

async function loseAndRecover(
  ctx: TrialContext,
  scenario: "H10a" | "H10b",
  owner: Owner,
  budget: 30 | 60,
  lossAtActiveMs: number,
  sections: number,
) {
  const client = ctx.client("s", owner);
  const threadId = await client.createThread("Trial recovery");
  const attached = await uploadNotes(ctx, client, threadId, sections, `${ctx.plan.trialId}:${scenario}`);
  const request = requestFor(ctx, "notes");
  const handle = await startTask(ctx, {
    scenario, profile: "s", owner, text: request.text, budget, threadId, fileIds: [attached.fileId], listed: request.listed, exclusive: true,
  });
  const db = await ctx.db();
  // Wait for the loss point, reading only.
  for (;;) {
    const snapshot = await client.run(handle.runId);
    if (!snapshot || TERMINAL.has(snapshot.status)) break;
    if (budget * 60_000 - snapshot.remainingMs >= lossAtActiveMs) break;
    await sleep(15_000);
  }
  const row = await db.run(handle.runId);
  const checks: string[] = [];
  const grade = () => gradeNotes(ctx, handle, attached.notes.truth, false);
  if (!row?.workflowId || TERMINAL.has(row.status)) {
    checks.push(`${scenario}.no-loss`);
    if (row) noteRow(handle, row);
    return record(ctx, handle, { checks, grade });
  }
  await workflowCancel(row.workflowId, ctx.plan.project);
  const tLoss = new Date();
  handle.workflowIds.add(row.workflowId);
  ctx.log("h10.loss", { scenario, runId: handle.runId });
  const mark = nextTimerFire(tLoss, 50, "Europe/Istanbul");
  await readOnlyUntil(handle, mark);
  const sweep = await ctx.sweep("s");
  const claimedAt = Date.now();
  // The next progress event after the loss, or the settlement.
  let seq = (await db.run(handle.runId))?.eventSeq ?? 0;
  const before = seq;
  let outcome: "continued" | "settled" | null = null;
  for (let i = 0; i < 120 && outcome === null; i++) {
    const current = await db.run(handle.runId);
    // The sweep binds a new Workflow run: its events and units belong to this task too.
    if (current) noteRow(handle, current);
    seq = current?.eventSeq ?? seq;
    if (current && TERMINAL.has(current.status)) outcome = "settled";
    else if (seq > before) outcome = "continued";
    else await sleep(5_000);
  }
  handle.recovery.push({ kind: "unaided", latencyMs: outcome ? Date.now() - tLoss.getTime() : null, outcome });
  ctx.log("h10.recovery", { scenario, claimed: sweep.claimed, toClaimMs: claimedAt - tLoss.getTime(), outcome });
  // Let the run end, still with no help beyond the sweeps a timer would send.
  for (let i = 0; i < 240; i++) {
    const current = await db.run(handle.runId);
    if (current) noteRow(handle, current);
    if (!current || TERMINAL.has(current.status)) break;
    await sleep(30_000);
  }
  if (scenario === "H10b" && outcome !== "settled") checks.push("h10b.not-settled");
  const entry = await record(ctx, handle, { checks, grade });
  ctx.say(`${scenario}: ${outcome ?? "no recovery seen"} ${Math.round((Date.now() - tLoss.getTime()) / 60_000)} min after the loss; ended ${entry.status}.`);
  return entry;
}

export async function run(ctx: TrialContext, options: Options) {
  const part = optionString(options, "part") ?? "a";
  if (part === "a") {
    await loseAndRecover(ctx, "H10a", "B", 60, 0.15 * 60 * 60_000, Number(optionString(options, "sections") ?? 48));
    return;
  }
  // H10b starts 5 minutes after a :50 mark, so the next mark comes after its 30-minute deadline.
  const start = new Date(nextTimerFire(new Date(), 50, "Europe/Istanbul").getTime() + 5 * 60_000);
  ctx.say(`H10b starts at ${start.toISOString()}.`);
  await sleep(Math.max(0, start.getTime() - Date.now()));
  await loseAndRecover(ctx, "H10b", "E", 30, 8 * 60_000, 24);
}
