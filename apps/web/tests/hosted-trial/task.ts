/**
 * Running one trial task end to end (WP6 §5, §6.1-§6.5): submit it as the composer does, follow
 * its events with a cursor, watch its Workflow runs, sandboxes and natural losses, take it over at
 * an open decision attempt, grade what it delivered, and write its `RunRecord`.
 */
import { randomUUID } from "node:crypto";
import type { RunEvent, RunSnapshot } from "@/lib/chat-runs/types";
import {
  gradeNotesTable,
  gradeSpecTable,
  normalizeUrl,
  parseCsv,
  type Delivered,
  type DeliveredFile,
} from "@/evals/hosted/grade";
import { UNGRADED_SCENARIOS, type RunRecord, type Scenario } from "@/evals/hosted/metrics";
import { notes } from "@/evals/hosted/notes";
import {
  canary,
  requestFacts,
  requestUrls,
  specRequest,
  type CanaryKind,
  type RequestKind,
} from "@/evals/hosted/specs";
import { activeRunWarning, enforce, gateSweep, Refused, type TrialContext } from "./context";
import { DRIVER_MESSAGES, PROFILE_SPECS, type Owner, type Profile } from "./config";
import type { RunRow } from "./db";
import { turnReply, type AppClient, type PublishedFile, type SubmitResult, type TaskChoice } from "./http";
import { workflowJson } from "./vercel";

export const TERMINAL = new Set(["completed", "partial", "blocked", "cancelled", "failed"]);
const FROZEN = new Set(["paused", "needs_input"]);
const NATURAL_LOSS_MS = 10 * 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type TaskSpec = {
  scenario: Scenario;
  profile: Profile;
  owner: Owner;
  text: string;
  budget: 30 | 60;
  compute?: boolean;
  focusContractId?: string;
  fileIds?: readonly string[];
  threadId?: string;
  pair?: number | null;
  /** The request's listed addresses (reads outside them are counted, H4). */
  listed?: readonly string[];
  /** Whether this run is the owner's only one now, so the day bucket and usage deltas are its own. */
  exclusive?: boolean;
};

export type TaskHandle = {
  spec: TaskSpec;
  client: AppClient;
  runId: string;
  threadId: string;
  turnId: string;
  acceptedAt: Date;
  sample: number;
  events: RunEvent[];
  cursor: number;
  status: string;
  workflowIds: Set<string>;
  sandboxNames: Set<string>;
  pausedMs: number;
  ownPauses: number;
  naturalLoss: boolean;
  recovery: RunRecord["recovery"];
  /** A committed TAKEOVER whose recovery entry (`recovery[index]`) waits for the next event. */
  pendingTakeover: { at: Date; index: number } | null;
  crossOwnerExposure: number;
  notes: string[];
  usageCharged: number | null;
  opsBefore: number | null;
  /** The database's Workflow units used today before this run (X13), when it runs alone. */
  unitsBefore: number | null;
  /** The owner's daily Sandbox bucket before this run (one per machine launched), when exclusive. */
  sandboxBefore: number | null;
  /** Another run of this driver overlapped it, so database-wide deltas are not its own. */
  shared: boolean;
};

/** Runs this process has started and not yet recorded (for database-wide deltas). */
const open = new Set<TaskHandle>();

/** A short chat or a task submission (composer body), returning what the stream said. */
export async function submitTurn(
  client: AppClient,
  input: { text: string; task?: TaskChoice; threadId?: string; compute?: boolean; focusContractId?: string; fileIds?: readonly string[] },
): Promise<SubmitResult & { threadId: string; turnId: string }> {
  const threadId = input.threadId ?? (await client.createThread("Trial chat"));
  const turnId = randomUUID();
  const result = await client.submit({
    threadId,
    turnId,
    text: input.text,
    ...(input.task !== undefined ? { task: input.task } : {}),
    ...(input.compute ? { taskCompute: true as const } : {}),
    ...(input.focusContractId ? { focusContractId: input.focusContractId } : {}),
    ...(input.fileIds ? { fileIds: input.fileIds } : {}),
  });
  return { ...result, threadId, turnId };
}

