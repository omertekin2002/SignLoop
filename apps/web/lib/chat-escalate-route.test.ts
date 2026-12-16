import { afterEach, describe, expect, it, vi } from "vitest";

const { auth, escalateTurn, dispatchTask, getRunSnapshot } = vi.hoisted(() => ({
  auth: vi.fn(),
  escalateTurn: vi.fn(),
  dispatchTask: vi.fn(),
  getRunSnapshot: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/chat-runs/escalation", () => ({ escalateTurn }));
vi.mock("@/lib/chat-runs/dispatch", () => ({ dispatchTask }));
// RunError and the failure mapping are real; only the snapshot read is stubbed.
vi.mock("@/lib/chat-runs/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat-runs/store")>()),
  getRunSnapshot,
}));
import { POST } from "@/app/api/chat/threads/[id]/escalate/route";
import { RunError } from "./chat-runs/store";

const threadId = "11E3E947-F71F-4ECD-A901-ADBF24EDBB8A";
const messageId = "0d7f3a52-61c8-4b1e-8f0a-93b6c2d4e5f1";
const turnId = "6f1c2b9e-8d4a-4b7c-9e2f-0a1b2c3d4e5f";
const runId = "2f6c8a1e-5b3d-4c7e-9a2f-1d4b6e8c0a35";
const body = { messageId, turnId, budgetMinutes: 30 };
const PRIVATE = "private, no-store, no-transform";

const post = (
  payload: unknown = body,
  {
    id = threadId,
    contentType = "application/json",
  }: { id?: string; contentType?: string | null } = {},
) =>
  POST(
    new Request(`http://localhost/api/chat/threads/${id}/escalate`, {
      method: "POST",
      headers: contentType ? { "Content-Type": contentType } : {},
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
    }),
    { params: Promise.resolve({ id }) },
  );
function started(duplicate = false) {
  auth.mockResolvedValue({ userId: "owner" });
  escalateTurn.mockResolvedValue({ id: runId, duplicate });
  dispatchTask.mockResolvedValue(true);
  getRunSnapshot.mockResolvedValue({
    id: runId,
    threadId: threadId.toLowerCase(),
    turnId,
    status: "starting",
    // A snapshot holds much more; none of it belongs in the receipt.
    input: { text: "PRIVATE-QUESTION" },
    message: "Starting your task",
  });
}

afterEach(() => {
  vi.resetAllMocks();
});

describe("POST /api/chat/threads/[id]/escalate", () => {
  it("requires a signed-in owner before reading the body or starting anything", async () => {
    auth.mockResolvedValue({ userId: null });
    expect((await post()).status).toBe(401);
    expect(escalateTurn).not.toHaveBeenCalled();
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("answers a malformed thread id with 404", async () => {
    started();
    const response = await post(body, { id: "not-a-thread" });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Task not found." });
    expect(response.headers.get("Cache-Control")).toBe(PRIVATE);
    expect(escalateTurn).not.toHaveBeenCalled();
  });

  it("starts the task, dispatches it after the commit and returns only its receipt", async () => {
    started();
    const order: string[] = [];
    escalateTurn.mockImplementation(async () => {
      order.push("escalate");
      return { id: runId, duplicate: false };
    });
    dispatchTask.mockImplementation(async () => {
      order.push("dispatch");
      return true;
    });
    getRunSnapshot.mockImplementationOnce(async () => {
      order.push("snapshot");
      return {
        id: runId,
        threadId: threadId.toLowerCase(),
        turnId,
        status: "working",
        input: { text: "PRIVATE-QUESTION" },
      };
    });
    const response = await post({ ...body, budgetMinutes: 60 });
    expect(response.status).toBe(202);
    expect(response.headers.get("Cache-Control")).toBe(PRIVATE);
    expect(await response.json()).toEqual({
      run: {
        id: runId,
        threadId: threadId.toLowerCase(),
        turnId,
        status: "working",
      },
    });
    expect(order).toEqual(["escalate", "dispatch", "snapshot"]);
    expect(escalateTurn).toHaveBeenCalledWith(
      { userId: "owner", threadId: threadId.toLowerCase() },
      { messageId, turnId, budgetMinutes: 60 },
      expect.any(AbortSignal),
    );
    expect(dispatchTask).toHaveBeenCalledWith(runId);
    expect(getRunSnapshot).toHaveBeenCalledWith("owner", runId);
  });

  it("answers a repeated request the same way, dispatching again in case the first start was lost", async () => {
    started(true);
    const response = await post();
    expect(response.status).toBe(202);
    expect((await response.json()).run.id).toBe(runId);
    expect(dispatchTask).toHaveBeenCalledTimes(1);
  });

  it("still acknowledges the task when dispatch reports that nothing started", async () => {
    started();
    dispatchTask.mockResolvedValue(false);
    expect((await post()).status).toBe(202);
  });

  it.each([
    ["a body that is not JSON", "{", 400],
    ["an array", [body], 400],
    ["an extra field", { ...body, charge: false }, 400],
    ["a missing message", { turnId, budgetMinutes: 30 }, 400],
    ["a message id that is not a UUID", { ...body, messageId: "newest" }, 400],
    ["a turn id that is not a UUID", { ...body, turnId: "1" }, 400],
    ["a limit other than 30 or 60", { ...body, budgetMinutes: 45 }, 400],
    ["a limit sent as text", { ...body, budgetMinutes: "30" }, 400],
    ["a body over 1 KiB", { ...body, pad: "x".repeat(1024) }, 413],
  ])("refuses %s without starting anything", async (_name, payload, status) => {
    started();
    const response = await post(payload);
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe(PRIVATE);
    expect(escalateTurn).not.toHaveBeenCalled();
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it.each(["text/plain", "application/x-www-form-urlencoded", null])(
    "refuses a %s body with 415",
    async (contentType) => {
      started();
      const response = await post(body, { contentType });
      expect(response.status).toBe(415);
      expect(escalateTurn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["gone", 404, undefined, "Task not found."],
    ["closed", 409, "closed", /paused/],
    ["exhausted", 429, "exhausted", /allowance/],
    ["ineligible", 409, "ineligible", /can't start a background task/],
    ["unavailable", 409, "unavailable", /aren't available/],
    ["conflict", 409, "conflict", /conflicts/],
    ["capacity", 409, undefined, /limit/],
  ] as const)(
    "maps a %s refusal to %i and dispatches nothing",
    async (code, status, sent, error) => {
      started();
      escalateTurn.mockRejectedValue(new RunError(code));
      const response = await post();
      expect(response.status).toBe(status);
      expect(response.headers.get("Cache-Control")).toBe(PRIVATE);
      const json = (await response.json()) as { error: string; code?: string };
      expect(json.code).toBe(sent);
      if (typeof error === "string") expect(json.error).toBe(error);
      else expect(json.error).toMatch(error);
      expect(dispatchTask).not.toHaveBeenCalled();
      expect(getRunSnapshot).not.toHaveBeenCalled();
    },
  );

  it("hides an unexpected error behind a retryable 503", async () => {
    started();
    escalateTurn.mockRejectedValue(new Error("PRIVATE-DATABASE-DETAIL"));
    const response = await post();
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain("PRIVATE");
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("answers 404 when the started task can no longer be read", async () => {
    started();
    getRunSnapshot.mockResolvedValue(null);
    const response = await post();
    expect(response.status).toBe(404);
    expect(dispatchTask).toHaveBeenCalledWith(runId);
  });
});
