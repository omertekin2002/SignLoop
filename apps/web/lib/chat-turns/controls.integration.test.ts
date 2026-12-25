import {
  database,
  db,
  setupTaskDatabase,
  taskOwner,
} from "../chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { taskDrainReport } from "../chat-runs/retirement";
import {
  enterWorkerScope,
  isStartsClosed,
  isWorkerFenced,
  TASK_WORKER_CONTRACT,
  TURN_CONTRACT,
} from "../chat-runs/runtime-fence";
import { acceptRun, RunError } from "../chat-runs/store";
import type { RunStatus } from "../chat-runs/types";
import { seedTurn } from "./test-turns";

// What migration 044 enforces for unified turns, against real SQL: the row rules, the contract
// fence, the separate starts switch and the drain report by version.

const refusal = async (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: { code?: string; constraint?: string }) => error,
  );
const accept = async () =>
  acceptRun(await taskOwner(), randomUUID(), {
    text: "Compare these vendors",
    files: [],
    budgetMinutes: 30,
  });

/** An attempt INSERT by a worker of this contract, rolled back. */
async function claimAs(contract: number, runId: string) {
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    await enterWorkerScope(client as never, {
      contract,
      deployment: "dpl_turn_test",
    });
    await client.query(
      "INSERT INTO chat_run_attempts(run_id,generation,operation,reservation) VALUES ($1,900,'segment','{}')",
      [runId],
    );
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

database("unified turn rows and controls", () => {
  setupTaskDatabase();
  const threads: string[] = [];
  const thread = async () => {
    const owner = await taskOwner();
    threads.push(owner.threadId);
    return owner.threadId;
  };
  afterEach(async () => {
    await db().query(
      `UPDATE chat_task_controls SET starts_open=true, turn_starts_open=true, min_worker_contract=0,
        draining_deployments='{}', fenced_deployments='{}', note=NULL`,
    );
    // Live turns count towards the service cap other suites read.
    await db().query("DELETE FROM chat_threads WHERE id=ANY($1::uuid[])", [
      threads.splice(0),
    ]);
  });

  it("accepts a turn in every state it can reach", async () => {
    for (const status of [
      "starting",
      "working",
      "verifying",
      "waiting",
      "needs_input",
      "stopping",
      "completed",
      "partial",
      "cancelled",
      "failed",
    ] satisfies RunStatus[])
      await seedTurn(db(), await thread(), status);
  });

  it.each<[string, RunStatus, Record<string, unknown>, string]>([
    ["a budget", "working", { budget_minutes: 30 }, "chat_runs_budget_kind"],
    [
      "a contract below 4",
      "working",
      { required_contract: 3 },
      "chat_runs_turn_contract",
    ],
    ["no host", "working", { host: null }, "chat_runs_turn_host"],
    [
      "no saved question",
      "working",
      { user_message_id: null },
      "chat_runs_published_pair",
    ],
    [
      "an answer before its end",
      "working",
      { assistant_message_id: randomUUID() },
      "chat_runs_published_pair",
    ],
    [
      "an end without an answer",
      "completed",
      { assistant_message_id: null },
      "chat_runs_published_pair",
    ],
    [
      "a queued state",
      "queued",
      { started_at: null, deadline_at: null },
      "chat_runs_published_pair",
    ],
    [
      "a pause",
      "paused",
      { frozen_at: new Date(), lease_until: null, slot_token: null },
      "chat_runs_frozen",
    ],
    [
      "a wait with a running clock",
      "waiting",
      { frozen_at: null },
      "chat_runs_frozen",
    ],
    [
      "a stopped clock while working",
      "working",
      { frozen_at: new Date() },
      "chat_runs_frozen",
    ],
  ])("refuses a turn with %s", async (_, status, overrides, constraint) => {
    expect(
      await refusal(seedTurn(db(), await thread(), status, overrides)),
    ).toMatchObject({ code: "23514", constraint });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["no budget", { budget_minutes: null }, "chat_runs_budget_kind"],
    ["a host", { budget_minutes: 30, host: "request" }, "chat_runs_turn_host"],
    [
      "a question saved before its answer",
      { budget_minutes: 30, host: null, user_message_id: randomUUID() },
      "",
    ],
    [
      "both messages before its end",
      {
        budget_minutes: 30,
        host: null,
        assistant_message_id: randomUUID(),
      },
      "chat_runs_published_pair",
    ],
  ])("keeps 030's rules for a task with %s", async (_, row, constraint) => {
    const result = await refusal(
      seedTurn(db(), await thread(), "working", {
        runtime_version: 1,
        required_contract: 0,
        host: null,
        ...row,
      }),
    );
    // 030's pair rule allows one message id while a task runs, and still does.
    if (!constraint) expect(result).toBeNull();
    else expect(result).toMatchObject({ code: "23514", constraint });
  });

  it("refuses a second live run on a thread, whichever kind is first", async () => {
    const turnFirst = await thread();
    await seedTurn(db(), turnFirst);
    const task = { runtime_version: 1, budget_minutes: 30, host: null };
    expect(
      await refusal(seedTurn(db(), turnFirst, "working", task)),
    ).toMatchObject({ code: "23505", constraint: "chat_runs_active" });
    const taskFirst = await thread();
    await seedTurn(db(), taskFirst, "working", task);
    expect(await refusal(seedTurn(db(), taskFirst))).toMatchObject({
      code: "23505",
      constraint: "chat_runs_active",
    });
  });

  it("lets no worker below contract 4 claim a turn", async () => {
    expect([TASK_WORKER_CONTRACT, TURN_CONTRACT]).toEqual([10, 4]);
    const run = await seedTurn(db(), await thread());
    for (const contract of [0, 3])
      expect(isWorkerFenced(await refusal(claimAs(contract, run.id)))).toBe(
        true,
      );
    await claimAs(TURN_CONTRACT, run.id);
    // The requirement cannot be lowered to let an older worker in.
    await db().query("UPDATE chat_runs SET required_contract=0 WHERE id=$1", [
      run.id,
    ]);
    expect(isWorkerFenced(await refusal(claimAs(3, run.id)))).toBe(true);
  });

  it("closes each kind's starts without touching the other's, and keeps the old call", async () => {
    const queryControls = async (sql: string) =>
      (await db().query(sql)).rows[0];
    expect(
      await queryControls(
        "SELECT starts_open, turn_starts_open, note FROM set_chat_turn_controls(false, 'Turns paused')",
      ),
    ).toEqual({
      starts_open: true,
      turn_starts_open: false,
      note: "Turns paused",
    });
    const refused = await refusal(seedTurn(db(), await thread()));
    expect(refused).toMatchObject({
      code: "55000",
      constraint: "chat_turn_starts_closed",
    });
    expect(isStartsClosed(refused)).toBe(false);
    expect(await accept()).toHaveProperty("id");

    // 040's call with one named argument is still unambiguous and leaves the turn switch alone.
    expect(
      await queryControls(
        "SELECT starts_open, turn_starts_open, note FROM set_chat_task_controls(p_starts_open => false)",
      ),
    ).toEqual({
      starts_open: false,
      turn_starts_open: false,
      note: "Turns paused",
    });
    await queryControls("SELECT 1 FROM set_chat_turn_controls(true, NULL)");
    const threadId = await thread();
    await seedTurn(db(), threadId);
    await expect(accept()).rejects.toEqual(new RunError("closed"));
    // A null switch keeps its value.
    expect(
      await queryControls(
        "SELECT turn_starts_open, note FROM set_chat_turn_controls(NULL, NULL)",
      ),
    ).toEqual({ turn_starts_open: true, note: "Turns paused" });
  });

  it("counts active and due runs by version, and only an owner's wait as one", async () => {
    const before = await taskDrainReport(TASK_WORKER_CONTRACT);
    const change = async () => {
      const now = await taskDrainReport(TASK_WORKER_CONTRACT);
      const diff = (a: Record<string, number>, b: Record<string, number>) =>
        Object.fromEntries(
          Object.keys({ ...a, ...b })
            .map((key) => [key, (b[key] ?? 0) - (a[key] ?? 0)] as const)
            .filter(([, n]) => n),
        );
      return {
        active: diff(before.runs.byRuntimeVersion, now.runs.byRuntimeVersion),
        due: diff(
          before.dispatch.dueByRuntimeVersion,
          now.dispatch.dueByRuntimeVersion,
        ),
        legacyDue: now.dispatch.due - before.dispatch.due,
        waitingOnOwner: now.runs.waitingOnOwner - before.runs.waitingOnOwner,
      };
    };
    const ended = { lease_until: null, slot_token: null };
    const later = new Date(Date.now() + 60 * 60_000);
    // Leased, and so not due.
    await seedTurn(db(), await thread());
    // Its lease has gone: due.
    await seedTurn(db(), await thread(), "working", ended);
    // Waiting for capacity: due once its wake time passes, never for one with none.
    await seedTurn(db(), await thread(), "waiting");
    await seedTurn(db(), await thread(), "waiting", { next_wake_at: later });
    await seedTurn(db(), await thread(), "waiting", {
      next_wake_at: "infinity",
    });
    // Waiting for the owner: due only when the day is over.
    await seedTurn(db(), await thread(), "needs_input");
    await seedTurn(db(), await thread(), "needs_input", {
      frozen_at: new Date(Date.now() - 25 * 60 * 60_000),
    });
    await seedTurn(db(), await thread(), "completed");
    await accept();
    expect(await change()).toEqual({
      active: { "1": 1, "4": 7 },
      due: { "1": 1, "4": 3 },
      legacyDue: 1,
      waitingOnOwner: 2,
    });
    expect(before.controls).toMatchObject({
      startsOpen: true,
      turnStartsOpen: true,
    });
    // An older deployment sees them as parked.
    const older = await taskDrainReport(3);
    expect(older.runs.parked).toBeGreaterThanOrEqual(7);
  });
});
