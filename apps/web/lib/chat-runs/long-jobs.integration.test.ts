import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getActions, latestDrafts } from "./artifacts";
import { admissionLimits } from "../inference-policy";
import { reclaimSandboxes } from "./compute/cleanup";
import { jobHandle, type JobHandle } from "./compute/handle";
import { LONG_JOB_NOTE, TOO_LATE } from "./compute/tools";
import { STILL_RUNNING } from "./compute/collect";
import { taskContext } from "./context";
import { prepareAction, type PreparedAction } from "./decide";
import { claimOperation, saveStep } from "./operations";
import { LONG_JOB_CONTRACT, TASK_WORKER_CONTRACT } from "./runtime-fence";
import { task } from "./test-worker";
import type { RunRow } from "./types";
import type {
  collectSandbox,
  executeSandbox,
  Execution,
  probeSandbox,
  Program,
  removeSandbox,
  startSandbox,
} from "./compute/sandbox";

// Long computation jobs (WP3 §2.3, §5 U4) against real SQL, with the machine layer simulated: each
// started job is a machine that runs until a test finishes it, expires at its lifetime unless a
// probe extends it, and is removed by a collect or the cleanup sweep. Time moves by shifting the
// job's stored start and deadline back (and its machine's), so no clock is faked.

type Machine = {
  name: string;
  command: string;
  wall: number;
  program: Program;
  startedAt: number;
  timeoutMs: number;
  exit: number | null;
  result: Execution;
  removed: boolean;
  extensions: number[];
};
const machines = new Map<string, Machine>();
const sdk = vi.hoisted(() => ({
  executeSandbox: vi.fn<typeof executeSandbox>(),
  startSandbox: vi.fn<typeof startSandbox>(),
  probeSandbox: vi.fn<typeof probeSandbox>(),
  collectSandbox: vi.fn<typeof collectSandbox>(),
  removeSandbox: vi.fn<typeof removeSandbox>(),
}));
vi.mock("./compute/sandbox", async (original) => ({
  ...(await original<typeof import("./compute/sandbox")>()),
  ...sdk,
}));
// While `busy`, every task slot is taken, so a claim finds no capacity.
const slots = vi.hoisted(() => ({ busy: false }));
vi.mock("./admission", async (importOriginal) => {
  const admission = await importOriginal<typeof import("./admission")>();
  return {
    ...admission,
    claimTaskSlot: (...args: Parameters<typeof admission.claimTaskSlot>) =>
      slots.busy ? Promise.resolve(false) : admission.claimTaskSlot(...args),
  };
});

const success = (fields: Partial<Execution> = {}): Execution => ({
  exitCode: 0,
  stdout: "3\n",
  stderr: "",
  oversized: false,
  ...fields,
});
const expired = (m: Machine) => Date.now() >= m.startedAt + m.timeoutMs;
function simulate() {
  sdk.executeSandbox.mockReset().mockResolvedValue({
    result: success(),
    removed: true,
    seconds: 4,
  });
  sdk.startSandbox
    .mockReset()
    .mockImplementation(async (name, program, wall) => {
      const command = "cmd-" + randomUUID().slice(0, 8);
      machines.set(name, {
        name,
        command,
        wall,
        program,
        startedAt: Date.now(),
        timeoutMs: (wall + 30) * 1000,
        exit: null,
        result: success(),
        removed: false,
        extensions: [],
      });
      return { command };
    });
  sdk.probeSandbox
    .mockReset()
    .mockImplementation(async (name, _command, limits) => {
      const m = machines.get(name);
      if (!m || m.removed || expired(m)) return { state: "gone" };
      if (m.exit === null) return { state: "running" };
      const by = Math.min(limits.extendMs, limits.capMs - m.timeoutMs);
      if (by <= 0) return { state: "finished", exitCode: m.exit };
      m.timeoutMs += by;
      m.extensions.push(by);
      return { state: "finished", exitCode: m.exit, timeoutMs: m.timeoutMs };
    });
  sdk.collectSandbox
    .mockReset()
    .mockImplementation(async (name, _command, _report, overdueAt) => {
      const m = machines.get(name);
      if (!m || m.removed || expired(m))
        return { state: "gone", removed: false };
      if (m.exit === null) {
        if (Date.now() < overdueAt) return { state: "running" };
        m.removed = true;
        return { state: "overdue", removed: true };
      }
      m.removed = true;
      return { state: "finished", result: m.result, removed: true };
    });
  sdk.removeSandbox.mockReset().mockImplementation(async (name) => {
    const m = machines.get(name);
    if (m) m.removed = true;
    return true;
  });
}

