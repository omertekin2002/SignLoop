import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as usage } from "@/app/api/usage/route";
import { getInferenceQuota } from "../server-db";
import { getActions } from "./artifacts";
import { submitCommand } from "./commands";
import { taskContext } from "./context";
import { prepareAction } from "./decide";
import { wakeTask } from "./dispatch";
import { taskFailure } from "./http";
import {
  claimOperation,
  deferCapacity,
  deferForCapacity,
  isAttemptCurrent,
  saveStep,
  surrenderAttempt,
} from "./operations";
import {
  currentIdentity,
  isStartsClosed,
  isWorkerFenced,
  TASK_WORKER_CONTRACT,
} from "./runtime-fence";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  loadWorkerRun,
  RunError,
  type Owner,
} from "./store";
import { syntheticCalendar } from "./test-calendar";
import { task } from "./test-worker";
import type { ClaimIdentity, RunCommand, RunInput, RunRow } from "./types";
import { advanceTask } from "./worker";

// The operator controls of migration 040 against real SQL: the claim gate, the worker
// identity seam, the release, the dispatch gates and closed starts. Only the Workflow API is
// simulated. Every test restores the default controls.

const api = vi.hoisted(() => ({
  start: vi.fn(),
  getHookByToken: vi.fn(),
  resumeHook: vi.fn(),
}));
vi.mock("workflow/api", () => api);
const auth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({ auth }));

const input: RunInput = {
  text: "Compare these vendors",
  files: [],
  budgetMinutes: 30,
};
/** A deployment name of this test's own, so controls touch no other suite's runs. */
const deployment = (label: string) =>
  `dpl_${label}_${randomUUID().slice(0, 8)}`;
const worker = (
  label: string,
  contract = TASK_WORKER_CONTRACT,
): ClaimIdentity => ({
  contract,
  deployment: deployment(label),
});

type Change = {
  startsOpen?: boolean;
  minWorkerContract?: number;
  drain?: string;
  fence?: string;
  restore?: string;
};
async function controls(change: Change) {
  await db().query(
    `SELECT 1 FROM set_chat_task_controls(p_starts_open=>$1,p_min_worker_contract=>$2,
      p_drain=>$3,p_fence=>$4,p_restore=>$5)`,
    [
      change.startsOpen ?? null,
      change.minWorkerContract ?? null,
      change.drain ?? null,
      change.fence ?? null,
      change.restore ?? null,
    ],
  );
}
async function release() {
  return (
    await db().query<{ leases_ended: number; schedulers_released: number }>(
      "SELECT * FROM release_chat_task_workers()",
    )
  ).rows[0]!;
}

async function begin(owner?: Owner) {
  owner ??= await taskOwner();
  const result = await acceptRun(owner, randomUUID(), input);
  if (!("id" in result)) throw Error("unexpected replay");
  const dispatch = (await claimDispatches(result.id))[0]!;
  const bound = { ...dispatch, workflowId: randomUUID() };
  expect(await confirmDispatch(bound)).toBe(true);
  const read = async () => {
    const run = await loadWorkerRun(bound);
    if (!run) throw Error("Run not accessible");
    return run;
  };
  return { ...owner, id: result.id, worker: bound, read };
}
type Task = Awaited<ReturnType<typeof begin>>;

/** One claimed and saved step, as the given worker. */
async function step(t: Task, identity?: ClaimIdentity) {
  const run = await t.read();
  const lease = await claimOperation(run, { kind: "decision" }, identity);
  await saveStep(lease, { work: run.work, message: "Working on your task" });
}
/** An owner command at the run's current version, whichever scheduler holds it. */
const command = async (t: { userId: string; id: string }, action: RunCommand) =>
  submitCommand(t.userId, t.id, {
    commandId: randomUUID(),
    expectedVersion: (
      await db().query<{ version: number }>(
        "SELECT state_version AS version FROM chat_runs WHERE id=$1",
        [t.id],
      )
    ).rows[0]!.version,
    action,
  });