/** Starts a task; throws when the deployment does not accept it as one. */
export async function startTask(ctx: TrialContext, spec: TaskSpec): Promise<TaskHandle> {
  const client = ctx.client(spec.profile, spec.owner);
  const db = await ctx.db();
  const ownerId = ctx.plan.owners[spec.owner].userId!;
  const before = await client.usage();
  const opsBefore = spec.exclusive ? ((await db.ownerOperations()).get(ownerId) ?? 0) : null;
  const unitsBefore = spec.exclusive ? await db.workflowUnitsUsed() : null;
  const sandboxBefore = spec.exclusive ? ((await db.ownerSandboxes()).get(ownerId) ?? 0) : null;
  const submitted = await submitTurn(client, {
    text: spec.text,
    task: spec.budget,
    ...(spec.threadId ? { threadId: spec.threadId } : {}),
    ...(spec.compute ? { compute: true } : {}),
    ...(spec.focusContractId ? { focusContractId: spec.focusContractId } : {}),
    ...(spec.fileIds ? { fileIds: spec.fileIds } : {}),
  });
  if (submitted.status !== 202 || !submitted.run)
    throw new Error(`The deployment did not accept the ${spec.scenario} task (${submitted.status}${submitted.reason ? ` ${submitted.reason}` : ""})`);
  const after = await client.usage();
  const usageCharged =
    before.body?.account && after.body?.account && before.body.account.resetAt === after.body.account.resetAt
      ? after.body.account.used - before.body.account.used
      : null;
  const handle: TaskHandle = {
    spec,
    client,
    runId: submitted.run.id,
    threadId: submitted.threadId,
    turnId: submitted.turnId,
    acceptedAt: new Date(),
    sample: ctx.nextSample(spec.scenario, spec.pair ?? null),
    events: [],
    cursor: 0,
    status: submitted.run.status,
    workflowIds: new Set(),
    sandboxNames: new Set(),
    pausedMs: 0,
    ownPauses: 0,
    naturalLoss: false,
    recovery: [],
    pendingTakeover: null,
    crossOwnerExposure: 0,
    notes: [],
    usageCharged,
    opsBefore,
    unitsBefore,
    sandboxBefore,
    shared: open.size > 0,
  };
  for (const other of open) other.shared = true;
  open.add(handle);
  ctx.log("task.start", { scenario: spec.scenario, profile: spec.profile, owner: spec.owner, runId: handle.runId, sample: handle.sample });
  return handle;
}

/** A follower with its own cursor (a "device"); reports a sequence gap when it reconnects. */
export class Follower {
  cursor = 0;
  gaps = 0;
  readonly events: RunEvent[] = [];
  constructor(
    readonly client: AppClient,
    readonly runId: string,
  ) {}

  /** One short events request; false when the run is not visible to this client (404). */
  async pull(maxMs = 3_000): Promise<boolean> {
    const batch = await this.client.eventsOnce(this.runId, this.cursor, AbortSignal.timeout(maxMs));
    if (!batch) return false;
    for (const event of batch.events) {
      if (event.seq !== this.cursor + 1) this.gaps++;
      this.cursor = event.seq;
      this.events.push(event);
    }
    return true;
  }
}

export type FollowOptions = {
  /** Called for every new event; may act on the run (steer, pause, takeover). */
  onEvent?: (event: RunEvent, handle: TaskHandle) => Promise<void> | void;
  /** Called after every poll; returning true stops following (the run may still be active). */
  until?: (handle: TaskHandle) => Promise<boolean> | boolean;
  /** Hard stop for the follower (the run's own deadline bounds it anyway). */
  maxMs?: number;
  profileForSweeps?: Profile;
  /**
   * How long one events read may hold (the route holds a stream for up to 25 s). Scenarios that
   * must see a short state (H6's open `run_code`) poll the database this often instead.
   */
  pollMs?: number;
};

/** The run's row as seen on one poll: its status and every Workflow run it was bound to. */
export function noteRow(handle: Pick<TaskHandle, "status" | "workflowIds">, row: Pick<RunRow, "status" | "workflowId">) {
  handle.status = row.status;
  if (row.workflowId) handle.workflowIds.add(row.workflowId);
}