const call = (name: string, input: unknown) => [{ name, input }];
const script = () =>
  call("create_file", {
    name: "compute",
    format: "js",
    content: "console.log(1+2)",
  });
async function current(run: RunRow) {
  const refs = await latestDrafts(run);
  return refs.find((f) => f.name.startsWith("compute."))!;
}
const runCode = async (run: RunRow, extra: Record<string, unknown> = {}) =>
  call("run_code", {
    scriptId: (await current(run)).id,
    inputIds: [],
    ...extra,
  });
const buildId = async (run: RunRow) =>
  (await getActions(run)).filter((a) => a.tool === "run_code").at(-1)!.id;
const base = "Run and test a JavaScript calculation offline.";
/** create_file, a long run_code, a long run_tests of it, then the answer. */
const longJobs =
  (wall = 200) =>
  async (i: number, run: RunRow) =>
    i === 0
      ? script()
      : i === 1
        ? runCode(run, { timeLimitSeconds: wall })
        : i === 2
          ? call("run_tests", {
              jobId: await buildId(run),
              assertions: [{ stdout: "3" }],
            })
          : "The answer is three.";

type JobRow = {
  id: string;
  tool: string;
  state: string;
  result: Record<string, unknown> | null;
  receipt: Record<string, unknown> & { handle?: JobHandle };
};
async function jobRows(id: string) {
  return (
    await db().query<JobRow>(
      `SELECT id, tool, state, result_json AS result, receipt_json AS receipt FROM chat_run_actions
       WHERE run_id=$1 AND tool IN ('run_code','run_tests') ORDER BY batch, ordinal`,
      [id],
    )
  ).rows;
}
const lastJob = async (id: string) => (await jobRows(id)).at(-1);
async function attemptsOf(id: string, actionId: string) {
  return (
    await db().query<{
      operation: string;
      outcome: string | null;
      reserved: number | null;
      charged: number | null;
    }>(
      `SELECT operation, outcome, (reservation->>'sandboxSeconds')::integer AS reserved,
         (charged->>'sandboxSeconds')::integer AS charged
       FROM chat_run_attempts WHERE run_id=$1 AND action_id=$2 ORDER BY generation`,
      [id, actionId],
    )
  ).rows;
}
async function runState(id: string) {
  return (
    await db().query<{
      status: string;
      message: string;
      unleased: boolean;
      contract: number;
      seconds: number;
      events: number;
      wakeMs: number;
    }>(
      `SELECT status, last_message AS message, coalesce(lease_until<=clock_timestamp(),true) AS unleased,
         required_contract AS contract, (usage_json->>'sandboxSeconds')::integer AS seconds,
         event_seq AS events,
         greatest(0,extract(epoch FROM next_wake_at-clock_timestamp())*1000)::integer AS "wakeMs"
       FROM chat_runs WHERE id=$1`,
      [id],
    )
  ).rows[0]!;
}
async function intents(id: string) {
  return (
    await db().query<{ name: string; due: Date; dueNow: boolean }>(
      `SELECT name, due_at AS due, due_at<=clock_timestamp() AS "dueNow"
       FROM chat_sandbox_cleanup WHERE run_id=$1`,
      [id],
    )
  ).rows;
}
/** Move the run's submitted jobs `ms` further into their run, as a clock would. */
async function elapse(id: string, ms: number) {
  for (const job of await jobRows(id)) {
    const handle = job.receipt?.handle;
    if (!handle) continue;
    const shifted = jobHandle.parse({
      ...handle,
      startedAt: new Date(Date.parse(handle.startedAt) - ms).toISOString(),
      deadlineAt: new Date(Date.parse(handle.deadlineAt) - ms).toISOString(),
    });
    await db().query(
      "UPDATE chat_run_actions SET receipt_json=jsonb_set(receipt_json,'{handle}',$3::jsonb) WHERE run_id=$1 AND id=$2",
      [id, job.id, JSON.stringify(shifted)],
    );
    const machine = machines.get(handle.name);
    if (machine) machine.startedAt -= ms;
  }
}
const machineOf = async (id: string) =>
  machines.get((await lastJob(id))!.receipt.handle!.name)!;
