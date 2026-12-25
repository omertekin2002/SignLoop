import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import comparisonCase from "@/evals/agent/cases/vendor-comparison-04.json";
import oracle from "@/evals/agent/oracle/vendor-comparison-04.json";
import {
  FROZEN_READER_PREFIX,
  loadFrozenSourceSet,
} from "@/evals/agent/sources";
import { taskHookToken } from "@/workflows/chat-task";
import { getInferenceQuota } from "../server-db";
import { getActions, latestDrafts } from "./artifacts";
import { taskTimePhase } from "./budget";
import { calendarEventId } from "./calendar/google";
import { submitCommand } from "./commands";
import { recoverTasks, wakeTask } from "./dispatch";
import {
  changeTaskControls,
  taskDrainReport,
  type TaskDrainReport,
} from "./retirement";
import { TASK_WORKER_CONTRACT } from "./runtime-fence";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  getRunEvents,
  getRunSnapshot,
  loadWorkerRun,
} from "./store";
import { syntheticCalendar } from "./test-calendar";
import {
  PREVIOUS_CHECK_VERSION,
  PREVIOUS_RUN_WORK_KEYS,
  createDeploymentWorld,
  diffFootprints,
  expireLease,
  runFootprint,
  type DeploymentConfig,
  type DeploymentId,
  type DeploymentWorld,
  type WorkflowApiMock,
} from "./test-deployments";
import {
  expectReleaseInvariants,
  newDevice,
  parkOpenRuns,
} from "./test-survival";
import { frozenWeb, task, type Output } from "./test-worker";
import type {
  ClaimIdentity,
  RunInput,
  RunRow,
  RunWork,
  WorkerIdentity,
} from "./types";
import { advanceTask, type TaskServices } from "./worker";

const workflowApi: WorkflowApiMock = vi.hoisted(() => ({
  start: vi.fn(),
  resumeHook: vi.fn(),
  getHookByToken: vi.fn(),
}));
vi.mock("workflow/api", () => workflowApi);
vi.mock("./compute/cleanup", () => ({ reclaimSandboxes: async () => {} }));
// Each deployment's route-level code (sweeps, starts, wakes, settlements and the operator's
// change) takes its worker identity from currentIdentity(), as a real deployment does from its own
// build and VERCEL_DEPLOYMENT_ID. Inside world.as(id, …) it is that deployment's identity, when the
// scenario gave it one; everywhere else, and in D1-D8a, it is this build's own.
const fence = vi.hoisted(() => ({
  serving: undefined as (() => ClaimIdentity | undefined) | undefined,
}));
vi.mock("./runtime-fence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./runtime-fence")>();
  return {
    ...actual,
    currentIdentity: () => fence.serving?.() ?? actual.currentIdentity(),
  };
});

const sources = loadFrozenSourceSet("scheduling-vendors");
const comparisonRequest = comparisonCase.turns[0]!.user;
const reads = oracle.steps[0]!.tool_calls!;
const correct = oracle.steps[3]!.tool_calls!;
const finalAnswer = oracle.steps[4]!.text!;
const steerText = "Only recommend products with a confirmed free trial.";

const PREVIOUS_WORK_KEY_SET = new Set<string>(PREVIOUS_RUN_WORK_KEYS);

/** The worker's abort watcher re-checks its lease this often (lib/chat-runs/worker.ts). */
const REVALIDATE_MS = 2_000;
/** Room for the operator change's own statements and the watcher's query. */
const FENCE_SLACK_MS = 1_000;
const GOOGLE_EVENTS =
  "https://www.googleapis.com/calendar/v3/calendars/primary/events/";
const DEFAULT_CONTROLS = `UPDATE chat_task_controls SET starts_open=true, min_worker_contract=0,
  draining_deployments='{}', fenced_deployments='{}', note=NULL`;

/** A deployment ID of this test's own, so the controls touch no other suite's workers. */
const deploymentId = (label: DeploymentId) =>
  `dpl_${label}_${randomUUID().slice(0, 8)}`;

function makeWorld(
  deployments?: Partial<Record<DeploymentId, DeploymentConfig>>,
): DeploymentWorld {
  const world = createDeploymentWorld({
    api: workflowApi,
    deployments,
  });
  fence.serving = world.servingIdentity;
  return world;
}

/** The run's attempts, oldest first, with the worker identity that claimed each. */
async function claimedBy(runId: string) {
  return (
    await db().query<{
      generation: number;
      operation: string;
      outcome: string | null;
      contract: number | null;
      deployment: string | null;
    }>(
      `SELECT generation, operation, outcome, worker_contract AS contract,
         worker_deployment AS deployment
       FROM chat_run_attempts WHERE run_id=$1 ORDER BY generation`,
      [runId],
    )
  ).rows;
}

async function dispatchKeyOf(runId: string) {
  return (
    await db().query<{ dispatchKey: string }>(
      'SELECT dispatch_key AS "dispatchKey" FROM chat_runs WHERE id=$1',
      [runId],
    )
  ).rows[0]!.dispatchKey;
}

const workerIn = (report: TaskDrainReport, deployment: string) =>
  report.workers.find((worker) => worker.deployment === deployment);

/**
 * Bootstraps a task via the real chat-route + recovery-dispatch path:
 * `acceptRun` under deployment A -> `task(..., { accepted })` -> immediately rotate onto
 * deployment A through `recoverTasks`, wiring `follow` so the scripted model follows every
 * subsequent deployment generation.
 */
async function startOnA(
  world: DeploymentWorld,
  options: {
    text: string;
    script: (
      step: number,
      run: RunRow,
      prompt: string,
    ) => Output | Promise<Output>;
    owner?: Awaited<ReturnType<typeof taskOwner>>;
    calendar?: RunInput["calendar"];
    web?: ReturnType<typeof frozenWeb>;
  },
) {
  const owner = options.owner ?? (await taskOwner());
  vi.stubEnv("CHAT_TASK_OWNER_IDS", owner.userId);
  const turnId = randomUUID();
  const input: RunInput = {
    text: options.text,
    files: [],
    budgetMinutes: 30,
    ...(options.calendar ? { calendar: options.calendar } : {}),
  };
  const accepted = await world.as("A", () => acceptRun(owner, turnId, input));
  if (!("id" in accepted) || accepted.duplicate) {
    throw new Error("Expected a fresh accepted run on deployment A.");
  }
  const t = await task(options.text, options.script, {
    accepted: { ...owner, id: accepted.id, turnId },
    ...(options.calendar ? { calendar: options.calendar } : {}),
    ...(options.web ? { web: options.web } : {}),
  });
  // Only this run's starts move its model: an operator's sweep may also start other runs.
  world.setFollow((identity) => {
    if (identity.id === t.id) t.follow(identity);
  });
  await db().query("UPDATE chat_runs SET recover_at=now() WHERE id=$1", [t.id]);
  await world.as("A", () => recoverTasks());
  const started = world.starts.find(
    (entry) => entry.runId === t.id && entry.deployment === "A",
  );
  expect(started, "initial deployment A start").toBeDefined();
  return { t, wrunA: started!.wrun, aIdentity: world.identity(started!.wrun) };
}

