import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { HookConflictError, HookNotFoundError } from "workflow/errors";
import { POST } from "@/app/api/internal/chat-run-dispatch/route";
import { chatTask, taskHookToken } from "@/workflows/chat-task";
import {
  advanceOnce,
  dispatchTask,
  handoffTask,
  recoverTasks,
  wakeTask,
} from "./dispatch";

// The real comparison, observed: every bearer must reach it as two 32-byte digests.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});
const api = vi.hoisted(() => ({
  start: vi.fn(),
  resumeHook: vi.fn(),
  getHookByToken: vi.fn(),
}));
vi.mock("workflow/api", () => api);
vi.mock("./compute/cleanup", () => ({ reclaimSandboxes: vi.fn() }));
const db = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@vercel/postgres", () => ({ sql: db }));
vi.mock("@/lib/server-db", () => ({ ensureSchema: vi.fn() }));
// Unified turns have their own sweep (lib/chat-turns/handoff.integration.test.ts).
vi.mock("@/lib/chat-turns/dispatch", () => ({
  recoverTurns: async () => ({ claimed: 0, started: 0, pruned: 0, backlog: 0, failed: false }),
  releaseFencedTurns: async () => {},
}));
const store = vi.hoisted(() => ({
  claimDispatches: vi.fn(),
  confirmDispatch: vi.fn(),
}));
vi.mock("./store", () => store);
const worker = vi.hoisted(() => ({
  advanceTask: vi.fn(),
  settleAbandonedTask: vi.fn(),
  exhaustTask: vi.fn(),
  exhaustClaim: vi.fn(),
}));
vi.mock("./worker", () => worker);
const allowance = vi.hoisted(() => ({ reserveWorkflowUnit: vi.fn() }));
vi.mock("./workflow-allowance", () => allowance);

const RUN = "6f1c3c9a-5d0b-4a39-9a67-1d6f0e3b2a11";
const KEY = "0b7e6d1c-2a4f-4c8e-b1d3-5f9a8e7c6b20";
const NEXT_KEY = "a3d9c2e1-7b6f-4e5d-8c4b-2a1f0e9d8c37";
const QUEUED = "c8b7a6f5-e4d3-4c2b-a1f0-9e8d7c6b5a48";
const bound = { id: RUN, dispatchKey: KEY, workflowId: "wrun_bound" };
const token = taskHookToken({ id: RUN, dispatchKey: KEY });

