import { vi } from "vitest";
import type { EffortChoice, LiveTurn, TurnToolActivity } from "@/lib/chat-turn-events";
import type { ChatThreadDetail, ChatThreadMessage } from "@/lib/workspace-query-options";

// A scripted server for the component tests of unified turns: the test decides what the chat holds
// and when each stream says what. Tests only.

export const ids = {
  thread: "11e3e947-f71f-4ecd-a901-adbf24edbb8a",
  other: "22e3e947-f71f-4ecd-a901-adbf24edbb8a",
  run: "33e3e947-f71f-4ecd-a901-adbf24edbb8a",
  next: "44e3e947-f71f-4ecd-a901-adbf24edbb8a",
  turn: "55e3e947-f71f-4ecd-a901-adbf24edbb8a",
  contract: "66e3e947-f71f-4ecd-a901-adbf24edbb8a",
};
const at = "2026-12-24T00:00:00.000Z";

export const message = (
  id: string,
  position: number,
  role: "user" | "assistant",
  content: string,
  extra: Partial<ChatThreadMessage> = {},
): ChatThreadMessage => ({ id, position, role, content, createdAt: at, ...extra });

export const call = (id: string, tool = "read_url", change: Partial<TurnToolActivity> = {}): TurnToolActivity => ({
  id, tool: tool as TurnToolActivity["tool"], query: `target ${id}`, status: "complete", ...change,
});

export const liveTurn = (change: Partial<LiveTurn> = {}): LiveTurn => ({
  runId: ids.run, turnId: ids.turn, userMessageId: "q", status: "working", lastSeq: 1, segment: 1, startedAt: at,
  activeMs: 0, level: "instant", model: "claude-opus-5-6", answerText: "", commentary: [], toolActivity: [],
  effortTrail: [], plan: null, files: [], steers: [], questions: [], approvals: [], effects: [], ...change,
});

/** The reply a turn leaves on its chat. */
export const settled = (
  content: string,
  change: Partial<NonNullable<ChatThreadMessage["turn"]>> = {},
  extra: Partial<ChatThreadMessage> = {},
) =>
  message("a", 2, "assistant", content, {
    model: "claude-opus-5-6",
    turn: {
      runId: ids.run, status: "completed", workedMs: 41_000, commentary: [],
      effortTrail: [{ step: 0, model: "claude-opus-5-6", level: "instant", by: "thread" }], ...change,
    },
    ...extra,
  });

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** One NDJSON response the test writes to while the page reads it. */
export function openStream(signal?: AbortSignal | null) {
  const encoder = new TextEncoder();
  let target!: ReadableStreamDefaultController<Uint8Array>;
  let left = false;
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => void (target = controller),
    cancel: () => void (left = true),
  });
  signal?.addEventListener("abort", () => (left = true));
  return {
    response: new Response(body, { headers: { "Content-Type": "application/x-ndjson" } }),
    send(...values: object[]) {
      if (!left) for (const value of values) target.enqueue(encoder.encode(JSON.stringify(value) + "\n"));
    },
    close: () => void (left || target.close()),
    /** The connection drops. */
    drop: () => void (left || target.error(new TypeError("network"))),
    left: () => left,
  };
}
export type TestStream = ReturnType<typeof openStream>;

type Handler = (body: Record<string, unknown>, signal?: AbortSignal | null) => Response | Promise<Response>;

