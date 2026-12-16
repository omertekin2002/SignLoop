// Opt-in timed trials of the persistent task worker against a disposable local PostgreSQL.
//
// Ordinary runs, CI and `bun run test:integration` skip this file. It runs only when
// SIGNLOOP_TASK_TRIAL is `quick` or `full` (see scripts/run-task-trial.sh):
//
//   quick  The same 30- and 60-minute schedules, fast-forwarded. Between worker steps, and only
//          while no attempt holds a live lease, the trial moves its own run's timestamps back
//          (started, deadline, frozen, wake, recovery and delivery times), so the database sees
//          the budget elapse.
//   full   Task budgets and pauses follow the wall clock. Allow 70 minutes with all cases
//          running concurrently. Both modes force one lease loss during a model call.
//
// SIGNLOOP_TASK_TRIAL_CASES picks cases (default `30,60,expiry`). Each case has its own owner,
// thread and run. The 30- and 60-minute cases follow one schedule, as fractions of the active
// budget used: phone locks 10%, laptop opens 20%, lease lost and reclaimed by a new scheduler
// 25%, steering 35%, phone reconnects 45%, pause 55% (3 or 5 minutes, then resume), capacity
// probes 65%, final file and answer 85%, and an independent review held until the delivery
// phase (the last 10%), then publication before the deadline. The expiry case answers at 85%
// too, but its scheduler is away until 5 seconds past the deadline, so nothing is published.
//
// The model is a scripted MockLanguageModelV4 passed to advanceTask, and the prompt, notes and
// answers are synthetic. No account, provider, web tool or network is used: sockets other than
// the disposable database's are refused, fetch throws, and provider and search keys are blank.
import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, it, vi, type ExpectStatic } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import { admissionLimits } from "../inference-policy";
import {
  claimChatAdmission,
  getChatFileForUser,
  getChatTurnByTurnId,
  saveChatFileForUser,
} from "../server-db";
import { taskSlotLimits } from "./admission";
import {
  TASK_LIMITS,
  taskTimePhase,
  type TaskBudgetMinutes,
  type TaskUsage,
} from "./budget";
import { submitCommand, type CommandSubmission } from "./commands";
import { compileGoal, instructionsFor } from "./goal";
import { canStartTask, canWork } from "./policy";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  getRunEvents,
  getRunSnapshot,
  loadWorkerRun,
  RunError,
  type Owner,
} from "./store";
import type {
  RunCommand,
  RunInput,
  RunRow,
  RunStatus,
  RunWork,
  WorkerIdentity,
} from "./types";
import { advanceTask } from "./worker";

// eslint-disable-next-line turbo/no-undeclared-env-vars -- Opt-in local trial switch, outside Turbo.
const MODE = process.env.SIGNLOOP_TASK_TRIAL ?? "";
// eslint-disable-next-line turbo/no-undeclared-env-vars -- Optional local case filter, outside Turbo.
const CASE_FILTER = process.env.SIGNLOOP_TASK_TRIAL_CASES ?? "";
const DATABASE_URL = process.env.SIGNLOOP_TEST_DATABASE_URL ?? "";
if (MODE && MODE !== "quick" && MODE !== "full")
  throw new Error("SIGNLOOP_TASK_TRIAL must be quick or full.");
if (MODE && !DATABASE_URL)
  throw new Error(
    "The task trial needs SIGNLOOP_TEST_DATABASE_URL: an empty localhost signloop_test database.",
  );
const QUICK = MODE === "quick";
const suite = MODE ? database : describe.skip;

const MINUTE = 60_000;
type Spec = {
  key: string;
  name: string;
  budget: TaskBudgetMinutes;
  /** Devices, steering, lease loss, pause and capacity probes. */
  scripted: boolean;
  /** The scheduler is away from the review until after the deadline. */
  expire: boolean;
  pauseMs: number;
  checkpoints: readonly (readonly [string, number])[];
};
const SPECS: readonly Spec[] = [
  {
    key: "30",
    name: "alpha",
    budget: 30,
    scripted: true,
    expire: false,
    pauseMs: 3 * MINUTE,
    checkpoints: [["Alpha", 10], ["Bravo", 15], ["Charlie", 20]],
  },
  {
    key: "60",
    name: "delta",
    budget: 60,
    scripted: true,
    expire: false,
    pauseMs: 5 * MINUTE,
    checkpoints: [["Delta", 12], ["Echo", 18], ["Foxtrot", 25]],
  },
  {
    key: "expiry",
    name: "golf",
    budget: 30,
    scripted: false,
    expire: true,
    pauseMs: 0,
    checkpoints: [["Golf", 5], ["Hotel", 7], ["India", 9]],
  },
];
const WANTED = (CASE_FILTER || "30,60,expiry")
  .split(",")
  .map((key) => key.trim())
  .filter(Boolean);
if (MODE)
  for (const key of WANTED)
    if (!SPECS.some((spec) => spec.key === key))
      throw new Error(`Unknown task trial case ${key}. Use 30, 60 and/or expiry.`);
const CASES = SPECS.filter((spec) => WANTED.includes(spec.key));

/** When each scripted event is due, as the fraction of the active budget used. */
const AT = {
  lock: 0.1,
  laptop: 0.2,
  takeover: 0.25,
  steer: 0.35,
  reconnect: 0.45,
  pause: 0.55,
  capacity: 0.65,
  answer: 0.85,
} as const;
/** taskTimePhase reserves the last 10% of the budget for verification and delivery. */
const DELIVERY_RESERVE = 0.1;
/** TASK_SLEEP_CAP_MS in workflows/chat-task.ts. */
const SLEEP_CAP_MS = 60 * MINUTE;
/** The hung call returns a late result after this, unless its watcher aborted it first. */
const HANG_MS = 5_000;
/** Quick mode: wall time per fast-forward slice, and task time moved per slice. */
const SLICE_MS = 20;
const SLICE_SHIFT_MS = 15_000;
const POLL_MS = QUICK ? 40 : 1_000;
const WEB_TOOLS = new Set(["search_web", "read_url", "http_get"]);
const BLANK_ENV = [
  "PRIMARY_LLM_BASE_URL",
  "PRIMARY_LLM_API_KEY",
  "PRIMARY_LLM_MODEL",
  "OPENROUTER_API_KEY",
  "OPENROUTER_BASE_URL",
  "WEB_SEARCH_PROVIDER",
  "BRAVE_SEARCH_API_KEY",
  "FIRECRAWL_API_KEY",
  "GEMINI_API_KEY",
  "JINA_API_KEY",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
  "LANGFUSE_BASE_URL",
];

