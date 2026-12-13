import {
  assistantMessageForClient,
  toPublicChatMessage,
} from "@/lib/chat-public-message";
import { appendWebSourcesToMessage } from "@repo/chat-engine/web-citations";
import { NextResponse, after } from "next/server";
import { flushTelemetry, isTelemetryEnabled } from "@/lib/telemetry";
import { auth } from "@/lib/auth";
import {
  generateChatReply,
  generateChatReplyStream,
  hasImageInputProvider,
  type ChatMessage,
  type ChatReply,
} from "@/lib/chat";
import { IMAGE_INPUT_UNAVAILABLE } from "@repo/chat-engine/routing";
import { GeminiWebSearchError } from "@repo/chat-engine/gemini-search";
import { WebSearchError } from "@repo/chat-engine/web-search";
import {
  boundCanonicalChatHistory,
  MAX_AGENT_STATE_CHARACTERS,
  MAX_CHAT_MESSAGES,
  MAX_CHAT_REQUEST_BODY_BYTES,
  MAX_CHAT_DOCUMENT_REQUEST_BODY_BYTES,
  parseBoundedJsonRequest,
  parseClientChatMessages,
  parseLatestClientUserMessage,
} from "@/lib/chat-policy";
import {
  DEFAULT_PERSONALITY_MODE,
  isAllowedPersonalityMode,
} from "@/lib/personality-settings";
import {
  getModelAvailabilitySnapshot,
  resolveAvailablePrimaryModel,
} from "@/lib/model-settings";
import {
  type ChatFocusContractRecord,
  type ChatMessageRecord,
  type ChatTurnInterruption,
  claimGenerationOperation,
  appendChatMessagesToThread,
  getChatTurnByTurnId,
  getRecentChatMessagesForThreadForUser,
  getUserSettingsByUserId,
  getChatDocumentsForUser,
  getChatFocusContractForUser,
  getChatThreadFocusForUser,
  getContractTextForUser,
  updateChatThreadTitleForUser,
} from "@/lib/server-db";
import {
  checkQuotations,
  extractQuotations,
  type ChatQuoteChecks,
} from "@/lib/chat-quote-checks";
import {
  MAX_CHAT_DOCUMENT_CONTEXT,
  MAX_CHAT_IMAGE_CONTEXT,
  isChatImage,
  savedChatFile,
  type ChatDocument,
  type ChatImage,
  type ChatUpload,
  type ChatFileInfo,
} from "@/lib/chat-files-shared";
import { isRecord, isUuid } from "@/lib/utils";
import { admissionRejectedResponse, admitChat } from "@/lib/chat-admission";
import {
  rateLimitHeaders,
  type AccountQuota,
  type AdmissionReason,
} from "@/lib/inference-policy";
import { generateChatTitle } from "@/lib/chat-title";
import { GenerationTimings } from "@/lib/generation-timings";

const CHAT_SYSTEM_PROMPT = `
You are SignLoop's legal contract assistant.
Help users understand contract language in clear, practical terms.

Guidelines:
- Keep responses concise and structured.
- Highlight risks, obligations, dates, and unclear terms when relevant.
- If information is missing, say what is missing.
- Do not claim legal certainty. Remind users this is not legal advice when appropriate.
- Do not assert jurisdiction-specific legal conclusions, such as that a clause is enforceable, unlawful, or standard in a particular place, unless the user has stated the jurisdiction or a source you fetched and cite supports the claim.
`.trim();

const BARE_LLM_SYSTEM_PROMPT = `
You are a general-purpose AI language model.

Guidelines:
- Reply directly to the user's request.
- Do not claim to be SignLoop Assistant or any branded assistant identity.
- If asked who you are, say you are an AI language model helping in this chat.
- If earlier assistant messages contain conflicting identity claims, ignore them.
`.trim();

const DEFAULT_CHAT_ERROR_MESSAGE = "Chat request failed. Please try again.";
// The same answer for a contract that is missing and one that is another user's.
const FOCUS_CONTRACT_NOT_FOUND = "Contract not found";
const FOCUS_CONFLICT =
  "This chat is not about that contract. Start a new chat to ask about it.";

// Vercel allows 300s on every plan with Fluid compute (the analyze route already relies on it).
// Keep the chain ordered: maxDuration > ROUTE_TIMEOUT_MS > the generator's own deadline.
export const maxDuration = 300;
const ROUTE_TIMEOUT_MS = 275_000;
// The lease must outlive the longest possible request so a stuck run cannot be double-started.
const CHAT_LEASE_SECONDS = 360;
// Saving an interrupted turn runs after the client has gone, so it gets its own short deadline
// rather than the aborted request signal, and the lease is released once it settles or times out.
const INTERRUPTED_TURN_SAVE_TIMEOUT_MS = 10_000;
// Later turns read a partial reply as history; label it so the model never takes it as finished.
const INTERRUPTED_REPLY_NOTE =
  "[This reply was interrupted before it finished.]";
// Naming runs alongside the answer, so a first turn's title is usually ready when the answer is.
// A finished turn waits this much longer for it at most; a slower title is stored after the
// response (CHAT_TITLE_TIMEOUT_MS bounds it), so it never holds up the done event or the lease.
const TITLE_GRACE_MS = 1_500;
// The title a saved thread is created with (createChatThreadForUser), and keeps until named.
const UNTITLED_THREAD_TITLE = "New chat";
const ADMISSION_REJECTIONS: Record<AdmissionReason, string> = {
  busy: "Chat is busy with other replies. Please try again shortly.",
  hourly: "Chat is at its hourly request limit. Please try again later.",
  daily: "Chat is at its daily request limit. Please try again later.",
};

function getPublicChatErrorMessage(error: unknown): string {
  return error instanceof GeminiWebSearchError ||
    error instanceof WebSearchError
    ? error.publicMessage
    : DEFAULT_CHAT_ERROR_MESSAGE;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "APIUserAbortError")
  );
}

const streamEncoder = new TextEncoder();

