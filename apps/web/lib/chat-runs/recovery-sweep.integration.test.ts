import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomBytes, randomUUID } from "node:crypto";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { GET as dailyCron } from "@/app/api/cron/storage-cleanup/route";
import { POST as dispatchSweep } from "@/app/api/internal/chat-run-dispatch/route";
import { taskHookToken } from "@/workflows/chat-task";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  loadWorkerRun,
} from "./store";
import type { Dispatch, RunInput } from "./types";

// The two recovery backstops against real outbox SQL. Only the Workflow API is simulated.
const api = vi.hoisted(() => ({
  start: vi.fn(),
  getHookByToken: vi.fn(),
  resumeHook: vi.fn(),
}));
vi.mock("workflow/api", () => api);
// Rows other suites leave in the shared database must not reach Blob or Vercel Sandbox.
vi.mock("@/lib/storage-cleanup", () => ({
  flushStorageDeletions: async () => ({ claimed: 0, completed: 0 }),
}));
vi.mock("./compute/cleanup", () => ({ reclaimSandboxes: async () => {} }));

const input: RunInput = {
  text: "Check this question",
  files: [],
  budgetMinutes: 30,
};
const dispatchSecret = randomBytes(32).toString("hex");
const cronSecret = randomBytes(32).toString("hex");
const sweep = () =>
  dispatchSweep(
    new Request("https://example.org/api/internal/chat-run-dispatch", {
      method: "POST",
      headers: { Authorization: `Bearer ${dispatchSecret}` },
    }),
  );
const daily = () =>
  dailyCron(
    new Request("https://example.org/api/cron/storage-cleanup", {
      headers: { authorization: `Bearer ${cronSecret}` },
    }),
  );

/** A new owner's accepted task. Its outbox entry is due at once. */
async function accept() {
  const owner = await taskOwner();
  const accepted = await acceptRun(owner, randomUUID(), input);
  if (!("id" in accepted)) throw Error("unexpected replay");
  return accepted.id;
}
async function generation(id: string) {
  const { rows } = await db().query(
    `SELECT dispatch_key AS "dispatchKey", workflow_id AS "workflowId",
      delivery_until AS "deliveryUntil" FROM chat_runs WHERE id=$1`,
    [id],
  );
  return rows[0];
}

database("chat task recovery backstops", () => {
  setupTaskDatabase();
  beforeAll(() => {
    vi.stubEnv("CHAT_TASK_DISPATCH_SECRET", dispatchSecret);
    vi.stubEnv("CRON_SECRET", cronSecret);
  });
  beforeEach(async () => {
    api.start.mockReset();
    api.getHookByToken.mockReset();
    // Only this test's runs are due: other suites may leave open runs in this database.
    await db().query(
      "UPDATE chat_runs SET recover_at=greatest(recover_at,now()+interval '1 day') WHERE completed_at IS NULL",
    );
  });

  it("re-dispatches a run its Workflow released, from the daily cron and from the sweep", async () => {
    const id = await accept();
    // The first scheduler bound the generation, failed three steps in a row and
    // ended "released" (workflows/chat-task.ts). Then its recovery window passed.
    const [first] = await claimDispatches(id);
    const released = { ...first!, workflowId: "wrun_released" };
    expect(await confirmDispatch(released)).toBe(true);
    await db().query("UPDATE chat_runs SET recover_at=now() WHERE id=$1", [
      id,
    ]);

    api.start.mockResolvedValueOnce({ runId: "wrun_daily" });
    const response = await daily();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      claimed: 0,
      completed: 0,
      batches: 1,
      moreMayRemain: false,
      recovery: { claimed: 1, started: 1 },
    });
    expect(api.start).toHaveBeenCalledTimes(1);
    const [, [claim, handoffs], options] = api.start.mock.calls[0]!;
    // A new generation key fences the released scheduler before the next one starts.
    expect(claim).toEqual({ id, dispatchKey: expect.any(String) });
    expect(claim.dispatchKey).not.toBe(released.dispatchKey);
    expect(handoffs).toBe(0);
    expect(options).toEqual({
      hook: { token: taskHookToken(claim), minRetention: "4h" },
      experimental_retention: 0,
    });
    expect(await generation(id)).toEqual({
      dispatchKey: claim.dispatchKey,
      workflowId: "wrun_daily",
      deliveryUntil: null,
    });
    expect(
      await loadWorkerRun({ ...claim, workflowId: "wrun_daily" }),
    ).not.toBeNull();
    expect(await loadWorkerRun(released)).toBeNull();
    expect(await confirmDispatch(released)).toBe(false);

    // While the new scheduler holds it, neither backstop starts another.
    expect(await (await sweep()).json()).toEqual({ claimed: 0, started: 0 });
    expect((await (await daily()).json()).recovery).toEqual({
      claimed: 0,
      started: 0,
    });
    expect(api.start).toHaveBeenCalledTimes(1);

    // Released again, the frequent sweep recovers it the same way.
    await db().query("UPDATE chat_runs SET recover_at=now() WHERE id=$1", [
      id,
    ]);
    api.start.mockResolvedValueOnce({ runId: "wrun_sweep" });
    const again = await sweep();
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ claimed: 1, started: 1 });
    const [, [next]] = api.start.mock.calls[1]!;
    expect(next.dispatchKey).not.toBe(claim.dispatchKey);
    expect(await generation(id)).toEqual({
      dispatchKey: next.dispatchKey,
      workflowId: "wrun_sweep",
      deliveryUntil: null,
    });
  });

  it("starts each overdue run exactly once across two concurrent sweeps", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push(await accept());
    const starts = new Map<string, number>();
    api.start.mockImplementation(async (_workflow, [claim]: [Dispatch]) => {
      starts.set(claim.id, (starts.get(claim.id) ?? 0) + 1);
      // Slow enough that the two sweeps' batches overlap.
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { runId: "wrun_" + claim.id };
    });

    // A call claims eight at a time, so the two need several batches between them.
    const responses = await Promise.all([sweep(), sweep()]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const counts: { claimed: number; started: number }[] = await Promise.all(
      responses.map((response) => response.json()),
    );
    expect(counts.reduce((sum, c) => sum + c.claimed, 0)).toBe(20);
    expect(counts.reduce((sum, c) => sum + c.started, 0)).toBe(20);
    expect([...starts.keys()].sort()).toEqual([...ids].sort());
    expect([...starts.values()].every((n) => n === 1)).toBe(true);
    const { rows } = await db().query(
      `SELECT id, workflow_id AS "workflowId", delivery_until AS "deliveryUntil"
       FROM chat_runs WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    expect(rows).toHaveLength(20);
    for (const row of rows)
      expect(row).toEqual({
        id: row.id,
        workflowId: "wrun_" + row.id,
        deliveryUntil: null,
      });

    // Nothing is left to recover, and nothing starts twice.
    expect(await (await sweep()).json()).toEqual({ claimed: 0, started: 0 });
    expect(api.start).toHaveBeenCalledTimes(20);
  });
});