// Synthetic task text. No comparison, table, price, URL, citation or account action words, so
// only the plain file checks and the independent review apply.
const STEER =
  "Also end the file with one line that gives the total of the checkpoint minutes.";
const fileName = (spec: Spec) => `trial-summary-${spec.name}.txt`;
const request = (spec: Spec) =>
  "Offline only. Only use the attached notes. List the three checkpoints from the notes with " +
  `their minutes as a numbered list. Save the list as a TXT file named trial-summary-${spec.name}.`;
const total = (spec: Spec) => spec.checkpoints.reduce((sum, [, minute]) => sum + minute, 0);
function notes(spec: Spec) {
  const lines = [`Synthetic trial notes ${spec.name}. Fictional data for a timed task trial.`];
  for (let line = 1; line <= 40; line++) {
    lines.push(
      `Line ${String(line).padStart(2, "0")}: routine filler about room layout, lighting and seating, with no checkpoint.`,
    );
    const checkpoint = spec.checkpoints[[8, 20, 32].indexOf(line)];
    if (checkpoint) lines.push(`Checkpoint ${checkpoint[0]} is planned at minute ${checkpoint[1]}.`);
  }
  return lines.join("\n");
}
function summary(spec: Spec, steered: boolean, draft?: number) {
  const lines = [
    `Checkpoints from the attached notes (${spec.name})`,
    ...spec.checkpoints.map(([name, minute], index) => `${index + 1}. ${name}: minute ${minute}`),
  ];
  if (steered) lines.push(`Total: ${total(spec)} minutes`);
  if (draft !== undefined) lines.push(`Working draft ${draft}`);
  return lines.join("\n") + "\n";
}
const answer = (spec: Spec, steered: boolean) =>
  `Trial answer ${spec.name}: the three checkpoints from the attached notes are listed in ` +
  `${fileName(spec)}${steered ? `, which ends with the total of ${total(spec)} minutes` : ""}.`;
/** Marks the hung call's late output, which must never be stored anywhere. */
const ZOMBIE = (spec: Spec) => `LATE-RESULT-${spec.name.toUpperCase()}`;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;

/** Task time: wall time plus what quick mode has fast-forwarded. */
class Clock {
  offset = 0;
  private tail: Promise<unknown> = Promise.resolve();
  now() {
    return Date.now() + this.offset;
  }
  /** Shifts, samples and commands take turns, so each reading matches its timestamp. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/** The workflow hook: a command wakes the next wakeable wait, even if it arrives during a step. */
class Wake {
  private pending = false;
  fire() {
    this.pending = true;
  }
  take() {
    const pending = this.pending;
    this.pending = false;
    return pending;
  }
}

type Review = {
  phase: string;
  fraction: number;
  forced: boolean;
  tools: string[];
  ids: string[];
  idsInPrompt: boolean;
  fileInPrompt: boolean;
  goalVersion: number;
};
type CallProbe = { taskSlots: number; first: string; second: string };
type IdleProbe = { taskSlots: number; lease: boolean; admitted: number };
type Pause = { start: number; end?: number };

class Trial {
  readonly clock = new Clock();
  readonly wake = new Wake();
  readonly problems: string[] = [];
  readonly reviews: Review[] = [];
  readonly sleeps: number[] = [];
  readonly schedulers: string[] = [];
  readonly pauses: Pause[] = [];
  readonly budgetMs: number;
  readonly notes: string;
  readonly providers: ChatProviderCandidate[];
  readonly phone: Device;
  readonly laptop: Device;
  readonly turnId = randomUUID();
  readonly startedWall = Date.now();
  owner: Owner = { userId: "", threadId: "" };
  principal = "";
  globalTaskSlots = 0;
  id = "";
  notesId = "";
  worker: WorkerIdentity = { id: "", dispatchKey: "", workflowId: "" };
  t0 = 0;
  fraction = 0;
  calls = 0;
  decisions = 0;
  answers = 0;
  steps = 0;
  idleChecks = 0;
  staleCommands = 0;
  ordinaryAdmitted = 0;
  maxDriftMs = 0;
  lowestRemaining = Number.POSITIVE_INFINITY;
  duplicateAccept = false;
  steerSeen = false;
  steerDuplicate = false;
  lockAt?: number;
  reconnectAt?: number;
  hang?: { generation: number; fraction: number; aborted: boolean; waitedMs: number };
  takeover?: Promise<WorkerIdentity | null>;
  takeoverChecks?: { rotated: boolean; oldConfirm: boolean; intruderConfirm: boolean };
  fence?: { late: string; calls: number; version: number; generation: number };
  callProbe?: CallProbe;
  idleProbe?: IdleProbe;
  pausing?: { start: number; calls: number; low: number; high: number };
  pauseReport?: { drained: boolean; status: string; claims: number; spreadMs?: number; heldMs?: number };
  stopped = false;
  halted?: string;

