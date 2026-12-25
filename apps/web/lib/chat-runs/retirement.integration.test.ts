import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatThreadForUser } from "../server-db";
import { submitCommand } from "./commands";
import {
  changeTaskControls,
  keepLocalFenced,
  RETIREMENT_SWEEP,
  taskDrainReport,
  type TaskDrainReport,
} from "./retirement";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  type Owner,
} from "./store";
import type { ClaimIdentity, RunCommand, RunInput } from "./types";

// The drain report and the operator's change against real SQL, across two owners. The report
// covers every active run, so each count is compared with a baseline taken first, and other
// suites' runs are moved out of every time-based count. The sweep itself is the dispatcher's.

const recoverTasks = vi.hoisted(() => vi.fn());
vi.mock("./dispatch", () => ({ recoverTasks }));

const input: RunInput = {
  text: "Compare these vendors",
  files: [],
  budgetMinutes: 30,
};
const worker = (label: string, contract = 1): ClaimIdentity => ({
  contract,
  deployment: `dpl_${label}_${randomUUID().slice(0, 8)}`,
});

/** A run in a new thread of `owner`, accepted and bound to a scheduler unless told otherwise. */
async function run(
  owner: Owner,
  bind: "bound" | "claimed" | "accepted" = "bound",
) {
  const thread = await createChatThreadForUser({ userId: owner.userId });
  const result = await acceptRun(
    { userId: owner.userId, threadId: thread.id },
    randomUUID(),
    input,
  );
  if (!("id" in result)) throw Error("unexpected replay");
  if (bind !== "accepted") {
    const [claim] = await claimDispatches(result.id);
    if (bind === "bound")
      expect(
        await confirmDispatch({ ...claim!, workflowId: randomUUID() }),
      ).toBe(true);
  }
  return { userId: owner.userId, threadId: thread.id, id: result.id };
}
type Run = Awaited<ReturnType<typeof run>>;

/** An attempt as claimOperation writes one for `identity` (null: code from before 040): the next
 * generation, open and holding a live lease when asked to. */
