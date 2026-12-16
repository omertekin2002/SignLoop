/**
 * H8, deployment change (WP6 §5 H8, X19, X26): T-a (A, `ask`), T-b (B, `spec`) and T-c (E, a
 * W30-size notes run) start on `old` (P1 = 841aed3). When T-b has an open decision attempt every
 * later request goes to P2 (`s`) through new clients; T-a is answered there and its next step's
 * deployment is read from Workflow inspect (expected P1, through the hook). Then, through the
 * operator route (WP3 U3): starts closed refuse new starts on P1 and P2 with no charge,
 * `minWorkerContract: 1` stops P1's worker, P2's sweep claims T-c under a rotated key and finishes
 * it, the drain report reaches zero and starts reopen. Without the route, P1 is removed instead.
 */
import { DRIVER_MESSAGES } from "../config";
import { optionString, type Options, type TrialContext } from "../context";
import { internalGet, internalPost } from "../http";
import {
  follow,
  gradeNotes,
  gradeSpec,
  record,
  requestFor,
  sleep,
  startTask,
  submitTurn,
  TERMINAL,
  uploadNotes,
  type TaskHandle,
} from "../task";
import { fileAtCommit, inspect, removeDeployment, workflowJson } from "../vercel";

const CONTROLS = "/api/internal/chat-task-controls";
/** WP3 U3's operator route, in the trial commit's tree when U3 has landed. */
export const CONTROLS_ROUTE_FILE = "apps/web/app/api/internal/chat-task-controls/route.ts";

/**
 * Which H8 path runs: the fence through the operator route when the trial commit ships it and it
 * answers 200; P1's removal only when the commit has no such route (before WP3 U3). A shipped
 * route that answers anything else (the route answers every refusal, a wrong secret included,
 * with 404) stops H8 before P1 is removed, so the fence test is never silently replaced.
 */
export function fencePath(routeShipped: boolean, probeStatus: number): { path: "fence" | "remove" | "stop"; message: string | null } {
  if (!routeShipped) return { path: "remove", message: null };
  if (probeStatus === 200) return { path: "fence", message: null };
  return { path: "stop", message: DRIVER_MESSAGES.controlsUnreachable(probeStatus) };
}

type DrainReport = {
  effects?: { executing?: number; unknown?: number };
  workers?: { allowed?: boolean; readyToRetire?: boolean }[];
};

/** "The drain report reaches zero, unknown effects included." */
export function drainZero(report: DrainReport | null | undefined): boolean {
  if (!report) return false;
  return (
    (report.effects?.executing ?? 0) === 0 &&
    (report.effects?.unknown ?? 0) === 0 &&
    (report.workers ?? []).every((w) => w.allowed !== false || w.readyToRetire === true)
  );
}

/** Moves a handle to P2: a new client (new cookies, new device) for the same owner. */
function onP2(ctx: TrialContext, handle: TaskHandle): TaskHandle {
  return { ...handle, client: ctx.client("s", handle.spec.owner), spec: { ...handle.spec, profile: "s" } };
}

async function deploymentOfNextStep(ctx: TrialContext, workflowId: string | null): Promise<string | null> {
  if (!workflowId) return null;
  try {
    const run = (await workflowJson(["inspect", "runs", workflowId], ctx.plan.project)) as { deploymentId?: string };
    return run.deploymentId ?? null;
  } catch {
    return null;
  }
}