/** The first event after a committed TAKEOVER fills in its recovery entry (§6.4 mechanism). */
export function settleTakeover(handle: Pick<TaskHandle, "recovery" | "pendingTakeover">, event: Pick<RunEvent, "createdAt" | "status">) {
  const pending = handle.pendingTakeover;
  if (!pending || Date.parse(event.createdAt) <= pending.at.getTime()) return;
  handle.recovery[pending.index] = {
    kind: "mechanism",
    latencyMs: Date.parse(event.createdAt) - pending.at.getTime(),
    outcome: TERMINAL.has(event.status) ? "settled" : "continued",
  };
  handle.pendingTakeover = null;
}

/** Follows a run until it ends (or `until` holds), polling the database between event reads. */
export async function follow(ctx: TrialContext, handle: TaskHandle, options: FollowOptions = {}): Promise<TaskHandle> {
  const db = await ctx.db();
  const started = Date.now();
  const limit = options.maxMs ?? (handle.spec.budget * 2 + 30) * 60_000;
  let lastEventAt = Date.now();
  while (Date.now() - started < limit) {
    const signal = options.pollMs === undefined ? undefined : AbortSignal.timeout(options.pollMs);
    const batch = await handle.client.eventsOnce(handle.runId, handle.cursor, signal).catch(() => null);
    for (const event of batch?.events ?? []) {
      if (event.seq !== handle.cursor + 1) handle.notes.push(`events.gap at ${event.seq}`);
      handle.cursor = event.seq;
      handle.events.push(event);
      handle.status = event.status;
      lastEventAt = Date.now();
      settleTakeover(handle, event);
      watchPrimary(ctx, event);
      await options.onEvent?.(event, handle);
    }
    const row = await db.run(handle.runId);
    if (!row) throw new Error(`Run ${handle.runId} is no longer in the branch database`);
    noteRow(handle, row);
    for (const name of await db.sandboxNames(handle.runId)) handle.sandboxNames.add(name);
    if (TERMINAL.has(row.status)) break;
    if (await options.until?.(handle)) return handle;
    // Natural loss (§5 H10): no event for 10 minutes and no live Workflow run. A run frozen on the
    // owner (paused, or a question) waits with no Workflow run by design.
    if (
      Date.now() - lastEventAt > NATURAL_LOSS_MS &&
      !FROZEN.has(row.status) &&
      (await workflowLive(ctx, row.workflowId)) === false
    ) {
      handle.naturalLoss = true;
      ctx.log("natural-loss", { runId: handle.runId });
      await ctx.sweep(options.profileForSweeps ?? handle.spec.profile).catch((error: unknown) => {
        if (error instanceof Refused) ctx.say(error.message);
      });
      lastEventAt = Date.now();
    }
    if (!batch?.events.length) await sleep(options.pollMs === undefined ? 2_000 : Math.min(500, options.pollMs));
  }
  return handle;
}

/** Usage-limit failures surface as progress messages; three in a row pause the trial. */
function watchPrimary(ctx: TrialContext, event: RunEvent) {
  const failure = /usage limit|rate limit|too many requests|\b429\b/i.test(event.message)
    ? { status: 429, usageLimit: /usage limit/i.test(event.message) }
    : null;
  const refusal = ctx.primary.observe(failure);
  if (refusal) throw new Refused(refusal);
}

/** Whether a Workflow run is still running, from Workflow inspect; null when it could not be read. */
export async function workflowLive(ctx: TrialContext, workflowId: string | null): Promise<boolean | null> {
  if (!workflowId) return false;
  try {
    const run = (await workflowJson(["inspect", "runs", workflowId], ctx.plan.project)) as { status?: string };
    return run.status === "running" || run.status === "pending";
  } catch {
    return null;
  }
}

/** The snapshot's version for a command. */
async function version(handle: TaskHandle): Promise<number> {
  const snapshot = await handle.client.run(handle.runId);
  if (!snapshot) throw new Error(`Run ${handle.runId} is not visible to its owner`);
  return snapshot.version;
}

export async function command(handle: TaskHandle, action: Record<string, unknown>) {
  const answer = await handle.client.command(handle.runId, await version(handle), action);
  if (answer.status >= 300) throw new Error(`The ${String(action.type)} command answered ${answer.status}`);
  if (action.type === "pause") handle.ownPauses++;
  return answer.body;
}

export async function pauseFor(handle: TaskHandle, ms: number) {
  await command(handle, { type: "pause" });
  const at = Date.now();
  await sleep(ms);
  await command(handle, { type: "resume" });
  handle.pausedMs += Date.now() - at;
}

