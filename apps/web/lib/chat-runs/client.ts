import { isRecord, isUuid } from "@/lib/utils";
import { chatRequestFailure } from "@/lib/chat-request-error";
import {
  isFinished,
  isRunStatus,
  type RunReceipt,
  type RunEvent,
  type RunSnapshot,
  type RunCommand,
} from "./types";

export class TaskRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly stale = false,
    /** The server's refusal code, when it sent one. */
    readonly code?: string,
  ) {
    super(message);
  }
}

function taskPath(id: string) {
  if (!isUuid(id)) throw new TaskRequestError("Task not found.", 404);
  return "/api/chat/runs/" + id;
}

type Researcher = NonNullable<RunSnapshot["researchers"]>[number];
const oneOf =
  <T extends string>(...values: T[]) =>
  (value: unknown): value is T =>
    (values as unknown[]).includes(value);
const isResearcherLabel = oneOf<Researcher["label"]>(
  "Researcher 1",
  "Researcher 2",
);
const isResearcherStatus = oneOf<Researcher["status"]>(
  "working",
  "reported",
  "stopped",
  "superseded",
);
// A delegation lists at most 16 products and reads fewer pages than a task may, so the caps only
// keep a bad value from stretching the card.
const MAX_RESEARCH_COUNT = 999;
const MAX_UNREADABLE_HOSTS = 5;
const MAX_HOST_LENGTH = 80;
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/** The latest delegation's researchers, if any. Snapshots from before research specialists have
 * none. A malformed entry is dropped rather than shown, and only its five known fields are kept. */
function readResearchers(value: unknown): Researcher[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const researchers: Researcher[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const { label, status, products, pagesRead, unreadable } = entry;
    if (
      !isResearcherLabel(label) ||
      researchers.some((researcher) => researcher.label === label) ||
      !isResearcherStatus(status) ||
      !isCount(products) ||
      !isCount(pagesRead) ||
      !Array.isArray(unreadable)
    )
      continue;
    researchers.push({
      label,
      status,
      products: Math.min(products, MAX_RESEARCH_COUNT),
      pagesRead: Math.min(pagesRead, MAX_RESEARCH_COUNT),
      unreadable: unreadable
        .filter(
          (host): host is string => typeof host === "string" && !!host.trim(),
        )
        .slice(0, MAX_UNREADABLE_HOSTS)
        .map((host) => host.slice(0, MAX_HOST_LENGTH)),
    });
  }
  return researchers.length ? researchers : undefined;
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
    isRecord(body) && typeof body.code === "string" ? body.code : undefined,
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
  const { researchers, ...snapshot } = data;
  const listed = readResearchers(researchers);
  return listed ? { ...snapshot, researchers: listed } : snapshot;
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

export type EscalationChoice = {
  messageId: string;
  turnId: string;
  budgetMinutes: 30 | 60;
};
/** Continue a saved reply that paused for time as a background task. A refusal throws a
 * TaskRequestError whose `code` says why (closed, exhausted, ineligible, conflict, unavailable). */
export async function escalateReply(
  threadId: string,
  body: EscalationChoice,
  signal?: AbortSignal,
): Promise<RunReceipt> {
  if (!isUuid(threadId)) throw new TaskRequestError("Task not found.", 404);
  const response = await checked(
    await fetch("/api/chat/threads/" + threadId + "/escalate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }),
  );
  const receipt: unknown = await response.json();
  const run = isRecord(receipt) ? receipt.run : undefined;
  if (
    !isRecord(run) ||
    !isUuid(run.id) ||
    run.threadId !== threadId.toLowerCase() ||
    run.turnId !== body.turnId.toLowerCase() ||
    !isRunStatus(run.status)
  )
    throw new Error("Missing task receipt.");
  return {
    id: run.id,
    threadId: run.threadId,
    turnId: run.turnId,
    status: run.status,
  };
}
