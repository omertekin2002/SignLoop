/**
 * H3, timed workloads (WP6 §5 H3; profile `s`, `notes` + `spec`). Parts: `c` calibration (A, 30
 * min, 24 sections), `w` W30 (A, B) and W60 (E, F) concurrently on the §5 schedule (phone,
 * laptop, takeovers, steer, pause, capacity probes), `x` expiry, `r` reader fallback (`s-badfc`),
 * `f` provider failure (`down`). `--repeat` reruns a short workload with N × 1.5 sections.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { median, type RunRecord } from "@/evals/hosted/metrics";
import { notes } from "@/evals/hosted/notes";
import { probeChat, STEERS } from "@/evals/hosted/specs";
import {
  calibratedSections,
  CALIBRATION_SECTIONS,
  isShortRun,
  PAUSE_MS,
  repeatSections,
  scheduleFor,
  type Calibration,
} from "@/evals/hosted/schedule";
import { writeJson, type Owner, type Profile } from "../config";
import { optionNumber, optionString, type Options, type TrialContext } from "../context";
import { firecrawlCredits } from "../readers";
import {
  canaryOf,
  command,
  follow,
  Follower,
  gradeNotes,
  gradeSpec,
  pauseFor,
  record,
  requestFor,
  startTask,
  submitTurn,
  takeover,
  turnOf,
  uploadNotes,
  type TaskHandle,
} from "../task";
import { takeoverChecks } from "./h2";

const CALIBRATION_FILE = "h3c.json";

function calibrationPath(ctx: TrialContext) {
  return join(ctx.paths.samples, CALIBRATION_FILE);
}

function loadCalibration(ctx: TrialContext): Omit<Calibration, "budgetMinutes"> {
  const path = calibrationPath(ctx);
  if (!existsSync(path)) throw new Error("Run scenario h3 --part c (calibration) first");
  return JSON.parse(readFileSync(path, "utf8")) as Omit<Calibration, "budgetMinutes">;
}

/** One capacity probe at a time across owners, so the trial never adds to global concurrency. */
let probeLock: Promise<void> = Promise.resolve();

/** F6: 2 − h short chats admitted and streaming; a burst of 3 more where the excess gets 429
 * `busy` with Retry-After and is admitted on resend; the task keeps progressing; ≤ 25 charges. */
async function capacityProbes(ctx: TrialContext, owner: Owner, handle: TaskHandle): Promise<string[]> {
  const release = probeLock;
  let done!: () => void;
  probeLock = new Promise((resolve) => (done = resolve));
  await release;
  try {
    const checks: string[] = [];
    const db = await ctx.db();
    const held = (await db.ownerSlots()).get(ctx.plan.owners[owner].userId!) ?? 0;
    const client = ctx.client("s", owner);
    const chat = canaryOf(ctx, "CHAT");
    const intervals = handle.events.slice(1).map((e, i) => Date.parse(e.createdAt) - Date.parse(handle.events[i]!.createdAt));
    const bound = Math.max(3 * 60_000, 2 * (median(intervals) ?? 0));
    const seqBefore = handle.cursor;
    const started = Date.now();
    const first = await Promise.all(
      Array.from({ length: Math.max(0, 2 - held) }, (_, i) => submitTurn(client, { text: probeChat(chat, i), task: "short" })),
    );
    if (first.some((r) => r.status !== 200 || r.firstTextMs === null)) checks.push("probe.admitted");
    const burst = await Promise.all(
      Array.from({ length: 3 }, (_, i) => submitTurn(client, { text: probeChat(chat, 10 + i), task: "short" })),
    );
    // At most 2 − h of the burst fit beside the task's slot; the rest are refused as busy.
    const rejected = burst.filter((r) => r.status === 429);
    if (rejected.length < 1 + held) checks.push("probe.excess-admitted");
    if (burst.some((r) => r.status === 200 && r.firstTextMs === null)) checks.push("probe.stream");
    for (const refusal of rejected) {
      if (refusal.reason !== "busy" || refusal.retryAfter === null) checks.push("probe.busy");
      await new Promise((resolve) => setTimeout(resolve, (refusal.retryAfter ?? 5) * 1_000));
      const resent = await submitTurn(client, { text: probeChat(chat, 20), task: "short", threadId: refusal.threadId });
      if (resent.status !== 200) checks.push("probe.resend");
    }
    // The task's next progress event within the bound.
    while (handle.cursor === seqBefore && Date.now() - started < bound) await new Promise((r) => setTimeout(r, 5_000));
    const latest = await handle.client.eventsOnce(handle.runId, seqBefore).catch(() => null);
    if (!latest?.events.length) checks.push("probe.task-stalled");
    const used = (await client.usage()).body?.account?.used ?? 0;
    if (used > 25) checks.push(`probe.hourly:${used}`);
    ctx.log("h3.probes", { owner, held, admitted: first.length, rejected: rejected.length, checks: checks.length });
    return checks;
  } finally {
    done();
  }
}

