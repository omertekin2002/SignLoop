import { NextResponse } from "next/server";
import { admissionRejectedResponse } from "@/lib/chat-admission";
import { privateHeaders } from "@/lib/chat-runs/http";
import type { LiveTurn, TurnStreamLine } from "@/lib/chat-turn-events";
import { rateLimitHeaders, type AccountQuota } from "@/lib/inference-policy";
import { HEARTBEAT_MS } from "./limits";
import { TurnError, type TurnErrorCode } from "./types";

const REFUSALS: Record<
  Exclude<TurnErrorCode, "busy" | "quota">,
  { status: number; error: string }
> = {
  gone: { status: 404, error: "Chat thread not found" },
  contract: { status: 404, error: "Contract not found" },
  conflict: { status: 409, error: "A reply is already running in this chat." },
  focus: {
    status: 409,
    error: "This chat is not about that contract. Start a new chat to ask about it.",
  },
  too_many: {
    status: 409,
    error: "Three of your replies are unfinished, counting any that wait for you. Answer or stop one first.",
  },
  invalid: { status: 400, error: "Check the message and its attached files." },
  version_gone: {
    status: 400,
    error: "A file version this message is about has been deleted. Choose another, or send the message without it.",
  },
  files_off: {
    status: 409,
    error: "This message is about a version of a file, and file versions are paused. Try again later, or send it without the file.",
  },
  stale: {
    status: 409,
    error: "This reply has changed. Reload the chat to see where it stands.",
  },
  answered: {
    status: 409,
    error: "Already answered, perhaps on another device.",
  },
  steers: {
    status: 409,
    error: "This reply can't take more messages. Send yours after it.",
  },
  queued: {
    status: 409,
    error: "Other messages are waiting in this chat. Yours goes after them.",
  },
  queue_full: {
    status: 409,
    error: "Five messages are already waiting. Remove one, or wait until one is sent.",
  },
  closed: { status: 409, error: "This reply can't continue right now. Try again later." },
};

export function turnFailure(error: unknown): NextResponse {
  if (!(error instanceof TurnError)) {
    // The error may carry SQL or message text, so only its kind is logged.
    console.error("Turn request failed", {
      name: error instanceof Error ? error.name : "unknown",
    });
    return NextResponse.json(
      { error: "Chat is temporarily unavailable. Please try again shortly." },
      { status: 503, headers: privateHeaders },
    );
  }
  if (error.rejection)
    return admissionRejectedResponse(
      error.rejection,
      {
        busy: "Chat is busy with other replies. Please try again shortly.",
        hourly: "Chat is at its hourly request limit. Please try again later.",
        daily: "Chat is at its daily request limit. Please try again later.",
      }[error.rejection.reason],
    );
  const { status, error: message } =
    REFUSALS[error.code as keyof typeof REFUSALS] ?? REFUSALS.stale;
  return NextResponse.json(
    { error: message, code: error.code },
    { status, headers: privateHeaders },
  );
}

const headers = (quota?: AccountQuota) => ({
  "Content-Type": "application/x-ndjson; charset=utf-8",
  "Cache-Control": "private, no-store, no-transform",
  "X-Accel-Buffering": "no",
  ...rateLimitHeaders(quota),
});
const line = (value: TurnStreamLine) => JSON.stringify(value) + "\n";

/** A turn that something else is already running: its state now, and where to follow from. */
export function liveTurnResponse(threadId: string, turn: LiveTurn): Response {
  return new Response(
    line({
      type: "turn",
      run: { id: turn.runId, threadId, turnId: turn.turnId },
      seq: turn.lastSeq,
      liveTurn: turn,
    }) + line({ type: "handoff", seq: turn.lastSeq, status: turn.status }),
    { headers: headers() },
  );
}

export function endedTurnResponse(
  run: { id: string; threadId: string; turnId: string },
  end: { status: Extract<TurnStreamLine, { type: "done" }>["status"]; messageId: string; seq: number },
): Response {
  return new Response(
    line({ type: "turn", run, seq: end.seq }) +
      line({ type: "done", status: end.status, messageId: end.messageId }),
    { headers: headers() },
  );
}

/**
 * Stream a host's lines. A reader who leaves ends only the stream: `work` goes on, and `settled`
 * resolves when it has finished, for the caller to keep the function alive until then.
 */
export function streamTurn(
  opening: TurnStreamLine,
  quota: AccountQuota | undefined,
  work: (
    send: (line: TurnStreamLine) => void,
    /** Whether the reader has gone. */
    gone: () => boolean,
  ) => Promise<void>,
): { response: Response; settled: Promise<void> } {
  const encoder = new TextEncoder();
  let open = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let settle = () => {};
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const close = () => {
    open = false;
    clearInterval(heartbeat);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };
      write(line(opening));
      // Keeps intermediaries from closing a stream that is quiet while the model thinks.
      heartbeat = setInterval(() => write(":\n"), HEARTBEAT_MS);
      heartbeat.unref();
      void work((value) => write(line(value)), () => !open)
        .catch((error: unknown) => {
          console.error("Turn host failed", {
            name: error instanceof Error ? error.name : "unknown",
          });
          write(
            line({
              type: "error",
              error: "The connection to this reply was lost. Reload the chat to see it.",
              retrying: false,
            }),
          );
        })
        .finally(() => {
          const wasOpen = open;
          close();
          if (wasOpen) controller.close();
          settle();
        });
    },
    cancel: close,
  });
  return { response: new Response(stream, { headers: headers(quota) }), settled };
}
