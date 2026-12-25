// Client NDJSON transport shared by the assistant-ui adapter and its controlled-stream tests.
import type { ChatToolActivity, ChatToolName } from "@/lib/chat";
import type { AccountQuota } from "@/lib/inference-policy";
import type { ChatThreadMessage } from "@/lib/workspace-query-options";
import { parseWebSources } from "@repo/chat-engine/chat-history-shared";
import { chatRequestFailure } from "@/lib/chat-request-error";
import { parseAccountQuota } from "@/lib/usage-client";
import { isRecord, isUuid } from "@/lib/utils";
import { isRunStatus, type RunReceipt } from "@/lib/chat-runs/types";
import {
  parseChatQuoteChecks,
  type ChatQuoteChecks,
} from "@/lib/chat-quote-checks";
import {
  parsePendingToolApproval,
  parsePendingToolApprovals,
  type PendingToolApproval,
} from "@/lib/chat-approval";
import { parseChatPlan, type ChatPlan } from "@/lib/chat-plan";
import {
  parseChatDownloads,
  parseChatDocuments,
  type ChatDownloadFile,
  type ChatDocument,
} from "@/lib/chat-files-constants";

type ChatApiSuccess = {
  run?: RunReceipt;
  files?: ChatDownloadFile[];
  documents?: ChatDocument[];
  toolActivity?: ChatToolActivity[];
  /** Temporary chat keeps its tool exchanges here; saved threads reload them from the database. */
  agentMessages?: unknown[];
  webSources?: ReturnType<typeof parseWebSources>;
  message: string;
  provider?: string;
  model?: string;
  persisted?: boolean;
  storedMessages?: ChatThreadMessage[];
  /** The signed-in account's quota as of this request's admission. */
  quota?: AccountQuota;
  /** A reply about one contract: its quotations, each checked against the contract's text. */
  quoteChecks?: ChatQuoteChecks;
  /** Pending owner-approval requests when the turn paused before running write tools. */
  pendingApprovals?: PendingToolApproval[];
  /** The saved thread's first title was still being written; the server stores it shortly. */
  titlePending?: true;
  /** The reply ran out of time partway; Continue resumes it. */
  paused?: "out_of_time";
  /** The chat's plan as this turn left it, when the turn changed it; null once cleared. */
  plan?: ChatPlan | null;
};

type ChatApiStreamEvent =
  | { type: "task"; run: RunReceipt; quota?: AccountQuota }
  | { type: "tool"; activity: ChatToolActivity }
  | { type: "approval"; request: PendingToolApproval }
  | { type: "plan"; plan: ChatPlan | null }
  | {
      type: "delta";
      text: string;
    }
  | {
      type: "revision";
      text: string;
    }
  | ({
      type: "done";
    } & ChatApiSuccess)
  | {
      type: "error";
      error: string;
    };

export type ChatApiStreamSnapshot = ChatApiSuccess & {
  done: boolean;
};

function parseError(payload: unknown, status: number): string {
  return chatRequestFailure(payload, status, null).message;
}