  constructor(readonly spec: Spec) {
    this.budgetMs = spec.budget * MINUTE;
    this.notes = notes(spec);
    this.providers = [trialModel(this)];
    this.phone = new Device(this, "phone");
    this.laptop = new Device(this, "laptop");
  }
  get label() {
    return `task trial ${this.spec.key}`;
  }
  used(remainingMs: number) {
    return 1 - remainingMs / this.budgetMs;
  }
  pausedMs(at = this.clock.now()) {
    return this.pauses.reduce((sum, pause) => sum + ((pause.end ?? at) - pause.start), 0);
  }
  problem(text: string) {
    this.problems.push(text);
    this.log(`PROBLEM ${text}`);
  }
  log(text: string) {
    console.log(`[task-trial ${this.spec.key} ${percent(this.fraction)}] ${text}`);
  }
}

/** One owner device following the run's events from a cursor, as a reconnecting client would. */
class Device {
  connected = false;
  opened = false;
  finished = false;
  cursor = 0;
  received = 0;
  replayed = 0;
  resynced = 0;
  lastStatus?: RunStatus;
  private replaying = false;
  constructor(
    private readonly t: Trial,
    readonly name: string,
  ) {}
  follow(cursor: number) {
    this.cursor = cursor;
    this.connected = true;
    this.opened = true;
  }
  async open() {
    const snapshot = await getRunSnapshot(this.t.owner.userId, this.t.id);
    if (!snapshot) throw new Error(`${this.name} could not open its owner's run.`);
    this.lastStatus = snapshot.status;
    this.follow(snapshot.lastSeq);
    this.t.log(`${this.name} opened at event ${snapshot.lastSeq}`);
  }
  disconnect() {
    this.connected = false;
  }
  reconnect() {
    this.connected = true;
    this.replaying = true;
  }
  async poll() {
    if (!this.connected) return;
    for (let page = 0; page < 64; page++) {
      let events: Awaited<ReturnType<typeof getRunEvents>>;
      try {
        events = await getRunEvents(this.t.owner.userId, this.t.id, this.cursor);
      } catch (error) {
        if (!(error instanceof RunError) || error.code !== "stale") throw error;
        // The cursor fell out of the retained events. Resume from the snapshot, as a client does.
        const snapshot = await getRunSnapshot(this.t.owner.userId, this.t.id);
        if (!snapshot) throw new Error(`${this.name} lost its owner's run.`);
        this.cursor = snapshot.lastSeq;
        this.lastStatus = snapshot.status;
        this.resynced++;
        continue;
      }
      if (!events) throw new Error(`${this.name} could not read its owner's events.`);
      for (const event of events.events) {
        if (event.seq !== this.cursor + 1)
          this.t.problem(`${this.name} received event ${event.seq} after ${this.cursor}.`);
        this.cursor = event.seq;
        this.lastStatus = event.status;
        this.received++;
        if (this.replaying) this.replayed++;
      }
      this.finished = events.finished && this.cursor === events.lastSeq;
      if (events.events.length < 128) break;
    }
    this.replaying = false;
  }
}

// ---------------------------------------------------------------------------------------------
// The scripted model

type CallOptions = Parameters<MockLanguageModelV4["doGenerate"]>[0];
type GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;
type ToolCall = { name: string; input: unknown };
type Output = string | readonly ToolCall[];
type Seen = { tools: string[]; prompt: string; phase: string; steered: boolean; fraction: number };
const USAGE = {
  inputTokens: { total: 120, noCache: 100, cacheRead: 20, cacheWrite: undefined },
  outputTokens: { total: 30, text: 10, reasoning: 20 },
};

function respond(output: Output): GenerateResult {
  if (typeof output === "string")
    return {
      content: [{ type: "text", text: output }],
      finishReason: { unified: "stop", raw: undefined },
      usage: USAGE,
      warnings: [],
    };
  return {
    content: output.map((call) => ({
      type: "tool-call" as const,
      toolCallId: "call-" + randomUUID(),
      toolName: call.name,
      input: JSON.stringify(call.input),
    })),
    finishReason: { unified: "tool-calls", raw: undefined },
    usage: USAGE,
    warnings: [],
  };
}

function trialModel(t: Trial): ChatProviderCandidate {
  return {
    kind: "language-model",
    provider: "trial",
    model: "trial-stub",
    languageModel: new MockLanguageModelV4({
      provider: "trial",
      modelId: "trial-stub",
      doGenerate: async (options) => respond(await script(t, options)),
    }),
  };
}

/** Problems are recorded, never thrown here, so the worker's own handling stays observable. */
async function script(t: Trial, options: CallOptions): Promise<Output> {
  t.calls++;
  const run = await loadWorkerRun(t.worker);
  if (!run) {
    t.problem("A model call arrived for a scheduler that no longer holds the run.");
    return "Unexpected call.";
  }
  const seen: Seen = {
    tools: (options.tools ?? []).map((tool) => tool.name),
    prompt: JSON.stringify(options.prompt),
    phase: taskTimePhase(run.remainingMs, t.spec.budget),
    steered: run.work.amendments.length > 0,
    fraction: t.used(run.remainingMs),
  };
  return seen.tools.includes("submit_review")
    ? review(t, options, run, seen)
    : decide(t, options, run, seen);
}

function review(t: Trial, options: CallOptions, run: RunRow, seen: Seen): Output {
  // The authoritative rubric, compiled from the authenticated request and its amendments.
  const ids = compileGoal(instructionsFor(run)).map((requirement) => requirement.id);
  const lastLine = summary(t.spec, seen.steered).trim().split("\n").at(-1)!;
  const choice = options.toolChoice;
  t.reviews.push({
    phase: seen.phase,
    fraction: seen.fraction,
    forced:
      choice?.type === "required" ||
      (choice?.type === "tool" && choice.toolName === "submit_review"),
    tools: seen.tools,
    ids,
    idsInPrompt: ids.every((id) => seen.prompt.includes(id)),
    fileInPrompt: seen.prompt.includes(lastLine),
    goalVersion: run.goalVersion,
  });
  t.log(`independent review in the ${seen.phase} phase`);
  return [
    {
      name: "submit_review",
      input: {
        items: ids.map((requirementId) => ({
          requirementId,
          status: "passed",
          feedback: "The saved list and its file match this requirement and the attached notes.",
          sourceIds: [],
        })),
      },
    },
  ];
}

async function decide(t: Trial, options: CallOptions, run: RunRow, seen: Seen): Promise<Output> {
  const offered = seen.tools.filter((name) => WEB_TOOLS.has(name));
  if (offered.length) t.problem(`A decision was offered web tools: ${offered.join(", ")}.`);
  if (seen.phase !== "work")
    t.problem(`A decision ran in the ${seen.phase} phase at ${percent(seen.fraction)}.`);
  if (seen.steered && seen.prompt.includes(STEER)) t.steerSeen = true;
  t.decisions++;
  if (t.spec.scripted && !t.hang && seen.fraction >= AT.takeover) return hang(t, options, run);
  if (t.spec.scripted && !t.callProbe && seen.fraction >= AT.capacity)
    t.callProbe = await probeDuringCall(t);
  const fileId = run.input.files[0]!.id;
  if (!(await readThisGoal(t, run.goalVersion))) return [{ name: "read_file", input: { fileId } }];
  if (seen.fraction >= AT.answer) {
    const final = summary(t.spec, seen.steered);
    if (!(await savedFinal(t, final))) {
      if (!seen.tools.includes("create_file")) t.problem("create_file was not offered for the final file.");
      return [{ name: "create_file", input: { name: fileName(t.spec), format: "txt", content: final } }];
    }
    t.answers++;
    t.log("answering");
    return answer(t.spec, seen.steered);
  }
  // Distinct work at every step: new passages, a changed checklist or a new draft revision.
  const k = t.decisions;
  if (k % 3 === 0)
    return [{ name: "read_file", input: { fileId, offset: (k * 97) % t.notes.length } }];
  if (k % 3 === 1 || !seen.tools.includes("create_file"))
    return [
      {
        name: "update_plan",
        input: {
          items: [
            { text: `Find the three checkpoints in the notes (pass ${k})`, status: "in_progress" },
            { text: `Save ${fileName(t.spec)}`, status: "pending" },
          ],
        },
      },
    ];
  return [
    {
      name: "create_file",
      input: { name: fileName(t.spec), format: "txt", content: summary(t.spec, seen.steered, k) },
    },
  ];
}

/** The scheduler holding this call loses its lease while the call hangs. */
async function hang(t: Trial, options: CallOptions, run: RunRow): Promise<Output> {
  const started = Date.now();
  const hung = { generation: run.generation, fraction: t.used(run.remainingMs), aborted: false, waitedMs: 0 };
  t.hang = hung;
  t.log(`a model call hangs; generation ${run.generation} loses its lease`);
  t.takeover = forceTakeover(t, t.worker, run.generation).catch((error: unknown) => {
    t.problem(`The takeover failed: ${message(error)}`);
    return null;
  });
  hung.aborted = await abortedWithin(options.abortSignal, HANG_MS);
  hung.waitedMs = Date.now() - started;
  if (hung.aborted) throw new Error("The hung call was aborted.", { cause: options.abortSignal?.reason });
  // A late result that the generation fence must discard.
  return `${ZOMBIE(t.spec)} ${answer(t.spec, false)}`;
}

function abortedWithin(signal: AbortSignal | undefined, ms: number) {
  return new Promise<boolean>((resolve) => {
    if (signal?.aborted) {
      resolve(true);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function readThisGoal(t: Trial, goalVersion: number) {
  const { rowCount } = await db().query(
    `SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND tool='read_file' AND state='succeeded'
       AND goal_version=$2 LIMIT 1`,
    [t.id, goalVersion],
  );
  return Boolean(rowCount);
}

async function savedFinal(t: Trial, content: string) {
  const { rowCount } = await db().query(
    `SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND tool='create_file' AND state='succeeded'
       AND input_json->>'content'=$2 LIMIT 1`,
    [t.id, content],
  );
  return Boolean(rowCount);
}

// ---------------------------------------------------------------------------------------------
// Database views the trial uses to observe and steer its own run

type Peek = {
  status: RunStatus;
  next: RunWork["next"];
  version: number;
  generation: number;
  finished: boolean;
  leaseLive: boolean;
  slotPending: boolean;
  frozen: boolean;
  remainingMs: number;
  untilDeadlineMs: number;
  message: string;
};
async function peek(t: Trial): Promise<Peek> {
  const { rows } = await db().query<Peek>(
    `SELECT status, work_json->>'next' AS next, state_version AS version, lease_generation AS generation,
       completed_at IS NOT NULL AS finished, coalesce(lease_until > clock_timestamp(), false) AS "leaseLive",
       slot_token IS NOT NULL AND coalesce(lease_until <= clock_timestamp(), false) AS "slotPending",
       frozen_at IS NOT NULL AS frozen,
       greatest(0, extract(epoch FROM (deadline_at - coalesce(frozen_at, completed_at, clock_timestamp()))) * 1000)::integer AS "remainingMs",
       (extract(epoch FROM (deadline_at - clock_timestamp())) * 1000)::float8 AS "untilDeadlineMs",
       last_message AS message
     FROM chat_runs WHERE id=$1`,
    [t.id],
  );
  const row = rows[0];
  if (!row) throw new Error(`${t.label}: the run disappeared.`);
  t.fraction = t.used(row.remainingMs);
  return row;
}
const state = (t: Trial, row: Peek) =>
  `${row.status}/${row.next} at ${percent(t.used(row.remainingMs))}: ${row.message}`;

async function slots(t: Trial) {
  const { rows } = await db().query<{ own: number; service: number }>(
    `SELECT count(*) FILTER (WHERE principal=$1)::integer AS own, count(*)::integer AS service
     FROM chat_admissions WHERE slot_kind='task' AND expires_at > clock_timestamp()`,
    [t.principal],
  );
  return rows[0]!;
}

/** Quick mode: let `ms` of task time pass for this run, never during a live lease. */
async function shift(t: Trial, ms: number) {
  const step = Math.ceil(ms);
  if (step <= 0) return;
  await t.clock.exclusive(async () => {
    const { rowCount } = await db().query(
      `UPDATE chat_runs SET started_at=started_at-$2::integer*interval '1 millisecond',
         deadline_at=deadline_at-$2::integer*interval '1 millisecond',
         frozen_at=frozen_at-$2::integer*interval '1 millisecond',
         next_wake_at=next_wake_at-$2::integer*interval '1 millisecond',
         recover_at=recover_at-$2::integer*interval '1 millisecond',
         delivery_until=delivery_until-$2::integer*interval '1 millisecond'
       WHERE id=$1 AND completed_at IS NULL AND (lease_until IS NULL OR lease_until <= clock_timestamp())`,
      [t.id, step],
    );
    if (rowCount) t.clock.offset += step;
  });
}

/** A scheduler's wait: `ms` of task time, ended early by a command when wakeable. */
async function pass(t: Trial, ms: number, wakeable: boolean) {
  const end = t.clock.now() + Math.max(0, ms);
  while (t.clock.now() < end && !t.halted) {
    if (wakeable && t.wake.take()) return;
    if (QUICK) await shift(t, Math.min(SLICE_SHIFT_MS, end - t.clock.now()));
    await sleep(QUICK ? SLICE_MS : Math.max(1, Math.min(250, end - t.clock.now())));
  }
}

async function until(check: () => Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(50);
  }
  return check();
}

// ---------------------------------------------------------------------------------------------
// The scheduler: what workflows/chat-task.ts does, with providers injected

async function dispatch(t: Trial): Promise<WorkerIdentity> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const claim = (await claimDispatches(t.id))[0];
    if (claim) {
      if (claim.terminal) throw new Error(`${t.label}: the first dispatch was already terminal.`);
      const worker = {
        id: claim.id,
        dispatchKey: claim.dispatchKey,
        workflowId: `trial-${t.spec.name}-${randomUUID()}`,
      };
      if (!(await confirmDispatch(worker)))
        throw new Error(`${t.label}: the scheduler could not register.`);
      t.schedulers.push(worker.workflowId);
      return worker;
    }
    await sleep(50);
  }
  throw new Error(`${t.label}: no dispatch became due.`);
}

/** Run before any wait: a waiting task holds no slot. */
async function checkIdle(t: Trial, reason: string) {
  const row = await peek(t);
  if (row.leaseLive || row.slotPending) return;
  const { own } = await slots(t);
  if (own) t.problem(`${own} task slot(s) stayed held with no live lease during ${reason}.`);
  t.idleChecks++;
}

async function schedule(t: Trial) {
  t.worker = await dispatch(t);
  const B = t.budgetMs;
  const hardStop = t.clock.now() + B + t.spec.pauseMs + 20 * MINUTE;
  let pacedVersion = -1;
  let idle = 0;
  for (;;) {
    if (t.halted) throw new Error(`${t.label}: ${t.halted}`);
    const row = await peek(t);
    if (row.finished) return;
    if (t.clock.now() > hardStop)
      throw new Error(`${t.label}: still running past the hard stop (${state(t, row)}).`);
    const used = t.used(row.remainingMs);
    if (row.next === "review" && !row.leaseLive && !row.frozen) {
      // Review only inside the delivery phase; the expiry case's scheduler is away past the deadline.
      const target = t.spec.expire ? -5_000 : B * DELIVERY_RESERVE - 2_000;
      const hold = row.untilDeadlineMs - target;
      if (hold > 0) {
        t.log(t.spec.expire ? "scheduler away until after the deadline" : "holding the review for delivery");
        await checkIdle(t, "the review hold");
        await pass(t, hold, false);
        continue;
      }
    } else if (
      (row.next === "decide" || row.next === "act") &&
      !row.leaseLive &&
      !row.frozen &&
      row.version !== pacedVersion &&
      used < AT.answer
    ) {
      // Controlled intermittent waits between checkpoints, so work spans the budget honestly.
      pacedVersion = row.version;
      await checkIdle(t, "a pacing wait");
      if (t.spec.scripted && !t.idleProbe && used >= AT.capacity) t.idleProbe = await probeIdle(t);
      await pass(t, Math.min(B / 30, (AT.answer - used) * B), true);
      continue;
    }
    const calls = t.calls;
    const result = await advanceTask(t.worker, { providers: t.providers });
    t.steps++;
    if (t.takeover) {
      await completeTakeover(t);
      continue;
    }
    const after = await peek(t);
    if (result.state === "done") {
      if (after.finished) return;
      throw new Error(`${t.label}: the worker stopped before the run finished (${state(t, after)}).`);
    }
    if (result.state === "sleep") {
      idle = 0;
      t.sleeps.push(result.delayMs);
      if (!after.leaseLive) await checkIdle(t, "a worker sleep");
      await pass(t, Math.min(result.delayMs, SLEEP_CAP_MS), true);
      continue;
    }
    idle = after.version === row.version && t.calls === calls ? idle + 1 : 0;
    if (idle > 30)
      throw new Error(`${t.label}: the worker kept advancing without progress (${state(t, after)}).`);
  }
}

/** What a frozen or lost scheduler looks like to the database: its attempt's lease lapses,
 * recovery claims the run again and a new workflow registers under a rotated key. */
async function forceTakeover(t: Trial, old: WorkerIdentity, generation: number) {
  const expired = await db().query(
    `UPDATE chat_runs SET lease_until=CASE WHEN slot_token IS NULL THEN NULL ELSE clock_timestamp()-interval '1 second' END,
       recover_at=clock_timestamp()-interval '1 second', delivery_until=NULL
     WHERE id=$1 AND lease_generation=$2 AND completed_at IS NULL`,
    [t.id, generation],
  );
  if (expired.rowCount !== 1) throw new Error("the hung attempt was no longer current");
  const claims = await claimDispatches(t.id);
  const claim = claims[0];
  if (claims.length !== 1 || !claim || claim.terminal)
    throw new Error(`expected one live dispatch, got ${JSON.stringify(claims)}`);
  const replacement = {
    id: claim.id,
    dispatchKey: claim.dispatchKey,
    workflowId: `trial-${t.spec.name}-${randomUUID()}`,
  };
  if (!(await confirmDispatch(replacement))) throw new Error("the new scheduler could not register");
  t.takeoverChecks = {
    rotated: replacement.dispatchKey !== old.dispatchKey,
    oldConfirm: await confirmDispatch(old),
    intruderConfirm: await confirmDispatch({ ...replacement, workflowId: `trial-${t.spec.name}-intruder` }),
  };
  t.schedulers.push(replacement.workflowId);
  return replacement;
}

/** The old scheduler wakes after losing its lease: it must stop without a call or a write. */
async function completeTakeover(t: Trial) {
  const old = t.worker;
  const replacement = await t.takeover;
  t.takeover = undefined;
  if (!replacement) throw new Error(`${t.label}: ${t.problems.join(" ")}`);
  const before = await peek(t);
  const calls = t.calls;
  const late = await advanceTask(old, { providers: t.providers });
  const after = await peek(t);
  t.fence = {
    late: late.state,
    calls: t.calls - calls,
    version: after.version - before.version,
    generation: after.generation - before.generation,
  };
  t.worker = replacement;
  t.log(`a new scheduler took over; the old call was ${t.hang?.aborted ? "aborted" : "fenced"}`);
}

/** Inside a model call: the task holds one of the account's two slots, ordinary chat the other. */
async function probeDuringCall(t: Trial): Promise<CallProbe> {
  const { own } = await slots(t);
  const limits = admissionLimits(t.owner.userId);
  const first = await claimChatAdmission(limits);
  const second = await claimChatAdmission(limits);
  for (const claim of [first, second])
    if ("release" in claim) {
      t.ordinaryAdmitted++;
      await claim.release();
    }
  const probe = {
    taskSlots: own,
    first: "release" in first ? "admitted" : first.reason,
    second: "release" in second ? "admitted" : second.reason,
  };
  t.log(`ordinary chat during a call: ${JSON.stringify(probe)}`);
  return probe;
}

/** Between steps: the waiting task holds nothing, so both of the account's slots are free. */
async function probeIdle(t: Trial): Promise<IdleProbe> {
  const row = await peek(t);
  const { own } = await slots(t);
  const limits = admissionLimits(t.owner.userId);
  const claims = [await claimChatAdmission(limits), await claimChatAdmission(limits)];
  let admitted = 0;
  for (const claim of claims)
    if ("release" in claim) {
      admitted++;
      await claim.release();
    }
  t.ordinaryAdmitted += admitted;
  const probe = { taskSlots: own, lease: row.leaseLive, admitted };
  t.log(`ordinary chat during a wait: ${JSON.stringify(probe)}`);
  return probe;
}

// ---------------------------------------------------------------------------------------------
// The owner: two devices, commands and a monitor

async function sample(t: Trial) {
  return t.clock.exclusive(async () => {
    const row = await peek(t);
    const { own, service } = await slots(t);
    const at = t.clock.now();
    if (own > 1) t.problem(`The owner held ${own} task slots.`);
    if (service > t.globalTaskSlots)
      t.problem(`The service held ${service} task slots, over its cap of ${t.globalTaskSlots}.`);
    if (!row.finished && row.remainingMs > 0) {
      if (row.remainingMs > t.lowestRemaining + 1_000)
        t.problem(`Remaining time rose from ${t.lowestRemaining} to ${row.remainingMs} ms.`);
      t.lowestRemaining = Math.min(t.lowestRemaining, row.remainingMs);
      const expected = t.budgetMs - (at - t.t0 - t.pausedMs(at));
      t.maxDriftMs = Math.max(t.maxDriftMs, Math.abs(row.remainingMs - expected));
      if (t.pausing) {
        t.pausing.low = Math.min(t.pausing.low, row.remainingMs);
        t.pausing.high = Math.max(t.pausing.high, row.remainingMs);
      }
    }
    return row;
  });
}

async function command(t: Trial, device: string, action: RunCommand) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const snapshot = await getRunSnapshot(t.owner.userId, t.id);
    if (!snapshot) throw new Error(`${t.label}: the owner could not read the run.`);
    const submission: CommandSubmission = {
      commandId: randomUUID(),
      expectedVersion: snapshot.version,
      action,
    };
    try {
      const sent = await t.clock.exclusive(async () => {
        const receipt = await submitCommand(t.owner.userId, t.id, submission);
        return { submission, receipt, at: t.clock.now() };
      });
      t.wake.fire();
      t.log(`${device} sent ${action.type}`);
      return sent;
    } catch (error) {
      // A step committed between the snapshot and the command. Reread and resend.
      if (!(error instanceof RunError) || error.code !== "stale") throw error;
      t.staleCommands++;
      await sleep(20);
    }
  }
  throw new Error(`${t.label}: ${action.type} stayed stale.`);
}

