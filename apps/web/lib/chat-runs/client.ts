import { isRecord, isUuid } from "@/lib/utils";
import { chatRequestFailure } from "@/lib/chat-request-error";
import {
  isFinished,
  isRunStatus,
  type RunEvent,
  type RunSnapshot,
  type RunCommand,
} from "./types";

export class TaskRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly stale = false,
  ) {
    super(message);
  }
}

function taskPath(id: string) {
  if (!isUuid(id)) throw new TaskRequestError("Task not found.", 404);
  return "/api/chat/runs/" + id;
}

async function checked(response: Response) {
  if (response.ok) return response;
  const body: unknown = await response.json().catch(() => null);
  throw new TaskRequestError(
    chatRequestFailure(
      body,
      response.status,
      response.headers.get("Retry-After"),
    ).message,
    response.status,
    isRecord(body) && body.code === "stale",
  );
}

export async function readTask(
  threadId: string,
  id: string,
  signal: AbortSignal,
): Promise<RunSnapshot> {
  const response = await checked(
    await fetch(taskPath(id), { signal, cache: "no-store" }),
  );
  const { data } = (await response.json()) as { data: RunSnapshot };
  if (
    !data ||
    data.id !== id ||
    data.threadId !== threadId ||
    !isUuid(data.turnId) ||
    !isRunStatus(data.status) ||
    !Number.isSafeInteger(data.lastSeq) ||
    !Number.isSafeInteger(data.version) ||
    !Number.isFinite(data.remainingMs) ||
    typeof data.input?.text !== "string" ||
    !Array.isArray(data.input.files) ||
    !Array.isArray(data.amendments) ||
    !Array.isArray(data.assumptions) ||
    !Array.isArray(data.requirements) ||
    !Array.isArray(data.files) ||
    !Array.isArray(data.sources)
  ) {
    throw new Error("Invalid task snapshot.");
  }
  return data;
}

/** The server owns the sequence. Discard duplicated frames after a reconnect.
 * End the subscription on a gap or an expired cursor and obtain a new snapshot. */
export async function* taskEvents(
  id: string,
  after: number,
  signal: AbortSignal,
): AsyncGenerator<RunEvent> {
  const response = await fetch(taskPath(id) + "/events?after=" + after, {
    signal,
    cache: "no-store",
  });
  if (response.status === 409) return;
  await checked(response);
  if (
    !response.body ||
    !response.headers.get("Content-Type")?.includes("application/x-ndjson")
  )
    throw new Error("Missing task events.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) return;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      if (buffer.length > 8192) return;
      for (const line of lines) {
        if (signal.aborted) return;
        if (line.length > 8192) return;
        if (!line || line[0] === ":") continue;
        const event = JSON.parse(line) as RunEvent;
        if (
          !event ||
          !Number.isSafeInteger(event.seq) ||
          !Number.isSafeInteger(event.version) ||
          !isRunStatus(event.status) ||
          typeof event.message !== "string" ||
          typeof event.createdAt !== "string"
        )
          return;
        if (event.seq <= after) continue;
        if (event.seq !== ++after) return;
        yield event;
        if (isFinished(event.status)) return;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export type ClientCommand = {
  commandId: string;
  expectedVersion: number;
  action: RunCommand;
};
export async function sendTaskCommand(
  id: string,
  command: ClientCommand,
  signal: AbortSignal,
) {
  const response = await checked(
    await fetch(taskPath(id) + "/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
      signal,
    }),
  );
  const receipt: unknown = await response.json();
  if (
    !isRecord(receipt) ||
    receipt.acknowledged !== true ||
    receipt.commandId !== command.commandId ||
    typeof receipt.appliedVersion !== "number" ||
    !Number.isSafeInteger(receipt.appliedVersion)
  )
    throw new Error("Missing command acknowledgement.");
  return receipt.appliedVersion;
}