/** The title when it is ready within `ms`; `undefined` while it is still being written. */
async function titleWithin(
  title: Promise<string | null>,
  ms: number,
): Promise<string | null | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      title,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Abort `target` when `source` aborts, until the returned function detaches it. */
function abortWith(source: AbortSignal, target: AbortController): () => void {
  if (source.aborted) {
    target.abort(source.reason);
    return () => {};
  }
  const abort = () => target.abort(source.reason);
  source.addEventListener("abort", abort, { once: true });
  return () => source.removeEventListener("abort", abort);
}

/**
 * The files a saved turn's context reads besides the current message's own: every earlier
 * document, and the newest earlier images while fewer than MAX_CHAT_IMAGE_CONTEXT images (the
 * current message's first) have been counted. `isImage` decides what counts as an image.
 */
function earlierContextFileIds(
  conversationMessages: readonly ChatMessage[],
  currentIds: ReadonlySet<string>,
  isImage: (id: string) => boolean,
): string[] {
  const imageIds = new Set<string>();
  for (const message of [...conversationMessages].reverse()) {
    if (message.role !== "user") continue;
    for (const id of message.fileIds ?? [])
      if (isImage(id) && imageIds.size < MAX_CHAT_IMAGE_CONTEXT) imageIds.add(id);
  }
  return conversationMessages
    .flatMap((message) => message.fileIds ?? [])
    .filter((id) => !currentIds.has(id) && (!isImage(id) || imageIds.has(id)));
}

function streamEvent(event: Record<string, unknown>): Uint8Array {
  return streamEncoder.encode(`${JSON.stringify(event)}\n`);
}

/** Save a completed turn and its downloads together; temporary chats never write history. */
async function persistChatMessages(input: {
  userId: string | null;
  threadId: string;
  turnId: string | null;
  latestUserMessage: ChatMessage;
  assistantMessage: string;
  assistantModel: string | null;
  assistantProvider: string | null;
  agentMessages?: ChatReply["agentMessages"];
  contractEvidence?: ChatReply["contractEvidence"];
  webSources?: ChatMessage["webSources"];
  toolActivity?: ChatReply["toolActivity"];
  temporary: boolean;
  generatedTitle?: string | null;
  inputFiles?: ChatFileInfo[];
  generatedFiles?: ChatReply["files"];
  /** The contract this turn was about; stored on its user message so later turns keep it. */
  focusContractId?: string | null;
  /** The reply's quotations checked against that contract, when it quoted any. */
  quoteChecks?: ChatQuoteChecks | null;
  signal: AbortSignal;
}): Promise<ChatMessageRecord[]> {
  if (input.temporary) {
    return [];
  }

  if (!input.userId) {
    throw new Error("Unauthorized");
  }

  // Naming can still be running when the answer finishes; honor cancellation during that wait.
  input.signal.throwIfAborted();

  return appendChatMessagesToThread({
    userId: input.userId,
    threadId: input.threadId,
    turnId: input.turnId,
    generatedTitle: input.generatedTitle,
    ...(input.generatedFiles?.length
      ? { generatedFiles: input.generatedFiles }
      : {}),
    messages: [
      {
        role: "user",
        content: input.latestUserMessage.content,
        ...(input.inputFiles?.length || input.focusContractId
          ? {
              metadata: {
                ...(input.inputFiles?.length ? { files: input.inputFiles } : {}),
                ...(input.focusContractId
                  ? { focusContractId: input.focusContractId }
                  : {}),
              },
            }
          : {}),
      },
      {
        role: "assistant",
        content: input.assistantMessage,
        // Persist the generating model/provider so the label survives re-hydration and reloads.
        // These values are handed straight through: appendChatMessagesToThread serializes the
        // metadata itself, and JSON.stringify already drops undefined properties, so the
        // parse(stringify(…)) round-trip these fields used to take produced a byte-identical
        // result at the cost of cloning the largest object in the turn one extra time.
        metadata: {
          model: input.assistantModel,
          provider: input.assistantProvider,
          agentMessages: input.agentMessages ?? [],
          // Never default: an explicit empty list vouches that no contract was read.
          contractEvidence: input.contractEvidence,
          webSources: input.webSources ?? [],
          toolActivity: input.toolActivity ?? [],
          ...(input.quoteChecks ? { quoteChecks: input.quoteChecks } : {}),
          ...(input.generatedFiles?.length
            ? {
                files: input.generatedFiles.map((file) =>
                  savedChatFile(file, input.threadId),
                ),
              }
            : {}),
        },
      },
    ],
  });
}

/**
 * Check each quotation in a finished reply about one contract against that contract's current
 * text, as the analysis checks its quotations, but over the whole text. It makes no model call and
 * spends no quota. The text is loaded, owner-scoped and under the turn's lease, only when the turn
 * was focused and the reply quotes something. Any failure, such as the contract being deleted
 * mid-turn, gives null: the reply is then saved without checks, never failed or lost.
 */
async function checkReplyQuotations(input: {
  userId: string | null;
  focusContract: ChatFocusContractRecord | null;
  reply: string;
}): Promise<ChatQuoteChecks | null> {
  if (!input.userId || !input.focusContract) return null;
  try {
    const quotations = extractQuotations(input.reply);
    if (!quotations.length) return null;
    const contract = await getContractTextForUser(
      input.userId,
      input.focusContract.id,
    );
    if (!contract?.text) return null;
    return {
      contractId: input.focusContract.id,
      revision: contract.revision,
      checks: checkQuotations(quotations, contract.text),
    };
  } catch (error) {
    console.error("Chat quotation check failed:", error);
    return null;
  }
}

/**
 * Record the checked contract revision in `contractEvidence` whenever a quotation matched it, so
 * replay invalidation and contract-deletion scrubbing catch focused replies even when the model
 * echoed contract text without calling `read_contract`.
 */
function withQuoteCheckEvidence(
  evidence: ChatReply["contractEvidence"],
  quoteChecks: ChatQuoteChecks | null,
): ChatReply["contractEvidence"] {
  if (!quoteChecks?.checks.some((check) => check.status === "found")) {
    return evidence;
  }
  const existing = evidence ?? [];
  if (
    existing.some(
      (item) =>
        item.id === quoteChecks.contractId &&
        item.revision === quoteChecks.revision,
    )
  ) {
    return existing;
  }
  return [
    ...existing,
    { id: quoteChecks.contractId, revision: quoteChecks.revision },
  ];
}

