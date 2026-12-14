import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readChatApiResponse } from "../chat-api-response";
import { readTask, sendTaskCommand, taskEvents } from "./client";
import { suggestedBudget, validChoice } from "./choice";
import comparison from "@/evals/agent/cases/vendor-comparison-04.json";
import confirmAll from "@/evals/agent/cases/vendor-confirm-all-05.json";

const id = randomUUID(),
  threadId = randomUUID(),
  turnId = randomUUID();
const signal = new AbortController().signal;
const headers = { "Content-Type": "application/x-ndjson; charset=utf-8" };
const event = (seq: number, status = "working") => ({
  status,
  seq,
  version: seq,
  message: "Révision " + seq,
  createdAt: new Date().toISOString(),
});
function frames(...rows: unknown[]) {
  const bytes = new TextEncoder().encode(
    rows
      .map((row) => (typeof row === "string" ? row : JSON.stringify(row)))
      .join("\n") + "\n",
  );
  return new Response(
    new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += 5)
          c.enqueue(bytes.slice(i, i + 5));
        c.close();
      },
    }),
    { headers },
  );
}
async function collect<T>(stream: AsyncIterable<T>) {
  const values = [];
  for await (const value of stream) values.push(value);
  return values;
}

afterEach(() => vi.unstubAllGlobals());

describe("a saved task acknowledgement", () => {
  const run = { id, threadId, turnId, status: "starting" };
  it("is terminal even on a split stream, without inventing an assistant reply", async () => {
    const result = await collect(
      readChatApiResponse(
        frames(
          ":",
          { type: "task", run: { ...run, secret: "not public" } },
          { type: "delta", text: "later" },
        ),
      ),
    );
    expect(result).toEqual([{ done: true, persisted: true, message: "", run }]);
  });
  it("rejects unsafe IDs and unknown statuses", async () => {
    for (const patch of [
      { id: "../other" },
      { turnId: null },
      { threadId: undefined },
      { status: "ok" },
    ])
      await expect(
        collect(
          readChatApiResponse(
            frames({ type: "task", run: { ...run, ...patch } }),
          ),
        ),
      ).rejects.toThrow(/acknowledgement/);
  });
  it("cannot replace an already running reply", async () => {
    for (const first of [
      { type: "delta", text: "hello" },
      { type: "plan", plan: null },
      { type: "revision", text: "" },
    ])
      await expect(
        collect(readChatApiResponse(frames(first, { type: "task", run }))),
      ).rejects.toThrow(/cannot become a task/);
  });
});

describe("saved task subscription", () => {
  it("replays ordered UTF-8 frames once, tolerates keepalives and ends at the first terminal state", async () => {
    const two = event(2),
      three = event(3, "completed");
    const fetcher = vi
      .fn()
      .mockResolvedValue(frames(":", event(1), two, two, three, event(4)));
    vi.stubGlobal("fetch", fetcher);
    expect(await collect(taskEvents(id, 1, signal))).toEqual([two, three]);
    expect(fetcher).toHaveBeenCalledWith(
      "/api/chat/runs/" + id + "/events?after=1",
      { signal, cache: "no-store" },
    );
  });
  it("asks for a fresh snapshot on gaps, bad frames, expired cursors and oversized events", async () => {
    for (const res of [
      frames(event(3)),
      frames({ type: "resync" }),
      frames(event(2, "unrecognized")),
      frames({ ...event(2), message: "a".repeat(9000) }),
      new Response(null, { status: 409 }),
    ]) {
      vi.stubGlobal("fetch", async () => res);
      expect(await collect(taskEvents(id, 1, signal))).toEqual([]);
    }
  });
  it("cancels the underlying reader on unmount even when no more messages arrive", async () => {
    const cancel = vi.fn();
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(JSON.stringify(event(1)) + "\n"),
              );
            },
            cancel,
          }),
          { headers },
        ),
    );
    const reader = taskEvents(id, 0, controller.signal);
    expect((await reader.next()).value).toMatchObject({ seq: 1 });
    const next = reader.next();
    controller.abort();
    expect(await next).toMatchObject({ done: true });
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("never follows a reply for a different thread or an unvalidated request path", async () => {
    const fetcher = vi.fn(async () =>
      Response.json({ data: { id, threadId: randomUUID() } }),
    );
    vi.stubGlobal("fetch", fetcher);
    await expect(readTask(threadId, "../other", signal)).rejects.toMatchObject({
      status: 404,
    });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(readTask(threadId, id, signal)).rejects.toThrow(/snapshot/);
  });
  it("requires the matching command receipt and carries stale-version conflicts back to the editor", async () => {
    const command = {
      commandId: randomUUID(),
      expectedVersion: 1,
      action: { type: "pause" as const },
    };
    const post = () => sendTaskCommand(id, command, signal);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            acknowledged: true,
            commandId: randomUUID(),
            appliedVersion: 2,
          }),
        )
        .mockResolvedValueOnce(
          Response.json({ error: "Refresh", code: "stale" }, { status: 409 }),
        )
        .mockResolvedValueOnce(
          Response.json({
            acknowledged: true,
            commandId: command.commandId,
            appliedVersion: 2,
          }),
        ),
    );
    await expect(post()).rejects.toThrow(/acknowledgement/);
    await expect(post()).rejects.toMatchObject({
      status: 409,
      stale: true,
      message: "Refresh",
    });
    await expect(post()).resolves.toBe(2);
  });
});

const durableExamples = [
  comparison.turns[0]!.user,
  confirmAll.turns[0]!.user,
  "Research the vendors in the background.",
  "Work on this in the background.",
  "Keep working while I'm away.",
  "Prepare an outline in the background, please.",
  "Compare six vendor websites for compliance.",
  "Investigate 10 public sources for the story.",
  "Do deep research into mangroves.",
  "Give me two separate files.",
  "Write a table and export a one-page PDF.",
  "Create a TXT index and a DOCX report.",
  "Finish the report after I close the tab.",
  "Run a background task for one hour.",
];
const shortExamples = [
  "Write a haiku.",
  "What is background radiation?",
  "Explain the difference between PDF and DOCX.",
  "Summarize this contract.",
  "What is a background task in Linux?",
  "Make a PDF of the attached agreement.",
  "Quick reply. Check eight vendor websites.",
  "No background work. Create a PDF and a TXT.",
  "Please don't run this in the background.",
  "Draw me two files in a cabinet.",
  "Review these two products.",
  "List a dozen words.",
  "Read the table in this PDF.",
  "Write a two-line poem, please.",
];
describe("local choice before a turn", () => {
  it("recognizes only the four supported wire values", () => {
    expect(
      [30, 60, "short", "auto", 0, "30", undefined, null, {}].filter(
        validChoice,
      ),
    ).toEqual([30, 60, "short", "auto"]);
  });
  it.each(durableExamples)("suggests a task for %s", (text) => {
    expect(suggestedBudget(text)).toBe(text.includes("one hour") ? 60 : 30);
  });
  it.each(shortExamples)("leaves a quick reply for %s", (text) => {
    expect(suggestedBudget(text)).toBeNull();
  });
});