async function steer(t: Trial) {
  const sent = await command(t, "laptop", { type: "steer", text: STEER });
  const again = await submitCommand(t.owner.userId, t.id, sent.submission);
  t.steerDuplicate =
    again.duplicate && again.seq === sent.receipt.seq && again.appliedVersion === sent.receipt.appliedVersion;
}

async function pause(t: Trial) {
  const sent = await command(t, "phone", { type: "pause" });
  t.pauses.push({ start: sent.at });
  // A call in flight is aborted by its watcher within about two seconds.
  const drained = await until(async () => {
    const row = await peek(t);
    return !row.leaseLive && (await slots(t)).own === 0;
  }, 30_000);
  const row = await peek(t);
  const claims = await claimDispatches(t.id);
  t.pauseReport = { drained, status: row.status, claims: claims.length };
  t.pausing = {
    start: sent.at,
    calls: t.calls,
    low: Number.POSITIVE_INFINITY,
    high: Number.NEGATIVE_INFINITY,
  };
}

async function resume(t: Trial) {
  const pausing = t.pausing!;
  if (t.calls !== pausing.calls) t.problem(`${t.calls - pausing.calls} model call(s) ran while paused.`);
  const sent = await command(t, "laptop", { type: "resume" });
  t.pauses.at(-1)!.end = sent.at;
  t.pauseReport = {
    ...t.pauseReport!,
    spreadMs: pausing.high - pausing.low,
    heldMs: sent.at - pausing.start,
  };
  t.pausing = undefined;
}