export function createTurnServer() {
  const threads: Record<string, ChatThreadDetail> = {};
  const server = {
    threads,
    /** Every POST body to /api/chat, and every command. */
    sent: [] as Record<string, unknown>[],
    commands: [] as { runId: string; commandId: string; type: string; body: Record<string, unknown> }[],
    queued: [] as { commandId: string; body: Record<string, unknown> }[],
    /** Event streams opened, oldest first. */
    follows: [] as { runId: string; after: number; stream: TestStream }[],
    reads: 0,
    created: 0,
    offline: false,
    /** Replies the page said its owner looks at. */
    seen: [] as ({ threadId: string } & Record<string, unknown>)[],
    /** What the server then still holds as news of that chat. */
    news: {} as object,
    onChat: (() => json({ error: "Unexpected" }, 500)) as Handler,
    onCommand: (() => json({ error: "Unexpected" }, 500)) as Handler,
    onQueue: (() => json({ ok: true })) as Handler,
    /** Every version of the chat's files, and what each address of a preview answers. */
    versions: [] as Record<string, unknown>[],
    previews: {} as Record<string, unknown>,
    chat(change: Partial<ChatThreadDetail> = {}, id = ids.thread) {
      threads[id] = { id, title: "Lease", hasMore: false, focus: null, plan: null, messages: [], ...change };
      return threads[id];
    },
    /** The question is saved and its turn runs, as acceptance leaves it. */
    accept(body: Record<string, unknown>, change: Partial<LiveTurn> = {}) {
      const text = (body.messages as { content: string }[])[0]!.content;
      const id = String(body.threadId);
      const turnId = String(body.turnId);
      const chat = threads[id] ?? server.chat({}, id);
      const question = message(`q-${turnId}`, chat.messages.length + 1, "user", text, { turnId });
      const turn = liveTurn({ turnId, userMessageId: question.id, model: "", ...change });
      const choice = (body.level ?? chat.effort?.choice ?? "auto") as EffortChoice;
      const effort = { choice, level: choice === "auto" ? (chat.effort?.level ?? "instant") : choice };
      server.chat({ ...chat, messages: [...chat.messages, question], liveTurn: turn, activeRun: { id: turn.runId, turnId }, effort }, id);
      return {
        type: "turn", run: { id: turn.runId, threadId: id, turnId }, seq: 1, userMessage: question,
      };
    },
    /** The turn ends and its reply joins the chat. */
    settle(reply: ChatThreadMessage, id = ids.thread) {
      const { liveTurn: _turn, activeRun: _run, ...chat } = threads[id]!;
      server.chat({ ...chat, messages: [...chat.messages, { ...reply, position: chat.messages.length + 1 }] }, id);
    },
    fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      init?.signal?.throwIfAborted();
      if (server.offline) throw new TypeError("Failed to fetch");
      if (url.pathname === "/api/chat/threads" && method === "POST") {
        server.created += 1;
        server.chat();
        return json({ data: { id: ids.thread } }, 201);
      }
      const thread = /^\/api\/chat\/threads\/([\w-]+)$/.exec(url.pathname)?.[1];
      if (thread && method === "GET") {
        server.reads += 1;
        return threads[thread] ? json({ data: threads[thread] }) : json({ error: "Thread not found" }, 404);
      }
      if (url.pathname === "/api/chat/files")
        return json({ file: { id: "77e3e947-f71f-4ecd-a901-adbf24edbb8a", name: "terms.txt", mediaType: "text/plain", size: 5 } });
      if (url.pathname === "/api/chat") {
        server.sent.push(body);
        return server.onChat(body, init?.signal);
      }
      if (/^\/api\/chat\/threads\/[\w-]+\/queue$/.test(url.pathname)) {
        const command = { commandId: String(body.commandId), body: body.command as Record<string, unknown> };
        server.queued.push(command);
        return server.onQueue(command.body, init?.signal);
      }
      if (/^\/api\/chat\/threads\/[\w-]+\/files$/.test(url.pathname)) return json({ data: server.versions });
      const preview = /\/files\/([\w-]+)\/preview$/.exec(url.pathname)?.[1];
      if (preview)
        return server.previews[preview]
          ? json({ data: server.previews[preview] })
          : json({ error: "This file is no longer available." }, 404);
      const seen = /^\/api\/chat\/threads\/([\w-]+)\/seen$/.exec(url.pathname)?.[1];
      if (seen) {
        server.seen.push({ threadId: seen, ...body });
        return json({ data: server.news });
      }
      const run = /^\/api\/chat\/runs\/([\w-]+)\/(events|commands)$/.exec(url.pathname);
      if (run?.[2] === "commands") {
        const command = { runId: run[1]!, commandId: String(body.commandId), type: (body.command as { type: string }).type, body: body.command as Record<string, unknown> };
        server.commands.push(command);
        return server.onCommand({ ...command }, init?.signal);
      }
      if (run) {
        const stream = openStream(init?.signal);
        server.follows.push({ runId: run[1]!, after: Number(url.searchParams.get("after")), stream });
        return stream.response;
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    }),
  };
  return server;
}
export type TurnServer = ReturnType<typeof createTurnServer>;
