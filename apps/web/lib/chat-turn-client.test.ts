import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openReply,
  sendTurn,
  sendQueueCommand,
  sendTurnCommand,
  turnEvents,
  TurnRequestError,
  type TurnReplyStream,
} from "./chat-turn-client";
import { readChatApiResponse } from "./chat-api-response";

const run = {
  id: "11111111-1111-4111-8111-111111111111",
  threadId: "22222222-2222-4222-8222-222222222222",
  turnId: "33333333-3333-4333-8333-333333333333",
};
const opening = { type: "turn", run, seq: 1, userMessage: { id: "q" } };
const live = new AbortController().signal;

/** An NDJSON response whose bytes arrive in the given pieces. */
function stream(...pieces: string[]) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const piece of pieces) controller.enqueue(encoder.encode(piece));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "application/x-ndjson; charset=utf-8" } },
  );
}
const lines = (...values: unknown[]) => values.map((value) => JSON.stringify(value) + "\n").join("");
const respond = (response: Response) => {
  const fetcher = vi.fn<typeof fetch>(async () => response);
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
};
const collect = async <T>(source: AsyncIterable<T>) => {
  const all: T[] = [];
  for await (const item of source) all.push(item);
  return all;
};
afterEach(() => vi.unstubAllGlobals());

describe("openReply", () => {
  it("reads a turn's lines however the bytes are cut, and skips signs of life", async () => {
    const text = ":\n" + lines(opening, { type: "delta", step: 0, text: "Çok iyi" }) + ":\n" + lines({ type: "sync", seq: 2 });
    const bytes = new TextEncoder().encode(text);
    const response = new Response(
      new ReadableStream({
        start(controller) {
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      }),
      { headers: { "Content-Type": "application/x-ndjson" } },
    );
    const opened = (await openReply(response, live)) as TurnReplyStream;
    expect(opened).toMatchObject({ kind: "turn", opening: { run } });
    expect(await collect(opened.lines)).toEqual([
      { type: "delta", step: 0, text: "Çok iyi" },
      { type: "sync", seq: 2 },
    ]);
  });

  it("hands a request-bound reply over whole, first line included", async () => {
    const opened = await openReply(
      stream(lines({ type: "delta", text: "Hel" }, { type: "delta", text: "lo" }), lines({ type: "done", message: "Hello", persisted: true })),
      live,
    );
    if (opened.kind !== "reply") throw new Error("Not a reply");
    const snapshots = await collect(readChatApiResponse(opened.response));
    expect(snapshots.at(-1)).toMatchObject({ done: true, message: "Hello", persisted: true });
  });

  it("stops reading when the page leaves", async () => {
    const cancelled = vi.fn();
    const controller = new AbortController();
    const response = new Response(
      new ReadableStream({
        start: (target) => target.enqueue(new TextEncoder().encode(lines(opening))),
        cancel: cancelled,
      }),
      { headers: { "Content-Type": "application/x-ndjson" } },
    );
    const opened = (await openReply(response, controller.signal)) as TurnReplyStream;
    const reading = collect(opened.lines);
    controller.abort();
    await expect(reading).rejects.toThrow();
    expect(cancelled).toHaveBeenCalled();
  });
});

it("sends one message with protocol 2, and never a task field", async () => {
  const fetcher = respond(stream(lines(opening)));
  await sendTurn({ threadId: run.threadId, turnId: run.turnId, text: "Hi", fileIds: ["f"], level: "deep", focusContractId: "c" }, live);
  expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toEqual({
    protocol: 2, stream: true, threadId: run.threadId, turnId: run.turnId, level: "deep", focusContractId: "c",
    messages: [{ role: "user", content: "Hi", fileIds: ["f"] }],
  });
});

// Every refusal lib/chat-turns/http.ts and the chat route can answer a message with.
it.each([
  [400, "invalid", "Check the message and its attached files."],
  [400, "update", "Update the page to send this message."],
  [404, "gone", "Chat thread not found"],
  [404, "contract", "Contract not found"],
  [409, "conflict", "A reply is already running in this chat."],
  [409, "focus", "This chat is not about that contract."],
  [409, "too_many", "Three of your replies are unfinished."],
  [409, "closed", "This reply can't continue right now."],
  [503, undefined, "Chat is temporarily unavailable. Please try again shortly."],
])("keeps the words and the code of a %i %s refusal", async (status, code, error) => {
  respond(Response.json({ error, code }, { status }));
  const refusal = await sendTurn({ ...run, text: "Hi", fileIds: [], level: "auto" }, live).catch((reason: unknown) => reason);
  expect(refusal).toBeInstanceOf(TurnRequestError);
  expect((refusal as TurnRequestError).failure).toMatchObject({ status, message: error, ...(code ? { code } : {}) });
});

it("reads events, and says why it may not", async () => {
  const fetcher = respond(stream(":\n", lines({ seq: 5, type: "delta", step: 0, text: "a" }, { type: "resync" })));
  expect(await collect(turnEvents(run.id, 4, live))).toHaveLength(2);
  expect(fetcher.mock.calls[0]![0]).toBe(`/api/chat/runs/${run.id}/events?after=4`);
  respond(Response.json({ error: "Task not found." }, { status: 404 }));
  await expect(collect(turnEvents(run.id, 4, live))).rejects.toMatchObject({ failure: { status: 404 } });
});

it("tells a command's stream from its receipt", async () => {
  const commandId = run.turnId;
  const fetcher = respond(Response.json({ ok: true, seq: 9, status: "cancelled" }));
  expect(await sendTurnCommand(run.id, { type: "stop" }, commandId, live)).toEqual({ kind: "receipt", status: "cancelled" });
  expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toEqual({ commandId, command: { type: "stop" } });
  respond(stream(lines(opening)));
  expect(await sendTurnCommand(run.id, { type: "continue_inline" }, commandId, live)).toMatchObject({ kind: "turn" });
  respond(Response.json({ ok: true }));
  await expect(sendTurnCommand(run.id, { type: "stop" }, commandId, live)).rejects.toThrow("not confirmed");
});

it("tells a queue's stream from its receipt, and keeps a refusal's code", async () => {
  const fetcher = respond(Response.json({ ok: true }));
  expect(await sendQueueCommand(run.threadId, { type: "queue", text: "Next" }, run.turnId, live)).toEqual({ kind: "saved" });
  expect(fetcher.mock.calls[0]![0]).toBe(`/api/chat/threads/${run.threadId}/queue`);
  expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toEqual({ commandId: run.turnId, command: { type: "queue", text: "Next" } });
  respond(stream(lines(opening)));
  expect(await sendQueueCommand(run.threadId, { type: "queue_send_now", itemId: run.id }, run.turnId, live)).toMatchObject({ kind: "turn" });
  respond(Response.json({ error: "Five messages are already waiting.", code: "queue_full" }, { status: 409 }));
  await expect(sendQueueCommand(run.threadId, { type: "queue", text: "x" }, run.turnId, live)).rejects.toMatchObject({
    failure: { status: 409, code: "queue_full" },
  });
});
