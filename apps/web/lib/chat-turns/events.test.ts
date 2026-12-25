import { afterEach, beforeEach, expect, it, vi } from "vitest";

const query = vi.hoisted(() => vi.fn());
vi.mock("@vercel/postgres", () => ({ sql: { query } }));
vi.mock("@/lib/server-db", () => ({ ensureSchema: vi.fn() }));
vi.mock("@/lib/chat-runs/http", () => ({
  eventHeaders: {},
  missingRun: () => new Response(null, { status: 404 }),
}));

import { followTurnResponse } from "./events";

// The pace of a viewer's stream, on a fake clock. follow.integration.test.ts reads real turns.

const state = (change: object = {}) => ({
  rows: [{ lastSeq: 4, finished: false, waiting: false, abandoned: false, events: [], ...change }],
});
beforeEach(() => {
  vi.useFakeTimers();
  query.mockReset().mockResolvedValue(state());
});
afterEach(() => vi.useRealTimers());

async function open() {
  const response = await followTurnResponse("owner", "run", 4, new AbortController().signal);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  let ended = false;
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += value;
    }
    ended = true;
  })().catch(() => {});
  await vi.advanceTimersByTimeAsync(0);
  return { reader, text: () => text, ended: () => ended };
}

it("asks once a second while the turn works, and every five while it waits", async () => {
  const stream = await open();
  query.mockClear();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(query).toHaveBeenCalledTimes(10);
  query.mockResolvedValue(state({ waiting: true }));
  await vi.advanceTimersByTimeAsync(1_000);
  query.mockClear();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(query).toHaveBeenCalledTimes(2);
  await stream.reader.cancel();
});

it("sends a sign of life at once and every 15 seconds, and ends before the function does", async () => {
  const stream = await open();
  expect(stream.text()).toBe(":\n");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(stream.text()).toBe(":\n:\n");
  await vi.advanceTimersByTimeAsync(254_000);
  expect(stream.ended()).toBe(false);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(stream.ended()).toBe(true);
  expect(stream.text()).not.toContain("resync");
});

it("stops asking the moment the reader leaves", async () => {
  const stream = await open();
  await stream.reader.cancel();
  query.mockClear();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(query).not.toHaveBeenCalled();
});

it("reads a long backlog without waiting between its parts", async () => {
  const events = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => ({ seq: from + index, type: "delta", step: 0, text: "x" }));
  query
    .mockResolvedValueOnce(state({ lastSeq: 700, events: events(5, 504) }))
    .mockResolvedValueOnce(state({ lastSeq: 700, finished: true, events: events(505, 700) }));
  const stream = await open();
  expect(stream.text().trim().split("\n")).toHaveLength(696);
  expect(stream.ended()).toBe(true);
});

it("asks the reader to load the turn again after a failed read", async () => {
  const stream = await open();
  query.mockRejectedValueOnce(new Error("private detail"));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(stream.text()).toBe(':\n{"type":"resync"}\n');
  expect(stream.ended()).toBe(true);
});