let errors: MockInstance<typeof console.error>;
beforeEach(() => {
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  store.confirmDispatch.mockResolvedValue(true);
  api.start.mockResolvedValue({ runId: "wrun_started" });
  allowance.reserveWorkflowUnit.mockResolvedValue(true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  errors.mockRestore();
});
const logged = () => JSON.stringify(errors.mock.calls);
/** A full batch of new due entries for every claim. */
const due = (_id: unknown, limit: number) =>
  Promise.resolve(
    Array.from({ length: limit }, () => ({
      id: randomUUID(),
      dispatchKey: randomUUID(),
    })),
  );

describe("dispatchTask", () => {
  it("starts a due generation with only opaque IDs and a retained start Hook", async () => {
    store.claimDispatches.mockResolvedValue([{ id: RUN, dispatchKey: KEY }]);
    expect(await dispatchTask(RUN)).toBe(true);
    expect(store.claimDispatches).toHaveBeenCalledWith(RUN, 1);
    expect(token).toBe(`signloop-chat-task:v1:${RUN}:${KEY}`);
    expect(api.start).toHaveBeenCalledWith(
      chatTask,
      [{ id: RUN, dispatchKey: KEY }, 0],
      { hook: { token, minRetention: "4h" }, experimental_retention: 0 },
    );
    expect(store.confirmDispatch).toHaveBeenCalledWith({
      id: RUN,
      dispatchKey: KEY,
      workflowId: "wrun_started",
    });
  });

  it("settles Stop and expired tasks even when Workflow is unavailable", async () => {
    db.query.mockResolvedValue({
      rows: [{ dispatchKey: KEY, workflowId: "lost", stopping: true }],
    });
    const terminal = { id: RUN, dispatchKey: NEXT_KEY, terminal: true };
    store.claimDispatches.mockResolvedValue([terminal]);
    worker.settleAbandonedTask.mockResolvedValue({ state: "done" });
    expect(await wakeTask(RUN)).toBe("pending");
    expect(worker.settleAbandonedTask).toHaveBeenCalledWith(terminal);
    expect(api.start).not.toHaveBeenCalled();
    expect(api.resumeHook).not.toHaveBeenCalled();
    expect(worker.advanceTask).not.toHaveBeenCalled();
    worker.settleAbandonedTask.mockRejectedValue(new Error("private-detail"));
    expect(await recoverTasks()).toEqual({
      claimed: 1,
      started: 0,
      failed: false,
    });
    expect(logged()).not.toContain("private");
  });

  it("starts nothing without a valid ID and a due claim", async () => {
    expect(await dispatchTask("not-a-run")).toBe(false);
    expect(store.claimDispatches).not.toHaveBeenCalled();
    store.claimDispatches.mockResolvedValue([]);
    expect(await dispatchTask(RUN)).toBe(false);
    store.claimDispatches.mockRejectedValue(new Error("private-sql-detail"));
    expect(await dispatchTask(RUN)).toBe(false);
    expect(api.start).not.toHaveBeenCalled();
    expect(logged()).not.toContain("private");
  });

  it("binds the owner of the token after an ambiguous start", async () => {
    store.claimDispatches.mockResolvedValue([{ id: RUN, dispatchKey: KEY }]);
    api.start.mockRejectedValueOnce(new Error("private-start-detail"));
    api.getHookByToken.mockResolvedValueOnce({ runId: "wrun_owner" });
    expect(await dispatchTask(RUN)).toBe(true);
    expect(api.getHookByToken).toHaveBeenCalledWith(token);
    api.start.mockRejectedValueOnce(new HookConflictError(token, "wrun_held"));
    expect(await dispatchTask(RUN)).toBe(true);
    expect(
      store.confirmDispatch.mock.calls.map(([ref]) => ref.workflowId),
    ).toEqual(["wrun_owner", "wrun_held"]);
  });

  it("leaves an unconfirmed start to a later claim without exposing errors", async () => {
    store.claimDispatches.mockResolvedValue([{ id: RUN, dispatchKey: KEY }]);
    api.start.mockRejectedValue(new Error("private-start-detail"));
    api.getHookByToken.mockRejectedValue(new Error("private-lookup-detail"));
    await expect(dispatchTask(RUN)).resolves.toBe(false);
    expect(store.confirmDispatch).not.toHaveBeenCalled();
    expect(logged()).not.toContain("private");
  });
});

describe("wakeTask", () => {
  it("wakes the current generation's start Hook", async () => {
    db.query.mockResolvedValue({
      rows: [{ dispatchKey: KEY, workflowId: "wrun_bound" }],
    });
    api.resumeHook.mockResolvedValue({});
    expect(await wakeTask(RUN)).toBe("woken");
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0]![1]).toEqual([RUN]);
    expect(api.resumeHook).toHaveBeenCalledWith(token, "wake");
    expect(store.claimDispatches).not.toHaveBeenCalled();
  });

  it("dispatches a generation that no Workflow run has bound", async () => {
    db.query.mockResolvedValue({
      rows: [{ dispatchKey: KEY, workflowId: null }],
    });
    store.claimDispatches.mockResolvedValueOnce([]);
    expect(await wakeTask(RUN)).toBe("pending");
    store.claimDispatches.mockResolvedValueOnce([
      { id: RUN, dispatchKey: KEY },
    ]);
    expect(await wakeTask(RUN)).toBe("dispatched");
    expect(api.resumeHook).not.toHaveBeenCalled();
  });

  it("makes an ended scheduler's entry due and replaces it under a new key", async () => {
    db.query
      .mockResolvedValueOnce({
        rows: [{ dispatchKey: KEY, workflowId: "wrun_bound" }],
      })
      .mockResolvedValueOnce({ rowCount: 1 });
    api.resumeHook.mockRejectedValue(new HookNotFoundError(token));
    store.claimDispatches.mockResolvedValue([
      { id: RUN, dispatchKey: NEXT_KEY },
    ]);
    expect(await wakeTask(RUN)).toBe("dispatched");
    const [query, params] = db.query.mock.calls[1]!;
    expect(query).toContain("recover_at=least(recover_at,clock_timestamp())");
    expect(params).toEqual([RUN, KEY, "wrun_bound"]);
    expect(api.start.mock.calls[0]![1]).toEqual([
      { id: RUN, dispatchKey: NEXT_KEY },
      0,
    ]);
  });

  it("leaves other wake failures to recover_at", async () => {
    db.query.mockResolvedValue({
      rows: [{ dispatchKey: KEY, workflowId: "wrun_bound" }],
    });
    api.resumeHook.mockRejectedValue(new Error("private-wake-detail"));
    expect(await wakeTask(RUN)).toBe("pending");
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(store.claimDispatches).not.toHaveBeenCalled();
    expect(logged()).not.toContain("private");
  });

  it("ignores finished, unknown and malformed runs", async () => {
    expect(await wakeTask("../other")).toBe("idle");
    expect(db.query).not.toHaveBeenCalled();
    db.query.mockResolvedValue({ rows: [] });
    expect(await wakeTask(RUN)).toBe("idle");
    expect(api.resumeHook).not.toHaveBeenCalled();
  });
});

