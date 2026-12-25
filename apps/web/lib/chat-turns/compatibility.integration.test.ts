import {
  database,
  db,
  setupTaskDatabase,
  taskOwner,
} from "../chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as eventsRoute } from "@/app/api/chat/runs/[id]/events/route";
import { submitCommand } from "../chat-runs/commands";
import {
  dispatchTask,
  handoffTask,
  recoverTasks,
  wakeTask,
} from "../chat-runs/dispatch";
import { taskFailure } from "../chat-runs/http";
import { claimOperation } from "../chat-runs/operations";
import {
  acceptRun,
  claimDispatches,
  getActiveRunId,
  getRunEvents,
  getRunSnapshot,
  loadWorkerRun,
  RUN_COLUMNS,
  RunError,
  type Owner,
} from "../chat-runs/store";
import type { RunCommand, RunRow, RunStatus } from "../chat-runs/types";
import {
  appendChatMessagesToThread,
  claimGenerationOperation,
  getAccountExportForUser,
  getChatThreadByIdForUser,
  listChatThreadsByUserId,
} from "../server-db";
import { insertRow, seedTurn, turnWork } from "./test-turns";

// The rollback floor (plan section 4.11): this build's saved-task code against unified turns that a
// later build left behind. It shows them, never changes them, and never throws on one.

const api = vi.hoisted(() => ({
  start: vi.fn(),
  getHookByToken: vi.fn(),
  resumeHook: vi.fn(),
}));
vi.mock("workflow/api", () => api);
const auth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({ auth }));

const LIVE = [
  "starting",
  "working",
  "verifying",
  "waiting",
  "needs_input",
  "stopping",
] satisfies RunStatus[];
const ENDED = ["completed", "partial", "cancelled", "failed"] satisfies RunStatus[];
/** Overdue in every way the sweep looks at. */
const OVERDUE = {
  recover_at: new Date(0),
  next_wake_at: new Date(0),
  lease_until: null,
  slot_token: null,
};
const unleased = (status: RunStatus) => ({
  ...OVERDUE,
  ...(status === "needs_input"
    ? { frozen_at: new Date(Date.now() - 25 * 60 * 60_000) }
    : {}),
});

const rowOf = async (id: string) =>
  (await db().query("SELECT to_jsonb(r) AS row FROM chat_runs r WHERE id=$1", [id]))
    .rows[0].row;