/** Normalize a complete reply and validate any document or download metadata at the boundary. */
function parseSuccess(payload: unknown): ChatApiSuccess {
  if (!isRecord(payload) || typeof payload.message !== "string") {
    throw new Error("Chat response did not include a message.");
  }

  const message = payload.message;
  const pendingApprovals = parsePendingToolApprovals(payload.pendingApprovals);
  const paused = payload.paused === "out_of_time";
  if (!message.trim() && !pendingApprovals?.length && !paused) {
    throw new Error("Chat response was empty.");
  }

  return {
    message,
    ...(payload.documents !== undefined
      ? { documents: parseChatDocuments(payload.documents) }
      : {}),
    ...(payload.files !== undefined
      ? { files: parseChatDownloads(payload.files) }
      : {}),
    webSources: parseWebSources(payload.webSources),
    toolActivity: parseToolActivity(payload.toolActivity),
    agentMessages: Array.isArray(payload.agentMessages)
      ? payload.agentMessages
      : undefined,
    storedMessages: Array.isArray(payload.storedMessages)
      ? payload.storedMessages.filter(
          (message): message is ChatThreadMessage =>
            isRecord(message) &&
            typeof message.id === "string" &&
            typeof message.content === "string" &&
            typeof message.position === "number" &&
            (message.role === "user" || message.role === "assistant"),
        )
      : undefined,
    provider:
      typeof payload.provider === "string" ? payload.provider : undefined,
    model: typeof payload.model === "string" ? payload.model : undefined,
    persisted:
      typeof payload.persisted === "boolean" ? payload.persisted : undefined,
    quota: parseAccountQuota(payload.quota) ?? undefined,
    quoteChecks: parseChatQuoteChecks(payload.quoteChecks) ?? undefined,
    ...(pendingApprovals ? { pendingApprovals } : {}),
    ...(payload.titlePending === true ? { titlePending: true as const } : {}),
    ...(paused ? { paused: "out_of_time" as const } : {}),
    ...(payload.plan === null
      ? { plan: null }
      : payload.plan !== undefined && parseChatPlan(payload.plan)
        ? { plan: parseChatPlan(payload.plan)! }
        : {}),
  };
}

export const TOOL_ACTIVITY_LABELS: Record<
  ChatToolName,
  { running: string; complete: string; error: string }
> = {
  find_tools: {
    running: "Checking available tools",
    complete: "Checked available tools",
    error: "Could not check available tools",
  },
  ask_owner: {
    running: "Asking you",
    complete: "Asked you",
    error: "Question not answered",
  },
  set_effort: {
    running: "Changing the thinking level",
    complete: "Changed the thinking level",
    error: "Thinking level not changed",
  },
  python: {
    running: "Running Python",
    complete: "Ran Python",
    error: "Python not run",
  },
  workspace_files: {
    running: "Listing workspace files",
    complete: "Listed workspace files",
    error: "Workspace files unavailable",
  },
  view_image: {
    running: "Looking at a picture",
    complete: "Looked at a picture",
    error: "Picture unavailable",
  },
  share_files: {
    running: "Checking files to share",
    complete: "Shared files",
    error: "Files not shared",
  },
  download_to_workspace: {
    running: "Downloading a file",
    complete: "Downloaded a file",
    error: "File not downloaded",
  },
  show_visual: {
    running: "Making a visual",
    complete: "Made a visual",
    error: "Visual not shown",
  },
  read_visual: {
    running: "Reading a visual",
    complete: "Read a visual",
    error: "Visual unavailable",
  },
  update_plan: {
    running: "Updating the plan",
    complete: "Updated the plan",
    error: "Could not update the plan",
  },
  read_file: {
    running: "Reading file",
    complete: "Read file",
    error: "File unavailable",
  },
  create_file: {
    running: "Creating file",
    complete: "Created file",
    error: "File creation failed",
  },
  search_web: {
    running: "Searching",
    complete: "Searched",
    error: "Search unavailable",
  },
  generate_image: {
    running: "Generating image",
    complete: "Generated image",
    error: "Image unavailable",
  },
  read_url: {
    running: "Reading page",
    complete: "Read page",
    error: "Page unavailable",
  },
  http_get: { running: "Fetching", complete: "Fetched", error: "Fetch failed" },
  read_contract: {
    running: "Reading contract",
    complete: "Read contract",
    error: "Contract unavailable",
  },
  list_contracts: {
    running: "Listing contracts",
    complete: "Listed contracts",
    error: "Contract list unavailable",
  },
  get_analysis: {
    running: "Reading analysis",
    complete: "Read analysis",
    error: "Analysis unavailable",
  },
  list_decisions: {
    running: "Reading decisions",
    complete: "Read decisions",
    error: "Decisions unavailable",
  },
  get_notes: {
    running: "Reading notes",
    complete: "Read notes",
    error: "Notes unavailable",
  },
  compare_drafts: {
    running: "Comparing drafts",
    complete: "Compared drafts",
    error: "Comparison unavailable",
  },
  check_quotes: {
    running: "Checking quotations",
    complete: "Checked quotations",
    error: "Quotation check unavailable",
  },
  record_decision: {
    running: "Recording decision",
    complete: "Recorded decision",
    error: "Decision not saved",
  },
  save_notes: {
    running: "Saving notes",
    complete: "Saved notes",
    error: "Notes not saved",
  },
  set_party: {
    running: "Setting party",
    complete: "Set party",
    error: "Party not saved",
  },
  set_jurisdiction: {
    running: "Setting jurisdiction",
    complete: "Set jurisdiction",
    error: "Jurisdiction not saved",
  },
};