async function attempts(id: string) {
  return (
    await db().query<{
      generation: number;
      operation: string;
      outcome: string | null;
      contract: number | null;
      deployment: string | null;
    }>(
      `SELECT generation, operation, outcome, worker_contract AS contract,
        worker_deployment AS deployment FROM chat_run_attempts WHERE run_id=$1 ORDER BY generation`,
      [id],
    )
  ).rows;
}
/** Everything a refused worker must leave unchanged. */
async function footprint(id: string) {
  return (
    await db().query(
      `SELECT status, state_version, lease_generation, lease_until, slot_token, usage_json,
        work_json, event_seq, dispatch_key, workflow_id, delivery_until, delivery_attempts,
        recover_at, next_wake_at, fault_count,
        (SELECT count(*)::int FROM chat_run_attempts WHERE run_id=r.id) AS attempts
       FROM chat_runs r WHERE id=$1`,
      [id],
    )
  ).rows[0];
}
const due = (id: string) =>
  db().query(
    "UPDATE chat_runs SET recover_at=now(),next_wake_at=now() WHERE id=$1",
    [id],
  );

/** An attempt INSERT with no worker identity, as code from before migration 040 makes it. */
async function claimWithoutIdentity(run: RunRow, settings?: true) {
  const client = await db().connect();
  try {
    if (settings) {
      // A pooled session whose earlier transaction named a worker.
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('signloop.task_contract','7',true), set_config('signloop.task_deployment','dpl_earlier',true)",
      );
      await client.query("COMMIT");
    }
    await client.query("BEGIN");
    const { rows } = await client.query<{
      contract: number | null;
      deployment: string | null;
    }>(
      `INSERT INTO chat_run_attempts(run_id,generation,operation,reservation)
       VALUES ($1,$2,'decision','{}') RETURNING worker_contract AS contract, worker_deployment AS deployment`,
      [run.id, run.generation + 1000],
    );
    return rows[0]!;
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

database("task worker fence and starts switch", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    api.start.mockReset();
    api.getHookByToken.mockReset();
    api.resumeHook.mockReset();
  });
  afterEach(async () => {
    await db().query(
      `UPDATE chat_task_controls SET starts_open=true, min_worker_contract=0,
        draining_deployments='{}', fenced_deployments='{}', note=NULL`,
    );
    vi.unstubAllGlobals();
  });

  it("allows claims with no identity by default and records the identity of every new claim", async () => {
    const t = await begin();
    const run = await t.read();
    expect(currentIdentity()).toEqual({
      contract: TASK_WORKER_CONTRACT,
      deployment: "local",
    });
    expect(await claimWithoutIdentity(run)).toEqual({
      contract: null,
      deployment: null,
    });
    // Transaction-local settings never reach a later transaction of the same session.
    expect(await claimWithoutIdentity(run, true)).toEqual({
      contract: null,
      deployment: null,
    });

    const lease = await claimOperation(run, { kind: "decision" });
    expect(lease.identity).toEqual({
      contract: TASK_WORKER_CONTRACT,
      deployment: "local",
    });
    await surrenderAttempt(lease);
    const other = worker("other");
    const second = await claimOperation(
      { ...run, generation: lease.generation },
      { kind: "decision" },
      other,
    );
    expect(second.identity).toEqual(other);
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_from_env");
    await saveStep(second, { work: run.work, message: "Working on your task" });
    await step(t);
    expect(await attempts(t.id)).toEqual([
      {
        generation: 1,
        operation: "decision",
        outcome: "uncertain",
        contract: TASK_WORKER_CONTRACT,
        deployment: "local",
      },
      {
        generation: 2,
        operation: "decision",
        outcome: "saved",
        contract: TASK_WORKER_CONTRACT,
        deployment: other.deployment,
      },
      {
        generation: 3,
        operation: "decision",
        outcome: "saved",
        contract: TASK_WORKER_CONTRACT,
        deployment: "dpl_from_env",
      },
    ]);
    // A malformed deployment ID is never claimed with.
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl with spaces");
    expect(currentIdentity().deployment).toBe("local");
  });

  it("refuses claims below the minimum contract, before 040's identity included, and allows contract 1", async () => {
    const t = await begin();
    const run = await t.read();
    await controls({ minWorkerContract: 1 });
    const refused = await claimWithoutIdentity(run).catch(
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({
      code: "55000",
      constraint: "chat_task_worker_fence",
    });
    expect(isWorkerFenced(refused)).toBe(true);
    const before = await footprint(t.id);
    await expect(
      claimOperation(run, { kind: "decision" }, worker("old", 0)),
    ).rejects.toMatchObject({ code: "fenced" });
    expect(await footprint(t.id)).toEqual(before);
    const one = worker("one", 1);
    await step(t, one);
    expect(await attempts(t.id)).toMatchObject([
      { contract: 1, deployment: one.deployment, outcome: "saved" },
    ]);
  });

  it("refuses a run to workers below its required contract, which never falls", async () => {
    const t = await begin();
    await db().query("UPDATE chat_runs SET required_contract=3 WHERE id=$1", [
      t.id,
    ]);
    await db().query("UPDATE chat_runs SET required_contract=1 WHERE id=$1", [
      t.id,
    ]);
    expect(
      (
        await db().query(
          "SELECT required_contract FROM chat_runs WHERE id=$1",
          [t.id],
        )
      ).rows[0],
    ).toEqual({ required_contract: 3 });
    const two = worker("two", 2);
    const before = await footprint(t.id);
    await expect(
      claimOperation(await t.read(), { kind: "decision" }, two),
    ).rejects.toMatchObject({
      code: "fenced",
    });
    await due(t.id);
    const waiting = await footprint(t.id);
    expect(await claimDispatches(t.id, 1, two)).toEqual([]);
    expect(await confirmDispatch(t.worker, two)).toBe(false);
    expect(await footprint(t.id)).toEqual(waiting);
    expect(before.attempts).toBe(0);
    // Any worker with that contract may advance it, whatever the minimum.
    await step(t, worker("three", 3));
    expect(await attempts(t.id)).toMatchObject([
      { contract: 3, outcome: "saved" },
    ]);
  });

  it("lets a drained deployment commit its operation in flight, then refuses its next claim", async () => {
    const t = await begin();
    const draining = worker("draining");
    const run = await t.read();
    const lease = await claimOperation(run, { kind: "decision" }, draining);
    await controls({ drain: draining.deployment });
    expect(await release()).toEqual({
      leases_ended: 0,
      schedulers_released: 0,
    });
    expect(await isAttemptCurrent(lease)).toBe(true);
    await saveStep(lease, { work: run.work, message: "Working on your task" });
    await expect(
      claimOperation(await t.read(), { kind: "decision" }, draining),
    ).rejects.toMatchObject({ code: "fenced" });
    // Once its operation has committed, the next release frees the run's scheduler.
    expect(await release()).toEqual({
      leases_ended: 0,
      schedulers_released: 1,
    });
    const freed = (
      await db().query(
        `SELECT workflow_id AS "workflowId", dispatch_key AS "dispatchKey",
          recover_at<=now() AS due FROM chat_runs WHERE id=$1`,
        [t.id],
      )
    ).rows[0];
    expect(freed).toMatchObject({ workflowId: null, due: true });
    expect(freed.dispatchKey).not.toBe(t.worker.dispatchKey);
    expect(await advanceTask(t.worker, { identity: draining })).toEqual({
      state: "done",
    });
    // The serving deployment's recovery takes it over.
    const [claim] = await claimDispatches(t.id);
    expect(claim?.dispatchKey).toBe(freed.dispatchKey);
  });

  it("ends a fenced worker's lease, retires its calendar send as unknown and reads it back once, with starts closed", async () => {
    const owner = await taskOwner();
    const google = await syntheticCalendar(owner.userId);
    const t = await task(google.request("invite"), google.script("invite"), {
      owner,
      calendar: google.task("invite"),
    });
    await t.advanceMany(6);
    const proposal = (await t.snapshot())!;
    expect(proposal).toMatchObject({ status: "needs_input" });
    await t.command({
      type: "approval",
      approved: true,
      operationId: proposal.approvals![0]!.operationId,
    });
    const run = await t.load();
    const prepared = prepareAction(
      run,
      await taskContext(run),
      new AbortController().signal,
    );
    const bad = worker("bad");
    const lease = await claimOperation(run, prepared.operation, bad);
    const late = await prepared.execute(lease);
    expect(google.inserts).toHaveLength(1);
    expect((await getActions(run)).at(-1)).toMatchObject({
      state: "executing",
    });

    // Read-back, the remaining work and settlement insert no run, so closed starts never stop them.
    await controls({ fence: bad.deployment, startsOpen: false });
    expect(await release()).toEqual({
      leases_ended: 1,
      schedulers_released: 1,
    });
    expect(await isAttemptCurrent(lease)).toBe(false);
    await expect(saveStep(lease, late)).rejects.toMatchObject({
      code: "stale",
    });
    await t.restart();
    await t.drain();
    expect(google.inserts).toHaveLength(1);
    expect(google.unexpected).toEqual([]);
    expect(await t.snapshot()).toMatchObject({
      status: "completed",
      effects: [{ state: "succeeded" }],
    });
    const ledger = await attempts(t.id);
    const claimed = ledger.find((a) => a.generation === lease.generation);
    expect(claimed).toMatchObject({
      outcome: "uncertain",
      deployment: bad.deployment,
    });
    // The next allowed claim was the read-back of the send it found unknown.
    expect(ledger[ledger.indexOf(claimed!) + 1]).toMatchObject({
      operation: "reconcile",
      outcome: "saved",
      deployment: "local",
    });
    expect(
      ledger
        .slice(ledger.indexOf(claimed!) + 1)
        .every((a) => a.deployment === "local"),
    ).toBe(true);
  });

  it("releases only refused workers' unleased runs that are still bound to a scheduler", async () => {
    const fenced = worker("fenced");
    const draining = worker("draining");
    const saved = await begin();
    await step(saved, fenced);
    const allowed = await begin();
    await step(allowed);
    const inFlight = await begin();
    const live = await claimOperation(
      await inFlight.read(),
      { kind: "decision" },
      fenced,
    );
    const soft = await begin();
    const drained = await claimOperation(
      await soft.read(),
      { kind: "decision" },
      draining,
    );
    const unbound = await taskOwner();
    const queued = await acceptRun(unbound, randomUUID(), input);
    if (!("id" in queued)) throw Error("unexpected replay");
    const before = await Promise.all(
      [saved, allowed, inFlight, soft].map((t) => footprint(t.id)),
    );
    const unboundBefore = await footprint(queued.id);

    await controls({ fence: fenced.deployment, drain: draining.deployment });
    expect(await release()).toEqual({
      leases_ended: 1,
      schedulers_released: 2,
    });
    const [afterSaved, afterAllowed, afterInFlight, afterSoft] =
      await Promise.all(
        [saved, allowed, inFlight, soft].map((t) => footprint(t.id)),
      );
    for (const [after, prior] of [
      [afterSaved, before[0]],
      [afterInFlight, before[2]],
    ]) {
      expect(after.workflow_id).toBeNull();
      expect(after.dispatch_key).not.toBe(prior.dispatch_key);
      expect(after.recover_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      expect(after.state_version).toBe(prior.state_version);
    }
    // The live lease ended and keeps its slot for the next claim to reuse.
    expect(afterInFlight.lease_until.getTime()).toBeLessThan(
      before[2].lease_until.getTime(),
    );
    expect(afterInFlight.slot_token).toBe(before[2].slot_token);
    expect(await isAttemptCurrent(live)).toBe(false);
    expect(afterAllowed).toEqual(before[1]);
    expect(afterSoft).toEqual(before[3]);
    expect(await isAttemptCurrent(drained)).toBe(true);
    expect(await footprint(queued.id)).toEqual(unboundBefore);
    // Idempotent.
    expect(await release()).toEqual({
      leases_ended: 0,
      schedulers_released: 0,
    });
  });

  it("keeps an owner wait frozen through a release, then dispatches it on the serving deployment after the owner's command", async () => {
    const t = await begin();
    const bad = worker("bad");
    await step(t, bad);
    await command(t, { type: "pause" });
    await controls({ fence: bad.deployment });
    expect(await release()).toEqual({
      leases_ended: 0,
      schedulers_released: 1,
    });
    const frozen = (
      await db().query(
        `SELECT status, frozen_at IS NOT NULL AS frozen, workflow_id AS "workflowId",
          dispatch_key AS "dispatchKey" FROM chat_runs WHERE id=$1`,
        [t.id],
      )
    ).rows[0];
    expect(frozen).toMatchObject({
      status: "paused",
      frozen: true,
      workflowId: null,
    });
    expect(await claimDispatches(t.id)).toEqual([]);
    expect(await advanceTask(t.worker, { identity: bad })).toEqual({
      state: "done",
    });

    api.start.mockResolvedValue({ runId: "wrun_serving" });
    await command(t, { type: "resume" });
    expect(await wakeTask(t.id)).toBe("dispatched");
    expect(api.start).toHaveBeenCalledTimes(1);
    expect(api.start.mock.calls[0]![1][0]).toEqual({
      id: t.id,
      dispatchKey: frozen.dispatchKey,
    });
    const serving = {
      id: t.id,
      dispatchKey: frozen.dispatchKey,
      workflowId: "wrun_serving",
    };
    expect(await advanceTask(serving)).toEqual({ state: "advance" });
    expect((await attempts(t.id)).at(-1)).toMatchObject({
      outcome: "saved",
      deployment: "local",
    });
  });

  it.each([
    [
      "fenced",
      (w: ClaimIdentity) => controls({ fence: w.deployment }),
      worker("fenced"),
    ],
    [
      "drained",
      (w: ClaimIdentity) => controls({ drain: w.deployment }),
      worker("drained"),
    ],
    [
      "below the minimum",
      () => controls({ minWorkerContract: 1 }),
      worker("old", 0),
    ],
  ] as const)(
    "lets a %s worker claim no dispatch, bind nothing and record no wait",
    async (_, refuse, refused) => {
      const t = await begin();
      await refuse(refused);
      await due(t.id);
      const before = await footprint(t.id);
      expect(await claimDispatches(t.id, 1, refused)).toEqual([]);
      // Nothing anywhere: other tests leave due runs behind.
      expect(await claimDispatches(undefined, 16, refused)).toEqual([]);
      // The run's own scheduler, binding again, as a step does.
      expect(await confirmDispatch(t.worker, refused)).toBe(false);
      const run = await t.read();
      await expect(
        deferCapacity(run, 1000, undefined, refused),
      ).rejects.toMatchObject({ code: "fenced" });
      await expect(deferForCapacity(run, refused)).rejects.toMatchObject({
        code: "fenced",
      });
      expect(await footprint(t.id)).toEqual(before);
      // The serving deployment's wait is recorded as before.
      expect(await deferForCapacity(run)).toBeGreaterThanOrEqual(500);
      expect((await footprint(t.id)).status).toBe("waiting");
    },
  );

  it("ends a refused worker's step with done and changes nothing, even when it would settle", async () => {
    const t = await begin();
    const bad = worker("bad");
    await controls({ fence: bad.deployment });
    const before = await footprint(t.id);
    expect(await advanceTask(t.worker, { identity: bad })).toEqual({
      state: "done",
    });
    expect(await footprint(t.id)).toEqual(before);
    expect(await advanceTask(t.worker)).toEqual({ state: "advance" });
    await command(t, { type: "stop" });
    const stopping = await footprint(t.id);
    expect(await advanceTask(t.worker, { identity: bad })).toEqual({
      state: "done",
    });
    expect(await footprint(t.id)).toEqual(stopping);
    expect(await advanceTask(t.worker)).toEqual({ state: "done" });
    expect((await footprint(t.id)).status).toBe("cancelled");
  });

  it("serves two deployments' steps in one process with the identity each step was given", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_process_env");
    const a = worker("a");
    const b = worker("b");
    const first = await begin();
    const second = await begin();
    expect(
      await Promise.all([
        advanceTask(first.worker, { identity: a }),
        advanceTask(second.worker, { identity: b }),
      ]),
    ).toEqual([{ state: "advance" }, { state: "advance" }]);
    expect(await attempts(first.id)).toMatchObject([
      { deployment: a.deployment, outcome: "saved" },
    ]);
    expect(await attempts(second.id)).toMatchObject([
      { deployment: b.deployment, outcome: "saved" },
    ]);
    await controls({ fence: a.deployment });
    expect(await release()).toEqual({
      leases_ended: 0,
      schedulers_released: 1,
    });
    // Deployment A's scheduler was released; B's recovery restarts the run and settles it.
    expect(await advanceTask(first.worker, { identity: a })).toEqual({
      state: "done",
    });
    const [claim] = await claimDispatches(first.id, 1, b);
    const rebound = { ...claim!, workflowId: randomUUID() };
    expect(await confirmDispatch(rebound, b)).toBe(true);
    // Stop makes each step a settlement, which calls no model.
    await command(first, { type: "stop" });
    await command(second, { type: "stop" });
    expect(await advanceTask(rebound, { identity: a })).toEqual({
      state: "done",
    });
    expect((await footprint(first.id)).status).toBe("stopping");
    expect(await advanceTask(rebound, { identity: b })).toEqual({
      state: "done",
    });
    // A step given no identity claims as this process's own deployment.
    expect(await advanceTask(second.worker)).toEqual({ state: "done" });
    expect((await footprint(first.id)).status).toBe("cancelled");
    expect((await footprint(second.id)).status).toBe("cancelled");
    expect(await attempts(first.id)).toMatchObject([
      { operation: "plan", deployment: a.deployment },
      { operation: "finish", deployment: b.deployment },
    ]);
    expect(await attempts(second.id)).toMatchObject([
      { operation: "plan", deployment: b.deployment },
      { operation: "finish", deployment: "dpl_process_env" },
    ]);
  });

  it("refuses new starts while closed and keeps queued promotion, Stop and recovery working", async () => {
    const t = await begin();
    await command(t, {
      type: "queue_next",
      text: "Then summarise the result.",
    });
    const next = (
      await db().query(
        "SELECT id FROM chat_runs WHERE thread_id=$1 AND status='queued'",
        [t.threadId],
      )
    ).rows[0]!.id as string;
    const other = await begin();
    const newcomer = await taskOwner();
    const used = async (userId: string) =>
      (await getInferenceQuota(userId)).account.used;
    const [otherUsed, newcomerUsed] = [
      await used(other.userId),
      await used(newcomer.userId),
    ];
    auth.mockResolvedValue({ userId: newcomer.userId });
    const access = async () => (await (await usage()).json()).tasks;
    const open = await access();
    expect(open).toBeDefined();
    expect(open.paused).toBeUndefined();

    await controls({ startsOpen: false });
    const refused = await acceptRun(newcomer, randomUUID(), input).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(RunError);
    expect(refused).toMatchObject({ code: "closed" });
    const response = taskFailure(refused);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        "New background tasks are paused. Choose a quick reply, or try again later.",
      code: "closed",
    });
    await expect(
      command(other, { type: "queue_next", text: "Then check the totals." }),
    ).rejects.toMatchObject({ code: "closed" });
    expect([await used(other.userId), await used(newcomer.userId)]).toEqual([
      otherUsed,
      newcomerUsed,
    ]);
    expect(
      (
        await db().query(
          "SELECT count(*)::int AS n FROM chat_runs WHERE thread_id=$1",
          [newcomer.threadId],
        )
      ).rows[0].n,
    ).toBe(0);
    const raw = await db()
      .query(
        `INSERT INTO chat_runs(thread_id,turn_id,input_json,input_digest,budget_minutes,status)
         VALUES ($1,gen_random_uuid(),'{}','x',30,'queued')`,
        [newcomer.threadId],
      )
      .catch((error: unknown) => error);
    expect(raw).toMatchObject({
      code: "55000",
      constraint: "chat_task_starts_closed",
    });
    expect(isStartsClosed(raw)).toBe(true);
    expect(isWorkerFenced(raw)).toBe(false);

    // The composer offers quick replies only.
    expect(await access()).toEqual({
      ...open,
      automatic: false,
      paused: "closed",
    });

    // Stop settles the run and promotes the accepted follow-up, which recovery then starts.
    await command(t, { type: "stop" });
    expect(await advanceTask(t.worker)).toEqual({
      state: "done",
      nextId: next,
    });
    expect((await footprint(t.id)).status).toBe("cancelled");
    const [claim] = await claimDispatches(next);
    expect(claim?.id).toBe(next);
    const scheduler = { ...claim!, workflowId: "wrun_next" };
    expect(await confirmDispatch(scheduler)).toBe(true);
    expect(await advanceTask(scheduler)).toEqual({ state: "advance" });
    expect((await footprint(next)).status).toBe("working");

    await controls({ startsOpen: true });
    expect(await access()).toEqual(open);
    expect("id" in (await acceptRun(newcomer, randomUUID(), input))).toBe(true);
  });

  it("fences local workers idempotently, moving a drained 'local' to the fence", async () => {
    await controls({ drain: "local" });
    const fence = async () =>
      (
        await db().query<{ changed: boolean }>(
          "SELECT fence_local_workers() AS changed",
        )
      ).rows[0]!.changed;
    expect(await fence()).toBe(true);
    const first = (await db().query("SELECT * FROM chat_task_controls"))
      .rows[0];
    expect(first).toMatchObject({
      fenced_deployments: ["local"],
      draining_deployments: [],
    });
    expect(await fence()).toBe(false);
    expect(
      (await db().query("SELECT * FROM chat_task_controls")).rows[0],
    ).toEqual(first);
    await controls({ fence: "dpl_other" });
    expect(await fence()).toBe(false);
    expect(
      (await db().query("SELECT fenced_deployments FROM chat_task_controls"))
        .rows[0],
    ).toEqual({
      fenced_deployments: ["dpl_other", "local"],
    });
  });
});