async function claim(
  id: string,
  identity: ClaimIdentity | null,
  options: { actionId?: string; open?: boolean; live?: boolean } = {},
) {
  const { actionId = null, open = true, live = false } = options;
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    if (identity)
      await client.query(
        "SELECT set_config('signloop.task_contract',$1,true), set_config('signloop.task_deployment',$2,true)",
        [String(identity.contract), identity.deployment],
      );
    const { rows } = await client.query<{ generation: number }>(
      `UPDATE chat_runs SET lease_generation=lease_generation+1,
        lease_until=CASE WHEN $2::boolean THEN clock_timestamp()+interval '2 minutes' END,
        slot_token=CASE WHEN $2::boolean THEN gen_random_uuid() END
       WHERE id=$1 RETURNING lease_generation AS generation`,
      [id, live],
    );
    await client.query(
      `INSERT INTO chat_run_attempts(run_id,generation,action_id,operation,reservation,outcome,finished_at)
       VALUES ($1,$2,$3,'effect','{}',CASE WHEN $4::boolean THEN NULL ELSE 'saved' END,
         CASE WHEN $4::boolean THEN NULL ELSE clock_timestamp() END)`,
      [id, rows[0]!.generation, actionId, open],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** An action row with the given tool, effect and state. */
async function action(
  id: string,
  fields: {
    tool?: string;
    effect: "read" | "draft" | "local" | "external";
    state: string;
    batch?: number;
    receipt?: unknown;
    approval?: "proposed" | "approved";
  },
) {
  const { rows } = await db().query<{ id: string }>(
    `INSERT INTO chat_run_actions(run_id,goal_version,batch,ordinal,call_id,tool,input_json,digest,effect,state,
        receipt_json,approval_json,approved,decided_at)
     VALUES ($1,1,$2,(SELECT coalesce(max(ordinal),0)+1 FROM chat_run_actions WHERE run_id=$1),
       gen_random_uuid()::text,$3,'{}','synthetic',$4,$5,$6::jsonb,
       CASE WHEN $7::text IS NULL THEN NULL ELSE '{}'::jsonb END,
       CASE WHEN $7='approved' THEN true END, CASE WHEN $7='approved' THEN clock_timestamp() END)
     RETURNING id`,
    [
      id,
      fields.batch ?? 1,
      fields.tool ?? "synthetic_tool",
      fields.effect,
      fields.state,
      fields.receipt === undefined ? null : JSON.stringify(fields.receipt),
      fields.approval ?? null,
    ],
  );
  return rows[0]!.id;
}

const command = async (r: Run, action: RunCommand) =>
  submitCommand(r.userId, r.id, {
    commandId: randomUUID(),
    expectedVersion: (
      await db().query<{ version: number }>(
        "SELECT state_version AS version FROM chat_runs WHERE id=$1",
        [r.id],
      )
    ).rows[0]!.version,
    action,
  });

async function controls(change: {
  drain?: string;
  fence?: string;
  restore?: string;
  min?: number;
}) {
  await db().query(
    "SELECT 1 FROM set_chat_task_controls(p_drain=>$1,p_fence=>$2,p_restore=>$3,p_min_worker_contract=>$4)",
    [
      change.drain ?? null,
      change.fence ?? null,
      change.restore ?? null,
      change.min ?? null,
    ],
  );
}
const release = async () =>
  (await db().query("SELECT * FROM release_chat_task_workers()")).rows[0];

/** The numeric counts of a report, flattened, so two reports subtract. */
function counts(report: TaskDrainReport) {
  const flat: Record<string, number> = {};
  const walk = (value: unknown, path: string) => {
    if (typeof value === "number") flat[path] = value;
    else if (value && typeof value === "object" && !Array.isArray(value))
      for (const [key, inner] of Object.entries(value))
        walk(inner, path ? `${path}.${key}` : key);
  };
  const {
    controls: _controls,
    workers: _workers,
    outstandingRunIds: _ids,
    ...rest
  } = report;
  walk(rest, "");
  return flat;
}
function delta(before: TaskDrainReport, after: TaskDrainReport) {
  const a = counts(after);
  const b = counts(before);
  return Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .map((key) => [key, (a[key] ?? 0) - (b[key] ?? 0)] as const)
      .filter(([, n]) => n !== 0),
  );
}
const workerOf = (report: TaskDrainReport, identity: ClaimIdentity) =>
  report.workers.find((w) => w.deployment === identity.deployment);
/** The report lists the 20 smallest outstanding run IDs, so a run is listed or sorts after all 20. */
function listed(report: TaskDrainReport, id: string) {
  const ids = report.outstandingRunIds;
  if (ids.includes(id)) return true;
  expect(ids.length === 20 && ids.every((other) => other < id)).toBe(true);
  return false;
}

database("task drain report and operator changes", () => {
  setupTaskDatabase();
  beforeEach(async () => {
    recoverTasks.mockReset();
    recoverTasks.mockResolvedValue({ claimed: 0, started: 0, failed: false });
    // Other suites' runs and cleanup intents stay out of every time-based count.
    await db().query(
      `UPDATE chat_runs SET recover_at=greatest(recover_at,now()+interval '1 day'), delivery_until=NULL
       WHERE completed_at IS NULL`,
    );
    await db().query(
      "UPDATE chat_sandbox_cleanup SET due_at=greatest(due_at,now()+interval '1 day')",
    );
  });
  afterEach(async () => {
    await db().query(
      `UPDATE chat_task_controls SET starts_open=true, min_worker_contract=0,
        draining_deployments='{}', fenced_deployments='{}', note=NULL`,
    );
  });

  it("counts every category across two owners and says when a worker is ready to retire", async () => {
    const before = await taskDrainReport(1);
    // Other suites' runs that need contract 2 are parked for contract 1 only, so the
    // contract-2 comparison has its own baseline.
    const beforeNewer = await taskDrainReport(2);
    const [first, second] = [await taskOwner(), await taskOwner()];
    const x = worker("x");
    const y = worker("y");

    // X claimed an external effect and still holds its lease; X also last advanced a bound run.
    const sending = await run(first);
    const send = await action(sending.id, {
      effect: "external",
      state: "executing",
    });
    await claim(sending.id, x, { actionId: send, live: true });
    const advanced = await run(second);
    await claim(advanced.id, x, { open: false });
    // Y's lease ended with a local write left unknown: any allowed worker reads it back.
    const lost = await run(second);
    const write = await action(lost.id, { effect: "local", state: "unknown" });
    await claim(lost.id, y, { actionId: write });
    // A run only a newer worker may advance, holding approvals and a delegation.
    // Code from before the fence claimed it first.
    const newer = await run(first);
    await claim(newer.id, null, { open: true });
    await db().query("UPDATE chat_runs SET required_contract=2 WHERE id=$1", [
      newer.id,
    ]);
    await action(newer.id, {
      effect: "external",
      state: "pending",
      approval: "approved",
    });
    await action(newer.id, {
      effect: "local",
      state: "proposed",
      approval: "proposed",
    });
    await action(newer.id, {
      tool: "delegate_research",
      effect: "read",
      state: "pending",
      batch: 2,
    });
    // Computation in flight: one synchronous job and one submitted job.
    await action(advanced.id, {
      tool: "run_code",
      effect: "draft",
      state: "executing",
      receipt: { status: "running" },
    });
    await action(advanced.id, {
      tool: "run_tests",
      effect: "draft",
      state: "executing",
      batch: 2,
      receipt: { status: "running", handle: { name: "synthetic" } },
    });
    // A read batch older code cannot fold.
    const folding = await run(second);
    await db().query(
      `UPDATE chat_runs SET work_json=jsonb_set(jsonb_set(work_json,'{next}','"act"'),'{batch}','7') WHERE id=$1`,
      [folding.id],
    );
    await action(folding.id, {
      tool: "read_url",
      effect: "read",
      state: "succeeded",
      batch: 7,
    });
    // Owner states: queued, stopping and waiting on the owner.
    await command(advanced, {
      type: "queue_next",
      text: "Then summarise the result.",
    });
    const stopping = await run(second);
    await command(stopping, { type: "stop" });
    const paused = await run(first);
    await command(paused, { type: "pause" });
    // Dispatch: one start in flight and one due.
    await run(first, "claimed");
    await run(second, "accepted");
    await db().query(
      `INSERT INTO chat_sandbox_cleanup(name,run_id,due_at) VALUES
        ('sl-c-'||gen_random_uuid(),$1,now()-interval '1 minute'),('sl-c-'||gen_random_uuid(),$1,now()+interval '1 hour')`,
      [sending.id],
    );

    const report = await taskDrainReport(1);
    expect(delta(before, report)).toEqual({
      "runs.active": 10,
      "runs.byStatus.starting": 7,
      "runs.byStatus.stopping": 1,
      "runs.byStatus.paused": 1,
      "runs.byStatus.queued": 1,
      "runs.queued": 1,
      "runs.stopping": 1,
      "runs.waitingOnOwner": 1,
      "runs.byRequiredContract.0": 9,
      "runs.byRequiredContract.2": 1,
      "runs.byRuntimeVersion.1": 10,
      "runs.parked": 1,
      "effects.executing": 1,
      "effects.unknown": 1,
      "effects.approvedPending": 1,
      "effects.proposed": 1,
      "jobs.synchronous": 1,
      "jobs.submitted": 1,
      readGroupsUnfolded: 1,
      delegationsOpen: 1,
      "sandboxCleanup.pending": 2,
      "sandboxCleanup.overdue": 1,
      "dispatch.starting": 1,
      // The accepted run, and Stop, which makes its run due at once.
      "dispatch.due": 2,
      "dispatch.dueByRuntimeVersion.1": 2,
    });
    expect(report.controls).toMatchObject({
      startsOpen: true,
      minWorkerContract: 0,
      drainingDeployments: [],
      fencedDeployments: [],
    });
    // A newer serving deployment parks nothing.
    expect(
      delta(beforeNewer, await taskDrainReport(2))["runs.parked"],
    ).toBeUndefined();
    expect(workerOf(report, x)).toMatchObject({
      contract: 1,
      allowed: true,
      hardFenced: false,
      openAttempts: 1,
      liveLeases: 1,
      boundRunsLastAdvanced: 2,
      executingEffects: 1,
      readyToRetire: false,
    });
    expect(workerOf(report, y)).toMatchObject({
      openAttempts: 1,
      liveLeases: 0,
      boundRunsLastAdvanced: 1,
      executingEffects: 0,
      readyToRetire: false,
    });
    // An attempt from before the fence reports as contract 0 with no deployment.
    const unnamed = (r: TaskDrainReport) =>
      r.workers.find((w) => w.contract === 0 && w.deployment === null)
        ?.openAttempts ?? 0;
    expect(unnamed(report) - unnamed(before)).toBe(1);
    for (const id of [sending.id, lost.id, newer.id]) listed(report, id);
    for (const id of [advanced.id, folding.id, stopping.id, paused.id])
      expect(report.outstandingRunIds).not.toContain(id);
    expect(JSON.stringify(report)).not.toMatch(
      /Compare these vendors|tasks-|synthetic/,
    );

    // Drain X, fence Y: Y is ready to retire although its write is still unknown; X is not.
    await controls({ drain: x.deployment, fence: y.deployment });
    expect(await release()).toEqual({
      leases_ended: 0,
      schedulers_released: 2,
    });
    const draining = await taskDrainReport(1);
    expect(workerOf(draining, y)).toMatchObject({
      allowed: false,
      hardFenced: true,
      openAttempts: 1,
      boundRunsLastAdvanced: 0,
      readyToRetire: true,
    });
    expect(delta(report, draining)).toMatchObject({ "dispatch.due": 2 });
    expect(delta(report, draining)["effects.unknown"]).toBeUndefined();
    expect(workerOf(draining, x)).toMatchObject({
      allowed: false,
      hardFenced: false,
      liveLeases: 1,
      boundRunsLastAdvanced: 1,
      executingEffects: 1,
      readyToRetire: false,
    });
    listed(draining, sending.id);
    expect(draining.controls).toMatchObject({
      drainingDeployments: [x.deployment],
      fencedDeployments: [y.deployment],
    });

    // X's operation commits; the next release frees its last scheduler, and X is ready.
    await db().query(
      "UPDATE chat_run_attempts SET outcome='saved',finished_at=now() WHERE run_id=$1 AND outcome IS NULL",
      [sending.id],
    );
    await db().query(
      "UPDATE chat_run_actions SET state='succeeded' WHERE run_id=$1 AND id=$2",
      [sending.id, send],
    );
    await db().query(
      "UPDATE chat_runs SET lease_until=NULL,slot_token=NULL WHERE id=$1",
      [sending.id],
    );
    expect(workerOf(await taskDrainReport(1), x)).toMatchObject({
      boundRunsLastAdvanced: 1,
      readyToRetire: false,
    });
    expect(await release()).toEqual({
      leases_ended: 0,
      schedulers_released: 1,
    });
    const retired = await taskDrainReport(1);
    expect(workerOf(retired, x)).toMatchObject({
      liveLeases: 0,
      boundRunsLastAdvanced: 0,
      executingEffects: 0,
      readyToRetire: true,
    });
  });

  it("changes the controls, releases, and sweeps only after a drain, fence, contract change, freed scheduler or {}", async () => {
    const owner = await taskOwner();
    const bad = worker("bad");
    const held = await run(owner);
    await claim(held.id, bad, { live: true });

    const empty = await changeTaskControls({});
    expect(recoverTasks.mock.calls).toEqual([[RETIREMENT_SWEEP]]);
    expect(empty).toMatchObject({
      released: { leasesEnded: 0, schedulersReleased: 0 },
      swept: { claimed: 0, started: 0, failed: false },
      controls: { startsOpen: true, note: null },
    });
    expect(empty.report.controls).toEqual(empty.controls);

    recoverTasks.mockClear();
    const closed = await changeTaskControls({
      startsOpen: false,
      note: "Maintenance window",
    });
    expect(recoverTasks).not.toHaveBeenCalled();
    expect(closed).toMatchObject({
      swept: null,
      controls: {
        startsOpen: false,
        note: "Maintenance window",
        fencedDeployments: [],
      },
    });

    const fenced = await changeTaskControls(
      { fence: bad.deployment },
      { contract: 1, deployment: "dpl_serving" },
    );
    expect(recoverTasks).toHaveBeenCalledTimes(1);
    expect(fenced).toMatchObject({
      released: { leasesEnded: 1, schedulersReleased: 1 },
      // A null field keeps its value.
      controls: {
        startsOpen: false,
        note: "Maintenance window",
        fencedDeployments: [bad.deployment],
      },
    });
    expect(workerOf(fenced.report, bad)).toMatchObject({
      hardFenced: true,
      readyToRetire: true,
    });

    recoverTasks.mockClear();
    const restored = await changeTaskControls({
      restore: bad.deployment,
      startsOpen: true,
    });
    expect(recoverTasks).not.toHaveBeenCalled();
    expect(restored.controls).toMatchObject({
      startsOpen: true,
      fencedDeployments: [],
      drainingDeployments: [],
    });
    await changeTaskControls({ minWorkerContract: 0 });
    expect(recoverTasks).toHaveBeenCalledTimes(1);
  });

  it("keeps the deployment lists sorted, unique and exclusive, and refuses malformed values", async () => {
    const [a, b] = ["dpl_b_one", "dpl_a_two"];
    await controls({ drain: a });
    await controls({ drain: b });
    await controls({ drain: a });
    const lists = async () =>
      (
        await db().query<{ draining: string[]; fenced: string[] }>(
          "SELECT draining_deployments AS draining, fenced_deployments AS fenced FROM chat_task_controls",
        )
      ).rows[0];
    expect(await lists()).toEqual({ draining: [b, a], fenced: [] });
    await controls({ fence: a });
    expect(await lists()).toEqual({ draining: [b], fenced: [a] });
    // A fenced deployment is never drained, only restored.
    await controls({ drain: a });
    expect(await lists()).toEqual({ draining: [b], fenced: [a] });
    await controls({ restore: a });
    await controls({ restore: b });
    expect(await lists()).toEqual({ draining: [], fenced: [] });
    await expect(controls({ fence: "dpl bad" })).rejects.toMatchObject({
      code: "22023",
    });
    await expect(controls({ min: -1 })).rejects.toMatchObject({
      code: "22023",
    });
    await expect(
      db().query("UPDATE chat_task_controls SET note=repeat('x',501)"),
    ).rejects.toMatchObject({ code: "23514" });
    // One row only.
    await expect(
      db().query("INSERT INTO chat_task_controls(id) VALUES (false)"),
    ).rejects.toMatchObject({
      code: "23514",
    });
  });

  it("fences local workers once on production's behalf and ends their leases", async () => {
    const owner = await taskOwner();
    const local = await run(owner);
    await claim(local.id, { contract: 1, deployment: "local" }, { live: true });
    expect(await keepLocalFenced()).toBe(true);
    const ended = (
      await db().query<{ live: boolean; workflowId: string | null }>(
        `SELECT lease_until>clock_timestamp() AS live, workflow_id AS "workflowId" FROM chat_runs WHERE id=$1`,
        [local.id],
      )
    ).rows[0];
    expect(ended).toEqual({ live: false, workflowId: null });
    expect(await keepLocalFenced()).toBe(false);
    expect((await taskDrainReport(1)).controls.fencedDeployments).toEqual([
      "local",
    ]);
  });
});