/** Runs `wrun` on its pinned deployment until `done`, waking transient sleeps. */
async function drainOnWorld(
  world: DeploymentWorld,
  wrun: string,
  runId: string,
  services: TaskServices,
  limit = 60,
): Promise<number> {
  for (let i = 0; i < limit; i++) {
    const res = await world.step(wrun, services);
    if (res.state === "done") return i + 1;
    if (res.state === "sleep") {
      await db().query("UPDATE chat_runs SET next_wake_at=now() WHERE id=$1", [
        runId,
      ]);
    }
  }
  throw new Error(
    `Workflow run ${wrun} did not finish within ${limit} scheduler steps.`,
  );
}

/** Returns the latest Workflow run started for `runId` on `deployment`. */
function latestStartFor(
  world: DeploymentWorld,
  runId: string,
  deployment: DeploymentId,
) {
  const matches = world.starts.filter(
    (entry) => entry.runId === runId && entry.deployment === deployment,
  );
  return matches.at(-1);
}

database("WP5 L218 • deployment change scenarios (D1-D8b)", () => {
  setupTaskDatabase();

  beforeEach(async () => {
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "0");
    vi.stubEnv("CHAT_TASK_SPECIALISTS", "0");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("JINA_API_KEY", "");
    workflowApi.start.mockReset();
    workflowApi.resumeHook.mockReset();
    workflowApi.getHookByToken.mockReset();
    await parkOpenRuns();
  });

  afterEach(async () => {
    // D5 and D8b change the operator's controls; every test leaves the defaults.
    await db().query(DEFAULT_CONTROLS);
    fence.serving = undefined;
    await parkOpenRuns();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("D1 • old deployment finishes while new deployment serves the owner and refuses new starts", async () => {
    const web = frozenWeb({ sets: [sources] });
    vi.stubGlobal("fetch", web.fetch);
    const world = makeWorld({
      A: { env: { CHAT_TASK_STARTS: "1" } },
      B: { env: { CHAT_TASK_STARTS: "0" } },
    });

    const badTable = correct[0]!.input as { content: string };
    const broken = {
      name: "create_file",
      input: {
        ...badTable,
        content: badTable.content.replace(
          "$9 per user per month, month to month | 108.00",
          "$7 per user per month | 84.00",
        ),
      },
    };
    const script: Output[] = [
      reads.slice(0, 4),
      reads.slice(2, 6),
      reads.slice(6),
      [broken],
      finalAnswer,
      correct,
      finalAnswer,
    ];

    const { t, wrunA, aIdentity } = await startOnA(world, {
      text: comparisonRequest,
      script: (i) => script[i] ?? "Unexpected extra step",
      web,
    });
    expect(wrunA).toBe("wrun_A_1");

    // A does plan, decide (four reads), and two reads.
    for (let i = 0; i < 4; i++) {
      expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" });
    }
    expect(web.served).toHaveLength(2);
    const midRun = await loadWorkerRun(aIdentity);
    expect(midRun).not.toBeNull();
    expect(midRun!.work.next).toBe("act");

    // New device on B reads snapshot and pages events.
    const { snapshot: bSnap } = await world.as("B", () =>
      newDevice(t.userId, t.id),
    );
    expect(bSnap.sources).toHaveLength(2);

    // Fresh acceptRun for another enrolled owner under B is refused with `gone`.
    const other = await taskOwner();
    vi.stubEnv("CHAT_TASK_OWNER_IDS", `${t.userId},${other.userId}`);
    await expect(
      world.as("B", () => acceptRun(other, randomUUID(), t.input)),
    ).rejects.toMatchObject({ code: "gone" });
    expect((await getInferenceQuota(other.userId)).account.used).toBe(0);

    // Owner steers on B; wakeTask wakes A's pinned hook without starting anything on B.
    await world.as("B", () =>
      submitCommand(t.userId, t.id, {
        commandId: randomUUID(),
        expectedVersion: bSnap.version,
        action: { type: "steer", text: steerText },
      }),
    );
    expect(await world.as("B", () => wakeTask(t.id))).toBe("woken");
    expect(world.resumes).toContainEqual({
      token: taskHookToken({ id: t.id, dispatchKey: aIdentity.dispatchKey }),
      deployment: "B",
      payload: "wake",
    });
    expect(latestStartFor(world, t.id, "B")).toBeUndefined();

    // A finishes the steered run, repairing the broken table and missing PDF.
    await drainOnWorld(world, wrunA, t.id, t.services);
    expect(t.prompts).toHaveLength(7);
    expect(t.prompts[5]).toContain("Calendrome");
    expect(t.prompts[5]).toContain("no readable PDF");
    expect(t.reviews).toHaveLength(1);
    expect(t.reviews[0]).toContain(steerText);

    // B's sweep afterwards starts nothing for this run, and its dispatch_key never changed.
    await world.as("B", () => recoverTasks());
    expect(latestStartFor(world, t.id, "B")).toBeUndefined();
    const keyRow = (
      await db().query<{ dispatchKey: string }>(
        'SELECT dispatch_key AS "dispatchKey" FROM chat_runs WHERE id=$1',
        [t.id],
      )
    ).rows[0]!;
    expect(keyRow.dispatchKey).toBe(aIdentity.dispatchKey);

    await expectReleaseInvariants(t, {
      status: "completed",
      publishedFiles: 2,
      draftRevisions: 3,
      servedReads: web.served.length,
    });
  }, 25_000);

  it("D2 • old Workflow dies mid-read and new deployment recovers without duplicate commit", async () => {
    const web = frozenWeb({ sets: [sources] });
    vi.stubGlobal("fetch", web.fetch);
    const world = makeWorld({
      A: { env: { CHAT_TASK_STARTS: "1" } },
      B: { env: { CHAT_TASK_STARTS: "1" } },
    });

    const url5 = (reads[4]!.input as { url: string }).url;
    const script: Output[] = [
      reads.slice(0, 4),
      reads.slice(4),
      correct,
      finalAnswer,
    ];
    const { t, wrunA, aIdentity } = await startOnA(world, {
      text: comparisonRequest,
      script: (i) => script[i] ?? "Unexpected extra step",
      web,
    });

    // plan (1) + decide0 (1) + 4 reads (4) + decide1 (1) = 7 steps -> batch 2 pending (url5 first).
    for (let i = 0; i < 7; i++) {
      expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" });
    }
    expect(web.served).toHaveLength(4);
    const url5Action = (await getActions(t)).find(
      (action) =>
        action.tool === "read_url" &&
        (action.input as { url?: string }).url === url5,
    );
    expect(url5Action).toBeDefined();

    // Hold url5, start A's step without awaiting it, and wait until url5 is held.
    web.hold(url5);
    const pendingA = world.step(wrunA, t.services);
    await web.waitForHeld(1);

    // Kill A, expire its lease, and let B recover under a rotated key.
    world.kill(wrunA);
    await expireLease(t.id);
    await world.as("B", () => recoverTasks());
    const bStart = latestStartFor(world, t.id, "B");
    expect(bStart, "deployment B recovery start").toBeDefined();
    expect(bStart!.wrun).toBe("wrun_B_1");
    expect(bStart!.dispatchKey).not.toBe(aIdentity.dispatchKey);

    // Release the gate: A's late result must be refused with zero ledger writes.
    const beforeRelease = await runFootprint(t.id);
    web.release(url5);
    await pendingA;
    const afterRelease = await runFootprint(t.id);
    expect(diffFootprints(beforeRelease, afterRelease)).toEqual([]);

    // B re-reads url5 under a new charged attempt and completes the run.
    await drainOnWorld(world, bStart!.wrun, t.id, t.services);

    // Exactly one capture for url5's action; both attempts (uncertain + saved) charged in pageReads.
    const url5Captures = (
      await db().query<{ n: number }>(
        "SELECT count(*)::integer AS n FROM chat_run_sources WHERE run_id=$1 AND action_id=$2",
        [t.id, url5Action!.id],
      )
    ).rows[0]!;
    expect(url5Captures.n).toBe(1);

    const url5Attempts = (
      await db().query<{
        outcome: string | null;
        reservation: { pageReads?: number } | null;
        charged: { pageReads?: number } | null;
      }>(
        `SELECT outcome, reservation, charged
         FROM chat_run_attempts
         WHERE run_id=$1 AND action_id=$2
         ORDER BY generation`,
        [t.id, url5Action!.id],
      )
    ).rows;
    expect(url5Attempts.map((attempt) => attempt.outcome)).toEqual([
      "uncertain",
      "saved",
    ]);
    expect(url5Attempts[0]!.reservation?.pageReads).toBe(1);
    expect(url5Attempts[1]!.charged?.pageReads).toBe(1);

    const usageRow = (
      await db().query<{ usage: { pageReads: number } }>(
        "SELECT usage_json AS usage FROM chat_runs WHERE id=$1",
        [t.id],
      )
    ).rows[0]!;
    expect(usageRow.usage.pageReads).toBe(9);
    expect(web.served).toHaveLength(9);

    await expectReleaseInvariants(t, {
      status: "completed",
      publishedFiles: 2,
      draftRevisions: 2,
      servedReads: web.served.length,
    });
  }, 25_000);

  it("D3 • lost wake after deploy is recovered by B while late wake on A does nothing", async () => {
    const world = makeWorld({
      A: { env: { CHAT_TASK_STARTS: "1" } },
      B: { env: { CHAT_TASK_STARTS: "1" } },
    });

    const script: Output[] = [
      [
        {
          name: "ask_owner",
          input: { question: "Should the note mention the Lisbon venue?" },
        },
      ],
      "The team offsite will take place in Lisbon with a two-day workshop.",
    ];
    const { t, wrunA, aIdentity } = await startOnA(world, {
      text: "Write a short note about the team offsite. Offline only.",
      script: (i) => script[i] ?? "Unexpected extra step",
    });

    // Advance A until ask_owner puts the run into needs_input and sleeps.
    expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" }); // plan
    expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" }); // decide ask_owner
    expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" }); // act ask_owner
    const asleep = await world.step(wrunA, t.services);
    expect(asleep.state).toBe("sleep");
    const waitingSnap = (await getRunSnapshot(t.userId, t.id))!;
    expect(waitingSnap.status).toBe("needs_input");

    // Serve B with a lost wake: wakeTask returns "pending" and the steer stays in PostgreSQL.
    world.failNextResume();
    await world.as("B", () =>
      submitCommand(t.userId, t.id, {
        commandId: randomUUID(),
        expectedVersion: waitingSnap.version,
        action: { type: "steer", text: "Yes, mention the Lisbon venue." },
      }),
    );
    expect(await world.as("B", () => wakeTask(t.id))).toBe("pending");

    const commandRow = (
      await db().query<{
        status: string;
        goalVersion: number;
        recoverInSec: number;
        commands: number;
      }>(
        `SELECT status, goal_version AS "goalVersion",
           extract(epoch FROM (recover_at - clock_timestamp()))::float8 AS "recoverInSec",
           (SELECT count(*)::integer FROM chat_run_commands WHERE run_id=chat_runs.id) AS commands
         FROM chat_runs WHERE id=$1`,
        [t.id],
      )
    ).rows[0]!;
    expect(commandRow.status).toBe("working");
    expect(commandRow.goalVersion).toBe(2);
    expect(commandRow.commands).toBe(1);
    expect(commandRow.recoverInSec).toBeLessThanOrEqual(91);

    // Make the run due now; B's sweep rotates the key and completes the run.
    await db().query("UPDATE chat_runs SET recover_at=now() WHERE id=$1", [
      t.id,
    ]);
    await world.as("B", () => recoverTasks());
    const bStart = latestStartFor(world, t.id, "B");
    expect(bStart, "deployment B recovery start").toBeDefined();
    expect(bStart!.wrun).toBe("wrun_B_1");
    expect(bStart!.dispatchKey).not.toBe(aIdentity.dispatchKey);

    await drainOnWorld(world, bStart!.wrun, t.id, t.services);
    expect((await getRunSnapshot(t.userId, t.id))?.status).toBe("completed");

    // Late timer wake on A loads nothing, returns done, makes no model call and writes nothing.
    const callsBeforeWakeA = t.calls.length;
    const fpBeforeWakeA = await runFootprint(t.id);
    expect(await loadWorkerRun(aIdentity)).toBeNull();
    expect(await world.wake(wrunA, t.services)).toEqual({ state: "done" });
    expect(t.calls.length).toBe(callsBeforeWakeA);
    expect(diffFootprints(fpBeforeWakeA, await runFootprint(t.id))).toEqual([]);

    await expectReleaseInvariants(t, { status: "completed" });
  }, 20_000);

  it("D4a • checkpoint rewritten to previous release format completes cleanly on B", async () => {
    const web = frozenWeb({ sets: [sources] });
    vi.stubGlobal("fetch", web.fetch);
    const world = makeWorld({
      A: { env: { CHAT_TASK_STARTS: "1" } },
      B: { env: { CHAT_TASK_STARTS: "1" } },
    });

    const script: Output[] = [
      reads.slice(0, 4),
      [correct[0]!],
      reads.slice(4),
      [correct[1]!],
      finalAnswer,
    ];
    const { t, wrunA, aIdentity } = await startOnA(world, {
      text: comparisonRequest,
      script: (i) => script[i] ?? "Unexpected extra step",
      web,
    });

    // plan (1) + decide0 (1) + 4 reads (4) + decide1 (1) + draft1 (1) + decide2 (1) = 9 steps
    // Leaves a pending read batch (4 reads) with 1 saved draft.
    for (let i = 0; i < 9; i++) {
      expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" });
    }
    const preRewrite = await loadWorkerRun(aIdentity);
    expect(preRewrite).not.toBeNull();
    expect(preRewrite!.work.next).toBe("act");
    expect(await latestDrafts(preRewrite!)).toHaveLength(1);
    const pendingReads = (await getActions(preRewrite!)).filter(
      (action) => action.state === "pending" && action.effect === "read",
    );
    expect(pendingReads).toHaveLength(4);

    // Rewrite checkpoint and post-036 columns to the previous release's format.
    await world.toPreviousFormat(t.id);
    const rewrittenRow = (
      await db().query<{
        work: Record<string, unknown>;
        faultCount: number;
        faultKey: string | null;
      }>(
        `SELECT work_json AS work, fault_count AS "faultCount", fault_key AS "faultKey"
         FROM chat_runs WHERE id=$1`,
        [t.id],
      )
    ).rows[0]!;
    for (const key of Object.keys(rewrittenRow.work)) {
      expect(PREVIOUS_WORK_KEY_SET.has(key), `unexpected work key ${key}`).toBe(
        true,
      );
    }
    expect(rewrittenRow.faultCount).toBe(0);
    expect(rewrittenRow.faultKey).toBeNull();

    // Hand off to B via recovery sweep and complete on B.
    world.kill(wrunA);
    await db().query("UPDATE chat_runs SET recover_at=now() WHERE id=$1", [
      t.id,
    ]);
    await world.as("B", () => recoverTasks());
    const bStart = latestStartFor(world, t.id, "B");
    expect(bStart, "deployment B recovery start").toBeDefined();
    expect(bStart!.dispatchKey).not.toBe(aIdentity.dispatchKey);

    await drainOnWorld(world, bStart!.wrun, t.id, t.services);
    await expectReleaseInvariants(t, {
      status: "completed",
      publishedFiles: 2,
      draftRevisions: 2,
      servedReads: web.served.length,
    });
  }, 25_000);

  it("D4b • a publish checkpoint in the previous format with under 10% of the budget left is re-verified and reviewed once and completes", async () => {
    const world = makeWorld({
      A: { env: { CHAT_TASK_STARTS: "1" } },
      B: { env: { CHAT_TASK_STARTS: "1" } },
    });
    const answer = "The river runs past the mill.\nThe mountains listen still.";
    const { t, wrunA, aIdentity } = await startOnA(world, {
      text: "Write a two-line poem. Mention a river.",
      script: (i) => (i === 0 ? answer : "Unexpected extra step"),
    });

    // plan, decide (candidate), verify, review: A leaves the run ready to publish.
    for (let i = 0; i < 4; i++) {
      expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" });
    }
    const ready = (await loadWorkerRun(aIdentity))!;
    expect(ready.work.next).toBe("publish");
    expect(t.prompts).toHaveLength(1);
    expect(t.reviews).toHaveLength(1);

    // The previous release wrote this checkpoint: no policy, coverage or records, and verdicts
    // under its CHECK_VERSION. Less than 10% of the 30-minute budget remains.
    await world.toPreviousFormat(t.id);
    await db().query(
      "UPDATE chat_runs SET deadline_at=now()+interval '2 minutes', recover_at=now() WHERE id=$1",
      [t.id],
    );
    const legacy = (await loadWorkerRun(aIdentity))!;
    expect(legacy.work.next).toBe("publish");
    expect(legacy.work.policy).toBeUndefined();
    expect(legacy.work.coverage).toBeUndefined();
    expect(legacy.work.records).toBeUndefined();
    expect(legacy.work.checks.length).toBe(legacy.work.requirements.length);
    for (const check of legacy.work.checks) {
      expect(check.verifier).toBe(PREVIOUS_CHECK_VERSION);
    }
    expect(taskTimePhase(legacy.remainingMs, legacy.input.budgetMinutes)).toBe(
      "delivery",
    );

    world.kill(wrunA);
    await world.as("B", () => recoverTasks());
    const bStart = latestStartFor(world, t.id, "B");
    expect(bStart, "deployment B recovery start").toBeDefined();
    expect(bStart!.dispatchKey).not.toBe(aIdentity.dispatchKey);
    await drainOnWorld(world, bStart!.wrun, t.id, t.services);

    // B re-verified and re-reviewed once, made no decision, and published.
    const operations = (
      await db().query<{ operation: string }>(
        "SELECT operation FROM chat_run_attempts WHERE run_id=$1 AND generation>$2 ORDER BY generation",
        [t.id, ready.generation],
      )
    ).rows.map((row) => row.operation);
    expect(operations).toEqual(["verify", "review", "finish"]);
    expect(t.prompts).toHaveLength(1);
    expect(t.reviews).toHaveLength(2);

    const final = (
      await db().query<{ work: RunWork }>(
        "SELECT work_json AS work FROM chat_runs WHERE id=$1",
        [t.id],
      )
    ).rows[0]!.work;
    expect(final.ending).toBeUndefined();
    expect(final.coverage).toBeDefined();
    // The recheck named every verdict of the previous check version as changed by the policy.
    for (const requirement of final.requirements) {
      expect(final.invalidations).toContainEqual(
        expect.objectContaining({
          requirementId: requirement.id,
          subject: "review",
          verifier: PREVIOUS_CHECK_VERSION,
          reason: "policy_changed",
        }),
      );
    }

    const reply = (await t.turn())![1]!.content;
    expect(reply).toContain(answer);
    expect(reply).not.toContain("This task reached its usage limit.");
    await expectReleaseInvariants(t, {
      status: "completed",
      publishedFiles: 0,
    });
  }, 25_000);

  it("D5 • fencing the old deployment stops its operations within one revalidation, B completes, Stop still works and A is ready to retire", async () => {
    const N = TASK_WORKER_CONTRACT;
    const a: ClaimIdentity = { contract: N, deployment: deploymentId("A") };
    const b: ClaimIdentity = { contract: N, deployment: deploymentId("B") };
    const world = makeWorld({
      A: { env: { CHAT_TASK_STARTS: "1" }, identity: a },
      B: { env: { CHAT_TASK_STARTS: "1" }, identity: b },
    });

    // Two runs on A: R reads through the frozen web, S sends an invitation through the synthetic
    // calendar. One fetch serves both, and reads the drain report while S's send is read back.
    const web = frozenWeb({ sets: [sources] });
    const calendarOwner = await taskOwner();
    const google = await syntheticCalendar(calendarOwner.userId, true);
    const calendarFetch = globalThis.fetch;
    let onReadBack: (() => Promise<void>) | undefined;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.startsWith(FROZEN_READER_PREFIX)) return web.fetch(input, init);
        if (url.startsWith(GOOGLE_EVENTS) && init?.method === "GET") {
          const hook = onReadBack;
          onReadBack = undefined;
          await hook?.();
        }
        return calendarFetch(input, init);
      },
    );

    const url0 = (reads[0]!.input as { url: string }).url;
    const readScript: Output[] = [
      reads.slice(0, 4),
      reads.slice(4),
      correct,
      finalAnswer,
    ];
    const r = await startOnA(world, {
      text: comparisonRequest,
      script: (i) => readScript[i] ?? "Unexpected extra step",
      web,
    });
    const s = await startOnA(world, {
      text: google.request("invite"),
      script: google.script("invite"),
      owner: calendarOwner,
      calendar: google.task("invite"),
    });
    vi.stubEnv("CHAT_TASK_OWNER_IDS", `${r.t.userId},${s.t.userId}`);
    const follows = new Map([
      [r.t.id, r.t.follow],
      [s.t.id, s.t.follow],
    ]);
    world.setFollow((identity) => follows.get(identity.id)?.(identity));

    // R: plan, then the decision proposing four reads. S: up to the invitation's approval
    // request, which the owner approves.
    for (let i = 0; i < 2; i++) {
      expect(await world.step(r.wrunA, r.t.services)).toEqual({
        state: "advance",
      });
    }
    expect((await loadWorkerRun(r.aIdentity))?.work.next).toBe("act");
    for (let i = 0; i < 6; i++) {
      expect(await world.step(s.wrunA, s.t.services)).toEqual({
        state: "advance",
      });
    }
    const proposal = (await getRunSnapshot(s.t.userId, s.t.id))!;
    expect(proposal.status).toBe("needs_input");
    const operationId = proposal.approvals![0]!.operationId;
    await world.as("A", () =>
      submitCommand(s.t.userId, s.t.id, {
        commandId: randomUUID(),
        expectedVersion: proposal.version,
        action: { type: "approval", approved: true, operationId },
      }),
    );
    const baseline = await taskDrainReport(N);

    // A holds two leases: R's first read waits at the gate, S's send inside Google's insert.
    web.hold(url0);
    const pendingR = world.step(r.wrunA, r.t.services);
    await web.waitForHeld(1);
    let insertReached!: () => void;
    const inserting = new Promise<void>((resolve) => {
      insertReached = resolve;
    });
    let answerInsert!: () => void;
    const insertAnswered = new Promise<void>((resolve) => {
      answerInsert = resolve;
    });
    google.control.onInsert = async () => {
      insertReached();
      await insertAnswered;
    };
    const pendingS = world.step(s.wrunA, s.t.services);
    await inserting;
    expect(workerIn(await taskDrainReport(N), a.deployment)).toMatchObject({
      contract: N,
      allowed: true,
      hardFenced: false,
      openAttempts: 2,
      liveLeases: 2,
      executingEffects: 1,
      readyToRetire: false,
    });

    // The operator fences A through the serving deployment's route function: A's leases end at
    // once, both runs are released and B's bounded sweep starts them under rotated keys.
    const fencedAt = Date.now();
    const change = await world.as("B", () =>
      changeTaskControls({ fence: a.deployment }),
    );
    expect(change.controls).toMatchObject({
      startsOpen: true,
      minWorkerContract: 0,
      drainingDeployments: [],
      fencedDeployments: [a.deployment],
    });
    expect(change.released).toEqual({ leasesEnded: 2, schedulersReleased: 2 });
    expect(change.swept).toMatchObject({ claimed: 2, started: 2 });
    // B's new schedulers are bound to runs A advanced last, so A is not ready to retire until B
    // claims them. Its ended leases and its send no longer count against it.
    expect(workerIn(change.report, a.deployment)).toMatchObject({
      allowed: false,
      hardFenced: true,
      openAttempts: 2,
      liveLeases: 0,
      boundRunsLastAdvanced: 2,
      executingEffects: 0,
      readyToRetire: false,
    });
    expect(change.report.effects.executing).toBe(
      baseline.effects.executing + 1,
    );
    const bR = latestStartFor(world, r.t.id, "B");
    const bS = latestStartFor(world, s.t.id, "B");
    expect(bR, "B's start for R").toBeDefined();
    expect(bS, "B's start for S").toBeDefined();
    expect(bR!.dispatchKey).not.toBe(r.aIdentity.dispatchKey);
    expect(bS!.dispatchKey).not.toBe(s.aIdentity.dispatchKey);
    const fenced = {
      r: await runFootprint(r.t.id),
      s: await runFootprint(s.t.id),
    };

    // Within one revalidation interval A's read is aborted at the gate and the operation
    // surrendered. Its lease had already ended, so the surrender writes nothing: the read stays
    // executing under A's open attempt until B's claim retires it.
    expect(await pendingR).toEqual({ state: "advance" });
    expect(Date.now() - fencedAt).toBeLessThan(REVALIDATE_MS + FENCE_SLACK_MS);
    expect(web.held()).toBe(0);
    expect(web.served).toHaveLength(0);
    expect(diffFootprints(fenced.r, await runFootprint(r.t.id))).toEqual([]);
    const url0Action = (await getActions(r.t)).find(
      (action) =>
        action.tool === "read_url" &&
        (action.input as { url?: string }).url === url0,
    );
    expect(url0Action?.state).toBe("executing");
    expect((await claimedBy(r.t.id)).at(-1)).toMatchObject({
      outcome: null,
      contract: N,
      deployment: a.deployment,
    });

    // S's send reached Google. Once A's watcher has cancelled the operation, its late
    // acknowledgement is refused: the send stays executing and nothing is written.
    await delay(
      Math.max(0, fencedAt + REVALIDATE_MS + FENCE_SLACK_MS - Date.now()),
    );
    answerInsert();
    expect(await pendingS).toEqual({ state: "advance" });
    expect(google.inserts).toHaveLength(1);
    expect(diffFootprints(fenced.s, await runFootprint(s.t.id))).toEqual([]);
    expect(
      (await getActions(s.t)).find((action) => action.id === operationId)
        ?.state,
    ).toBe("executing");

    // A's Workflow runs find nothing at their next step: no model call and no write.
    const callsBefore = r.t.calls.length + s.t.calls.length;
    expect(await world.step(r.wrunA, r.t.services)).toEqual({ state: "done" });
    expect(await world.step(s.wrunA, s.t.services)).toEqual({ state: "done" });
    expect(r.t.calls.length + s.t.calls.length).toBe(callsBefore);
    expect(diffFootprints(fenced.r, await runFootprint(r.t.id))).toEqual([]);
    expect(diffFootprints(fenced.s, await runFootprint(s.t.id))).toEqual([]);

    // B claims R, reads the page again under a new attempt and completes. A's attempts come
    // first, B's after, and the read A lost is charged at its reservation.
    web.release(url0);
    await drainOnWorld(world, bR!.wrun, r.t.id, r.t.services);
    expect((await getRunSnapshot(r.t.userId, r.t.id))?.status).toBe(
      "completed",
    );
    const rAttempts = await claimedBy(r.t.id);
    const firstB = rAttempts.findIndex(
      (attempt) => attempt.deployment === b.deployment,
    );
    expect(firstB).toBeGreaterThan(0);
    for (const [index, attempt] of rAttempts.entries())
      expect(attempt).toMatchObject({
        contract: N,
        deployment: index < firstB ? a.deployment : b.deployment,
      });
    expect(rAttempts[firstB - 1]).toMatchObject({ outcome: "uncertain" });
    const url0Outcomes = (
      await db().query<{ outcome: string | null }>(
        `SELECT outcome FROM chat_run_attempts WHERE run_id=$1 AND action_id=$2
         ORDER BY generation`,
        [r.t.id, url0Action!.id],
      )
    ).rows.map((row) => row.outcome);
    expect(url0Outcomes).toEqual(["uncertain", "saved"]);
    const rUsage = (
      await db().query<{ usage: { pageReads: number } }>(
        "SELECT usage_json AS usage FROM chat_runs WHERE id=$1",
        [r.t.id],
      )
    ).rows[0]!.usage;
    expect(web.served).toHaveLength(reads.length);
    expect(rUsage.pageReads).toBe(web.served.length + 1);
    await expectReleaseInvariants(r.t, {
      status: "completed",
      publishedFiles: 2,
      draftRevisions: 2,
      servedReads: web.served.length,
    });

    // The owner's snapshot and Stop still work on S, whose worker was fenced. The serving
    // deployment's dispatcher reads the send back by its id and settles the run as stopped.
    const { snapshot: beforeStop } = await world.as("B", () =>
      newDevice(s.t.userId, s.t.id),
    );
    expect(beforeStop.status).toBe("working");
    let duringReadBack: TaskDrainReport | undefined;
    onReadBack = async () => {
      duringReadBack = await taskDrainReport(N);
    };
    await world.as("B", () =>
      submitCommand(s.t.userId, s.t.id, {
        commandId: randomUUID(),
        expectedVersion: beforeStop.version,
        action: { type: "stop" },
      }),
    );
    expect(await world.as("B", () => wakeTask(s.t.id))).toBe("pending");
    expect(await getRunSnapshot(s.t.userId, s.t.id)).toMatchObject({
      status: "cancelled",
      effects: [{ state: "succeeded" }],
    });
    expect(google.inserts).toHaveLength(1);
    expect(google.reads).toContain(calendarEventId(operationId));
    expect(google.unexpected).toEqual([]);
    expect((await claimedBy(s.t.id)).at(-1)).toMatchObject({
      operation: "finish",
      contract: N,
      deployment: b.deployment,
    });

    // While S's send was unknown and being read back, A was ready to retire.
    expect(duringReadBack, "drain report during S's read-back").toBeDefined();
    expect(workerIn(duringReadBack!, a.deployment)).toMatchObject({
      allowed: false,
      hardFenced: true,
      openAttempts: 0,
      liveLeases: 0,
      boundRunsLastAdvanced: 0,
      executingEffects: 0,
      readyToRetire: true,
    });
    expect(duringReadBack!.effects.unknown).toBe(baseline.effects.unknown + 1);
    expect(duringReadBack!.effects.executing).toBe(baseline.effects.executing);
    // With both runs settled, A has nothing left in the report, and B's scheduler from the fence's
    // sweep finds nothing to do.
    expect(workerIn(await taskDrainReport(N), a.deployment)).toBeUndefined();
    const settled = await runFootprint(s.t.id);
    expect(await world.step(bS!.wrun, s.t.services)).toEqual({ state: "done" });
    expect(diffFootprints(settled, await runFootprint(s.t.id))).toEqual([]);
    await expectReleaseInvariants(s.t, {
      status: "cancelled",
      calendarInserts: google.inserts.length,
    });
  }, 45_000);

  it("D6 • invitation sent by old deployment right before death is reconciled by B without double send", async () => {
    const world = makeWorld({
      A: { env: { CHAT_TASK_STARTS: "1" } },
      B: { env: { CHAT_TASK_STARTS: "1" } },
    });

    const owner = await taskOwner();
    const google = await syntheticCalendar(owner.userId, true);
    const { t, wrunA, aIdentity } = await startOnA(world, {
      text: google.request("invite"),
      script: google.script("invite"),
      owner,
      calendar: google.task("invite"),
    });

    // Advance on A until the invitation approval request is proposed.
    for (let i = 0; i < 6; i++) {
      expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" });
    }
    const proposalSnap = (await getRunSnapshot(t.userId, t.id))!;
    expect(proposalSnap.status).toBe("needs_input");
    const operationId = proposalSnap.approvals![0]!.operationId;
    const eventId = calendarEventId(operationId);
    expect(google.inserts).toHaveLength(0);

    // Approve the send.
    await world.as("A", () =>
      submitCommand(t.userId, t.id, {
        commandId: randomUUID(),
        expectedVersion: proposalSnap.version,
        action: { type: "approval", approved: true, operationId },
      }),
    );

    // During Google insert on A: kill A, expire its lease, and lose the HTTP acknowledgement.
    google.control.onInsert = async () => {
      world.kill(wrunA);
      await expireLease(t.id);
      google.control.loseAck = true;
    };
    await world.step(wrunA, t.services);
    expect(google.inserts).toHaveLength(1);
    expect(google.inserts[0]!.id).toBe(eventId);
    // A's late commit was fenced by the expired lease, leaving the action unsettled.
    const unsettledAction = (await getActions(t)).find(
      (action) => action.id === operationId,
    );
    expect(unsettledAction?.state).toBe("executing");

    // B's sweep claims under a rotated key; B's first wake reads the event back by id.
    await world.as("B", () => recoverTasks());
    const bStart = latestStartFor(world, t.id, "B");
    expect(bStart, "deployment B recovery start").toBeDefined();
    expect(bStart!.dispatchKey).not.toBe(aIdentity.dispatchKey);

    const readsBeforeB = google.reads.length;
    expect(await world.step(bStart!.wrun, t.services)).toEqual({
      state: "advance",
    });
    expect(google.reads.slice(readsBeforeB)).toContain(eventId);

    // Drain B to completion: one insert, read-back verified, "Event created." in answer.
    await drainOnWorld(world, bStart!.wrun, t.id, t.services);
    const turn = (await t.turn())!;
    expect(turn[1]!.content).toContain("Event created");
    expect(google.inserts).toHaveLength(1);
    expect(google.reads).toContain(eventId);
    expect(google.unexpected).toEqual([]);

    await expectReleaseInvariants(t, {
      status: "completed",
      calendarInserts: google.inserts.length,
    });
  }, 20_000);

  it("D7 • deployment leaves newer runtime_version runs alone while snapshot still reads them", async () => {
    const world = makeWorld({
      A: { env: { CHAT_TASK_STARTS: "1" } },
    });

    const owner = await taskOwner();
    vi.stubEnv("CHAT_TASK_OWNER_IDS", owner.userId);
    const turnId = randomUUID();
    const input: RunInput = {
      text: "Draft a brief status update. Offline only.",
      files: [],
      budgetMinutes: 30,
    };
    const accepted = await world.as("A", () => acceptRun(owner, turnId, input));
    if (!("id" in accepted) || accepted.duplicate) {
      throw new Error("Expected a fresh accepted run for D7.");
    }
    const [claimed] = await claimDispatches(accepted.id, 1);
    expect(claimed).toBeDefined();
    const futureIdentity: WorkerIdentity = {
      ...claimed!,
      workflowId: "wrun_future_1",
    };
    expect(await confirmDispatch(futureIdentity)).toBe(true);

    // Promote the run to future runtime_version 99, in the shape migration 044 requires of every
    // version from 4 on, and make it due now.
    await db().query(
      `UPDATE chat_runs SET runtime_version=99, required_contract=4, budget_minutes=NULL, host='background',
        user_message_id=gen_random_uuid(), recover_at=now(), delivery_until=NULL WHERE id=$1`,
      [accepted.id],
    );
    const before = await runFootprint(accepted.id);

    // Under A: recoverTasks skips it, advanceTask returns done without loading it, wakeTask returns idle.
    await world.as("A", () => recoverTasks());
    expect(world.starts.filter((entry) => entry.runId === accepted.id)).toEqual(
      [],
    );
    expect(await loadWorkerRun(futureIdentity)).toBeNull();
    expect(await world.as("A", () => advanceTask(futureIdentity))).toEqual({
      state: "done",
    });
    expect(await world.as("A", () => wakeTask(accepted.id))).toBe("idle");
    expect(diffFootprints(before, await runFootprint(accepted.id))).toEqual([]);

    // A new device of the owner still reads it, as parked and with no progress of A's kind to follow;
    // intruder sees nothing.
    const snapshot = await world.as("A", () =>
      getRunSnapshot(owner.userId, accepted.id),
    );
    expect(await getRunEvents(owner.userId, accepted.id, 0)).toMatchObject({
      lastSeq: 0,
      finished: false,
      events: [],
    });
    expect(snapshot).toMatchObject({
      id: accepted.id,
      status: "waiting",
      parked: true,
    });
    const intruder = await taskOwner();
    expect(await getRunSnapshot(intruder.userId, accepted.id)).toBeNull();
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(1);
  }, 15_000);

  it("D8a • unknown checkpoint key survives act, batch fold and next decision, and is dropped only by steer", async () => {
    const web = frozenWeb({ sets: [sources] });
    vi.stubGlobal("fetch", web.fetch);
    const world = makeWorld({
      A: { env: { CHAT_TASK_STARTS: "1" } },
    });

    const script: Output[] = [
      reads.slice(0, 2),
      reads.slice(2, 4),
      reads.slice(2, 6),
      reads.slice(6),
      correct,
      finalAnswer,
    ];
    const { t, wrunA, aIdentity } = await startOnA(world, {
      text: comparisonRequest,
      script: (i) => script[i] ?? "Unexpected extra step",
      web,
    });

    // Advance to a pending-read checkpoint (plan + decide0 proposing 2 reads).
    expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" });
    expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" });
    expect((await loadWorkerRun(aIdentity))?.work.next).toBe("act");

    const readProbe = async () =>
      (
        await db().query<{ probe: unknown }>(
          "SELECT work_json->'wp5Probe' AS probe FROM chat_runs WHERE id=$1",
          [t.id],
        )
      ).rows[0]?.probe ?? null;

    // Write the unknown checkpoint key at the pending-read checkpoint.
    await db().query(
      `UPDATE chat_runs SET work_json = work_json || '{"wp5Probe":{"v":1}}'::jsonb WHERE id=$1`,
      [t.id],
    );
    expect(await readProbe()).toEqual({ v: 1 });

    // 1. Act (first read of batch 1; still pending read 2).
    expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" });
    expect((await loadWorkerRun(aIdentity))?.work.next).toBe("act");
    expect(await readProbe()).toEqual({ v: 1 });

    // 2. Act + batch fold (second read finishes batch 1 -> work.next becomes "decide").
    expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" });
    expect((await loadWorkerRun(aIdentity))?.work.next).toBe("decide");
    expect(await readProbe()).toEqual({ v: 1 });

    // 3. Next decision (decide1 proposes reads 3-4 -> work.next becomes "act").
    expect(await world.step(wrunA, t.services)).toEqual({ state: "advance" });
    expect((await loadWorkerRun(aIdentity))?.work.next).toBe("act");
    expect(await readProbe()).toEqual({ v: 1 });

    // Documented exception: steer rebuilds work from initialWork(), dropping the unknown key.
    const beforeSteer = (await getRunSnapshot(t.userId, t.id))!;
    await world.as("A", () =>
      submitCommand(t.userId, t.id, {
        commandId: randomUUID(),
        expectedVersion: beforeSteer.version,
        action: { type: "steer", text: steerText },
      }),
    );
    expect(await readProbe()).toBeNull();

    // Finish the steered run cleanly and check release invariants.
    await drainOnWorld(world, wrunA, t.id, t.services);
    await expectReleaseInvariants(t, {
      status: "completed",
      publishedFiles: 2,
      draftRevisions: 2,
      servedReads: web.served.length,
    });
  }, 25_000);

  it("D8b • older code meets a newer checkpoint: contract N−1 is refused with no change, contract N completes, and a run requiring N refuses N−1 at minimum 0", async () => {
    const N = TASK_WORKER_CONTRACT;
    const a: ClaimIdentity = { contract: N, deployment: deploymentId("A") };
    const b: ClaimIdentity = { contract: N - 1, deployment: deploymentId("B") };
    const c: ClaimIdentity = { contract: N, deployment: deploymentId("C") };
    const web = frozenWeb({ sets: [sources] });
    vi.stubGlobal("fetch", web.fetch);
    const world = makeWorld({
      A: { env: { CHAT_TASK_STARTS: "1" }, identity: a },
      B: { env: { CHAT_TASK_STARTS: "1" }, identity: b },
      C: { env: { CHAT_TASK_STARTS: "1" }, identity: c },
    });
    const script: Output[] = [
      reads.slice(0, 4),
      reads.slice(4),
      correct,
      finalAnswer,
    ];
    const { t, wrunA, aIdentity } = await startOnA(world, {
      text: comparisonRequest,
      script: (i) => script[i] ?? "Unexpected extra step",
      web,
    });

    // Contract-N code on A plans and proposes four reads, then the platform retires A's
    // Workflow run: its lease is gone and the run is due.
    for (let i = 0; i < 2; i++) {
      expect(await world.step(wrunA, t.services)).toEqual({
        state: "advance",
      });
    }
    expect((await loadWorkerRun(aIdentity))?.work.next).toBe("act");
    const advancedByA = await runFootprint(t.id);
    const callsByA = t.calls.length;
    world.kill(wrunA);
    await expireLease(t.id);

    // B, an older build still serving, sweeps while the minimum is 0, and its Workflow run's
    // first step binds. Then the operator raises the minimum to N through C's route function,
    // between that bind and the step's claim. A, at N, advanced the run last, so the run is not
    // released and stays bound to B.
    await world.as("B", () => recoverTasks());
    const bStart = latestStartFor(world, t.id, "B");
    expect(bStart, "deployment B start").toBeDefined();
    expect(bStart!.dispatchKey).not.toBe(aIdentity.dispatchKey);
    const workflowB = world.identity(bStart!.wrun);
    expect(await world.bind(bStart!.wrun)).toBe(true);
    const raised = await world.as("C", () =>
      changeTaskControls({ minWorkerContract: N }),
    );
    expect(raised.controls.minWorkerContract).toBe(N);
    expect(await dispatchKeyOf(t.id)).toBe(bStart!.dispatchKey);

    // B's step loads the run, its claim is refused (RunError "fenced" → done) and the Workflow
    // run ends with no model call and nothing written.
    expect(await loadWorkerRun(workflowB)).not.toBeNull();
    expect(await world.step(bStart!.wrun, t.services)).toEqual({
      state: "done",
    });
    expect(world.isLive(bStart!.wrun)).toBe(false);
    expect(diffFootprints(advancedByA, await runFootprint(t.id))).toEqual([]);
    expect(t.calls.length).toBe(callsByA);

    // Made due again, B's sweep claims nothing: its dispatch claims are refused too.
    await db().query("UPDATE chat_runs SET recover_at=now() WHERE id=$1", [
      t.id,
    ]);
    await world.as("B", () => recoverTasks());
    const bStarts = () =>
      world.starts.filter(
        (entry) => entry.runId === t.id && entry.deployment === "B",
      );
    expect(bStarts()).toHaveLength(1);
    expect(await dispatchKeyOf(t.id)).toBe(bStart!.dispatchKey);

    // The run's own required contract. With the minimum back at 0, B's sweep starts the run again;
    // then contract-N state is stored on it, and B stays refused at its bind, its claim and its
    // next sweep, with the minimum still 0.
    await db().query(
      "SELECT 1 FROM set_chat_task_controls(p_min_worker_contract=>0)",
    );
    await world.as("B", () => recoverTasks());
    expect(bStarts()).toHaveLength(2);
    const bRestart = bStarts()[1]!;
    expect(bRestart.dispatchKey).not.toBe(bStart!.dispatchKey);
    await db().query("UPDATE chat_runs SET required_contract=$2 WHERE id=$1", [
      t.id,
      N,
    ]);
    expect(await world.bind(bRestart.wrun)).toBe(false);
    expect(world.isLive(bRestart.wrun)).toBe(false);
    const restartedB = world.identity(bRestart.wrun);
    expect(await loadWorkerRun(restartedB)).not.toBeNull();
    expect(
      await advanceTask(restartedB, { ...t.services, identity: b }),
    ).toEqual({ state: "done" });
    await db().query("UPDATE chat_runs SET recover_at=now() WHERE id=$1", [
      t.id,
    ]);
    await world.as("B", () => recoverTasks());
    expect(bStarts()).toHaveLength(2);
    expect(await dispatchKeyOf(t.id)).toBe(bRestart.dispatchKey);
    expect(diffFootprints(advancedByA, await runFootprint(t.id))).toEqual([]);
    expect(t.calls.length).toBe(callsByA);

    // C, at contract N, claims under a rotated key and completes. No attempt is B's.
    await world.as("C", () => recoverTasks());
    const cStart = latestStartFor(world, t.id, "C");
    expect(cStart, "deployment C start").toBeDefined();
    expect(cStart!.dispatchKey).not.toBe(bRestart.dispatchKey);
    await drainOnWorld(world, cStart!.wrun, t.id, t.services);
    const attempts = await claimedBy(t.id);
    const firstC = attempts.findIndex(
      (attempt) => attempt.deployment === c.deployment,
    );
    expect(firstC).toBeGreaterThan(0);
    for (const [index, attempt] of attempts.entries())
      expect(attempt).toMatchObject({
        contract: N,
        deployment: index < firstC ? a.deployment : c.deployment,
      });
    expect(
      (
        await db().query<{ required: number }>(
          "SELECT required_contract AS required FROM chat_runs WHERE id=$1",
          [t.id],
        )
      ).rows[0]!.required,
    ).toBe(N);
    await expectReleaseInvariants(t, {
      status: "completed",
      publishedFiles: 2,
      draftRevisions: 2,
      servedReads: web.served.length,
    });
  }, 25_000);
});