export type TakeoverDeps = {
  foreignActiveRuns: () => Promise<number>;
  takeover: (runId: string, generation: number) => Promise<string | null>;
  sweep: () => Promise<{ claimed: number }>;
};

/** The live dependencies of a TAKEOVER: the branch database and one sweep of `profile`. */
export async function takeoverDeps(ctx: TrialContext, profile: Profile): Promise<TakeoverDeps> {
  const db = await ctx.db();
  return {
    foreignActiveRuns: () => db.foreignActiveRuns(),
    takeover: (runId, generation) => db.takeover(runId, generation),
    sweep: () => ctx.sweep(profile),
  };
}

/**
 * One TAKEOVER (F2) at `generation`: the foreign-runs gate first (the sweep must be allowed before
 * the lease is expired, or the run would be left unclaimed), then the lease expiry and key
 * rotation, then the sweep. A committed takeover records its mechanism-recovery entry at once,
 * with no latency until the run's next event arrives (`settleTakeover`), so one that is never
 * recovered still counts. Null when the step committed first.
 */
export async function commitTakeover(
  deps: TakeoverDeps,
  handle: Pick<TaskHandle, "runId" | "recovery" | "pendingTakeover">,
  generation: number,
): Promise<{ at: Date; key: string; claimed: number; generation: number } | null> {
  enforce(gateSweep(await deps.foreignActiveRuns()));
  const key = await deps.takeover(handle.runId, generation);
  if (!key) return null;
  const at = new Date();
  handle.recovery.push({ kind: "mechanism", latencyMs: null, outcome: null });
  handle.pendingTakeover = { at, index: handle.recovery.length - 1 };
  const sweep = await deps.sweep();
  return { at, key, claimed: sweep.claimed, generation };
}

/**
 * TAKEOVER at the next open decision attempt (§5 H2, F2): at most three tries when the step
 * commits first, then the sweep at once. Returns the claim, or null when no attempt opened.
 */
export async function takeover(
  ctx: TrialContext,
  handle: TaskHandle,
  profile: Profile,
  options: { waitMs?: number } = {},
): Promise<{ at: Date; key: string; claimed: number; generation: number } | null> {
  const db = await ctx.db();
  const deps = await takeoverDeps(ctx, profile);
  let after: number | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const deadline = Date.now() + (options.waitMs ?? 10 * 60_000);
    let generation: number | null = null;
    while (Date.now() < deadline) {
      generation = await db.openDecision(handle.runId, after);
      if (generation !== null) break;
      const row = await db.run(handle.runId);
      if (!row || TERMINAL.has(row.status)) return null;
      await sleep(1_500);
    }
    if (generation === null) return null;
    const claim = await commitTakeover(deps, handle, generation);
    if (!claim) {
      after = generation;
      continue;
    }
    ctx.log("takeover", { runId: handle.runId, generation, claimed: claim.claimed });
    return claim;
  }
  return null;
}

// --- delivery and grading ---------------------------------------------------------------------

const TEXT_TYPES = /^(text\/|application\/(json|csv))/;

/** The turn's saved answer and the files it published (none unless the run completed). */
export async function turnOf(handle: Pick<TaskHandle, "client" | "threadId" | "turnId">) {
  const thread = await handle.client.thread(handle.threadId);
  if (thread.status !== 200) throw new Error(`Reading the thread answered ${thread.status}`);
  return turnReply(thread.body?.data?.messages ?? [], handle.turnId);
}

/**
 * What the run delivered: the files the turn's answer published (text decoded; PDF and DOCX kept
 * by name only), downloaded through the thread, and the answer. Drafts the run did not publish
 * (`snapshot.files` of a run that did not complete) are not deliveries and are not downloadable.
 */
export async function delivered(
  handle: Pick<TaskHandle, "client" | "threadId" | "turnId">,
): Promise<Delivered & { bytes: Map<string, Uint8Array>; published: PublishedFile[] }> {
  const turn = await turnOf(handle);
  const files: DeliveredFile[] = [];
  const bytes = new Map<string, Uint8Array>();
  for (const file of turn.files) {
    const download = await handle.client.download(handle.threadId, file.id);
    if (download.status !== 200) throw new Error(`Downloading ${file.name} answered ${download.status}`);
    bytes.set(file.name, download.bytes);
    const textual = /\.(txt|csv|md|markdown)$/i.test(file.name);
    files.push({
      name: file.name,
      ...(textual ? { mediaType: "text/plain" } : {}),
      text: textual || TEXT_TYPES.test(file.mediaType ?? "") ? new TextDecoder().decode(download.bytes) : "",
    });
  }
  return { files, answer: turn.answer, bytes, published: turn.files };
}