describe("advanceOnce", () => {
  it("binds the generation once and advances exactly once per step", async () => {
    worker.advanceTask.mockResolvedValue({ state: "advance" });
    expect(await advanceOnce(bound, true)).toEqual({ state: "advance" });
    expect(store.confirmDispatch).toHaveBeenCalledWith(bound);
    expect(await advanceOnce(bound, false)).toEqual({ state: "advance" });
    expect(store.confirmDispatch).toHaveBeenCalledTimes(1);
    expect(worker.advanceTask).toHaveBeenCalledTimes(2);
    expect(worker.advanceTask).toHaveBeenCalledWith(bound);
  });

  it("stops a run that lost its generation before doing any work", async () => {
    store.confirmDispatch.mockResolvedValue(false);
    expect(await advanceOnce(bound, true)).toEqual({ state: "done" });
    expect(
      await advanceOnce({ ...bound, dispatchKey: "forged" }, false),
    ).toEqual({ state: "done" });
    expect(worker.advanceTask).not.toHaveBeenCalled();
  });

  it("bounds every requested sleep", async () => {
    for (const [delayMs, expected] of [
      [10, 500],
      [42_000.2, 42_001],
      [86_400_000, 3_600_000],
    ] as const) {
      worker.advanceTask.mockResolvedValueOnce({ state: "sleep", delayMs });
      expect(await advanceOnce(bound, false)).toEqual({
        state: "sleep",
        delayMs: expected,
      });
    }
    worker.advanceTask.mockResolvedValueOnce({ state: "sleep", delayMs: NaN });
    expect(await advanceOnce(bound, false)).toEqual({ state: "failed" });
    worker.advanceTask.mockResolvedValueOnce({ state: "private" });
    expect(await advanceOnce(bound, false)).toEqual({ state: "failed" });
  });

  it("dispatches the queued turn after settlement and returns no IDs", async () => {
    worker.advanceTask.mockResolvedValue({ state: "done", nextId: QUEUED });
    store.claimDispatches.mockResolvedValue([
      { id: QUEUED, dispatchKey: NEXT_KEY },
    ]);
    expect(await advanceOnce(bound, false)).toEqual({ state: "done" });
    expect(store.claimDispatches).toHaveBeenCalledWith(QUEUED, 1);
    expect(api.start.mock.calls[0]![1]).toEqual([
      { id: QUEUED, dispatchKey: NEXT_KEY },
      0,
    ]);
    worker.advanceTask.mockResolvedValue({ state: "done", nextId: "x" });
    expect(await advanceOnce(bound, false)).toEqual({ state: "done" });
    expect(store.claimDispatches).toHaveBeenCalledTimes(1);
  });

  it("reports a failure as a bare state", async () => {
    worker.advanceTask.mockRejectedValue(new Error("private-provider-detail"));
    const result = await advanceOnce(bound, false);
    expect(result).toEqual({ state: "failed" });
    expect(JSON.stringify(result) + logged()).not.toContain("private");
  });
});