type Task = Awaited<ReturnType<typeof task>>;
/** Advance, collapsing waits, until `done` holds. */
async function advanceUntil(t: Task, done: () => Promise<boolean>, limit = 20) {
  for (let i = 0; i < limit && !(await done()); i++) {
    const step = await t.advance();
    if (step.state === "done") break;
    if (step.state === "sleep") await t.wake();
  }
  expect(await done()).toBe(true);
}
const submitted =
  (t: Task, tool = "run_code") =>
  async () => {
    const job = await lastJob(t.id);
    return (
      job?.tool === tool && job.state === "pending" && !!job.receipt?.handle
    );
  };
const decided = (t: Task) => async () => {
  const run = await t.load();
  return (
    run.work.next === "act" &&
    (await jobRows(t.id)).some(
      (j) => j.tool === "run_code" && j.state === "pending" && !j.receipt,
    )
  );
};
const ownerBucket = (userId: string) =>
  "sandbox:" + admissionLimits(userId).principal;
async function daily(userId: string) {
  return (
    (
      await db().query<{ requests: number }>(
        "SELECT requests FROM chat_request_budgets WHERE bucket=$1",
        [ownerBucket(userId)],
      )
    ).rows[0]?.requests ?? 0
  );
}
const INTERRUPTED = "Job interrupted. Its result was discarded.";