const loadRow = async (id: string) =>
  (
    await db().query<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id WHERE r.id=$1`,
      [id],
    )
  ).rows[0]!;

database("unified turns under the saved-task code", () => {
  setupTaskDatabase();
  const threads: string[] = [];
  async function owner(): Promise<Owner> {
    const created = await taskOwner();
    threads.push(created.threadId);
    return created;
  }
  beforeEach(() => {
    for (const mock of Object.values(api)) mock.mockReset();
  });
  afterEach(async () => {
    await db().query("DELETE FROM chat_threads WHERE id=ANY($1::uuid[])", [
      threads.splice(0),
    ]);
  });

  it.each([...LIVE, ...ENDED])(
    "shows a %s turn without reading its checkpoint",
    async (status) => {
      const o = await owner();
      const run = await seedTurn(db(), o.threadId, status);
      const snapshot = (await getRunSnapshot(o.userId, run.id))!;
      const ended = (ENDED as RunStatus[]).includes(status);
      expect(snapshot).toMatchObject({
        id: run.id,
        turnId: run.turn_id,
        status: ended ? status : "waiting",
        parked: true,
        expiresAt: null,
        input: { text: "What changed?", files: [] },
        requirements: [],
      });
      expect(snapshot.message).toMatch(ended ? /ended/ : /parked/);
      expect(await getRunSnapshot((await owner()).userId, run.id)).toBeNull();

      const active = { id: run.id, turnId: run.turn_id };
      expect(await getActiveRunId(o)).toEqual(ended ? null : active);
      expect(
        (await getChatThreadByIdForUser(o.userId, o.threadId))?.activeRun,
      ).toEqual(ended ? undefined : active);
      const list = await listChatThreadsByUserId(o.userId, { limit: 5 });
      expect(list.data[0]?.taskActive).toBe(ended ? undefined : true);
      // Its own log starts at 3 here and has no milestones: no gap, whatever the cursor.
      for (const after of [0, 3, 40])
        expect(await getRunEvents(o.userId, run.id, after)).toMatchObject({
          lastSeq: after,
          finished: ended,
          events: [],
        });
    },
  );

  it("shows a turn that waits with no time to resume at", async () => {
    const o = await owner();
    const run = await seedTurn(db(), o.threadId, "waiting", {
      next_wake_at: "infinity",
      wait_reason: "handoff_off",
    });
    expect(await getRunSnapshot(o.userId, run.id)).toMatchObject({
      status: "waiting",
      parked: true,
    });
  });

  it("tolerates an input and a checkpoint of any shape", async () => {
    for (const [input_json, work_json] of [
      ["{}", "{}"],
      [
        JSON.stringify({ text: 4, files: "none" }),
        JSON.stringify({ ...turnWork, checkpoint: { step: 3 }, batch: 2 }),
      ],
    ]) {
      const o = await owner();
      const run = await seedTurn(db(), o.threadId, "needs_input", {
        input_json,
        work_json,
      });
      expect((await getRunSnapshot(o.userId, run.id))?.input).toEqual({
        text: "",
        files: [],
        budgetMinutes: 30,
      });
    }
  });

  it("ends the event stream of a finished turn without asking for a reload", async () => {
    const o = await owner();
    const run = await seedTurn(db(), o.threadId, "completed");
    auth.mockResolvedValue({ userId: o.userId });
    const response = await eventsRoute(
      new Request("http://localhost/events?after=3"),
      { params: Promise.resolve({ id: run.id }) },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });

  it.each(["working", "waiting", "needs_input", "completed"] as const)(
    "refuses every command on a %s turn, takes no lock and changes nothing",
    async (status) => {
      const o = await owner();
      const run = await seedTurn(db(), o.threadId, status);
      const before = await rowOf(run.id);
      const holder = await db().connect();
      try {
        // The turn's own worker holds its rows; a refused command must not wait for them.
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM chat_threads WHERE id=$1 FOR UPDATE", [
          o.threadId,
        ]);
        await holder.query("SELECT 1 FROM chat_runs WHERE id=$1 FOR UPDATE", [
          run.id,
        ]);
        for (const action of [
          { type: "pause" },
          { type: "resume" },
          { type: "stop" },
          { type: "approval", operationId: randomUUID(), approved: true },
          { type: "reconcile", operationId: randomUUID() },
          { type: "cancel_job", jobId: randomUUID() },
          { type: "steer", text: "Use annual prices" },
          { type: "queue_next", text: "Then summarise" },
        ] satisfies RunCommand[])
          await expect(
            submitCommand(o.userId, run.id, {
              commandId: randomUUID(),
              expectedVersion: 1,
              action,
            }),
          ).rejects.toEqual(new RunError("parked"));
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      expect(await rowOf(run.id)).toEqual(before);
      // Another owner still learns nothing.
      await expect(
        submitCommand((await owner()).userId, run.id, {
          commandId: randomUUID(),
          expectedVersion: 1,
          action: { type: "stop" },
        }),
      ).rejects.toEqual(new RunError("gone"));
      const refused = taskFailure(new RunError("parked"));
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: "parked" });
    },
  );

  it("never dispatches, wakes, hands off, claims or settles one", async () => {
    for (const status of [...LIVE, ...ENDED]) {
      const o = await owner();
      const workflowId = "wrun_" + randomUUID();
      const run = await seedTurn(db(), o.threadId, status, {
        ...unleased(status),
        workflow_id: workflowId,
      });
      const before = await rowOf(run.id);
      const worker = {
        id: run.id,
        dispatchKey: before.dispatch_key as string,
        workflowId,
      };
      expect(await claimDispatches(run.id)).toEqual([]);
      expect(await dispatchTask(run.id)).toBe(false);
      expect(await wakeTask(run.id)).toBe("idle");
      expect(await handoffTask(worker, 0)).toBe(false);
      expect(await loadWorkerRun(worker)).toBeNull();
      await expect(
        claimOperation(await loadRow(run.id), { kind: "decision" }),
      ).rejects.toEqual(new RunError("stale"));
      await expect(
        claimOperation(await loadRow(run.id), { kind: "finish" }),
      ).rejects.toEqual(new RunError("stale"));
      expect((await recoverTasks()).failed).toBe(false);
      expect(await rowOf(run.id)).toEqual(before);
    }
    const started = api.start.mock.calls.map(([, [claim]]) => claim.id);
    const turns = await db().query(
      "SELECT id FROM chat_runs WHERE runtime_version>=4 AND id=ANY($1::uuid[])",
      [started],
    );
    expect(turns.rowCount).toBe(0);
  });

  it("keeps one live run on the thread: no task, quick reply or late reply beside a turn", async () => {
    const o = await owner();
    const input = { text: "Another", files: [], budgetMinutes: 30 as const };
    const run = await seedTurn(db(), o.threadId, "waiting");
    await expect(acceptRun(o, randomUUID(), input)).rejects.toEqual(
      new RunError("conflict"),
    );
    // A repeat of the turn's own request is a conflict too, never a replay as a task.
    await expect(acceptRun(o, run.turn_id, input)).rejects.toEqual(
      new RunError("conflict"),
    );
    expect(
      await claimGenerationOperation(o.userId, "chat", o.threadId, 30),
    ).toBeNull();
    await expect(
      appendChatMessagesToThread({
        ...o,
        messages: [{ role: "user", content: "Late" }],
      }),
    ).rejects.toThrow("already running");

    // Once it has settled, the thread is free again.
    await db().query(
      `UPDATE chat_runs SET status='partial',completed_at=now(),frozen_at=NULL,assistant_message_id=gen_random_uuid() WHERE id=$1`,
      [run.id],
    );
    const release = await claimGenerationOperation(
      o.userId,
      "chat",
      o.threadId,
      30,
    );
    expect(release).toBeTypeOf("function");
    await release!();
    expect(await acceptRun(o, randomUUID(), input)).toHaveProperty("id");
  });

  it("exports a turn as a turn, never as a task", async () => {
    const o = await owner();
    const run = await seedTurn(db(), o.threadId, "completed");
    await insertRow(db(), "chat_messages", {
      thread_id: o.threadId,
      role: "user",
      content: "What changed?",
    });
    const data = await getAccountExportForUser(o.userId);
    expect(data.chatRuns).toEqual([]);
    expect(data.chatMessages).toHaveLength(1);
    expect(data.chatTurns).toMatchObject([{ id: run.id, status: "completed" }]);
    expect(JSON.stringify({ ...data, chatTurns: [] })).not.toContain(run.id);
  });
});
