import { chatRequestFailure } from "@/lib/chat-request-error";
import {
  isFinished,
  isRunStatus,
  type RunStatus,
} from "@/lib/chat-runs/types";
import type {
  EffortChoice,
  LiveTurn,
  TurnFollowLine,
  TurnStreamLine,
} from "@/lib/chat-turn-events";
import { isRecord, isUuid } from "@/lib/utils";

// The browser's side of a unified turn: send a message, follow a turn another request works on, and
// give commands. Loads nothing from `ai` (lib/chat-history-client.test.ts).

export type TurnFailure = ReturnType<typeof chatRequestFailure> & {
  /** The server's refusal code, when it sent one. */
  code?: string;
};

/** The server refused a request, so nothing of it was accepted. */
export class TurnRequestError extends Error {
  constructor(readonly failure: TurnFailure) {
    super(failure.message);
    this.name = "TurnRequestError";
  }
}

async function refuse(response: Response): Promise<never> {
  const payload: unknown = await response.json().catch(() => null);
  throw new TurnRequestError({
    ...chatRequestFailure(
      payload,
      response.status,
      response.headers.get("Retry-After"),
    ),
    ...(isRecord(payload) && typeof payload.code === "string"
      ? { code: payload.code }
      : {}),
  });
}

/** JSON lines of a stream as they arrive. Comments keep the connection open and say nothing. */
async function* jsonLines(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<{ value: unknown; line: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      // The last line may be incomplete, unless nothing more comes.
      buffer = done ? "" : lines.pop()!;
      for (const line of lines)
        if (line.trim() && !line.startsWith(":"))
          yield { value: JSON.parse(line) as unknown, line };
      if (done) return;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

type Opening = Extract<TurnStreamLine, { type: "turn" }>;
const isTyped = (value: unknown): value is { type: string } =>
  isRecord(value) && typeof value.type === "string";
const isOpening = (value: unknown): value is Opening =>
  isTyped(value) &&
  value.type === "turn" &&
  "run" in value &&
  isRecord(value.run) &&
  isUuid(value.run.id) &&
  isUuid(value.run.threadId) &&
  isUuid(value.run.turnId) &&
  "seq" in value &&
  Number.isSafeInteger(value.seq);

export type TurnReplyStream = {
  kind: "turn";
  opening: Opening;
  lines: AsyncGenerator<TurnStreamLine>;
};
export type OpenedReply =
  | TurnReplyStream
  /** Answered without a turn, in the request itself: a reply for readChatApiResponse. */
  | { kind: "reply"; response: Response };

/**
 * Tell a turn's stream from a request-bound reply by its first line. The server decides which one
 * answers a message, so the browser cannot know before.
 */
export async function openReply(
  response: Response,
  signal: AbortSignal,
): Promise<OpenedReply> {
  if (!response.ok) return refuse(response);
  if (
    !response.body ||
    !response.headers.get("Content-Type")?.includes("application/x-ndjson")
  )
    return { kind: "reply", response };
  const lines = jsonLines(response.body, signal);
  const first = await lines.next();
  if (!first.done && isOpening(first.value.value))
    return {
      kind: "turn",
      opening: first.value.value,
      lines: (async function* () {
        for await (const { value } of lines)
          if (isTyped(value)) yield value as TurnStreamLine;
      })(),
    };
  const encoder = new TextEncoder();
  const rest = new ReadableStream<Uint8Array>({
    start(controller) {
      if (first.done) controller.close();
      else controller.enqueue(encoder.encode(first.value.line + "\n"));
    },
    async pull(controller) {
      try {
        const next = await lines.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value.line + "\n"));
      } catch (error) {
        controller.error(error);
      }
    },
    cancel: () => void lines.return(undefined),
  });
  return {
    kind: "reply",
    response: new Response(rest, {
      status: response.status,
      headers: response.headers,
    }),
  };
}

export type TurnMessage = {
  threadId: string;
  turnId: string;
  text: string;
  fileIds: readonly string[];
  focusContractId?: string | null;
  level: EffortChoice;
  artifactRefs?: readonly ArtifactRef[];
};
/** One exact version of a file from this chat. */
export type ArtifactRef = { id: string; version: number };

/** Send a new saved message. Rejects with a TurnRequestError when the server refused it. */
export async function sendTurn(
  message: TurnMessage,
  signal: AbortSignal,
): Promise<OpenedReply> {
  const { threadId, turnId, text, fileIds, focusContractId, level, artifactRefs } = message;
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      protocol: 2,
      stream: true,
      threadId,
      turnId,
      level,
      ...(focusContractId ? { focusContractId } : {}),
      ...(artifactRefs?.length ? { artifactRefs } : {}),
      messages: [
        {
          role: "user",
          content: text,
          ...(fileIds.length ? { fileIds } : {}),
        },
      ],
    }),
    signal,
  });
  return openReply(response, signal);
}