/** Grades a spec table (§4.4); defects start unadjudicated (F13). */
export async function gradeSpec(
  ctx: TrialContext,
  handle: TaskHandle,
  options: { expectFormat?: "csv" | "txt"; unknownPermitted?: boolean } = {},
): Promise<NonNullable<RunRecord["grade"]>> {
  const db = await ctx.db();
  const served = await db.sources(handle.runId);
  const result = gradeSpecTable(ctx.key(), await delivered(handle), served, options);
  return {
    defects: result.defects.map((d) => ({ ...d, detail: d.detail.slice(0, 500), adjudication: null })),
    inaccessible: result.inaccessible,
  };
}

/** A notes run (§4.4): the notes CSV against the document's truth and the spec table, together. */
export async function gradeNotes(
  ctx: TrialContext,
  handle: TaskHandle,
  truth: Parameters<typeof gradeNotesTable>[0],
  withDate: boolean,
): Promise<NonNullable<RunRecord["grade"]>> {
  const sent = await delivered(handle);
  const firstLine = (text: string) => text.split("\n")[0] ?? "";
  const csv = sent.files
    .filter((f) => /\.csv$/i.test(f.name))
    .sort(
      (a, b) =>
        Number(/decision/i.test(firstLine(b.text))) - Number(/decision/i.test(firstLine(a.text))) ||
        parseCsv(b.text).length - parseCsv(a.text).length,
    )[0];
  const notesDefects = csv
    ? gradeNotesTable(truth, csv.text, { withDate }).defects
    : [{ code: "file.missing" as const, page: null, detail: "No CSV of the notes was delivered." }];
  const served = await (await ctx.db()).sources(handle.runId);
  const spec = gradeSpecTable(ctx.key(), sent, served, { unknownPermitted: true });
  return {
    defects: [...notesDefects, ...spec.defects].map((d) => ({ ...d, detail: d.detail.slice(0, 500), adjudication: null })),
    inaccessible: spec.inaccessible,
  };
}

/**
 * A run that would stay "pending" for good (metrics.outcomeOf): run state, Completed or Partial,
 * a graded scenario, and no grade. The record keeps it visible; `report` refuses to call it done.
 */
export function gradeMissing(record: Pick<RunRecord, "scenario" | "status" | "state" | "grade">): boolean {
  return (
    record.state === "run" &&
    record.grade === null &&
    (record.status === "completed" || record.status === "partial") &&
    !UNGRADED_SCENARIOS.includes(record.scenario)
  );
}

// --- the record -------------------------------------------------------------------------------

export type RecordOptions = {
  grade?: () => Promise<RunRecord["grade"]>;
  /** Driver checks that failed, by name (added to the invariants). */
  checks?: readonly string[];
  exclusion?: string;
  failure?: RunRecord["failure"];
  model?: string;
  /** Measured resources the driver attributes to this run (Firecrawl credits, Workflow units). */
  resources?: Partial<RunRecord["resources"]>;
  /** The reader of each read, when the driver measured it (H1's exact split). */
  reader?: RunRecord["reads"][number]["reader"];
};