describe("handoffTask", () => {
  it("rotates only its own generation and starts the next Workflow run", async () => {
    db.query.mockResolvedValue({ rows: [{ id: RUN, dispatchKey: NEXT_KEY }] });
    expect(await handoffTask(bound, 2)).toBe(true);
    const [query, params] = db.query.mock.calls[0]!;
    expect(query).toContain("dispatch_key=gen_random_uuid(), workflow_id=NULL");
    expect(query).toContain(
      "lease_until IS NULL OR lease_until<=clock_timestamp()",
    );
    expect(params).toEqual([RUN, KEY, "wrun_bound"]);
    expect(api.start.mock.calls[0]![1]).toEqual([
      { id: RUN, dispatchKey: NEXT_KEY },
      3,
    ]);
  });

  it("keeps running without a transferable generation and ends once fenced", async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    expect(await handoffTask(bound, 0)).toBe(false);
    expect(api.start).not.toHaveBeenCalled();
    db.query.mockResolvedValueOnce({
      rows: [{ id: RUN, dispatchKey: NEXT_KEY }],
    });
    api.start.mockRejectedValue(new Error("private-start-detail"));
    api.getHookByToken.mockRejectedValue(new Error("private-lookup-detail"));
    // The key rotated, so this run no longer holds a generation either way.
    expect(await handoffTask(bound, 0)).toBe(true);
  });
});

describe("Workflow retention", () => {
  it("asks the World to delete payloads at the end of every start, handoff included", async () => {
    // A direct dispatch, a wake with no bound run, the queued turn after
    // settlement, a handoff and the recovery sweep: every path that starts one.
    const handed = randomUUID();
    store.claimDispatches
      .mockResolvedValueOnce([{ id: RUN, dispatchKey: KEY }])
      .mockResolvedValueOnce([{ id: RUN, dispatchKey: NEXT_KEY }])
      .mockResolvedValueOnce([{ id: QUEUED, dispatchKey: KEY }])
      .mockResolvedValueOnce([{ id: QUEUED, dispatchKey: NEXT_KEY }]);
    expect(await dispatchTask(RUN)).toBe(true);
    db.query.mockResolvedValueOnce({
      rows: [{ dispatchKey: KEY, workflowId: null }],
    });
    expect(await wakeTask(RUN)).toBe("dispatched");
    worker.advanceTask.mockResolvedValueOnce({ state: "done", nextId: QUEUED });
    expect(await advanceOnce(bound, false)).toEqual({ state: "done" });
    db.query.mockResolvedValueOnce({
      rows: [{ id: RUN, dispatchKey: handed }],
    });
    expect(await handoffTask(bound, 2)).toBe(true);
    expect(await recoverTasks()).toEqual({
      claimed: 1,
      started: 1,
      failed: false,
    });
    expect(api.start.mock.calls.map(([, args]) => args)).toEqual([
      [{ id: RUN, dispatchKey: KEY }, 0],
      [{ id: RUN, dispatchKey: NEXT_KEY }, 0],
      [{ id: QUEUED, dispatchKey: KEY }, 0],
      [{ id: RUN, dispatchKey: handed }, 3],
      [{ id: QUEUED, dispatchKey: NEXT_KEY }, 0],
    ]);
    for (const [workflow, [claim], options] of api.start.mock.calls) {
      expect(workflow).toBe(chatTask);
      expect(options).toEqual({
        hook: { token: taskHookToken(claim), minRetention: "4h" },
        experimental_retention: 0,
      });
    }
  });
});