async function observe(t: Trial) {
  const { phone, laptop } = t;
  const done = new Set<string>();
  const once = (key: string, due: boolean) => {
    if (!due || done.has(key)) return false;
    done.add(key);
    return true;
  };
  phone.follow(0);
  try {
    for (;;) {
      const row = await sample(t);
      await phone.poll();
      await laptop.poll();
      if (row.finished || t.stopped) break;
      const f = t.fraction;
      if (once("laptop", f >= AT.laptop)) await laptop.open();
      if (t.spec.scripted) {
        if (once("lock", f >= AT.lock)) {
          phone.disconnect();
          t.lockAt = f;
          t.log("phone locked");
        }
        if (once("steer", f >= AT.steer)) await steer(t);
        if (once("reconnect", f >= AT.reconnect)) {
          phone.reconnect();
          t.reconnectAt = f;
          t.log("phone reconnected");
        }
        if (once("pause", f >= AT.pause)) await pause(t);
        if (t.pausing && t.clock.now() - t.pausing.start >= t.spec.pauseMs) await resume(t);
      }
      await sleep(POLL_MS);
    }
    if (!phone.connected) phone.reconnect();
    await phone.poll();
    if (laptop.opened) await laptop.poll();
  } catch (error) {
    t.halted = `the owner's devices failed: ${message(error)}`;
    throw error;
  }
}

