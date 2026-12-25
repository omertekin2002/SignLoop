import { afterEach, beforeEach, expect, it, vi } from "vitest";

const turns = vi.hoisted(() => ({
  dispatchTurn: vi.fn(),
  nextTurnWake: vi.fn(),
  recoverTurns: vi.fn(),
}));
vi.mock("./dispatch", () => turns);
const tasks = vi.hoisted(() => ({ recoverTasks: vi.fn() }));
vi.mock("@/lib/chat-runs/dispatch", () => tasks);

import { POST } from "@/app/api/internal/chat-run-dispatch/route";
import { armRecovery } from "./alarm";
import { TURN_LEASE } from "./limits";

// Both sides of the alarm: the app sets it, and the Worker (apps/turn-alarm) calls back.

const RUN = "6f1c3c9a-5d0b-4a39-9a67-1d6f0e3b2a11";
const ALARM = "a".repeat(40);
const DISPATCH = "d".repeat(40);
const none = { claimed: 0, started: 0, pruned: 0, backlog: 0, failed: false };
const call = (secret: string, body?: unknown) =>
  POST(
    new Request("http://localhost/api/internal/chat-run-dispatch", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
const worker = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv("CHAT_TASK_WORKERS", "1");
  vi.stubEnv("CHAT_TASK_OWNER_IDS", "owner");
  vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "1");
  vi.stubEnv("CHAT_TASK_ALARM_URL", "https://alarm.example");
  vi.stubEnv("CHAT_TASK_ALARM_SECRET", ALARM);
  vi.stubEnv("CHAT_TASK_DISPATCH_SECRET", DISPATCH);
  vi.stubGlobal("fetch", worker.mockReset().mockResolvedValue(new Response(null, { status: 204 })));
  turns.dispatchTurn.mockReset().mockResolvedValue(true);
  turns.nextTurnWake.mockReset().mockResolvedValue(null);
  turns.recoverTurns.mockReset().mockResolvedValue(none);
  tasks.recoverTasks.mockReset().mockResolvedValue({ claimed: 0, started: 0, failed: false });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const arm = (userId = "owner") => armRecovery({ id: RUN, userId });

it("tells the Worker an opaque id and when the host must have been lost, and nothing else", async () => {
  const before = Date.now();
  await arm();
  const [url, init] = worker.mock.calls[0]!;
  expect(String(url)).toBe(`https://alarm.example/runs/${RUN}`);
  expect(init).toMatchObject({ method: "PUT", redirect: "error" });
  expect(new Headers(init!.headers).get("Authorization")).toBe(`Bearer ${ALARM}`);
  const body = JSON.parse(String(init!.body)) as { at: number };
  expect(Object.keys(body)).toEqual(["at"]);
  const due = before + (TURN_LEASE.seconds + TURN_LEASE.graceSeconds) * 1000;
  expect(body.at).toBeGreaterThanOrEqual(due);
  expect(body.at).toBeLessThan(due + 5_000);
});

it("needs its address, its secret, HTTPS and background work, and never fails a turn", async () => {
  await arm("someone else");
  for (const [name, value] of [
    ["CHAT_TASK_TURN_HANDOFF", "0"], ["CHAT_TASK_ALARM_URL", ""], ["CHAT_TASK_ALARM_URL", "http://alarm.example"],
    ["CHAT_TASK_ALARM_URL", "not a url"], ["CHAT_TASK_ALARM_SECRET", "short"],
  ] as const) {
    const old = process.env[name]!;
    vi.stubEnv(name, value);
    await arm();
    vi.stubEnv(name, old);
  }
  expect(worker).not.toHaveBeenCalled();
  worker.mockRejectedValueOnce(new Error("private detail"));
  await expect(arm()).resolves.toBeUndefined();
  worker.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(arm()).resolves.toBeUndefined();
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("private");
});

it("goes on with the alarm's turn and answers when to ask again", async () => {
  const at = new Date("2026-12-24T12:00:00Z");
  turns.nextTurnWake.mockResolvedValueOnce(at);
  const response = await call(ALARM, { run: RUN });
  expect(await response.json()).toEqual({ next: at.getTime() });
  expect(turns.dispatchTurn).toHaveBeenCalledWith(RUN);
  expect(turns.recoverTurns).toHaveBeenCalledTimes(1);
  expect(await (await call(ALARM, { run: RUN })).json()).toEqual({ next: null });
  // Its secret opens no task recovery, and nothing without a run.
  expect(tasks.recoverTasks).not.toHaveBeenCalled();
  expect((await call(ALARM, { run: "x" })).status).toBe(400);
  expect((await call(ALARM)).status).toBe(400);
  turns.nextTurnWake.mockRejectedValueOnce(new Error("down"));
  expect((await call(ALARM, { run: RUN })).status).toBe(503);
  vi.stubEnv("CHAT_TASK_ALARM_SECRET", "");
  expect((await call(ALARM, { run: RUN })).status).toBe(404);
  expect((await call("")).status).toBe(404);
});

it("sweeps turns beside tasks, and mentions them only when there was something to do", async () => {
  expect(await (await call(DISPATCH)).json()).toEqual({ claimed: 0, started: 0 });
  turns.recoverTurns.mockResolvedValueOnce({ ...none, claimed: 2, started: 1, pruned: 3 });
  expect(await (await call(DISPATCH)).json()).toEqual({
    claimed: 0, started: 0, turns: { claimed: 2, started: 1, pruned: 3, backlog: 0 },
  });
  turns.recoverTurns.mockResolvedValueOnce({ ...none, failed: true });
  expect((await call(DISPATCH)).status).toBe(503);
});