describe("daily Workflow allowance", () => {
  it("takes one unit per start, step and wake, and none to settle or for a lost generation", async () => {
    store.claimDispatches.mockResolvedValueOnce([{ id: RUN, dispatchKey: KEY }]);
    expect(await dispatchTask(RUN)).toBe(true);
    expect(allowance.reserveWorkflowUnit).toHaveBeenCalledTimes(1);
    worker.advanceTask.mockResolvedValue({ state: "advance" });
    expect(await advanceOnce(bound, true)).toEqual({ state: "advance" });
    expect(allowance.reserveWorkflowUnit).toHaveBeenCalledTimes(2);
    db.query.mockResolvedValueOnce({
      rows: [{ dispatchKey: KEY, workflowId: "wrun_bound" }],
    });
    api.resumeHook.mockResolvedValue({});
    expect(await wakeTask(RUN)).toBe("woken");
    expect(allowance.reserveWorkflowUnit).toHaveBeenCalledTimes(3);
    // Settlement runs in this process and creates no Workflow events.
    store.claimDispatches.mockResolvedValueOnce([
      { id: RUN, dispatchKey: NEXT_KEY, terminal: true },
    ]);
    worker.settleAbandonedTask.mockResolvedValue({ state: "done" });
    expect(await dispatchTask(RUN)).toBe(false);
    expect(worker.settleAbandonedTask).toHaveBeenCalledTimes(1);
    store.confirmDispatch.mockResolvedValue(false);
    expect(await advanceOnce(bound, true)).toEqual({ state: "done" });
    expect(allowance.reserveWorkflowUnit).toHaveBeenCalledTimes(3);
    expect(api.start).toHaveBeenCalledTimes(1);
    expect(worker.exhaustTask).not.toHaveBeenCalled();
    expect(worker.exhaustClaim).not.toHaveBeenCalled();
  });

  it("starts nothing without a unit and lets the worker settle or park the claim", async () => {
    allowance.reserveWorkflowUnit.mockResolvedValue(false);
    store.claimDispatches
      .mockResolvedValueOnce([{ id: RUN, dispatchKey: KEY }])
      .mockResolvedValueOnce([{ id: QUEUED, dispatchKey: NEXT_KEY }]);
    // Settling the first run made its queued turn due, which has no unit either.
    worker.exhaustClaim
      .mockResolvedValueOnce({ state: "done", nextId: QUEUED })
      .mockResolvedValueOnce(undefined);
    expect(await dispatchTask(RUN)).toBe(false);
    expect(worker.exhaustClaim.mock.calls).toEqual([
      [{ id: RUN, dispatchKey: KEY }],
      [{ id: QUEUED, dispatchKey: NEXT_KEY }],
    ]);
    expect(api.start).not.toHaveBeenCalled();
    expect(store.confirmDispatch).not.toHaveBeenCalled();
  });

  it("reports a failed reservation or parking as a bare stage", async () => {
    store.claimDispatches.mockResolvedValue([{ id: RUN, dispatchKey: KEY }]);
    allowance.reserveWorkflowUnit.mockRejectedValueOnce(
      new Error("private-sql-detail"),
    );
    expect(await dispatchTask(RUN)).toBe(false);
    expect(worker.exhaustClaim).not.toHaveBeenCalled();
    allowance.reserveWorkflowUnit.mockResolvedValueOnce(false);
    worker.exhaustClaim.mockRejectedValueOnce(new Error("private-park-detail"));
    expect(await dispatchTask(RUN)).toBe(false);
    expect(api.start).not.toHaveBeenCalled();
    expect(logged()).toContain("allowance failed");
    expect(logged()).not.toContain("private");
  });

  it("only settles or parks the run in a step without a unit, then ends", async () => {
    allowance.reserveWorkflowUnit.mockResolvedValueOnce(false);
    worker.exhaustTask.mockResolvedValueOnce({ state: "done" });
    expect(await advanceOnce(bound, true)).toEqual({ state: "done" });
    // The generation is bound first, so a lost one reserves nothing (above).
    expect(store.confirmDispatch).toHaveBeenCalledWith(bound);
    expect(worker.exhaustTask).toHaveBeenCalledWith(bound);
    expect(worker.advanceTask).not.toHaveBeenCalled();
    // A settlement that promoted the queued turn dispatches it as usual.
    allowance.reserveWorkflowUnit.mockResolvedValueOnce(false);
    worker.exhaustTask.mockResolvedValueOnce({ state: "done", nextId: QUEUED });
    store.claimDispatches.mockResolvedValueOnce([
      { id: QUEUED, dispatchKey: NEXT_KEY },
    ]);
    expect(await advanceOnce(bound, false)).toEqual({ state: "done" });
    expect(store.claimDispatches).toHaveBeenCalledWith(QUEUED, 1);
    expect(api.start.mock.calls[0]![1]).toEqual([
      { id: QUEUED, dispatchKey: NEXT_KEY },
      0,
    ]);
    worker.exhaustTask.mockRejectedValueOnce(new Error("private-detail"));
    allowance.reserveWorkflowUnit.mockResolvedValueOnce(false);
    expect(await advanceOnce(bound, false)).toEqual({ state: "failed" });
    expect(logged()).not.toContain("private");
  });

  it("leaves a wake to the run's next step without a unit, and still settles Stop", async () => {
    allowance.reserveWorkflowUnit.mockResolvedValue(false);
    db.query.mockResolvedValueOnce({
      rows: [{ dispatchKey: KEY, workflowId: "wrun_bound" }],
    });
    expect(await wakeTask(RUN)).toBe("pending");
    expect(api.resumeHook).not.toHaveBeenCalled();
    expect(store.claimDispatches).not.toHaveBeenCalled();
    // No bound scheduler: the claim goes to the worker instead of a start.
    db.query.mockResolvedValueOnce({
      rows: [{ dispatchKey: KEY, workflowId: null }],
    });
    store.claimDispatches.mockResolvedValueOnce([{ id: RUN, dispatchKey: KEY }]);
    expect(await wakeTask(RUN)).toBe("pending");
    expect(worker.exhaustClaim).toHaveBeenCalledWith({ id: RUN, dispatchKey: KEY });
    // Stop settles in this process and needs no unit.
    allowance.reserveWorkflowUnit.mockClear();
    db.query.mockResolvedValueOnce({
      rows: [{ dispatchKey: KEY, workflowId: "wrun_bound", stopping: true }],
    });
    const terminal = { id: RUN, dispatchKey: NEXT_KEY, terminal: true };
    store.claimDispatches.mockResolvedValueOnce([terminal]);
    worker.settleAbandonedTask.mockResolvedValue({ state: "done" });
    expect(await wakeTask(RUN)).toBe("pending");
    expect(worker.settleAbandonedTask).toHaveBeenCalledWith(terminal);
    expect(allowance.reserveWorkflowUnit).not.toHaveBeenCalled();
    expect(api.start).not.toHaveBeenCalled();
    expect(api.resumeHook).not.toHaveBeenCalled();
  });
});