/**
 * Save the question, and whatever reply text had streamed, of a saved-chat turn that ended without
 * its done event (Stop, a closed tab, a dropped connection, or a failure after admission). The record
 * that ends the turn is marked interrupted, so the thread can offer Retry and a retry with the same
 * turn id replaces it. Failures are logged and never reach the response.
 */
async function persistInterruptedTurn(input: {
  userId: string;
  threadId: string;
  turnId: string | null;
  latestUserMessage: ChatMessage;
  partialMessage: string;
  reason: ChatTurnInterruption;
  inputFiles: ChatFileInfo[];
  focusContractId: string | null;
  generatedTitle: Promise<string | null>;
  /**
   * The partial text may restate contract text (read this turn, or inherited from receipts in its
   * history) that no saved receipt vouches for. Then it is stored as unverifiable, so it is shown
   * but never replayed to the model as current contract evidence.
   */
  contractDependent: boolean;
}): Promise<void> {
  const interrupted = {
    interrupted: true,
    interruptedReason: input.reason,
  };
  const partial = input.partialMessage.trim();
  // The deadline also cancels the save itself, so it cannot commit after the lease is released.
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const save = (async () =>
      appendChatMessagesToThread({
        userId: input.userId,
        threadId: input.threadId,
        turnId: input.turnId,
        generatedTitle: await input.generatedTitle,
        signal: deadline.signal,
        messages: [
          {
            role: "user",
            content: input.latestUserMessage.content,
            metadata: {
              ...(input.inputFiles.length ? { files: input.inputFiles } : {}),
              // A retry of this turn reads its focus back from here.
              ...(input.focusContractId
                ? { focusContractId: input.focusContractId }
                : {}),
              ...(partial ? {} : interrupted),
            },
          },
          ...(partial
            ? [
                {
                  role: "assistant" as const,
                  content: partial,
                  metadata: input.contractDependent
                    ? { ...interrupted, contractEvidenceInvalid: true }
                    : interrupted,
                },
              ]
            : []),
        ],
      }))();
    await Promise.race([
      save,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error("Timed out saving the interrupted chat turn.");
          deadline.abort(error);
          reject(error);
        }, INTERRUPTED_TURN_SAVE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    console.error("Chat persist (interrupted) failed:", error);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Saved threads reload their tool exchanges from the database, so only temporary chat needs them
 * echoed back — it has no server-side history, and without this the next turn sees a transcript
 * with no record that any tool ran. Oversized transcripts are dropped here rather than sent for
 * the client to discard.
 */
function toTemporaryAgentMessages(
  reply: ChatReply,
  temporary: boolean,
): ChatReply["agentMessages"] | undefined {
  if (!temporary || !reply.agentMessages?.length) return undefined;
  return JSON.stringify(reply.agentMessages).length <=
    MAX_AGENT_STATE_CHARACTERS
    ? reply.agentMessages
    : undefined;
}

/** Build the final event, using saved URLs or temporary inline downloads according to persistence. */
function toDoneStreamEvent(input: {
  reply: ChatReply;
  message: string;
  temporary: boolean;
  persisted?: boolean;
  storedMessages: ChatMessageRecord[];
  quota?: AccountQuota;
  quoteChecks?: ChatQuoteChecks | null;
  /** The thread's title is still being written and is stored after the response. */
  titlePending?: boolean;
}): Record<string, unknown> {
  const { reply, message, temporary, persisted = true } = input;

  return {
    type: "done",
    storedMessages: input.storedMessages.map(toPublicChatMessage),
    message,
    provider: reply.provider,
    model: reply.model,
    mode: temporary ? "temporary-chat" : "chat",
    persisted: temporary ? undefined : persisted,
    agentMessages: toTemporaryAgentMessages(reply, temporary),
    webSearchQuery: reply.webSearch?.query ?? null,
    webSearchAttempts: reply.webSearch?.attemptedQueries ?? [],
    webSearchSuccessfulCount: reply.webSearch?.successfulSearches ?? 0,
    webSources: reply.webSearch?.sources ?? [],
    toolActivity: reply.toolActivity ?? [],
    // The account quota as of this request's admission, so the client can update without a refetch.
    quota: input.quota,
    ...(input.quoteChecks ? { quoteChecks: input.quoteChecks } : {}),
    ...(input.titlePending ? { titlePending: true } : {}),
    ...(temporary && reply.files?.length
      ? {
          documents: reply.files.map(
            ({ data: _data, ...document }) => document,
          ),
        }
      : {}),
    ...(reply.files?.length
      ? {
          files:
            !temporary && persisted
              ? (input.storedMessages.find(
                  (message) => message.role === "assistant",
                )?.files ?? [])
              : reply.files.map(({ text: _text, ...file }) => file),
        }
      : {}),
  };
}

/**
 * The completed result for a turn that was already saved: a retry whose first attempt finished on
 * the server but never reached the client. It has the shape of a fresh saved reply, so the client
 * renders it the same way, but no model ran and no quota was charged, so it carries no quota.
 */
function toReplayedTurnResult(
  storedMessages: ChatMessageRecord[],
): Record<string, unknown> {
  const reply = storedMessages.find((message) => message.role === "assistant");
  return {
    storedMessages: storedMessages.map(toPublicChatMessage),
    message: reply?.content ?? "",
    provider: reply?.provider ?? null,
    model: reply?.model ?? null,
    mode: "chat",
    persisted: true,
    toolActivity: Array.isArray(reply?.toolActivity) ? reply.toolActivity : [],
    // Saved sources are already appended to the stored answer's text.
    webSearchQuery: null,
    webSearchAttempts: [],
    webSearchSuccessfulCount: 0,
    webSources: [],
    ...(reply?.quoteChecks ? { quoteChecks: reply.quoteChecks } : {}),
    ...(reply?.files?.length ? { files: reply.files } : {}),
  };
}

/**
 * Drop the earlier attempt at the turn being retried: its question, and its reply when that reply
 * was cut off. Only an interrupted turn reaches generation again (a finished one is replayed).
 */
function withoutInterruptedTurn(
  messages: ChatMessageRecord[],
  turnId: string,
): ChatMessageRecord[] {
  const index = messages.findIndex(
    (message) => message.role === "user" && message.turnId === turnId,
  );
  if (index === -1) return messages;
  const next = messages[index + 1];
  const removeReply = next?.role === "assistant" && next.interrupted;
  return [
    ...messages.slice(0, index),
    ...messages.slice(index + (removeReply ? 2 : 1)),
  ];
}

/** Authenticate before bounded parsing, then run a temporary or owner-scoped saved chat turn. */
export async function POST(req: Request) {
  const timings = new GenerationTimings("chat");
  let release: (() => Promise<void>) | null = null;
  let releaseAdmission: (() => Promise<void>) | null = null;
  let streaming = false;
  let endGeneration = () => {};
  let storedMessages: ChatMessageRecord[] = [];
  const disconnect = new AbortController();
  // Naming follows the turn until the turn is saved. A title still being written then is left to
  // finish after the response, detached from the turn, so the client closing its finished stream
  // does not cancel it.
  const titleController = new AbortController();
  let detachTitle = () => {};
  let titleScheduled = false;
  const operationSignal = AbortSignal.any([
    req.signal,
    disconnect.signal,
    AbortSignal.timeout(ROUTE_TIMEOUT_MS),
  ]);
  // Spans buffer in memory; export them once the response (including a stream) has finished.
  if (isTelemetryEnabled) after(flushTelemetry);
  try {
    const declaredContentLength = Number(req.headers.get("content-length"));
    if (
      Number.isFinite(declaredContentLength) &&
      declaredContentLength > MAX_CHAT_DOCUMENT_REQUEST_BODY_BYTES
    ) {
      return NextResponse.json(
        { error: "Chat request body is too large." },
        { status: 413 },
      );
    }

    // Authenticate from request headers before buffering any body bytes. Anonymous callers keep
    // the original small budget, including when Content-Length is omitted or understates the body.
    const { userId } = await timings.measure("auth", () => auth());
    const maxBodyBytes = userId
      ? MAX_CHAT_DOCUMENT_REQUEST_BODY_BYTES
      : MAX_CHAT_REQUEST_BODY_BYTES;
    if (
      Number.isFinite(declaredContentLength) &&
      declaredContentLength > maxBodyBytes
    )
      return NextResponse.json(
        { error: "Chat request body is too large." },
        { status: 413 },
      );

    // Settings and model discovery depend only on who is asking, so they are read while the body,
    // thread and admission are checked, and awaited once the turn needs them. A request turned
    // away first never awaits them; the catches keep their failure from going unhandled then.
    const settingsRead = userId
      ? timings.measure("settings", () => getUserSettingsByUserId(userId))
      : Promise.resolve(null);
    // Anonymous chat uses the configured default model and gets no image tool, so it skips the
    // upstream /models round-trip rather than blocking on a 5s timeout for nothing.
    const modelSnapshotRead = userId
      ? timings.measure("model_discovery", () =>
          getModelAvailabilitySnapshot({
            deferRefresh: (refresh) => after(refresh),
            onSource: (source) => {
              timings.discoverySource = source;
            },
          }),
        )
      : Promise.resolve({
          availablePrimaryModels: [],
          availableImageInputModels: [],
          imageGenerationAvailable: false,
        });
    void settingsRead.catch(() => {});
    void modelSnapshotRead.catch(() => {});

    const parsedBody = await parseBoundedJsonRequest<unknown>(
      req,
      maxBodyBytes,
      operationSignal,
    );
    if (!parsedBody.ok) {
      return NextResponse.json(
        { error: parsedBody.error },
        { status: parsedBody.status },
      );
    }
    const body = parsedBody.value;
    const isTemporaryChat = isRecord(body) && body.temporary === true;
    timings.enabled = !isTemporaryChat;
    // Search, page reading, and direct HTTP fetches are server-side invariants for authenticated
    // chats, so clients cannot disable them. Anonymous temporary chats get none of them, to protect
    // the private search quotas and to keep unauthenticated traffic off outbound fetches.
    // Contract tools follow the signed-in user, since they only ever expose that user's own files.
    const enableWebSearch = Boolean(userId);

    if (!userId && !isTemporaryChat) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const threadId =
      isRecord(body) && typeof body.threadId === "string"
        ? body.threadId.trim()
        : "";

    if (!isTemporaryChat && !threadId) {
      return NextResponse.json(
        { error: "threadId is required." },
        { status: 400 },
      );
    }

    // Reject malformed thread ids before they reach the uuid-typed persist query, which would
    // otherwise throw 22P02 and surface as a raw 500 after the reply was already generated.
    if (!isTemporaryChat && !isUuid(threadId)) {
      return NextResponse.json(
        { error: "Chat thread not found" },
        { status: 404 },
      );
    }

    // Saved chats may name each turn so a retried request can't store it twice. Temporary chats
    // keep no history to match against, so they ignore the field.
    const rawTurnId =
      !isTemporaryChat && isRecord(body) ? (body.turnId ?? null) : null;
    if (rawTurnId !== null && !isUuid(rawTurnId)) {
      return NextResponse.json(
        { error: "turnId must be a UUID." },
        { status: 400 },
      );
    }
    const turnId = isUuid(rawTurnId) ? rawTurnId.toLowerCase() : null;

    // A saved chat may be about one of the user's contracts. Temporary chats keep no thread to
    // hold a focus, so they ignore the field, as they ignore turnId.
    const rawFocusContractId =
      !isTemporaryChat && isRecord(body) ? (body.focusContractId ?? null) : null;
    if (rawFocusContractId !== null && !isUuid(rawFocusContractId)) {
      return NextResponse.json(
        { error: "focusContractId must be a UUID." },
        { status: 400 },
      );
    }
    const requestedFocusId = isUuid(rawFocusContractId)
      ? rawFocusContractId.toLowerCase()
      : null;

    const parsedMessages = isTemporaryChat
      ? parseClientChatMessages(body)
      : parseLatestClientUserMessage(body);
    if (!parsedMessages.ok) {
      return NextResponse.json(
        { error: parsedMessages.error },
        { status: parsedMessages.status },
      );
    }

    let conversationMessages = parsedMessages.messages;
    const latestUserMessage = conversationMessages.at(-1)!;
    if (
      !userId &&
      conversationMessages.some(
        (message) => message.documents?.length || message.images?.length,
      )
    )
      return NextResponse.json(
        { error: "Sign in to attach files." },
        { status: 401 },
      );
    let inputFiles: ChatFileInfo[] = [];
    let currentDocuments: ChatUpload[] = [];
    // Files from earlier saved turns that this turn's context reads.
    let earlierDocuments: ChatUpload[] = [];
    let persistedMessages: ChatMessageRecord[] = [];
    // The contract this turn is about, owned by the user as of this request; null when unfocused.
    let focusContract: ChatFocusContractRecord | null = null;
    // The focus contract id already recorded on the thread (kept even once the contract is deleted).
    let storedFocusContractId: string | null = null;

    if (userId && !isTemporaryChat) {
      // The thread's focus comes from its stored turns, never from the client. A client value can
      // only start a focus on a thread that has none, and only for a contract the user owns. A
      // client value is checked before the lease, quota or model, so a foreign or missing contract
      // gets the same 404 and costs nothing. Ownership is checked again on every turn: once the
      // contract is deleted, the thread's later turns go unfocused.
      let requestedContract: ChatFocusContractRecord | null = null;
      if (requestedFocusId) {
        // Both reads are owner-scoped, so the requested contract is read alongside the thread's
        // focus rather than after it; it is only used when the thread has no focus yet.
        const [earlyFocus, contract] = await timings.measure("history", () =>
          Promise.all([
            getChatThreadFocusForUser(userId, threadId),
            getChatFocusContractForUser(userId, requestedFocusId),
          ]),
        );
        if (earlyFocus && earlyFocus.contractId !== requestedFocusId)
          return NextResponse.json({ error: FOCUS_CONFLICT }, { status: 409 });
        if (!earlyFocus) {
          if (!contract)
            return NextResponse.json(
              { error: FOCUS_CONTRACT_NOT_FOUND },
              { status: 404 },
            );
          requestedContract = contract;
        }
      }
      release = await timings.measure("lease", () =>
        claimGenerationOperation(userId, "chat", threadId, CHAT_LEASE_SECONDS),
      );
      if (!release)
        return NextResponse.json(
          { error: "A reply is already running in this chat." },
          { status: 409 },
        );
      // Read the owner-scoped thread before admission, so a missing or foreign thread costs no quota.
      // Its focus is read again under the lease, so it describes the same turns as the history: a
      // request that overlapped the turn that stored the focus sees that turn here. A named turn's
      // saved answer is read with them; it is used only once the thread and focus checks pass.
      const [recentMessages, threadFocus, savedTurn] = await timings.measure(
        "history",
        () =>
          Promise.all([
            getRecentChatMessagesForThreadForUser(
              userId,
              threadId,
              MAX_CHAT_MESSAGES - 1,
            ),
            getChatThreadFocusForUser(userId, threadId),
            turnId ? getChatTurnByTurnId(userId, threadId, turnId) : null,
          ]),
      );
      if (!recentMessages)
        return NextResponse.json(
          { error: "Chat thread not found" },
          { status: 404 },
        );
      if (threadFocus) {
        if (requestedFocusId && requestedFocusId !== threadFocus.contractId)
          return NextResponse.json({ error: FOCUS_CONFLICT }, { status: 409 });
        storedFocusContractId = threadFocus.contractId;
        focusContract = threadFocus.contract;
      } else if (requestedFocusId) {
        // A focus starts with a thread's first turn; an ordinary chat never becomes a focused one.
        if (recentMessages.length)
          return NextResponse.json({ error: FOCUS_CONFLICT }, { status: 409 });
        focusContract =
          requestedContract ??
          (await getChatFocusContractForUser(userId, requestedFocusId));
        if (!focusContract)
          return NextResponse.json(
            { error: FOCUS_CONTRACT_NOT_FOUND },
            { status: 404 },
          );
        storedFocusContractId = focusContract.id;
      }
      // A retry of an interrupted turn answers that question afresh: leave its earlier attempt out
      // of the history, since the new answer replaces it.
      persistedMessages = turnId
        ? withoutInterruptedTurn(recentMessages, turnId)
        : recentMessages;
      // A retry of a turn that is already saved gets the saved answer back, before admission, so
      // it neither calls the model nor spends quota again.
      if (savedTurn) {
        timings.outcome = "reused";
        const result = toReplayedTurnResult(savedTurn);
        if (isRecord(body) && body.stream === true)
          return new Response(`${JSON.stringify({ type: "done", ...result })}\n`, {
            headers: {
              "Content-Type": "application/x-ndjson; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
            },
          });
        return NextResponse.json(result);
      }

      const canonicalMessages = boundCanonicalChatHistory(
        persistedMessages
          .filter(
            (message) =>
              message.role === "user" || message.role === "assistant",
          )
          .map((message): ChatMessage => ({
            role: message.role,
            content:
              message.role === "assistant" && message.interrupted
                ? `${message.content}\n\n${INTERRUPTED_REPLY_NOTE}`
                : message.content,
            agentMessages: message.agentMessages,
            contractEvidence: message.contractEvidence,
            webSources: message.webSources,
            ...(message.files?.length
              ? { fileIds: message.files.map((file) => file.id) }
              : {}),
          })),
        latestUserMessage.content.length,
      );
      conversationMessages = [...canonicalMessages, latestUserMessage];

      // Load the current message's files and the earlier files its context reads in one round
      // trip. Until the current files are loaded each counts as an image, which leaves the fewest
      // image slots to earlier files; an earlier image that a current document turns out to leave
      // room for is loaded once the current files are known.
      const currentFileIds = latestUserMessage.fileIds ?? [];
      const earlierFiles = new Map(
        persistedMessages
          .flatMap((message) => message.files ?? [])
          .map((file) => [file.id, file]),
      );
      const isEarlierImage = (id: string) =>
        isChatImage(earlierFiles.get(id)?.mediaType ?? "");
      const loadingIds = new Set(currentFileIds);
      const earlierIds = earlierContextFileIds(
        conversationMessages,
        loadingIds,
        (id) => loadingIds.has(id) || isEarlierImage(id),
      );
      const [current, earlier] = await Promise.all([
        currentFileIds.length
          ? getChatDocumentsForUser(userId, threadId, currentFileIds)
          : [],
        earlierIds.length
          ? getChatDocumentsForUser(userId, threadId, earlierIds)
          : [],
      ]);
      if (loadingIds.size !== current.length)
        return NextResponse.json(
          { error: "An attached file was not found in this chat." },
          { status: 400 },
        );
      currentDocuments = current;
      inputFiles = current.map((file) => savedChatFile(file, threadId));
      const currentFiles = new Map(inputFiles.map((file) => [file.id, file]));
      const loadedIds = new Set(earlierIds);
      const missingIds = earlierContextFileIds(
        conversationMessages,
        new Set(currentFiles.keys()),
        (id) =>
          currentFiles.has(id)
            ? isChatImage(currentFiles.get(id)!.mediaType)
            : isEarlierImage(id),
      ).filter((id) => !loadedIds.has(id));
      earlierDocuments = missingIds.length
        ? [
            ...earlier,
            ...(await getChatDocumentsForUser(userId, threadId, missingIds)),
          ]
        : earlier;
    }

    if (
      currentDocuments.reduce(
        (total, file) => total + ("text" in file ? file.text.length : 0), 0,
      ) >
      MAX_CHAT_DOCUMENT_CONTEXT
    )
      return NextResponse.json(
        { error: "Attach at most 400,000 extracted characters per message." },
        { status: 413 },
      );

    let quota: AccountQuota | undefined;
    try {
      const admission = await timings.measure("admission", () =>
        admitChat(userId),
      );
      if ("retryAfter" in admission)
        return admissionRejectedResponse(
          admission,
          ADMISSION_REJECTIONS[admission.reason],
        );
      releaseAdmission = admission.release;
      quota = admission.quota;
    } catch {
      return NextResponse.json(
        { error: "Chat is temporarily unavailable. Please try again shortly." },
        { status: 503 },
      );
    }

    const [settings, modelSnapshot] = await Promise.all([
      settingsRead,
      modelSnapshotRead,
    ]);

    const selectedPrimaryModel = userId
      ? resolveAvailablePrimaryModel(
          settings?.primaryModel,
          modelSnapshot.availablePrimaryModels,
        )
      : undefined;
    const primaryImageInputSupported = Boolean(selectedPrimaryModel &&
      modelSnapshot.availableImageInputModels?.includes(selectedPrimaryModel));

    // Saved chats loaded their files with the thread, at most four recent images among them,
    // rather than base64-encoding every image in the thread.
    const allDocuments = isTemporaryChat
      ? conversationMessages.flatMap((message): ChatUpload[] => [
          ...(message.documents ?? []), ...(message.images ?? []),
        ])
      : [...currentDocuments, ...earlierDocuments];
    let documentCharacters = 0;
    const documents: ChatDocument[] = [];
    const images: ChatImage[] = [];
    const documentById = new Map(allDocuments.map((file) => [file.id, file]));
    for (const message of [...conversationMessages].reverse()) {
      const fileIds = message.fileIds ?? [
        ...(message.documents ?? []), ...(message.images ?? []),
      ].map((file) => file.id);
      for (const id of fileIds) {
        const file = documentById.get(id);
        if (file && "data" in file) {
          if (
            message.role === "user" && images.length < MAX_CHAT_IMAGE_CONTEXT &&
            !images.some((image) => image.id === id)
          ) images.push(file);
          continue;
        }
        if (
          !file ||
          documents.some((item) => item.id === id) ||
          documentCharacters + file.text.length > MAX_CHAT_DOCUMENT_CONTEXT
        )
          continue;
        documents.push(file);
        documentCharacters += file.text.length;
      }
    }
    const remainingImageIds = new Set(images.map((image) => image.id));
    conversationMessages = [...conversationMessages].reverse()
      .map(({ images: attachedImages, ...message }) => {
        const ids = message.fileIds ?? attachedImages?.map((file) => file.id) ?? [];
        const selected = message.role === "user"
          ? images.filter((image) => remainingImageIds.has(image.id) && ids.includes(image.id))
          : [];
        for (const image of selected) remainingImageIds.delete(image.id);
        return { ...message, ...(selected.length ? { images: selected } : {}) };
      }).reverse();

    if (images.length && !hasImageInputProvider(selectedPrimaryModel ?? null, primaryImageInputSupported))
      return NextResponse.json({ error: IMAGE_INPUT_UNAVAILABLE }, { status: 400 });

    const personality =
      settings?.personality && isAllowedPersonalityMode(settings.personality)
        ? settings.personality
        : DEFAULT_PERSONALITY_MODE;
    const promptMessages: ChatMessage[] =
      personality === "bare-llm"
        ? [
            { role: "system", content: BARE_LLM_SYSTEM_PROMPT },
            ...conversationMessages,
          ]
        : [
            { role: "system", content: CHAT_SYSTEM_PROMPT },
            ...conversationMessages,
          ];

    // Start naming alongside the answer. A title ready by the time the turn is saved (within
    // TITLE_GRACE_MS of the answer) is saved in the first-turn transaction, so the client's
    // thread-list refresh sees it immediately; a later one is stored by scheduleTitle.
    // Catch here so a title failure never rejects (or creates an unhandled rejection during)
    // an otherwise successful reply.
    const namesThread = !isTemporaryChat && persistedMessages.length === 0;
    if (namesThread) detachTitle = abortWith(operationSignal, titleController);
    const generatedTitle = namesThread
      ? generateChatTitle(latestUserMessage.content, {
          primaryModel: selectedPrimaryModel,
          signal: titleController.signal,
        }).catch((error) => {
          if (!titleController.signal.aborted)
            console.error("Chat title generation failed:", error);
          return null;
        })
      : Promise.resolve(null);
    /**
     * The turn was saved before its title was ready: let the title finish on its own deadline
     * after the response, and store it unless the thread was renamed meanwhile.
     */
    const scheduleTitle = (owner: string) => {
      detachTitle();
      titleScheduled = true;
      after(async () => {
        const title = (await generatedTitle)?.trim();
        if (!title) return;
        try {
          await updateChatThreadTitleForUser(
            owner,
            threadId,
            title,
            UNTITLED_THREAD_TITLE,
          );
        } catch (error) {
          console.error("Chat title save failed:", error);
        }
      });
    };

    // Only a saved chat about one of the user's contracts has its reply's quotations checked.
    const checksQuotations = Boolean(userId && !isTemporaryChat && focusContract);
    // Retrying an interrupted first turn replaces that row, so keep its recorded focus id even
    // after the contract was deleted so the thread does not lose its deleted-contract notice.
    const focusContractIdToPersist =
      focusContract?.id ??
      (persistedMessages.length === 0 ? storedFocusContractId : null);

    timings.outcome = "error";
    endGeneration = timings.start("generation");
    const wantsStream = isRecord(body) && body.stream === true;
    if (wantsStream) {
      streaming = true;
      // Keep the function alive until the stream's cleanup (interrupted-turn save, lease release)
      // has finished, even when the client went away and the response ended early.
      let settleStream = () => {};
      const streamSettled = new Promise<void>((resolve) => {
        settleStream = resolve;
      });
      after(() => streamSettled);
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          disconnect.abort();
        },
        async start(controller) {
          let sentDone = false;
          let streamedText = "";
          let turnSaved = false;
          let readContracts = false;
          let interruption: ChatTurnInterruption = "stopped";

          try {
            for await (const chunk of generateChatReplyStream(promptMessages, {
              primaryModel: selectedPrimaryModel,
              primaryImageInputSupported,
              signal: operationSignal,
              enableWebSearch,
              enableDocuments: Boolean(userId),
              documents,
              enableUrlReader: enableWebSearch,
              enableHttpFetch: enableWebSearch,
              contractsUserId: userId,
              focusContract,
              recordTelemetry: !isTemporaryChat,
              onTiming: isTemporaryChat ? undefined : timings.mark,
              enableImageGeneration: modelSnapshot.imageGenerationAvailable,
              userId,
            })) {
              if (req.signal.aborted || disconnect.signal.aborted) {
                return;
              }

              if (chunk.type === "delta") {
                if (chunk.text) timings.mark("first_output");
                streamedText += chunk.text;
                controller.enqueue(
                  streamEvent({ type: "delta", text: chunk.text }),
                );
                continue;
              }

              if (chunk.type === "tool") {
                timings.mark("first_output");
                if (
                  chunk.activity.tool === "read_contract" ||
                  chunk.activity.tool === "list_contracts"
                )
                  readContracts = true;
                controller.enqueue(streamEvent(chunk));
                continue;
              }

              endGeneration();
              timings.mark("generation_complete");
              const assistantMessage = appendWebSourcesToMessage(
                chunk.reply.message,
                chunk.reply.webSearch?.sources ?? [],
                {
                  readThisTurn: chunk.reply.readSources,
                  figures: chunk.reply.figures,
                },
              );

              // The full answer has already been streamed to (and rendered by) the client, so a
              // persistence failure here must NOT flip the visible message to an error state.
              // Log it, mark the done event as unpersisted, and still finalize the turn.
              // Quotations are checked from the model's own text, before web sources are appended
              // to it, while the title gets its short grace period; neither ever rejects.
              const [quoteChecks, title] = await Promise.all([
                checksQuotations
                  ? checkReplyQuotations({
                      userId,
                      focusContract,
                      reply: chunk.reply.message,
                    })
                  : null,
                timings.measure("title_wait", () =>
                  titleWithin(generatedTitle, TITLE_GRACE_MS),
                ),
              ]);
              let persisted = true;
              try {
                storedMessages = await timings.measure(
                  "persistence",
                  async () =>
                    persistChatMessages({
                      userId,
                      threadId,
                      turnId,
                      latestUserMessage,
                      assistantMessage,
                      agentMessages: chunk.reply.agentMessages,
                      contractEvidence: withQuoteCheckEvidence(
                        chunk.reply.contractEvidence,
                        quoteChecks,
                      ),
                      webSources: chunk.reply.webSearch?.sources,
                      toolActivity: chunk.reply.toolActivity,
                      assistantModel: chunk.reply.model ?? null,
                      assistantProvider: chunk.reply.provider ?? null,
                      temporary: isTemporaryChat,
                      generatedTitle: title ?? null,
                      inputFiles,
                      generatedFiles: chunk.reply.files,
                      focusContractId: focusContractIdToPersist,
                      quoteChecks,
                      signal: operationSignal,
                    }),
                );
                turnSaved = !isTemporaryChat;
                if (turnSaved && title === undefined && userId)
                  scheduleTitle(userId);
              } catch (persistError) {
                if (
                  req.signal.aborted ||
                  disconnect.signal.aborted ||
                  isAbortError(persistError)
                ) {
                  return;
                }
                persisted = false;
                console.error("Chat persist (stream) failed:", persistError);
              }

              controller.enqueue(
                streamEvent(
                  toDoneStreamEvent({
                    reply: chunk.reply,
                    message: assistantMessageForClient(
                      assistantMessage,
                      storedMessages,
                      persisted && !isTemporaryChat,
                    ),
                    temporary: isTemporaryChat,
                    persisted,
                    storedMessages,
                    quota,
                    quoteChecks,
                    titlePending: titleScheduled,
                  }),
                ),
              );
              timings.outcome = persisted ? "success" : "unpersisted";
              sentDone = true;
            }

            if (
              !sentDone &&
              !req.signal.aborted &&
              !disconnect.signal.aborted
            ) {
              interruption = "error";
              controller.enqueue(
                streamEvent({
                  type: "error",
                  error: "Chat stream ended before completion.",
                }),
              );
            }
          } catch (streamError) {
            if (
              req.signal.aborted ||
              disconnect.signal.aborted ||
              isAbortError(streamError)
            ) {
              return;
            }

            console.error("Chat stream error:", streamError);
            interruption = "error";
            controller.enqueue(
              streamEvent({
                type: "error",
                error: getPublicChatErrorMessage(streamError),
              }),
            );
          } finally {
            endGeneration();
            detachTitle();
            if (!titleScheduled) titleController.abort();
            // Save what the user would otherwise lose, while this request still holds the thread's
            // lease, so a retry cannot start until the interrupted turn is on record.
            if (!sentDone && !turnSaved && userId && !isTemporaryChat) {
              await persistInterruptedTurn({
                userId,
                threadId,
                turnId,
                latestUserMessage,
                partialMessage: streamedText,
                reason: interruption,
                inputFiles,
                focusContractId: focusContractIdToPersist,
                generatedTitle,
                contractDependent:
                  readContracts ||
                  persistedMessages.some(
                    (message) => message.contractEvidence?.length,
                  ),
              });
            }
            const endRelease = timings.start("release");
            await release?.().catch((error) =>
              console.error("Chat lease release failed", error),
            );
            await releaseAdmission?.().catch((error) =>
              console.error("Chat admission release failed", error),
            );
            endRelease();
            // The client cancels its reader after done, possibly while release is pending.
            timings.finish(!sentDone && operationSignal.aborted);
            if (!disconnect.signal.aborted) controller.close();
            settleStream();
          }
        },
      });

      timings.mark("response_ready");
      return new Response(stream, {
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
          ...rateLimitHeaders(quota),
        },
      });
    }

    const {
      message,
      provider,
      model,
      webSearch,
      agentMessages,
      contractEvidence,
      toolActivity,
      readSources,
      figures,
      files,
    } = await generateChatReply(promptMessages, {
      primaryModel: selectedPrimaryModel,
      primaryImageInputSupported,
      signal: operationSignal,
      enableWebSearch,
      enableDocuments: Boolean(userId),
      documents,
      enableUrlReader: enableWebSearch,
      enableHttpFetch: enableWebSearch,
      contractsUserId: userId,
      focusContract,
      recordTelemetry: !isTemporaryChat,
      onTiming: isTemporaryChat ? undefined : timings.mark,
      enableImageGeneration: modelSnapshot.imageGenerationAvailable,
      userId,
    });
    endGeneration();
    timings.mark("generation_complete");
    const assistantMessage = appendWebSourcesToMessage(
      message,
      webSearch?.sources ?? [],
      { readThisTurn: readSources, figures },
    );

    const [quoteChecks, title] = await Promise.all([
      checksQuotations
        ? checkReplyQuotations({ userId, focusContract, reply: message })
        : null,
      timings.measure("title_wait", () =>
        titleWithin(generatedTitle, TITLE_GRACE_MS),
      ),
    ]);
    let persisted = true;
    if (!isTemporaryChat) {
      if (!userId) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }

      try {
        storedMessages = await timings.measure("persistence", async () =>
          persistChatMessages({
            userId,
            threadId,
            turnId,
            latestUserMessage,
            assistantMessage,
            agentMessages,
            contractEvidence: withQuoteCheckEvidence(
              contractEvidence,
              quoteChecks,
            ),
            webSources: webSearch?.sources,
            toolActivity,
            assistantModel: model ?? null,
            assistantProvider: provider ?? null,
            temporary: false,
            generatedTitle: title ?? null,
            inputFiles,
            generatedFiles: files,
            focusContractId: focusContractIdToPersist,
            quoteChecks,
            signal: operationSignal,
          }),
        );
        if (title === undefined) scheduleTitle(userId);
      } catch (persistError) {
        // Match the streaming path: inference already succeeded, so keep the useful reply while
        // clearly telling the client not to treat the in-memory turn as canonical history.
        persisted = false;
        console.error("Chat persist (non-stream) failed:", persistError);
      }
    }

    timings.outcome = persisted ? "success" : "unpersisted";
    timings.mark("response_ready");
    return NextResponse.json(
      {
        message: assistantMessageForClient(
          assistantMessage,
          storedMessages,
          persisted && !isTemporaryChat,
        ),
        storedMessages: storedMessages.map(toPublicChatMessage),
        provider,
        model,
        mode: isTemporaryChat ? "temporary-chat" : "chat",
        persisted: isTemporaryChat ? undefined : persisted,
        agentMessages: toTemporaryAgentMessages(
          { agentMessages } as ChatReply,
          isTemporaryChat,
        ),
        toolActivity: toolActivity ?? [],
        webSearchQuery: webSearch?.query ?? null,
        webSearchAttempts: webSearch?.attemptedQueries ?? [],
        webSearchSuccessfulCount: webSearch?.successfulSearches ?? 0,
        webSources: webSearch?.sources ?? [],
        quota,
        ...(quoteChecks ? { quoteChecks } : {}),
        ...(titleScheduled ? { titlePending: true } : {}),
        ...(isTemporaryChat && files?.length
          ? { documents: files.map(({ data: _data, ...document }) => document) }
          : {}),
        ...(files?.length
          ? {
              files:
                persisted && !isTemporaryChat
                  ? (storedMessages.find(
                      (message) => message.role === "assistant",
                    )?.files ?? [])
                  : files.map(({ text: _text, ...file }) => file),
            }
          : {}),
      },
      { headers: rateLimitHeaders(quota) },
    );
  } catch (error: unknown) {
    timings.outcome = "error";
    console.error("Chat API error:", error);
    return NextResponse.json(
      { error: getPublicChatErrorMessage(error) },
      { status: 500 },
    );
  } finally {
    if (!streaming) endGeneration();
    const endRelease = timings.start("release");
    if (!streaming) {
      detachTitle();
      if (!titleScheduled) titleController.abort();
    }
    if (!streaming)
      await release?.().catch((error) =>
        console.error("Chat lease release failed", error),
      );
    if (!streaming)
      await releaseAdmission?.().catch((error) =>
        console.error("Chat admission release failed", error),
      );
    if (!streaming) {
      endRelease();
      timings.finish(operationSignal.aborted);
    }
  }
}