function runPath(id: string) {
  if (!isUuid(id)) throw new Error("Not a turn id");
  return `/api/chat/runs/${id}`;
}

/**
 * Follow a turn from `after` until the stream ends: with the turn, with `resync`, or because one
 * request may only last so long. The caller applies each event and connects again if needed.
 */
export async function* turnEvents(
  id: string,
  after: number,
  signal: AbortSignal,
): AsyncGenerator<TurnFollowLine> {
  const response = await fetch(`${runPath(id)}/events?after=${after}`, {
    signal,
    cache: "no-store",
  });
  if (!response.ok) await refuse(response);
  if (
    !response.body ||
    !response.headers.get("Content-Type")?.includes("application/x-ndjson")
  )
    throw new Error("The reply's progress is missing");
  for await (const { value } of jsonLines(response.body, signal))
    if (isTyped(value)) yield value as TurnFollowLine;
}

/** See turnCommandSchema (lib/chat-turns/commands.ts). */
export type TurnCommandBody =
  | { type: "stop" | "continue_inline" | "keep_working" }
  | { type: "accept_effort" | "decline_effort"; offerId: string }
  | { type: "steer"; text: string; artifactRefs?: readonly ArtifactRef[] }
  | { type: "interrupt_cell"; callId: string }
  | { type: "approval"; operationId: string; approved: boolean }
  | { type: "answer"; questionId: string; text: string }
  | { type: "start_plan"; operationId: string }
  | { type: "change_plan"; operationId: string; text: string };
export type TurnCommandResult =
  | TurnReplyStream
  /** Done, or something already works on it. */
  | {
      kind: "receipt";
      status: RunStatus;
      /** The id of an added message, as the turn names it. */
      added?: string;
    };

/** See queueCommandSchema (lib/chat-turns/queue.ts). */
export type QueueCommandBody =
  | { type: "queue"; text: string; files?: readonly string[]; level?: EffortChoice; artifactRefs?: readonly ArtifactRef[] }
  | { type: "queue_update"; itemId: string; text: string }
  | { type: "queue_delete" | "queue_send_now"; itemId: string };

/** Change a chat's queue. When nothing is being worked on, the next message's reply streams back. */
export async function sendQueueCommand(
  threadId: string,
  command: QueueCommandBody,
  commandId: string,
  signal: AbortSignal,
): Promise<TurnReplyStream | { kind: "saved" }> {
  if (!isUuid(threadId)) throw new Error("Not a chat id");
  const response = await fetch(`/api/chat/threads/${threadId}/queue`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ commandId, command }),
    signal,
  });
  if (!response.headers.get("Content-Type")?.includes("application/x-ndjson")) {
    if (!response.ok) await refuse(response);
    return { kind: "saved" };
  }
  const opened = await openReply(response, signal);
  if (opened.kind === "turn") return opened;
  throw new Error("The reply's progress is missing");
}

/** A repeated `commandId` has no second effect, so an unanswered command is sent again with it. */
export async function sendTurnCommand(
  id: string,
  command: TurnCommandBody,
  commandId: string,
  signal: AbortSignal,
): Promise<TurnCommandResult> {
  const response = await fetch(`${runPath(id)}/commands`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ commandId, command }),
    signal,
  });
  if (response.headers.get("Content-Type")?.includes("application/x-ndjson")) {
    const opened = await openReply(response, signal);
    if (opened.kind === "turn") return opened;
    throw new Error("The reply's progress is missing");
  }
  if (!response.ok) await refuse(response);
  const receipt: unknown = await response.json();
  if (!isRecord(receipt) || receipt.ok !== true || !isRunStatus(receipt.status))
    throw new Error("The command was not confirmed");
  return {
    kind: "receipt",
    status: receipt.status,
    ...(typeof receipt.added === "string" ? { added: receipt.added } : {}),
  };
}

/** The state a turn's stream starts from. */
export function openedTurn(opening: Opening, userMessageId: string): LiveTurn {
  return (
    opening.liveTurn ?? {
      runId: opening.run.id,
      turnId: opening.run.turnId,
      userMessageId,
      status: "working",
      lastSeq: opening.seq,
      segment: 1,
      startedAt: new Date().toISOString(),
      activeMs: 0,
      level: "instant",
      model: "",
      answerText: "",
      commentary: [],
      toolActivity: [],
      effortTrail: [],
      plan: null,
      files: [],
      steers: [],
      questions: [],
      approvals: [],
      effects: [],
    }
  );
}

export const isLive = (turn: LiveTurn) => !isFinished(turn.status);