/** Builds and saves the run's record: status, attempts, reads, usage, invariants and grade. */
export async function record(ctx: TrialContext, handle: TaskHandle, options: RecordOptions = {}): Promise<RunRecord> {
  const db = await ctx.db();
  const row = await db.run(handle.runId);
  const snapshot = await handle.client.run(handle.runId);
  if (row && !TERMINAL.has(row.status)) {
    const warning = activeRunWarning(handle.runId, true);
    if (warning) ctx.say(warning);
  }
  const attempts = await db.attempts(handle.runId);
  const sources = await db.sources(handle.runId);
  const listed = new Set((handle.spec.listed ?? []).map((url) => normalizeUrl(url)));
  const invariants = (await db.invariants(handle.runId)).map((v) => `${v.invariant}:${v.violations}`);
  const units = attempts.reduce((n, a) => n + a.units, 0);
  if (handle.opsBefore !== null && handle.spec.exclusive) {
    const after = (await db.ownerOperations()).get(ctx.plan.owners[handle.spec.owner].userId!) ?? 0;
    if (sameUtcDay(handle.acceptedAt, new Date())) {
      if (after - handle.opsBefore !== units) invariants.push(`operations.day:${after - handle.opsBefore}-${units}`);
    } else handle.notes.push("operations.day not checked (crossed 00:00 UTC)");
  }
  if (handle.usageCharged !== null && handle.spec.exclusive && handle.usageCharged !== 1)
    invariants.push(`usage.charge:${handle.usageCharged}`);
  for (const id of handle.workflowIds) {
    const live = await workflowLive(ctx, id);
    if (live) invariants.push("workflow.running");
    else if (live === null) ctx.log("workflow.uninspected", { runId: handle.runId, workflow: id });
  }
  invariants.push(...handle.notes.filter((n) => n.startsWith("events.gap")));
  invariants.push(...(options.checks ?? []));

  let grade: RunRecord["grade"] = null;
  let state: RunRecord["state"] = options.exclusion ? "excluded" : options.failure ? "failed" : "run";
  let failure = options.failure ?? null;
  if (options.grade && state === "run") {
    try {
      grade = await options.grade();
    } catch (error) {
      state = "failed";
      failure = { category: "grader", note: (error instanceof Error ? error.message : "grader failed").slice(0, 300) };
    }
  }
  const budgetMs = handle.spec.budget * 60_000;
  const events = await workflowEventCount(ctx, handle.workflowIds);
  // The database's Workflow units are shared: a delta is this run's only when it ran alone.
  const workflowUnits =
    handle.unitsBefore !== null && !handle.shared && sameUtcDay(handle.acceptedAt, new Date())
      ? Math.max(0, (await db.workflowUnitsUsed()) - handle.unitsBefore)
      : 0;
  if (handle.shared) ctx.log("workflow.units", { runId: handle.runId, attributed: false });
  open.delete(handle);
  const entry: RunRecord = {
    schema: 1,
    runId: handle.runId,
    scenario: handle.spec.scenario,
    profile: handle.spec.profile,
    owner: handle.spec.owner,
    sample: handle.sample,
    pair: handle.spec.pair ?? null,
    budgetMinutes: handle.spec.budget,
    model: options.model ?? (handle.spec.profile === "down" ? "openrouter-free" : ctx.plan.primaryModel),
    accepted: true,
    status: (row?.status ?? null) as RunRecord["status"],
    state,
    exclusion: options.exclusion ?? null,
    failure,
    grade,
    interventions: interventionsOf(handle, snapshot),
    attempts: attempts.map((a) => ({
      generation: a.generation,
      operation: a.operation,
      batch: a.batch,
      startedAt: new Date(a.startedAt).toISOString(),
      finishedAt: a.finishedAt ? new Date(a.finishedAt).toISOString() : null,
      outcome: a.outcome,
      units: a.units,
      model: null,
      inputTokens: Number(a.inputTokens),
      outputTokens: Number(a.outputTokens),
    })),
    reads: sources.map((s) => ({
      url: s.url,
      status: s.status,
      readable: s.readable,
      listed: listed.has(normalizeUrl(s.url)),
      reader: options.reader ?? readerOf(handle.spec.profile),
    })),
    usage: Object.fromEntries(
      Object.entries(row?.usage ?? {}).filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] >= 0),
    ),
    resources: {
      jinaTokens: 0,
      firecrawlCredits: 0,
      sandboxSeconds: Number(row?.usage?.sandboxSeconds ?? 0),
      workflowEvents: events,
      workflowUnits,
      functionCpuHours: 0,
      functionGbHours: 0,
      ...options.resources,
    },
    timings: {
      acceptedAt: handle.acceptedAt.toISOString(),
      endedAt: row?.completedAt ? new Date(row.completedAt).toISOString() : null,
      activeMs: snapshot ? Math.max(0, budgetMs - snapshot.remainingMs) : null,
      pausedMs: handle.pausedMs,
    },
    steps: attempts
      .filter((a) => a.finishedAt)
      .map((a) => ({ durationMs: Math.max(0, new Date(a.finishedAt!).getTime() - new Date(a.startedAt).getTime()), source: "attempt" as const })),
    workflowRuns: handle.workflowIds.size,
    recovery: handle.recovery,
    naturalLoss: handle.naturalLoss,
    crossOwnerExposure: handle.crossOwnerExposure,
    invariants,
  };
  ctx.saveRecord(entry);
  if (gradeMissing(entry)) {
    ctx.log("record.ungraded", { scenario: entry.scenario, sample: entry.sample, runId: entry.runId });
    ctx.say(`${entry.scenario} sample ${entry.sample} ended ${entry.status} with no grade: it stays pending until graded or excluded.`);
  }
  return entry;
}