export async function run(ctx: TrialContext, options: Options) {
  const checks: string[] = [];
  const db = await ctx.db();
  const p1 = ctx.deployment("old");
  // 1. Three runs on P1.
  const ask = requestFor(ctx, "ask");
  const spec = requestFor(ctx, "spec");
  const notesRequest = requestFor(ctx, "notes");
  const tA = await startTask(ctx, { scenario: "H8.T-a", profile: "old", owner: "A", text: ask.text, budget: 30, listed: ask.listed, exclusive: true });
  const tB = await startTask(ctx, { scenario: "H8.T-b", profile: "old", owner: "B", text: spec.text, budget: 30, listed: spec.listed, exclusive: true });
  const eClient = ctx.client("old", "E");
  const eThread = await eClient.createThread("Trial notes");
  // The W30-size notes (about 190 KB) are staged in Blob: P1 would stage them outside the trial
  // prefix, so they go up through P2 (`s`) into the same thread, and T-c on P1 reads them by URL.
  const attached = await uploadNotes(
    ctx, ctx.client("s", "E"), eThread, Number(optionString(options, "sections") ?? 24), `${ctx.plan.trialId}:h8`,
  );
  const tC = await startTask(ctx, {
    scenario: "H8.T-c", profile: "old", owner: "E", text: notesRequest.text, budget: 30, threadId: eThread,
    fileIds: [attached.fileId], listed: notesRequest.listed, exclusive: true,
  });

  // 2. Switch when T-b has an open decision attempt.
  for (let i = 0; i < 400 && (await db.openDecision(tB.runId)) === null; i++) await sleep(1_500);
  const a2 = onP2(ctx, tA);
  const b2 = onP2(ctx, tB);
  const c2 = onP2(ctx, tC);
  for (const h of [a2, b2]) if (!(await h.client.run(h.runId))) checks.push(`p2.snapshot:${h.spec.scenario}`);
  for (let i = 0; i < 400; i++) {
    const row = await db.run(tA.runId);
    if (!row || row.status === "needs_input" || TERMINAL.has(row.status)) break;
    await sleep(3_000);
  }
  const answer = await a2.client.run(a2.runId);
  if (answer?.status !== "needs_input") checks.push(`t-a.status:${answer?.status ?? "missing"}`);
  else {
    const sent = await a2.client.command(a2.runId, answer.version, { type: "steer", text: "Yes, include a version column." });
    if (sent.status >= 300) checks.push(`t-a.answer:${sent.status}`);
    await sleep(20_000);
    const runner = await deploymentOfNextStep(ctx, (await db.run(tA.runId))?.workflowId ?? null);
    ctx.log("h8.routing", { runId: tA.runId, nextStepOnP1: runner === p1.id, known: runner !== null });
    if (runner !== null && runner !== p1.id) checks.push("t-a.routing");
  }

  // 3. T-a and T-b finish on P2's view; a new device recovers the latest state.
  await follow(ctx, a2);
  await follow(ctx, b2);
  for (const h of [a2, b2]) {
    const device = ctx.client("s", h.spec.owner);
    const snapshot = await device.run(h.runId);
    const events = await device.eventsOnce(h.runId, 0);
    if (!snapshot || !TERMINAL.has(snapshot.status) || !events) checks.push(`new-device:${h.spec.scenario}`);
  }

  // 4. The fence through the operator route on P2.
  const operator = ctx.internal("s");
  const secret = ctx.secrets.read("operator-secret");
  const probe = await internalGet(operator, CONTROLS, secret);
  const decided = fencePath(await fileAtCommit(ctx.plan.commits.p2, CONTROLS_ROUTE_FILE), probe.status);
  ctx.log("h8.path", { path: decided.path, status: probe.status });
  if (decided.path === "fence") {
    const closed = await internalPost(operator, CONTROLS, secret, { startsOpen: false, note: "H8 trial" });
    if (closed.status !== 200) checks.push(`controls.close:${closed.status}`);
    for (const profile of ["old", "s"] as const) {
      const client = ctx.client(profile, "F");
      const before = (await client.usage()).body?.account?.used ?? 0;
      const refused = await submitTurn(client, { text: spec.text, task: 30 });
      const after = (await client.usage()).body?.account?.used ?? 0;
      if (refused.status === 202 || refused.run) checks.push(`starts-closed.${profile}`);
      if (after !== before) checks.push(`starts-closed.charged.${profile}`);
    }
    const fenced = await internalPost(operator, CONTROLS, secret, { minWorkerContract: 1 });
    if (fenced.status !== 200) checks.push(`controls.fence:${fenced.status}`);
    // P1's watcher stops within one revalidation interval (2 s): its lease is no longer live.
    let stopped = false;
    for (let i = 0; i < 10 && !stopped; i++) {
      const row = await db.run(tC.runId);
      stopped = !row?.leaseLive || TERMINAL.has(row.status);
      if (!stopped) await sleep(500);
    }
    if (!stopped) checks.push("fence.p1-still-leased");
    const sweep = await ctx.sweep("s");
    if (sweep.claimed < 1 && !TERMINAL.has((await db.run(tC.runId))?.status ?? "")) checks.push("fence.sweep");
    await follow(ctx, c2);
    let report = (await internalGet(operator, CONTROLS, secret)).body?.report as DrainReport | undefined;
    for (let i = 0; i < 10 && !drainZero(report); i++) {
      await internalPost(operator, CONTROLS, secret, {});
      await sleep(60_000);
      report = (await internalGet(operator, CONTROLS, secret)).body?.report as DrainReport | undefined;
    }
    if (!drainZero(report)) checks.push("drain.not-zero");
    const reopened = await internalPost(operator, CONTROLS, secret, { startsOpen: true, note: "H8 trial done" });
    if (reopened.status !== 200) checks.push(`controls.reopen:${reopened.status}`);
  } else if (decided.path === "remove") {
    // 5. Without WP3 U3: remove P1 during T-c, then P2's sweep recovers it.
    await removeDeployment(p1.id);
    await sleep(30_000);
    const sweep = await ctx.sweep("s");
    if (sweep.claimed < 1) checks.push("removed.sweep");
    await follow(ctx, c2);
  } else {
    // The route exists but did not answer: the fence was not tested, and P1 stays up.
    ctx.say(decided.message!);
    checks.push(`controls.unreachable:${probe.status}`);
    await follow(ctx, c2);
  }

  // Records (the shared checks go on each run's record); every run is graded.
  for (const h of [a2, b2, c2]) {
    await record(ctx, h, {
      checks,
      grade: () =>
        h.spec.scenario === "H8.T-c" ? gradeNotes(ctx, h, attached.notes.truth, false) : gradeSpec(ctx, h, { unknownPermitted: true }),
    });
  }
  // 6. P1 goes once the fence ran; its lookup must fail. A stopped H8 leaves P1 for teardown.
  if (decided.path === "fence") await removeDeployment(p1.id);
  if (decided.path !== "stop") {
    const gone = await inspect(p1.url).then(() => false, () => true);
    if (!gone) ctx.say("H8: P1 is still listed after removal.");
  }
  ctx.say(`H8: ${checks.length ? checks.join(", ") : "all checks hold"}.`);
  if (decided.path === "stop") process.exitCode = 2;
}