/** Keep only recognized tool activity so malformed saved metadata cannot break the transcript. */
export function parseToolActivity(value: unknown): ChatToolActivity[] {
  return Array.isArray(value)
    ? value.flatMap((item): ChatToolActivity[] =>
        isRecord(item) &&
        typeof item.id === "string" &&
        typeof item.query === "string" &&
        (item.status === "running" ||
          item.status === "complete" ||
          item.status === "error")
          ? [
              {
                id: item.id,
                query: item.query,
                status: item.status,
                ...(typeof item.tool === "string" &&
                item.tool in TOOL_ACTIVITY_LABELS
                  ? { tool: item.tool as ChatToolName }
                  : {}),
              },
            ]
          : [],
      )
    : [];
}

/** Validate an NDJSON event before the client applies it to a streamed reply. */
function parseStreamEvent(payload: unknown): ChatApiStreamEvent {
  if (!isRecord(payload) || typeof payload.type !== "string") {
    throw new Error("Chat stream included an invalid event.");
  }

  if (payload.type === "task") {
    const run = payload.run;
    if (!isRecord(run) || !isUuid(run.id) || !isUuid(run.threadId) ||
        !isUuid(run.turnId) || !isRunStatus(run.status))
      throw new Error("Invalid saved task acknowledgement.");
    return {
      type: "task",
      run: { id: run.id, turnId: run.turnId, threadId: run.threadId, status: run.status },
      quota: parseAccountQuota(payload.quota) ?? undefined,
    };
  }

  if (payload.type === "tool") {
    const activity = parseToolActivity([payload.activity])[0];
    if (!activity) throw new Error("Invalid tool activity");
    return { type: "tool", activity };
  }

  if (payload.type === "approval") {
    const request = parsePendingToolApproval(payload.request);
    if (!request) throw new Error("Invalid tool approval request");
    return { type: "approval", request };
  }

  if (payload.type === "plan") {
    if (payload.plan === null) return { type: "plan", plan: null };
    const plan = parseChatPlan(payload.plan);
    if (!plan) throw new Error("Invalid chat plan");
    return { type: "plan", plan };
  }

  if (payload.type === "delta") {
    return {
      type: "delta",
      text: typeof payload.text === "string" ? payload.text : "",
    };
  }

  if (payload.type === "revision") {
    return {
      type: "revision",
      text: typeof payload.text === "string" ? payload.text : "",
    };
  }

  if (payload.type === "done") {
    return {
      type: "done",
      ...parseSuccess(payload),
    };
  }

  if (payload.type === "error") {
    return {
      type: "error",
      error:
        typeof payload.error === "string" && payload.error.trim()
          ? payload.error
          : "Chat request failed.",
    };
  }

  throw new Error(`Unknown chat stream event: ${payload.type}`);
}

function parseJsonPayload(rawPayload: string): unknown {
  if (!rawPayload) {
    return null;
  }

  try {
    return JSON.parse(rawPayload);
  } catch {
    return null;
  }
}

/**
 * Object URLs for generated images, owned by one chat panel. A generated image arrives as a
 * `data:image/...;base64,...` Markdown destination of up to 8 MB inside the reply text; once
 * complete it becomes a short `blob:` URL, so later snapshots, the Markdown splitter, quote
 * checks and copy never re-scan its base64.
 */
