import { randomBytes } from "node:crypto";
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
const store = vi.hoisted(() => ({
  claimDispatches: vi.fn(),
  confirmDispatch: vi.fn(),
}));
vi.mock("./store", () => store);
const worker = vi.hoisted(() => ({
  advanceTask: vi.fn(),
  settleAbandonedTask: vi.fn(),
}));
vi.mock("./worker", () => worker);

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
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  errors.mockRestore();
});
const logged = () => JSON.stringify(errors.mock.calls);

describe("dispatchTask", () => {
  it("starts a due generation with only opaque IDs and a retained start Hook", async () => {
    store.claimDispatches.mockResolvedValue([{ id: RUN, dispatchKey: KEY }]);
    expect(await dispatchTask(RUN)).toBe(true);
    expect(store.claimDispatches).toHaveBeenCalledWith(RUN, 1);
    expect(token).toBe(`signloop-chat-task:v1:${RUN}:${KEY}`);
    expect(api.start).toHaveBeenCalledWith(
      chatTask,
      [{ id: RUN, dispatchKey: KEY }, 0],
      { hook: { token, minRetention: "4h" } },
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
      [86_400_000, 900_000],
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
});