database("long computation jobs: submit, probe, collect", () => {
  setupTaskDatabase();
  beforeEach(async () => {
    vi.stubEnv("CHAT_TASK_FILES", "1");
    vi.stubEnv("CHAT_TASK_COMPUTE", "1");
    vi.stubEnv("CHAT_TASK_LONG_JOBS", "1");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "synthetic-never-used");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("JINA_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    vi.stubGlobal("fetch", async () => {
      throw Error("No network in the synthetic trial");
    });
    machines.clear();
    simulate();
    slots.busy = false;
    await db().query(
      "DELETE FROM chat_request_budgets WHERE bucket LIKE 'sandbox%'",
    );
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    slots.busy = false;
    await db().query("DELETE FROM chat_sandbox_cleanup");
    await db().query(
      `UPDATE chat_task_controls SET starts_open=true, min_worker_contract=0,
        draining_deployments='{}', fenced_deployments='{}', note=NULL`,
    );
  });

  it("runs a 200 s job over several wakes with no decision and no lease between probes, charging its seconds once", async () => {
    const t = await task(base, longJobs(), { compute: true });
    await advanceUntil(t, submitted(t));
    const build = (await lastJob(t.id))!;
    const handle = build.receipt.handle!;
    expect(build.receipt).toMatchObject({
      status: "running",
      wallSeconds: 200,
      summary:
        "Running the saved program without network access, for up to 4 minutes",
    });
    expect(handle).toMatchObject({ wallSeconds: 200, lifetimeSeconds: 230 });
    expect(Date.parse(handle.deadlineAt) - Date.parse(handle.startedAt)).toBe(
      200_000,
    );
    const machine = machines.get(handle.name)!;
    expect(machine).toMatchObject({ command: handle.command, wall: 200 });
    expect(machine.program.script.toString()).toBe("console.log(1+2)");
    expect(sdk.executeSandbox).not.toHaveBeenCalled();
    // The submit: one claimed draft that reserved the lifetime, charged nothing, and raised the
    // run's required contract; six of the day's machines; no lease or slot is held.
    expect(await attemptsOf(t.id, build.id)).toEqual([
      { operation: "draft", outcome: "saved", reserved: 230, charged: 0 },
    ]);
    const submittedState = await runState(t.id);
    expect(submittedState).toMatchObject({
      status: "waiting",
      unleased: true,
      contract: LONG_JOB_CONTRACT,
      seconds: 0,
    });
    expect(LONG_JOB_CONTRACT).toBe(2);
    // Later contracts (escalation is 3) keep the long-job contract: this build still meets it.
    expect(TASK_WORKER_CONTRACT).toBeGreaterThanOrEqual(LONG_JOB_CONTRACT);
    expect(await daily(t.userId)).toBe(6);
    const [intent] = await intents(t.id);
    expect(intent!.name).toBe(handle.name);
    expect(new Date(intent!.due).getTime()).toBe(
      Date.parse(handle.deadlineAt) + 60_000,
    );
    // A caller that cannot wait (the synchronous form) is told to come back later.
    const run = await t.load();
    await expect(
      taskContext(run).then((ctx) =>
        prepareAction(run, ctx, new AbortController().signal),
      ),
    ).rejects.toMatchObject({ code: "stale" });
    // A worker older than the long-job contract can no longer claim the run.
    await t.wake();
    await expect(
      claimOperation(
        await t.load(),
        { kind: "decision" },
        { contract: 1, deployment: "dpl_older" },
      ),
    ).rejects.toMatchObject({ code: "fenced" });

    // Probes on timers: a visible wait each time, no claim, no decision.
    const decisions = t.prompts.length;
    const events = submittedState.events;
    const waits: number[] = [];
    for (const [shift, restart] of [
      [10_000, false],
      [20_000, true],
      [30_000, false],
    ] as const) {
      await elapse(t.id, shift);
      await t.wake();
      // A replacement worker probes the same job.
      if (restart) await t.restart();
      const step = await t.advance();
      expect(step.state).toBe("sleep");
      waits.push(step.state === "sleep" ? step.delayMs : 0);
      expect(await runState(t.id)).toMatchObject({
        status: "waiting",
        message: STILL_RUNNING,
        unleased: true,
      });
      expect((await t.snapshot())?.jobs?.[0]).toMatchObject({
        id: build.id,
        status: "running",
      });
    }
    expect(waits).toEqual([20_000, 30_000, 30_000]);
    expect(t.prompts.length).toBe(decisions);
    expect(await attemptsOf(t.id, build.id)).toHaveLength(1);
    // One visible wait: the message changed once.
    expect((await runState(t.id)).events).toBe(events + 1);
    expect(sdk.probeSandbox).toHaveBeenCalledTimes(3);
    expect(sdk.collectSandbox).not.toHaveBeenCalled();

    // The program finishes; the next probe extends its machine and the collect claims it.
    machine.exit = 0;
    await elapse(t.id, 15_000);
    await t.wake();
    expect(await t.advance()).toEqual({ state: "advance" });
    const collected = (await jobRows(t.id)).find((j) => j.id === build.id)!;
    expect(collected.state).toBe("succeeded");
    expect(collected.receipt).toMatchObject({
      status: "passed",
      exitCode: 0,
      wallSeconds: 200,
    });
    expect(collected.receipt).not.toHaveProperty("handle");
    const seconds = collected.receipt.seconds as number;
    expect(seconds).toBeGreaterThanOrEqual(75);
    expect(seconds).toBeLessThanOrEqual(77);
    expect(await attemptsOf(t.id, build.id)).toEqual([
      { operation: "draft", outcome: "saved", reserved: 230, charged: 0 },
      { operation: "draft", outcome: "saved", reserved: 230, charged: seconds },
    ]);
    expect((await runState(t.id)).seconds).toBe(seconds);
    expect(machine).toMatchObject({ removed: true, extensions: [120_000] });
    expect(await intents(t.id)).toEqual([]);
    expect(t.prompts.length).toBe(decisions);
    // The next decision follows the saved result.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(t.prompts.length).toBe(decisions + 1);
    expect(t.prompts.at(-1)).toContain(
      "The program finished. Its result still needs a test.",
    );
  });

  it("tests a long build as a long job with the same limit and publishes the checked result", async () => {
    const t = await task(base, longJobs(60), { compute: true });
    await advanceUntil(t, submitted(t));
    const build = (await lastJob(t.id))!;
    expect(build.receipt.summary).toBe(
      "Running the saved program without network access, for up to 1 minute",
    );
    (await machineOf(t.id)).exit = 0;
    await elapse(t.id, 20_000);
    await advanceUntil(t, submitted(t, "run_tests"));
    const test = (await lastJob(t.id))!;
    expect(test.receipt).toMatchObject({
      wallSeconds: 60,
      summary:
        "Testing the saved version on a fresh machine, for up to 1 minute",
      buildId: build.id,
    });
    expect(test.receipt.handle).toMatchObject({
      wallSeconds: 60,
      lifetimeSeconds: 90,
    });
    (await machineOf(t.id)).exit = 0;
    await elapse(t.id, 10_000);
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect((await t.turn())?.[1]?.content).toContain("three");
    const [built, tested] = await jobRows(t.id);
    const seconds = [built!, tested!].map(
      (job) => job.receipt.seconds as number,
    );
    expect(seconds[0]).toBeGreaterThanOrEqual(21);
    expect(seconds[0]).toBeLessThanOrEqual(23);
    expect(seconds[1]).toBeGreaterThanOrEqual(11);
    expect(seconds[1]).toBeLessThanOrEqual(13);
    for (const job of [built!, tested!]) {
      expect(job.receipt).toMatchObject({ status: "passed", wallSeconds: 60 });
      expect(job.receipt).not.toHaveProperty("handle");
      expect(await attemptsOf(t.id, job.id)).toHaveLength(2);
    }
    expect((await runState(t.id)).seconds).toBe(seconds[0]! + seconds[1]!);
    // Two machines of 90 s each count as two units apiece.
    expect(await daily(t.userId)).toBe(4);
    expect(sdk.startSandbox).toHaveBeenCalledTimes(2);
    expect(sdk.executeSandbox).not.toHaveBeenCalled();
    expect(t.reviews).toHaveLength(1);
  });

  it.each(["crash", "fence"] as const)(
    "probes and collects a job whose submit lost its lease after the handle commit (%s), charging nothing more",
    async (mode) => {
      const t = await task(base, longJobs(), { compute: true });
      await advanceUntil(t, decided(t));
      const run = await t.load();
      const step = prepareAction(
        run,
        await taskContext(run),
        new AbortController().signal,
      );
      const bad = {
        contract: TASK_WORKER_CONTRACT,
        deployment: "dpl_bad_" + randomUUID().slice(0, 8),
      };
      const lease = await claimOperation(
        run,
        step.operation,
        mode === "fence" ? bad : undefined,
      );
      const late = await step.execute(lease);
      const job = (await lastJob(t.id))!;
      expect(job.state).toBe("executing");
      expect(job.receipt.handle?.submitGeneration).toBe(lease.generation);
      if (mode === "fence") {
        await db().query("SELECT 1 FROM set_chat_task_controls(p_fence=>$1)", [
          bad.deployment,
        ]);
        expect(
          (await db().query("SELECT * FROM release_chat_task_workers()"))
            .rows[0],
        ).toMatchObject({ leases_ended: 1 });
      }
      await t.restart();
      await expect(saveStep(lease, late)).rejects.toMatchObject({
        code: "stale",
      });
      // Executing with no live lease: a submitted job, read as running, never as interrupted.
      const snapshot = await t.snapshot();
      expect(snapshot?.jobs?.[0]).toMatchObject({
        id: job.id,
        status: "running",
      });
      expect(snapshot?.message).not.toContain("interrupted");
      expect((await lastJob(t.id))!.receipt.status).toBe("running");
      await t.advance();
      expect(sdk.probeSandbox).toHaveBeenCalledOnce();
      expect(await runState(t.id)).toMatchObject({ message: STILL_RUNNING });
      (await machineOf(t.id)).exit = 0;
      await t.wake();
      expect(await t.advance()).toEqual({ state: "advance" });
      expect((await jobRows(t.id)).find((j) => j.id === job.id)).toMatchObject({
        state: "succeeded",
        receipt: { status: "passed" },
      });
      // The lost submit is charged its whole reservation; the collect charges nothing more.
      expect(await attemptsOf(t.id, job.id)).toEqual([
        {
          operation: "draft",
          outcome: "uncertain",
          reserved: 230,
          charged: 230,
        },
        { operation: "draft", outcome: "saved", reserved: 230, charged: 0 },
      ]);
      expect((await runState(t.id)).seconds).toBe(230);
    },
  );

  it("re-probes a job whose collect lost its lease and never charges it twice", async () => {
    const t = await task(base, longJobs(60), { compute: true });
    await advanceUntil(t, submitted(t));
    const job = (await lastJob(t.id))!;
    const machine = await machineOf(t.id);
    machine.exit = 0;
    await elapse(t.id, 40_000);
    await t.wake();
    // A collect claimed, then lost before it ran: the machine and its result are still there.
    let run = await t.load();
    const step = prepareAction(
      run,
      await taskContext(run),
      new AbortController().signal,
      {
        job: { id: job.id, probe: { state: "finished", exitCode: 0 } },
      },
    ) as PreparedAction;
    expect(step.operation).toMatchObject({ kind: "draft", actionId: job.id });
    await claimOperation(run, step.operation);
    await t.restart();
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await jobRows(t.id)).find((j) => j.id === job.id)).toMatchObject({
      state: "succeeded",
      receipt: { status: "passed" },
    });
    expect(await attemptsOf(t.id, job.id)).toEqual([
      { operation: "draft", outcome: "saved", reserved: 90, charged: 0 },
      { operation: "draft", outcome: "uncertain", reserved: 90, charged: 90 },
      { operation: "draft", outcome: "saved", reserved: 90, charged: 0 },
    ]);
    expect((await runState(t.id)).seconds).toBe(90);
    expect(machine.removed).toBe(true);

    // A collect that removed the machine and then lost its lease: the next one finds it gone.
    await advanceUntil(t, submitted(t, "run_tests"));
    const test = (await lastJob(t.id))!;
    (await machineOf(t.id)).exit = 0;
    await t.wake();
    run = await t.load();
    const collect = prepareAction(
      run,
      await taskContext(run),
      new AbortController().signal,
      {
        job: { id: test.id, probe: { state: "finished", exitCode: 0 } },
      },
    ) as PreparedAction;
    const lease = await claimOperation(run, collect.operation);
    const late = await collect.execute(lease);
    await t.restart();
    await expect(saveStep(lease, late)).rejects.toMatchObject({
      code: "stale",
    });
    expect(await t.advance()).toEqual({ state: "advance" });
    const lost = (await jobRows(t.id)).find((j) => j.id === test.id)!;
    expect(lost).toMatchObject({
      state: "failed",
      receipt: {
        status: "failed",
        summary:
          "The isolated machine stopped before its result was collected. No output was accepted.",
      },
    });
    expect(
      (await attemptsOf(t.id, test.id)).map((a) => [a.outcome, a.charged]),
    ).toEqual([
      ["saved", 0],
      ["uncertain", 90],
      ["failed", 0],
    ]);
    expect((await runState(t.id)).seconds).toBe(180);
  });

  it("probes two seconds after the wall limit and stops a job still running five seconds past it", async () => {
    const t = await task(base, longJobs(), { compute: true });
    await advanceUntil(t, submitted(t));
    const job = (await lastJob(t.id))!;
    const machine = await machineOf(t.id);
    await elapse(t.id, 195_000);
    await t.wake();
    const before = await t.advance();
    expect(before.state).toBe("sleep");
    const toLimit = before.state === "sleep" ? before.delayMs : 0;
    expect(toLimit).toBeGreaterThan(6_000);
    expect(toLimit).toBeLessThanOrEqual(7_000);
    expect((await runState(t.id)).wakeMs).toBeLessThanOrEqual(7_000);
    // The probe two seconds past the limit still finds it running: one more short wait.
    await elapse(t.id, 7_000);
    await t.wake();
    const after = await t.advance();
    expect(after.state === "sleep" && after.delayMs).toBeGreaterThan(2_000);
    expect(after.state === "sleep" && after.delayMs).toBeLessThanOrEqual(3_000);
    await elapse(t.id, 3_000);
    await t.wake();
    expect(await t.advance()).toEqual({ state: "advance" });
    const stopped = (await jobRows(t.id)).find((j) => j.id === job.id)!;
    expect(stopped).toMatchObject({
      state: "failed",
      receipt: {
        status: "failed",
        summary:
          "The program ran past its 4-minute limit and was stopped. No output was accepted.",
      },
    });
    expect(machine.removed).toBe(true);
    expect(stopped.receipt).not.toHaveProperty("handle");
    const charged = (await runState(t.id)).seconds;
    expect(charged).toBeGreaterThanOrEqual(205);
    expect(charged).toBeLessThanOrEqual(207);
  });

  it("collects a finished job after slot waits longer than its machine's margin, extending the machine within the cap", async () => {
    const t = await task(base, longJobs(), { compute: true });
    await advanceUntil(t, submitted(t));
    const job = (await lastJob(t.id))!;
    const machine = await machineOf(t.id);
    machine.exit = 0;
    slots.busy = true;
    await elapse(t.id, 10_000);
    await t.wake();
    expect((await t.advance()).state).toBe("sleep");
    expect(await runState(t.id)).toMatchObject({
      message: "Waiting for a background slot",
    });
    // Past the machine's own lifetime (230 s): alive only because the probe extended it.
    await elapse(t.id, 250_000);
    await t.wake();
    expect((await t.advance()).state).toBe("sleep");
    expect(machine.extensions).toEqual([120_000, 120_000]);
    const [intent] = await intents(t.id);
    expect(new Date(intent!.due).getTime()).toBeGreaterThanOrEqual(
      Date.parse((await lastJob(t.id))!.receipt.handle!.startedAt) +
        470_000 +
        60_000,
    );
    slots.busy = false;
    await elapse(t.id, 100_000);
    await t.wake();
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(machine.extensions).toEqual([120_000, 120_000, 60_000]);
    expect(machine.timeoutMs).toBe(230_000 + 300_000);
    expect((await jobRows(t.id)).find((j) => j.id === job.id)).toMatchObject({
      state: "succeeded",
      receipt: { status: "passed", seconds: 230 },
    });
    expect((await runState(t.id)).seconds).toBe(230);
    expect(await attemptsOf(t.id, job.id)).toHaveLength(2);
  });

  it("counts a 240 s job as six of the day's machines and refuses one that no longer fits", async () => {
    const owner = await taskOwner();
    await db().query(
      "INSERT INTO chat_request_budgets(bucket,window_start,requests) VALUES($1,date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',5)",
      [ownerBucket(owner.userId)],
    );
    const t = await task(base, longJobs(240), { compute: true, owner });
    await t.drain();
    expect(sdk.startSandbox).not.toHaveBeenCalled();
    expect(await daily(owner.userId)).toBe(5);
    expect(await intents(t.id)).toEqual([]);
    expect((await t.snapshot())?.status).toBe("blocked");
    expect((await t.turn())?.[1]?.content).toContain(
      "daily limit for running code",
    );
    expect((await runState(t.id)).contract).toBe(0);

    const other = await task(base, longJobs(240), { compute: true });
    await advanceUntil(other, submitted(other));
    expect(await daily(other.userId)).toBe(6);
    expect((await machineOf(other.id)).timeoutMs).toBe(270_000);
  });

  it.each(["stop", "steer", "pause", "cancel_job"] as const)(
    "interrupts a submitted job between probes on %s and never collects it",
    async (mode) => {
      const t = await task(
        base,
        async (i, run) =>
          i <= 1 ? longJobs()(i, run) : "I could not finish the calculation.",
        { compute: true },
      );
      await advanceUntil(t, submitted(t));
      const job = (await lastJob(t.id))!;
      await t.advance();
      expect(sdk.probeSandbox).toHaveBeenCalledOnce();
      if (mode === "steer")
        await t.command({
          type: "steer",
          text: "Use a different calculation instead.",
        });
      else if (mode === "cancel_job")
        await t.command({ type: "cancel_job", jobId: job.id });
      else await t.command({ type: mode });
      const after = (await jobRows(t.id)).find((j) => j.id === job.id)!;
      expect(after.receipt).toMatchObject({
        status: "interrupted",
        summary: INTERRUPTED,
      });
      expect(after.state).toBe(
        mode === "stop" || mode === "steer" ? "obsolete" : "pending",
      );
      expect((await intents(t.id))[0]).toMatchObject({ dueNow: true });
      const snapshot = await t.snapshot();
      expect(snapshot?.jobs?.[0]).toMatchObject({ status: "interrupted" });
      if (mode === "pause" || mode === "cancel_job") {
        expect(snapshot?.status).toBe("paused");
        if (mode === "cancel_job")
          expect(snapshot?.message).toBe(
            "Cancelling the job. Task paused for up to 24 hours.",
          );
        await t.command({ type: "resume" });
        await t.advance();
        // The next plan denies the interrupted job, as for any interrupted receipt.
        expect(
          (await jobRows(t.id)).find((j) => j.id === job.id),
        ).toMatchObject({
          state: "failed",
          result: {
            error:
              "A previous job was interrupted. Its output is unverified. Use a new run_code action if still needed.",
          },
          receipt: { status: "interrupted" },
        });
      }
      if (mode !== "stop") await t.command({ type: "stop" });
      await t.drain();
      expect((await t.snapshot())?.status).toBe("cancelled");
      expect(sdk.probeSandbox).toHaveBeenCalledOnce();
      expect(sdk.collectSandbox).not.toHaveBeenCalled();
      await reclaimSandboxes();
      expect(sdk.removeSandbox).toHaveBeenCalledWith(
        job.receipt.handle!.name,
        undefined,
        expect.any(Boolean),
      );
      expect(await intents(t.id)).toEqual([]);
    },
  );

  it("shows a submitted job as interrupted once the run ends without collecting it", async () => {
    const t = await task(base, longJobs(), { compute: true });
    await advanceUntil(t, submitted(t));
    const job = (await lastJob(t.id))!;
    // The collect never came before the delivery phase (say, after long waits for a slot).
    await db().query(
      "UPDATE chat_runs SET deadline_at=clock_timestamp()+interval '60 seconds' WHERE id=$1",
      [t.id],
    );
    await t.drain();
    const snapshot = await t.snapshot();
    expect(snapshot?.status).toBe("blocked");
    expect(snapshot?.jobs?.[0]).toMatchObject({
      id: job.id,
      status: "interrupted",
      summary: INTERRUPTED,
    });
    expect((await lastJob(t.id))!.state).toBe("obsolete");
    expect(sdk.probeSandbox).not.toHaveBeenCalled();
    expect(sdk.collectSandbox).not.toHaveBeenCalled();
    // Its machine is removed by the sweep once its cleanup intent is due.
    await db().query(
      "UPDATE chat_sandbox_cleanup SET due_at=now() WHERE run_id=$1",
      [t.id],
    );
    await reclaimSandboxes();
    expect((await machineOf(t.id)).removed).toBe(true);
    expect(await intents(t.id)).toEqual([]);
  });

  it("cancels a submitted job left executing by a lost lease, which needs no live lease", async () => {
    const t = await task(base, longJobs(), { compute: true });
    await advanceUntil(t, decided(t));
    const run = await t.load();
    const step = prepareAction(
      run,
      await taskContext(run),
      new AbortController().signal,
    );
    await step.execute(await claimOperation(run, step.operation));
    await t.restart();
    const job = (await lastJob(t.id))!;
    expect(job.state).toBe("executing");
    await expect(
      t.command({ type: "cancel_job", jobId: randomUUID() }),
    ).rejects.toMatchObject({ code: "stale" });
    await t.command({ type: "cancel_job", jobId: job.id });
    expect((await t.snapshot())?.status).toBe("paused");
    expect((await lastJob(t.id))!.receipt).toMatchObject({
      status: "interrupted",
    });
    expect((await intents(t.id))[0]).toMatchObject({ dueNow: true });
    // Settlement releases the lost lease's task slot.
    await t.command({ type: "stop" });
    await t.drain();
    expect((await t.snapshot())?.status).toBe("cancelled");
    expect(sdk.collectSandbox).not.toHaveBeenCalled();
  });

  it("refuses a long job that could not be collected before the delivery phase, starting nothing", async () => {
    const t = await task(
      base,
      async (i, run) =>
        i <= 1 ? longJobs()(i, run) : "I could not run it in time.",
      { compute: true },
    );
    await advanceUntil(t, decided(t));
    // 30-minute budget: 3 minutes are kept for delivery; 230 s of lifetime and the 120 s collect
    // window need 530 s left.
    await db().query(
      "UPDATE chat_runs SET deadline_at=clock_timestamp()+interval '520 seconds' WHERE id=$1",
      [t.id],
    );
    expect(await t.advance()).toEqual({ state: "advance" });
    const job = (await lastJob(t.id))!;
    expect(job).toMatchObject({
      state: "failed",
      result: { error: TOO_LATE },
      receipt: null,
    });
    expect(sdk.startSandbox).not.toHaveBeenCalled();
    expect(await intents(t.id)).toEqual([]);
    expect(await daily(t.userId)).toBe(0);
    expect(await runState(t.id)).toMatchObject({ seconds: 0, contract: 0 });
  });

  it.each(["0", "1"])(
    "runs a job without a wall limit synchronously, as today, with CHAT_TASK_LONG_JOBS=%s",
    async (long) => {
      vi.stubEnv("CHAT_TASK_LONG_JOBS", long);
      const t = await task(
        base,
        async (i, run) =>
          i === 0
            ? script()
            : i === 1
              ? runCode(run)
              : i === 2
                ? call("run_tests", {
                    jobId: await buildId(run),
                    assertions: [{ stdout: "3" }],
                  })
                : "The answer is three.",
        { compute: true },
      );
      await t.drain();
      expect((await t.snapshot())?.status).toBe("completed");
      expect(sdk.executeSandbox).toHaveBeenCalledTimes(2);
      expect(sdk.startSandbox).not.toHaveBeenCalled();
      expect(sdk.probeSandbox).not.toHaveBeenCalled();
      for (const job of await jobRows(t.id)) {
        expect(job.receipt).not.toHaveProperty("handle");
        expect(job.receipt).not.toHaveProperty("wallSeconds");
      }
      expect(await runState(t.id)).toMatchObject({ contract: 0, seconds: 8 });
      expect(await daily(t.userId)).toBe(2);
      // The wall limit and its note are offered only with long jobs on.
      const offered = t.calls.find((c) => c.tools.includes("run_code"))!;
      expect(offered.toolDefinitions.includes("timeLimitSeconds")).toBe(
        long === "1",
      );
      expect(offered.toolDefinitions.includes(LONG_JOB_NOTE)).toBe(
        long === "1",
      );
    },
  );
});