async function startTrial(spec: Spec) {
  const t = new Trial(spec);
  t.owner = await taskOwner();
  const limits = admissionLimits(t.owner.userId);
  t.principal = limits.principal;
  t.globalTaskSlots = taskSlotLimits(limits).globalTaskConcurrency;
  if (!canStartTask(t.owner.userId)) throw new Error(`${t.label}: the enrolled owner cannot start a task.`);
  const data = Buffer.from(t.notes);
  const file = await saveChatFileForUser({
    ...t.owner,
    data,
    file: { id: randomUUID(), name: `trial-notes-${spec.name}.txt`, mediaType: "text/plain", text: t.notes, size: data.length },
  });
  if (!file) throw new Error(`${t.label}: the notes were not saved.`);
  t.notesId = file.id;
  const input: RunInput = { text: request(spec), files: [file], budgetMinutes: spec.budget };
  const accepted = await acceptRun(t.owner, t.turnId, input);
  if (!("id" in accepted) || accepted.duplicate) throw new Error(`${t.label}: the task was not accepted.`);
  t.id = accepted.id;
  const stored = await db().query<{ input: RunInput }>("SELECT input_json AS input FROM chat_runs WHERE id=$1", [t.id]);
  const again = await acceptRun(t.owner, t.turnId, stored.rows[0]!.input);
  t.duplicateAccept = "id" in again && again.id === t.id && again.duplicate;
  await t.clock.exclusive(async () => {
    const snapshot = await getRunSnapshot(t.owner.userId, t.id);
    if (!snapshot) throw new Error(`${t.label}: the owner could not read the new run.`);
    t.t0 = t.clock.now() - (t.budgetMs - snapshot.remainingMs);
    t.lowestRemaining = snapshot.remainingMs;
  });
  t.log(`accepted a ${spec.budget}-minute task in ${MODE} mode`);
  return t;
}

async function runTrial(t: Trial) {
  const scheduler = schedule(t).finally(() => {
    t.stopped = true;
  });
  await Promise.all([scheduler, observe(t)]);
}

// ---------------------------------------------------------------------------------------------
// The outcome

type NetworkGuard = { blocked: string[]; restore: () => void };

