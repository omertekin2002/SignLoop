import { randomUUID } from "node:crypto";
import { MockLanguageModelV4 } from "ai/test";
import { vi } from "vitest";
import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import type { TurnStreamLine } from "../chat-turn-events";
import { db, taskOwner } from "../chat-runs/test-database";
import type { TurnOwner } from "./types";

// Drives real requests through the chat routes, the engine and PostgreSQL with a scripted model.
// Tests only. The suite mocks @/lib/chat-engine-config's chatProviderCandidates with `providers`.

type StreamCall = Parameters<MockLanguageModelV4["doStream"]>[0];
type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
export type Reply = {
  text?: string;
  calls?: { name: string; input: unknown }[];
  /** Awaited after the text has streamed, before the step ends. */
  hold?: Promise<unknown>;
  /** Fails the stream after its text. */
  error?: Error;
  usage?: { input: number; output: number };
};
export type Script = (call: StreamCall, index: number) => Reply | Promise<Reply>;

function streamOf(reply: Reply, signal?: AbortSignal): StreamResult {
  let closed = false;
  const stream = new ReadableStream({
    async start(controller) {
      signal?.addEventListener("abort", () => {
        if (closed) return;
        closed = true;
        controller.error(signal.reason);
      });
      const put = (part: unknown) => {
        if (!closed) controller.enqueue(part);
      };
      if (reply.text) {
        put({ type: "text-start", id: "t" });
        for (const word of reply.text.match(/\S+\s*/g) ?? [])
          put({ type: "text-delta", id: "t", delta: word });
        put({ type: "text-end", id: "t" });
      }
      await reply.hold;
      if (closed) return;
      if (reply.error) put({ type: "error", error: reply.error });
      for (const { name, input } of reply.calls ?? [])
        put({
          type: "tool-call",
          toolCallId: "call_" + randomUUID(),
          toolName: name,
          input: JSON.stringify(input),
        });
      put({
        type: "finish",
        finishReason: {
          // As @ai-sdk/anthropic finishes a stream that reported an error.
          unified: reply.error ? "other" : reply.calls?.length ? "tool-calls" : "stop",
          raw: undefined,
        },
        usage: {
          inputTokens: { total: reply.usage?.input ?? 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: reply.usage?.output ?? 5, text: 5, reasoning: 0 },
        },
      });
      if (closed) return;
      closed = true;
      controller.close();
    },
  });
  return { stream } as StreamResult;
}

export function scriptedModel(script: Script) {
  let index = 0;
  return new MockLanguageModelV4({
    doStream: async (call) => streamOf(await script(call, index++), call.abortSignal),
  });
}
export const candidate = (model: MockLanguageModelV4): ChatProviderCandidate =>
  ({
    kind: "language-model",
    provider: "test",
    model: "scripted",
    supportsImageInput: true,
    languageModel: model,
    effortOptions: {
      instant: { test: { effort: "low" } },
      thinking: { test: { effort: "medium" } },
      deep: { test: { effort: "high" } },
    },
  }) as unknown as ChatProviderCandidate;

/** Every message the model was sent, as text. */
export const promptText = (call: StreamCall) => JSON.stringify(call.prompt);

export async function turnOwner(): Promise<TurnOwner> {
  const owner = await taskOwner();
  vi.stubEnv("CHAT_TASK_TURNS", "1");
  return owner;
}

export function chatRequest(
  owner: TurnOwner,
  text: string,
  extra: Record<string, unknown> = {},
): Request {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      protocol: 2,
      stream: true,
      threadId: owner.threadId,
      turnId: randomUUID(),
      messages: [{ role: "user", content: text }],
      ...extra,
    }),
  });
}

export function commandRequest(command: object, commandId = randomUUID()): Request {
  return new Request("http://localhost/api/chat/runs/x/commands", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ commandId, command }),
  });
}

/** Reads a turn's lines as they arrive. */
export function readLines(response: Response) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const lines: TurnStreamLine[] = [];
  let rest = "";
  const more = async () => {
    const { done, value } = await reader.read();
    if (done) return false;
    const parts = (rest + value).split("\n");
    rest = parts.pop()!;
    for (const part of parts)
      if (part && part !== ":") lines.push(JSON.parse(part) as TurnStreamLine);
    return true;
  };
  return {
    lines,
    /** Resolves with the first line that matches, reading further as needed. */
    async until(match: (line: TurnStreamLine) => boolean) {
      for (let from = 0; ; from = lines.length) {
        const found = lines.slice(from ? from - 1 : 0).find(match) ?? lines.find(match);
        if (found) return found;
        if (!(await more())) throw new Error("The stream ended: " + JSON.stringify(lines));
      }
    },
    async all() {
      while (await more());
      return lines;
    },
    cancel: () => reader.cancel(),
  };
}

export const runOf = (lines: readonly TurnStreamLine[]) => {
  const first = lines[0];
  if (first?.type !== "turn") throw new Error("No turn line: " + JSON.stringify(first));
  return first.run;
};
export const shownText = (lines: readonly TurnStreamLine[]) =>
  lines.map((line) => (line.type === "delta" ? line.text : "")).join("");

export const turnRowOf = async (id: string) =>
  (await db().query("SELECT to_jsonb(r) AS row FROM chat_runs r WHERE id=$1", [id])).rows[0]
    ?.row as Record<string, never> & { [key: string]: unknown };

export async function eventsOf(id: string) {
  const { rows } = await db().query<{ seq: number; kind: string; body: Record<string, unknown> }>(
    "SELECT seq, kind, body FROM chat_turn_events WHERE run_id=$1 ORDER BY seq",
    [id],
  );
  return rows;
}

/** What the account has been charged this hour, and the slots it holds. */
export async function accountState(principal: string) {
  const { rows } = await db().query<{ charged: number; slots: number }>(
    `SELECT coalesce((SELECT sum(requests) FROM chat_request_budgets WHERE bucket=$1),0)::int AS charged,
      (SELECT count(*) FROM chat_admissions WHERE principal=$1)::int AS slots`,
    [principal],
  );
  return rows[0]!;
}