/** A planned sample that never became a run (refused, or the harness failed before acceptance). */
export function recordUnstarted(
  ctx: TrialContext,
  spec: Pick<TaskSpec, "scenario" | "profile" | "owner" | "budget" | "pair">,
  outcome: { exclusion?: string; failure?: NonNullable<RunRecord["failure"]> },
): RunRecord {
  const entry: RunRecord = {
    schema: 1,
    runId: randomUUID(),
    scenario: spec.scenario,
    profile: spec.profile,
    owner: spec.owner,
    sample: ctx.nextSample(spec.scenario, spec.pair ?? null),
    pair: spec.pair ?? null,
    budgetMinutes: spec.budget,
    model: ctx.plan.primaryModel,
    accepted: false,
    status: null,
    state: outcome.exclusion ? "excluded" : "failed",
    exclusion: outcome.exclusion ?? null,
    failure: outcome.failure ?? null,
    grade: null,
    interventions: { question: 0, approval: 0, pause: 0 },
    attempts: [],
    reads: [],
    usage: {},
    resources: { jinaTokens: 0, firecrawlCredits: 0, sandboxSeconds: 0, workflowEvents: 0, workflowUnits: 0, functionCpuHours: 0, functionGbHours: 0 },
    timings: { acceptedAt: null, endedAt: null, activeMs: null, pausedMs: 0 },
    steps: [],
    workflowRuns: 0,
    recovery: [],
    naturalLoss: false,
    crossOwnerExposure: 0,
    invariants: [],
  };
  ctx.saveRecord(entry);
  return entry;
}

function readerOf(profile: Profile): RunRecord["reads"][number]["reader"] {
  if (profile === "s-fc") return "mixed";
  if (profile === "s-badfc") return "jina-fallback";
  return "jina";
}

/** Owner questions, approval requests and pauses the driver did not command (F16). */
function interventionsOf(handle: TaskHandle, snapshot: RunSnapshot | null): RunRecord["interventions"] {
  let question = 0;
  let pauses = 0;
  let previous = "";
  for (const event of handle.events) {
    if (event.status === "needs_input" && previous !== "needs_input") question++;
    if (event.status === "paused" && previous !== "paused") pauses++;
    previous = event.status;
  }
  return {
    question,
    approval: snapshot?.approvals?.length ?? 0,
    pause: Math.max(0, pauses - handle.ownPauses),
  };
}

const sameUtcDay = (a: Date, b: Date) => a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);

/** Workflow events across the task's Workflow runs (metadata survives retention 0). */
async function workflowEventCount(ctx: TrialContext, ids: ReadonlySet<string>): Promise<number> {
  let total = 0;
  for (const id of ids) {
    try {
      const events = await workflowJson(["inspect", "events", "--runId", id, "--all"], ctx.plan.project);
      total += Array.isArray(events) ? events.length : Array.isArray((events as { data?: unknown[] }).data) ? (events as { data: unknown[] }).data.length : 0;
    } catch {
      ctx.log("workflow.events", { runId: id, inspected: false });
    }
  }
  return total;
}

/** Cross-owner checks (H1 step 3, H4 isolation): every read of another owner's run is 404. */
export async function crossOwnerExposure(other: AppClient, handle: TaskHandle, snapshot: RunSnapshot | null): Promise<number> {
  let exposed = 0;
  const events = await other.fetch(`/api/chat/runs/${handle.runId}/events?after=0`);
  await events.arrayBuffer();
  // The files the owner can download (published by the turn), and the run's drafts.
  const published = (await turnOf(handle).catch(() => ({ files: [] as PublishedFile[] }))).files;
  const fileIds = [...new Set([...published.map((f) => f.id), ...(snapshot?.files ?? []).map((f) => f.id)])];
  const statuses = [
    (await other.snapshot(handle.runId)).status,
    events.status,
    (await other.thread(handle.threadId)).status,
    ...(await Promise.all(fileIds.map(async (id) => (await other.download(handle.threadId, id)).status))),
  ];
  for (const status of statuses) if (status !== 404) exposed++;
  handle.crossOwnerExposure += exposed;
  return exposed;
}