/** One W30 or W60 workload on the §5 schedule. */
async function timed(ctx: TrialContext, owner: Owner, budget: 30 | 60, sections: number): Promise<RunRecord> {
  const client = ctx.client("s", owner);
  const threadId = await client.createThread("Trial notes");
  const seed = `${ctx.plan.trialId}:${owner}:${budget}:${sections}`;
  const notes = await uploadNotesFor(ctx, client, threadId, sections, seed);
  const request = requestFor(ctx, "notes");
  const handle = await startTask(ctx, {
    scenario: budget === 30 ? "H3.W30" : "H3.W60",
    profile: "s",
    owner,
    text: request.text,
    budget,
    threadId,
    fileIds: [notes.fileId],
    listed: request.listed,
    exclusive: true,
  });
  const db = await ctx.db();
  const budgetMs = budget * 60_000;
  const due = scheduleFor(budget);
  const doneEvents = new Set<string>();
  const phone = new Follower(ctx.client("s", owner), handle.runId);
  let phoneOpen = true;
  let checks: string[] = [];
  let lastSnapshot = 0;
  let active = 0;
  await follow(ctx, handle, {
    until: async (h) => {
      if (phoneOpen) await phone.pull();
      if (Date.now() - lastSnapshot > 30_000) {
        lastSnapshot = Date.now();
        const snapshot = await h.client.run(h.runId);
        if (snapshot) active = budgetMs - snapshot.remainingMs;
      }
      for (const event of due) {
        if (doneEvents.has(event.event) || active < event.atActiveMs) continue;
        doneEvents.add(event.event);
        ctx.log("h3.event", { runId: h.runId, event: event.event, activeMs: active });
        switch (event.event) {
          case "phone-close":
            phoneOpen = false;
            break;
          case "laptop-open": {
            const laptop = ctx.client("s", owner);
            const snapshot = await laptop.snapshot(h.runId);
            const events = await laptop.eventsOnce(h.runId, 0);
            if (snapshot.status !== 200 || !events) checks.push("laptop.open");
            break;
          }
          case "takeover":
          case "second-takeover": {
            const row = await db.run(h.runId);
            const before = (await db.sourceIds(h.runId)).map((s) => s.id);
            const claim = await takeover(ctx, h, "s");
            if (claim) checks = checks.concat(await takeoverChecks(ctx, h, claim, row?.workflowId ?? null, before));
            else checks.push(`${event.event}.none`);
            break;
          }
          case "steer":
            await command(h, { type: "steer", text: STEERS.dateColumn(canaryOf(ctx, "STEER")) }).catch(() => checks.push("steer.refused"));
            break;
          case "phone-reconnect":
            for (let i = 0; i < 20 && phone.cursor < h.cursor; i++) if (!(await phone.pull())) break;
            if (phone.gaps) checks.push(`phone.gaps:${phone.gaps}`);
            break;
          case "pause":
            await pauseFor(h, PAUSE_MS[budget]).catch(() => checks.push("pause.refused"));
            break;
          case "capacity-probes":
            checks = checks.concat(await capacityProbes(ctx, owner, h));
            break;
        }
      }
      return false;
    },
  });
  const entry = await record(ctx, handle, {
    // Completed and Partial runs are graded (a Partial one for undisclosed gaps); others ended.
    // The date column is expected only once the steer asking for it was sent.
    grade: async () =>
      handle.status === "completed" || handle.status === "partial"
        ? gradeNotes(ctx, handle, notes.notes.truth, doneEvents.has("steer") && !checks.includes("steer.refused"))
        : null,
    checks: [...checks, ...timedChecks(handle, budget)],
  });
  if (entry.timings.activeMs !== null && isShortRun(entry.timings.activeMs, budget))
    ctx.say(`${entry.scenario} for ${owner} was short (active ${Math.round(entry.timings.activeMs / 60_000)} min): repeat once with --part w --repeat.`);
  return entry;
}

/** §5 H3 pass rules on time and steps (the active-budget rule is judged in the report). */
function timedChecks(handle: TaskHandle, budget: 30 | 60): string[] {
  const checks: string[] = [];
  const wall = Date.now() - handle.acceptedAt.getTime();
  if (wall < (budget === 30 ? 25 : 50) * 60_000) checks.push("wall.short");
  if (handle.workflowIds.size < 2) checks.push("workflow.runs");
  return checks;
}

const uploadNotesFor = uploadNotes;