async function verifyTrial(t: Trial, expect: ExpectStatic, stranger: Owner, guard: NetworkGuard) {
  const { spec, owner } = t;
  const run = (
    await db().query<{
      status: RunStatus;
      goalVersion: number;
      work: RunWork;
      usage: TaskUsage;
      leaseUntil: Date | null;
      slot: string | null;
      beforeDeadline: boolean;
      spanMs: number;
    }>(
      `SELECT status, goal_version AS "goalVersion", work_json AS work, usage_json AS usage,
         lease_until AS "leaseUntil", slot_token AS slot, completed_at < deadline_at AS "beforeDeadline",
         (extract(epoch FROM (deadline_at - started_at)) * 1000)::float8 AS "spanMs"
       FROM chat_runs WHERE id=$1`,
      [t.id],
    )
  ).rows[0]!;
  const counts = (
    await db().query<{
      runs: number;
      files: number;
      openActions: number;
      openAttempts: number;
      charges: number;
      zombie: number;
    }>(
      `SELECT (SELECT count(*) FROM chat_runs WHERE thread_id=$2)::integer AS runs,
         (SELECT count(*) FROM chat_files WHERE thread_id=$2)::integer AS files,
         (SELECT count(*) FROM chat_run_actions WHERE run_id=$1
            AND state IN ('pending','executing','proposed','unknown'))::integer AS "openActions",
         (SELECT count(*) FROM chat_run_attempts WHERE run_id=$1 AND outcome IS NULL)::integer AS "openAttempts",
         (SELECT coalesce(sum(requests),0) FROM chat_request_budgets WHERE bucket=$3)::integer AS charges,
         ((SELECT count(*) FROM chat_runs WHERE id=$1
              AND (work_json::text LIKE $4 OR coalesce(previous_work::text,'') LIKE $4))
          + (SELECT count(*) FROM chat_run_actions WHERE run_id=$1
              AND (input_json::text LIKE $4 OR coalesce(result_json::text,'') LIKE $4))
          + (SELECT count(*) FROM chat_run_files WHERE run_id=$1 AND text_content LIKE $4)
          + (SELECT count(*) FROM chat_threads WHERE id=$2 AND coalesce(plan_json::text,'') LIKE $4)
          + (SELECT count(*) FROM chat_messages WHERE thread_id=$2 AND content LIKE $4))::integer AS zombie`,
      [t.id, owner.threadId, t.principal, `%${ZOMBIE(spec)}%`],
    )
  ).rows[0]!;
  const messages = (
    await db().query<{ role: string; content: string }>(
      "SELECT role, content FROM chat_messages WHERE thread_id=$1 ORDER BY position, created_at",
      [owner.threadId],
    )
  ).rows;
  const { own } = await slots(t);
  const pausedMs = t.pausedMs();
  const pair = spec.expire ? null : await getChatTurnByTurnId(owner.userId, owner.threadId, t.turnId);
  const published = pair?.[1]?.files ?? [];
  const publishedFile = published[0]
    ? await getChatFileForUser(owner.userId, owner.threadId, published[0].id)
    : null;

  console.log(
    "TASK_TRIAL " +
      JSON.stringify({
        case: spec.key,
        mode: MODE,
        budgetMinutes: spec.budget,
        status: run.status,
        wallSeconds: Math.round((Date.now() - t.startedWall) / 1000),
        taskMinutes: Math.round(((t.clock.now() - t.t0) / MINUTE) * 10) / 10,
        pausedMinutes: Math.round((pausedMs / MINUTE) * 10) / 10,
        steps: t.steps,
        modelCalls: t.calls,
        decisions: t.decisions,
        reviews: t.reviews.map((r) => `${r.phase}@${percent(r.fraction)}`),
        sleeps: t.sleeps.length,
        staleCommands: t.staleCommands,
        maxDriftMs: Math.round(t.maxDriftMs),
        schedulers: t.schedulers.length,
        hang: t.hang,
        fence: t.fence,
        pause: t.pauseReport,
        probes: { call: t.callProbe, idle: t.idleProbe },
        phone: { received: t.phone.received, replayed: t.phone.replayed, resynced: t.phone.resynced },
        problems: t.problems,
      }),
  );

  // Nothing went wrong along the way, and nothing left the machine.
  expect(t.problems, t.label).toEqual([]);
  expect(guard.blocked, "blocked network attempts").toEqual([]);
  expect(t.duplicateAccept, "a repeated submission is the same task").toBe(true);

  // Exactly one admission and one turn: one run, one charge, one user/assistant pair.
  expect(counts.runs).toBe(1);
  expect(counts.charges, "account charges: the task plus admitted ordinary chats").toBe(1 + t.ordinaryAdmitted);
  expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(messages[0]!.content).toContain(request(spec));

  // Nothing is left held or open.
  expect(own).toBe(0);
  expect(run.leaseUntil).toBeNull();
  expect(run.slot).toBeNull();
  expect(counts.openAttempts).toBe(0);
  expect(counts.openActions).toBe(0);
  for (const key of Object.keys(TASK_LIMITS) as (keyof TaskUsage)[])
    expect(run.usage[key], `usage.${key}`).toBeLessThanOrEqual(TASK_LIMITS[key]);
  expect(t.idleChecks, "waits checked for held slots").toBeGreaterThan(0);

  // Time progressed as the database says: remaining time tracked the clock, minus pauses.
  expect(t.maxDriftMs, "remaining time against the trial clock").toBeLessThanOrEqual(10_000);
  expect(Math.abs(run.spanMs - (t.budgetMs + pausedMs)), "deadline span is budget plus pauses").toBeLessThanOrEqual(5_000);

  // Devices: the phone followed from the first event; both saw the end.
  for (const device of [t.phone, t.laptop]) {
    expect(device.opened, `${device.name} opened`).toBe(true);
    expect(device.finished, `${device.name} reached the last event`).toBe(true);
    expect(device.lastStatus, `${device.name} final status`).toBe(run.status);
  }

  // Another owner sees nothing.
  expect(await getRunSnapshot(stranger.userId, t.id)).toBeNull();
  expect(await getRunEvents(stranger.userId, t.id, 0)).toBeNull();
  expect(await getChatFileForUser(stranger.userId, owner.threadId, t.notesId)).toBeNull();

  if (spec.expire) {
    // Answered in time, but never reviewed: expiry publishes no candidate and no file.
    expect(["partial", "blocked"]).toContain(run.status);
    expect(run.beforeDeadline).toBe(false);
    expect(t.answers, "an answer was ready before the deadline").toBeGreaterThan(0);
    expect(t.reviews).toHaveLength(0);
    expect(messages[1]!.content).not.toContain("Trial answer");
    expect(counts.files, "only the notes in the thread").toBe(1);
    return;
  }

  // Completed in the delivery phase, before the deadline, with the steered goal.
  expect(run.status).toBe("completed");
  expect(run.beforeDeadline).toBe(true);
  expect(run.goalVersion).toBe(2);
  expect(run.work.amendments).toEqual([STEER]);
  expect(messages[0]!.content).toContain(STEER);
  expect(pair).toHaveLength(2);
  expect(pair![1]!.content).toBe(
    answer(spec, true) +
      "\n\n_Reviewed for:_ `Offline only.` · `List the three checkpoints from the notes with their minutes as a numbered list.` · `Also end the file with one line that gives the total of the checkpoint minutes.`",
  );
  expect(published).toHaveLength(1);
  expect(publishedFile?.data.toString("utf8")).toBe(summary(spec, true));
  expect(await getChatFileForUser(stranger.userId, owner.threadId, published[0]!.id)).toBeNull();
  expect(counts.files, "the notes and the published file").toBe(2);
  const requirements = compileGoal([request(spec), STEER]).map((requirement) => requirement.id);
  const lastReview = t.reviews.at(-1);
  expect(lastReview).toMatchObject({
    phase: "delivery",
    forced: true,
    tools: ["submit_review"],
    idsInPrompt: true,
    fileInPrompt: true,
    goalVersion: 2,
  });
  expect(lastReview!.ids).toEqual(requirements);
  expect(run.work.requirements.map((requirement) => requirement.id)).toEqual(requirements);
  const snapshot = (await getRunSnapshot(owner.userId, t.id))!;
  expect(snapshot.requirements.map((requirement) => requirement.checked)).toEqual(requirements.map(() => true));
  expect(t.steerSeen, "the steered text reached a decision").toBe(true);
  expect(t.steerDuplicate, "a repeated steer returns its receipt").toBe(true);

  // Lease lost mid-call, reclaimed by a new scheduler; the old one was fenced.
  expect(t.schedulers).toHaveLength(2);
  expect(t.hang).toMatchObject({ aborted: true });
  expect(t.takeoverChecks).toEqual({ rotated: true, oldConfirm: false, intruderConfirm: false });
  expect(t.fence).toEqual({ late: "done", calls: 0, version: 0, generation: 0 });
  const hungAttempt = await db().query<{ outcome: string }>(
    "SELECT outcome FROM chat_run_attempts WHERE run_id=$1 AND generation=$2",
    [t.id, t.hang!.generation],
  );
  expect(hungAttempt.rows.map((row) => row.outcome)).toEqual(["uncertain"]);
  expect(counts.zombie, "the late result was never stored").toBe(0);

  // Paused by the owner: drained, frozen, not redispatched, then resumed from another device.
  expect(t.pauses).toHaveLength(1);
  expect(t.pauseReport).toMatchObject({ drained: true, status: "paused", claims: 0 });
  expect(t.pauseReport!.heldMs).toBeGreaterThanOrEqual(spec.pauseMs);
  expect(t.pauseReport!.spreadMs).toBeGreaterThanOrEqual(0);
  expect(t.pauseReport!.spreadMs, "remaining time held still while paused").toBeLessThanOrEqual(1_500);

  // Ordinary chat keeps its capacity while the task works and while it waits.
  expect(t.callProbe).toEqual({ taskSlots: 1, first: "admitted", second: "busy" });
  expect(t.idleProbe).toEqual({ taskSlots: 0, lease: false, admitted: 2 });

  // The phone was away for about a third of the budget and caught up from its cursor.
  expect(t.reconnectAt! - t.lockAt!).toBeGreaterThanOrEqual(AT.reconnect - AT.lock - 0.05);
  expect(t.phone.replayed + t.phone.resynced, "events replayed after reconnecting").toBeGreaterThan(0);
}