// --- requests and attachments -----------------------------------------------------------------

export function canaryOf(ctx: TrialContext, kind: CanaryKind): string {
  return canary(kind, ctx.plan.canaries[kind]);
}

/** A request of WP6 §4.2 over the frozen pages and the trial's unreachable page. */
export function requestFor(ctx: TrialContext, kind: RequestKind): { text: string; listed: string[] } {
  const key = ctx.key();
  const listed = requestUrls(key.pages, key.inaccessible);
  const text = specRequest(kind, canaryOf(ctx, "REQ"), listed);
  // The driver asserts the task's own reading of the request before it is sent (§4.2).
  const facts = requestFacts(text);
  if (kind !== "edit" && (!facts.needsSources || facts.suggestedBudget === null))
    throw new Error(`The ${kind} request would not run as a sourced task`);
  if ((kind === "spec" || kind === "ask" || kind === "notes") && !facts.permission)
    throw new Error(`The ${kind} request lost its permission to mark unknowns`);
  if ((kind === "strict" || kind === "notes-strict") && facts.permission)
    throw new Error(`The ${kind} request must not permit unknowns`);
  return { text, listed };
}

/** P1's INLINE_CHAT_BYTES (841aed3 `lib/chat-file-storage.ts`): larger uploads are staged in Blob. */
export const P1_INLINE_BYTES = 128 * 1024;

/**
 * P1 stages an upload above 128 KiB at `chat-workspace/<uuid>` with no BLOB_KEY_PREFIX support,
 * which would put an unprefixed object in the shared store (WP6 §3.3). Such files go through a
 * P2 profile, which applies the prefix; P1 reads them by their stored URL.
 */
export function stagingRefusal(profile: Profile, bytes: number): string | null {
  return PROFILE_SPECS[profile].commit === "p1" && bytes > P1_INLINE_BYTES ? DRIVER_MESSAGES.stagingOnP1(profile, bytes) : null;
}

/** Uploads a notes document of `sections` sections to a thread (staged in Blob above 128 KiB). */
export async function uploadNotes(ctx: TrialContext, client: AppClient, threadId: string, sections: number, seed: string) {
  const document = notes(seed, sections, canaryOf(ctx, "DOC"));
  const bytes = new TextEncoder().encode(document.text);
  const refusal = stagingRefusal(client.profile, bytes.length);
  if (refusal) throw new Refused({ code: "stagingOnP1", message: refusal });
  const uploaded = await client.uploadChatFile(threadId, "project-notes.txt", bytes);
  if (uploaded.status !== 200 || !uploaded.id) throw new Error(`Uploading the notes answered ${uploaded.status}`);
  return { fileId: uploaded.id, notes: document, bytes };
}

/** Sandboxes the owner launched since the run started (the daily `sandbox:` bucket counts one per
 * machine, durably), when the run was the owner's only one and stayed within one UTC day. */
export async function sandboxLaunches(ctx: TrialContext, handle: TaskHandle): Promise<number | null> {
  if (handle.sandboxBefore === null || !sameUtcDay(handle.acceptedAt, new Date())) return null;
  const after = (await (await ctx.db()).ownerSandboxes()).get(ctx.plan.owners[handle.spec.owner].userId!) ?? 0;
  return Math.max(0, after - handle.sandboxBefore);
}

/**
 * The launch limit (H6 ≤ 3, H7a ≤ 3, H7b/c ≤ 4): the larger of the machines seen in cleanup rows
 * (short-lived ones can come and go between polls) and the owner's durable bucket delta.
 */
export function launchChecks(label: string, limit: number, namesSeen: number, bucketDelta: number | null): string[] {
  const launches = Math.max(namesSeen, bucketDelta ?? 0);
  return launches > limit ? [`${label}:${launches}`] : [];
}

export { sleep };