describe("recovery sweep", () => {
  const secret = randomBytes(32).toString("hex");
  const sweep = (authorization?: string) =>
    POST(
      new Request("https://example.org/api/internal/chat-run-dispatch", {
        method: "POST",
        headers: authorization ? { Authorization: authorization } : {},
      }),
    );

  it("hides itself without the configured bearer secret", async () => {
    vi.stubEnv("CHAT_TASK_DISPATCH_SECRET", "");
    expect((await sweep("Bearer " + secret)).status).toBe(404);
    vi.stubEnv("CHAT_TASK_DISPATCH_SECRET", "short");
    expect((await sweep("Bearer short")).status).toBe(404);
    vi.stubEnv("CHAT_TASK_DISPATCH_SECRET", secret);
    for (const header of [
      undefined,
      secret,
      "Bearer " + secret.slice(1),
      "Bearer " + secret + "0",
      "Basic " + secret,
    ])
      expect((await sweep(header)).status).toBe(404);
    expect(store.claimDispatches).not.toHaveBeenCalled();
  });

  it("starts each overdue entry and reports counts only", async () => {
    vi.stubEnv("CHAT_TASK_DISPATCH_SECRET", secret);
    store.claimDispatches.mockResolvedValue([
      { id: RUN, dispatchKey: KEY },
      { id: QUEUED, dispatchKey: NEXT_KEY },
    ]);
    api.start
      .mockResolvedValueOnce({ runId: "wrun_one" })
      .mockRejectedValueOnce(new Error("private-start-detail"));
    api.getHookByToken.mockRejectedValue(new Error("private-lookup-detail"));
    const response = await sweep("Bearer " + secret);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ claimed: 2, started: 1 });
    expect(store.claimDispatches).toHaveBeenCalledWith(undefined, 8);
    expect(logged()).not.toContain("private");
  });

  it("returns a bare 503 when the outbox is unavailable", async () => {
    store.claimDispatches.mockRejectedValue(new Error("private-sql-detail"));
    expect(await recoverTasks()).toEqual({
      claimed: 0,
      started: 0,
      failed: true,
    });
    vi.stubEnv("CHAT_TASK_DISPATCH_SECRET", secret);
    const response = await sweep("Bearer " + secret);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ claimed: 0, started: 0 });
  });

  it("compares every well-formed bearer as two equal-length digests", async () => {
    vi.stubEnv("CHAT_TASK_DISPATCH_SECRET", secret);
    store.claimDispatches.mockResolvedValue([]);
    const sameLength = secret.slice(0, -1) + (secret.endsWith("0") ? "1" : "0");
    for (const bearer of [
      "x",
      secret.slice(1),
      secret + "0",
      secret.repeat(4),
      sameLength,
    ])
      expect((await sweep("Bearer " + bearer)).status).toBe(404);
    expect((await sweep("Bearer " + secret)).status).toBe(200);
    const compared = vi.mocked(timingSafeEqual).mock.calls;
    expect(compared).toHaveLength(6);
    for (const [given, expected] of compared) {
      expect(given.byteLength).toBe(32);
      expect(expected.byteLength).toBe(32);
    }
    expect(store.claimDispatches).toHaveBeenCalledTimes(1);
  });

  it("claims at most 32 entries per call and answers with two counts only", async () => {
    vi.stubEnv("CHAT_TASK_DISPATCH_SECRET", secret);
    store.claimDispatches.mockImplementation(due);
    api.start.mockImplementation(async (_workflow, [claim]) => ({
      runId: "wrun_" + claim.id,
    }));
    const response = await sweep("Bearer " + secret);
    expect(response.status).toBe(200);
    expect(store.claimDispatches.mock.calls).toEqual(
      Array(4).fill([undefined, 8]),
    );
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ claimed: 32, started: 32 });
    for (const [, [claim]] of api.start.mock.calls) {
      expect(text).not.toContain(claim.id);
      expect(text).not.toContain(claim.dispatchKey);
    }
    expect(text).not.toContain("wrun");
  });

  it("answers with a bare 503 well inside its limit while a start hangs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.stubEnv("CHAT_TASK_DISPATCH_SECRET", secret);
    store.claimDispatches.mockImplementation(due);
    api.start.mockReturnValue(new Promise(() => {}));
    const pending = sweep("Bearer " + secret);
    await vi.advanceTimersByTimeAsync(40_000);
    const response = await pending;
    // maxDuration is 60 seconds.
    expect(Date.now()).toBeLessThanOrEqual(40_000);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ claimed: 8, started: 0 });
  });
});