function guardNetwork(databaseUrl: string): NetworkGuard {
  const url = new URL(databaseUrl);
  const socketDirectory = url.searchParams.get("host");
  const port = Number(url.port || 5432);
  const loopback = new Set(["localhost", "127.0.0.1", "::1", "::ffff:127.0.0.1"]);
  const blocked: string[] = [];
  type Connect = (this: net.Socket, ...args: unknown[]) => net.Socket;
  const prototype = net.Socket.prototype as unknown as { connect: Connect };
  const original = prototype.connect;
  prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    let [first, second] = args;
    // net.connect passes Socket#connect its normalized arguments as one array.
    if (Array.isArray(first)) [first, second] = first as unknown[];
    let path: string | undefined;
    let host: string | undefined;
    let target: number | undefined;
    if (first && typeof first === "object") {
      const options = first as { path?: unknown; host?: unknown; port?: unknown };
      if (typeof options.path === "string") path = options.path;
      else {
        host = typeof options.host === "string" ? options.host : "localhost";
        target = Number(options.port);
      }
    } else if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
      target = Number(first);
      host = typeof second === "string" ? second : "localhost";
    } else if (typeof first === "string") path = first;
    const allowed = path
      ? Boolean(socketDirectory) && path.startsWith(socketDirectory + "/")
      : loopback.has(host ?? "") && target === port;
    if (allowed) return original.apply(this, args);
    blocked.push(path ?? `${host}:${target}`);
    process.nextTick(() => this.destroy(new Error("The task trial allows no network access.")));
    return this;
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    blocked.push(`fetch ${input instanceof Request ? input.url : String(input)}`);
    throw new Error("The task trial allows no network access.");
  });
  return {
    blocked,
    restore() {
      prototype.connect = original;
      vi.unstubAllGlobals();
    },
  };
}

suite("persistent task timed trials", () => {
  setupTaskDatabase();
  let guard: NetworkGuard | undefined;
  let stranger: Owner = { userId: "", threadId: "" };
  beforeAll(async () => {
    for (const name of BLANK_ENV) vi.stubEnv(name, "");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    guard = guardNetwork(DATABASE_URL);
    // taskOwner enrolls each owner it creates in CHAT_TASK_OWNER_IDS, as policy.ts requires.
    stranger = await taskOwner();
    if (canWork("tasks-unenrolled-" + randomUUID()))
      throw new Error("An owner outside CHAT_TASK_OWNER_IDS was allowed to work.");
    console.log(`[task-trial] ${MODE} mode, cases ${CASES.map((spec) => spec.key).join(", ")}`);
  });
  afterAll(() => guard?.restore());

  for (const spec of CASES)
    it.concurrent(
      `${spec.key === "expiry" ? "expires a 30-minute task unpublished" : `completes a ${spec.budget}-minute task`} (${spec.name})`,
      async ({ expect }) => {
        const t = await startTrial(spec);
        await runTrial(t);
        await verifyTrial(t, expect, stranger, guard!);
      },
      QUICK ? 10 * MINUTE : (spec.budget + spec.pauseMs / MINUTE + 25) * MINUTE,
    );
});