async function calibration(ctx: TrialContext) {
  const entry = await timedSimple(ctx, "H3c", "A", 30, CALIBRATION_SECTIONS, "notes", "s");
  const t0 = median(
    ctx
      .records()
      .filter((r) => (r.scenario === "H1" || r.scenario === "H2c") && r.timings.activeMs !== null)
      .map((r) => r.timings.activeMs!),
  );
  if (t0 === null || entry.timings.activeMs === null) throw new Error("Calibration needs H1 or H2c and H3c active times");
  const sectionBytes =
    new TextEncoder().encode(notes("calibration-size", CALIBRATION_SECTIONS, canaryOf(ctx, "DOC")).text).length /
    CALIBRATION_SECTIONS;
  const result = { t0Ms: t0, tMs: entry.timings.activeMs, calibrationCalls: Math.max(1, entry.usage.modelCalls ?? 1), sectionBytes };
  writeJson(calibrationPath(ctx), result);
  ctx.say(`H3c: T0 ${Math.round(t0 / 60_000)} min, T ${Math.round(result.tMs / 60_000)} min; N(30) ${calibratedSections({ ...result, budgetMinutes: 30 })}, N(60) ${calibratedSections({ ...result, budgetMinutes: 60 })}.`);
}

/** A notes or spec run followed to its end with no schedule (H3c, H3x, H3r, H3f). */
async function timedSimple(
  ctx: TrialContext,
  scenario: "H3c" | "H3x" | "H3r" | "H3f",
  owner: Owner,
  budget: 30 | 60,
  sections: number | null,
  kind: "notes" | "notes-strict" | "spec",
  profile: Profile,
): Promise<RunRecord> {
  const client = ctx.client(profile, owner);
  const threadId = await client.createThread("Trial notes");
  const attached = sections ? await uploadNotesFor(ctx, client, threadId, sections, `${ctx.plan.trialId}:${scenario}:${sections}`) : null;
  const request = requestFor(ctx, kind);
  const handle = await startTask(ctx, {
    scenario,
    profile,
    owner,
    text: request.text,
    budget,
    threadId,
    ...(attached ? { fileIds: [attached.fileId] } : {}),
    listed: request.listed,
    exclusive: true,
  });
  await follow(ctx, handle);
  const snapshot = await handle.client.run(handle.runId);
  const checks: string[] = [];
  if (scenario === "H3x" && snapshot?.status !== "completed") {
    // Only published files are deliveries; a run that did not complete publishes none.
    const turn = await turnOf(handle).catch(() => null);
    if ((turn?.files.length ?? 0) > 0) checks.push("h3x.unverified-file");
  }
  return record(ctx, handle, {
    grade: async () =>
      handle.status !== "completed" && handle.status !== "partial"
        ? null
        : attached
          ? gradeNotes(ctx, handle, attached.notes.truth, false)
          : gradeSpec(ctx, handle, { unknownPermitted: kind !== "notes-strict" }),
    checks,
  });
}

export async function run(ctx: TrialContext, options: Options) {
  const part = optionString(options, "part") ?? "c";
  if (part === "c") return calibration(ctx);
  if (part === "w") {
    const c = loadCalibration(ctx);
    const pick = (budget: 30 | 60) => {
      const n = optionNumber(options, `sections-${budget}`, calibratedSections({ ...c, budgetMinutes: budget }));
      return options.repeat ? repeatSections(n, c) : n;
    };
    const records = await Promise.all([
      timed(ctx, "A", 30, pick(30)),
      timed(ctx, "B", 30, pick(30)),
      timed(ctx, "E", 60, pick(60)),
      timed(ctx, "F", 60, pick(60)),
    ]);
    for (const r of records) ctx.say(`${r.scenario} ${r.owner}: ${r.status}; ${r.invariants.join(", ") || "all checks hold"}.`);
    return;
  }
  if (part === "x") {
    const r = await timedSimple(ctx, "H3x", "A", 30, 96, "notes-strict", "s");
    ctx.say(`H3x ${r.status}; ${r.invariants.join(", ") || "all checks hold"}.`);
    return;
  }
  if (part === "r") {
    const key = ctx.secrets.read("firecrawl-api-key");
    const before = await firecrawlCredits(key);
    const r = await timedSimple(ctx, "H3r", "B", 30, null, "spec", "s-badfc");
    const after = await firecrawlCredits(key);
    ctx.log("h3r.credits", { runId: r.runId, changed: before !== after });
    ctx.say(`H3r ${r.status}; Firecrawl credits ${before === after ? "unchanged" : `changed by ${before - after}`}.`);
    return;
  }
  if (part === "f") {
    const r = await timedSimple(ctx, "H3f", "E", 30, null, "spec", "down");
    ctx.say(`H3f ${r.status}; ${r.invariants.join(", ") || "all checks hold"}.`);
    return;
  }
  throw new Error("scenario h3 --part c|w|x|r|f");
}