describe("bounded recovery", () => {
  const budget = { maxRuns: 20, claimMs: 20_000, returnMs: 40_000 };
  beforeEach(() => {
    store.claimDispatches.mockImplementation(due);
  });

  it("claims batches of eight until it reaches its run limit", async () => {
    expect(await recoverTasks(budget)).toEqual({
      claimed: 20,
      started: 20,
      failed: false,
    });
    expect(store.claimDispatches.mock.calls).toEqual([
      [undefined, 8],
      [undefined, 8],
      [undefined, 4],
    ]);
    expect(api.start).toHaveBeenCalledTimes(20);
  });

  it("stops at the first batch that leaves nothing due", async () => {
    store.claimDispatches
      .mockImplementationOnce(due)
      .mockImplementationOnce(() => due(undefined, 3));
    expect(await recoverTasks(budget)).toEqual({
      claimed: 11,
      started: 11,
      failed: false,
    });
    expect(store.claimDispatches).toHaveBeenCalledTimes(2);
  });

  it("claims no batch once its claim window has passed", async () => {
    vi.useFakeTimers();
    api.start.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ runId: "wrun_slow" }), 15_000),
        ),
    );
    const result = recoverTasks({ ...budget, maxRuns: 64, returnMs: 60_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toEqual({ claimed: 16, started: 16, failed: false });
    expect(store.claimDispatches).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns by its deadline while a start hangs, then claims nothing more", async () => {
    vi.useFakeTimers();
    api.start.mockReturnValue(new Promise(() => {}));
    let returned = false;
    const result = recoverTasks(budget).finally(() => (returned = true));
    await vi.advanceTimersByTimeAsync(39_999);
    expect(returned).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ claimed: 8, started: 0, failed: true });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(store.claimDispatches).toHaveBeenCalledTimes(1);
    expect(logged()).toContain("recovery reached its deadline");
  });

  it("launches nothing claimed after it returned", async () => {
    vi.useFakeTimers();
    store.claimDispatches.mockImplementation(
      (id, limit) =>
        new Promise((resolve) =>
          setTimeout(() => resolve(due(id, limit)), 50_000),
        ),
    );
    const result = recoverTasks(budget);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await result).toEqual({ claimed: 0, started: 0, failed: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(store.claimDispatches).toHaveBeenCalledTimes(1);
    expect(api.start).not.toHaveBeenCalled();
    expect(worker.settleAbandonedTask).not.toHaveBeenCalled();
  });
});