export type ChatImageUrls = {
  /** Make an object URL for decoded image bytes, or null outside a browser or on bad base64. */
  create(mediaType: string, base64: string): string | null;
  /** Revoke every URL that none of `retainedTexts` still shows. */
  release(retainedTexts?: readonly string[]): void;
};

export function createChatImageUrls(): ChatImageUrls {
  const urls = new Set<string>();
  return {
    create(mediaType, base64) {
      if (
        typeof window === "undefined" ||
        typeof URL.createObjectURL !== "function" ||
        typeof Blob !== "function" ||
        typeof atob !== "function"
      )
        return null;
      try {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1)
          bytes[index] = binary.charCodeAt(index);
        const url = URL.createObjectURL(new Blob([bytes], { type: mediaType }));
        urls.add(url);
        return url;
      } catch {
        return null;
      }
    },
    release(retainedTexts = []) {
      for (const url of urls) {
        if (retainedTexts.some((text) => text.includes(url))) continue;
        URL.revokeObjectURL(url);
        urls.delete(url);
      }
    },
  };
}

const INLINE_IMAGE_PREFIX = "data:image/";
// The image types the Markdown renderer shows inline; anything else stays as text.
const INLINE_IMAGE_HEADER = /data:image\/(png|jpe?g|gif|webp|avif);base64,/iy;
const LONGEST_INLINE_IMAGE_HEADER = "data:image/jpeg;base64,".length;
// Short payloads cost nothing to keep inline.
const MIN_INLINE_IMAGE_BASE64 = 1024;

function isMarkdownSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isBase64Character(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 43 ||
    code === 47 ||
    code === 61
  );
}

/**
 * Replace each complete Markdown link or image destination `](data:image/...;base64,...)` in
 * append-only text with an object URL, scanning only text that arrived since the last call.
 */
export function createInlineImageConverter(
  imageUrls: ChatImageUrls,
): (message: string) => string {
  let converted = "";
  let committed = 0;
  let scanFrom = 0;
  let run = { start: -1, end: 0 };
  return (message) => {
    while (scanFrom < message.length) {
      const start = message.indexOf(INLINE_IMAGE_PREFIX, scanFrom);
      if (start < 0) {
        // Keep a partial prefix at the end for the next call.
        scanFrom = Math.max(
          scanFrom,
          message.length - INLINE_IMAGE_PREFIX.length + 1,
        );
        break;
      }
      let before = start - 1;
      while (before >= 0 && isMarkdownSpace(message.charCodeAt(before)))
        before -= 1;
      if (message[before] !== "(" || message[before - 1] !== "]") {
        scanFrom = start + 1;
        continue;
      }
      INLINE_IMAGE_HEADER.lastIndex = start;
      const header = INLINE_IMAGE_HEADER.exec(message);
      if (!header) {
        if (message.length - start < LONGEST_INLINE_IMAGE_HEADER) break;
        scanFrom = start + 1;
        continue;
      }
      const dataStart = start + header[0].length;
      // Resume a payload that was still arriving instead of re-reading its base64.
      let end = run.start === start ? run.end : dataStart;
      while (end < message.length && isBase64Character(message.charCodeAt(end)))
        end += 1;
      let after = end;
      while (after < message.length && isMarkdownSpace(message.charCodeAt(after)))
        after += 1;
      if (after >= message.length) {
        run = { start, end };
        break;
      }
      run = { start: -1, end: 0 };
      const url =
        message[after] === ")" && end - dataStart >= MIN_INLINE_IMAGE_BASE64
          ? imageUrls.create(
              `image/${header[1]!.toLowerCase().replace("jpg", "jpeg")}`,
              message.slice(dataStart, end),
            )
          : null;
      if (url) {
        converted += message.slice(committed, start) + url;
        committed = end;
      }
      scanFrom = end;
    }
    return committed ? converted + message.slice(committed) : message;
  };
}

/** Subsequent text paints at most once per 40 ms burst; first text/tools/done bypass the timer. */
export const CHAT_STREAM_UPDATE_MS = 40;

/**
 * Own the reader as well as the timer. An async generator's native return() queues behind a
 * pending next(), so explicitly abort first to wake a paused read when the consumer leaves.
 */
export function readChatApiResponse(
  response: Response,
  abortSignal?: AbortSignal,
  imageUrls?: ChatImageUrls,
): AsyncGenerator<ChatApiStreamSnapshot> {
  const cancellation = new AbortController();
  const iterator = consumeChatApiResponse(
    response,
    cancellation,
    abortSignal,
    imageUrls,
  );
  const next = iterator.next.bind(iterator);
  const finish = iterator.return.bind(iterator);
  const fail = iterator.throw.bind(iterator);
  let started = false;
  iterator.next = (...args) => {
    started = true;
    return next(...args);
  };
  const cancel = () => {
    cancellation.abort();
    if (!started) void response.body?.cancel().catch(() => {});
  };
  iterator.return = (value) => {
    cancel();
    return finish(value);
  };
  iterator.throw = (error) => {
    cancel();
    return fail(error);
  };
  return iterator;
}

/** Consume bounded JSON or NDJSON replies while preserving cancellation and final metadata. */
async function* consumeChatApiResponse(
  response: Response,
  cancellation: AbortController,
  abortSignal?: AbortSignal,
  imageUrls?: ChatImageUrls,
): AsyncGenerator<ChatApiStreamSnapshot> {
  const signal = cancellation.signal;
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  const streaming =
    response.ok &&
    reader &&
    response.headers.get("Content-Type")?.includes("application/x-ndjson");
  let buffer = "";
  let accumulatedMessage = "";
  let firstText = true;
  let dirty = false;
  let ended = !reader;
  let stopped = false;
  let reading = false;
  let readResult: ReadableStreamReadResult<Uint8Array> | undefined;
  let readError: { error: unknown } | undefined;
  let wake: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flushDue = false;
  const toolActivity = new Map<string, ChatToolActivity>();
  // Text snapshots share the same array until a tool actually changes.
  let toolActivitySnapshot: ChatToolActivity[] = [];
  const pendingApprovals = new Map<string, PendingToolApproval>();
  let pendingApprovalsSnapshot: PendingToolApproval[] | undefined;
  // The newest plan this turn streamed; undefined until update_plan runs.
  let planSnapshot: ChatPlan | null | undefined;
  // With a panel's image URLs, complete inline images become object URLs as they arrive.
  let convertImages = imageUrls
    ? createInlineImageConverter(imageUrls)
    : (message: string) => message;
  const finalMessage = (message: string) =>
    !imageUrls
      ? message
      : message === accumulatedMessage
        ? convertImages(message)
        : createInlineImageConverter(imageUrls)(message);
  const snapshot = (): ChatApiStreamSnapshot => ({
    message: convertImages(accumulatedMessage),
    toolActivity: toolActivitySnapshot,
    ...(pendingApprovalsSnapshot ? { pendingApprovals: pendingApprovalsSnapshot } : {}),
    ...(planSnapshot !== undefined ? { plan: planSnapshot } : {}),
    done: false,
  });
  const clearFlush = () => {
    clearTimeout(timer);
    timer = undefined;
    flushDue = false;
    dirty = false;
  };
  const stopReader = () => {
    if (stopped) return;
    stopped = true;
    // cancel() settles outstanding reads immediately. Do not wait on a possibly slow underlying
    // cancel hook before releasing the lock or surfacing terminal output/errors.
    void reader?.cancel().catch(() => {});
    reader?.releaseLock();
  };
  const onAbort = () => {
    cleanup();
    wake?.();
  };
  const forwardAbort = () => cancellation.abort(abortSignal?.reason);
  const cleanup = () => {
    clearFlush();
    signal.removeEventListener("abort", onAbort);
    abortSignal?.removeEventListener("abort", forwardAbort);
    stopReader();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  abortSignal?.addEventListener("abort", forwardAbort, { once: true });
  if (abortSignal?.aborted) forwardAbort();

  try {
    while (true) {
      signal.throwIfAborted();
      if (streaming) {
        const newline = buffer.indexOf("\n");
        if (newline !== -1 || (ended && buffer)) {
          const line = (
            newline === -1 ? buffer : buffer.slice(0, newline)
          ).trim();
          buffer = newline === -1 ? "" : buffer.slice(newline + 1);
          if (!line) continue;
          // Preserve CDN/proxy comments and keepalives, including split non-JSON lines.
          const parsed = parseJsonPayload(line);
          if (parsed === null) continue;
          const event = parseStreamEvent(parsed);
          if (event.type === "error") throw new Error(event.error);
          if (event.type === "task") {
            if (!firstText || accumulatedMessage || toolActivity.size || pendingApprovals.size || planSnapshot !== undefined)
              throw new Error("A streaming reply cannot become a task.");
            cleanup();
            yield { run: event.run, quota: event.quota, done: true, persisted: true, message: "" };
            return;
          }
          if (event.type === "done") {
            cleanup();
            yield {
              ...(planSnapshot !== undefined ? { plan: planSnapshot } : {}),
              ...event,
              message: finalMessage(event.message),
              done: true,
            };
            return;
          }
          if (event.type === "tool") {
            const previous = toolActivity.get(event.activity.id);
            if (
              previous?.tool === event.activity.tool &&
              previous?.query === event.activity.query &&
              previous?.status === event.activity.status
            )
              continue;
            toolActivity.set(event.activity.id, event.activity);
            toolActivitySnapshot = [...toolActivity.values()];
            clearFlush();
            yield snapshot();
          } else if (event.type === "approval") {
            pendingApprovals.set(event.request.approvalId, event.request);
            pendingApprovalsSnapshot = [...pendingApprovals.values()];
            clearFlush();
            yield snapshot();
          } else if (event.type === "plan") {
            planSnapshot = event.plan;
            clearFlush();
            yield snapshot();
          } else if (event.type === "revision") {
            accumulatedMessage = event.text;
            firstText = false;
            convertImages = imageUrls
              ? createInlineImageConverter(imageUrls)
              : (message: string) => message;
            clearFlush();
            yield snapshot();
          } else if (event.text) {
            accumulatedMessage += event.text;
            if (firstText && accumulatedMessage.trim()) {
              firstText = false;
              yield snapshot();
            } else if (!firstText) {
              dirty = true;
              timer ??= setTimeout(() => {
                timer = undefined;
                flushDue = true;
                wake?.();
              }, CHAT_STREAM_UPDATE_MS);
            }
          }
          continue;
        }
      }

      if (ended) {
        if (streaming) throw new Error("Chat stream ended before completion.");
        const parsedPayload = parseJsonPayload(buffer);
        if (!response.ok)
          throw new Error(parseError(parsedPayload, response.status));
        const success = parseSuccess(parsedPayload);
        cleanup();
        yield { ...success, message: finalMessage(success.message), done: true };
        return;
      }

      // A single outstanding read is retained across timer flushes. Its handlers and one wake
      // callback replace Promise.race loops, which can accumulate reactions on a paused source.
      if (!reading) {
        reading = true;
        void reader!.read().then(
          (result) => {
            readResult = result;
            wake?.();
          },
          (error: unknown) => {
            readError = { error };
            wake?.();
          },
        );
      }
      if (!readResult && !readError && !flushDue && !signal.aborted) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
      signal.throwIfAborted();
      if (readError) throw readError.error;
      // Process already-arrived bytes first: a terminal event never waits out the batch window.
      if (readResult) {
        const { done, value } = readResult;
        readResult = undefined;
        reading = false;
        if (value) buffer += decoder.decode(value, { stream: !done });
        if (done) buffer += decoder.decode();
        ended = done;
      } else if (flushDue) {
        clearFlush();
        yield snapshot();
      }
    }
  } catch (error) {
    const flushPartial = dirty && !signal.aborted;
    cleanup();
    // Keep useful buffered prose on real failures, but never paint into an abandoned view.
    if (flushPartial) yield snapshot();
    signal.throwIfAborted();
    throw error;
  } finally {
    cleanup();
  }
}
