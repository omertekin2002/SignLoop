import { isDeepStrictEqual } from "node:util";
import {
  assistantMessageForClient,
  toPublicChatMessage,
} from "@/lib/chat-public-message";
import { appendWebSourcesToMessage } from "@repo/chat-engine/web-citations";
import { NextResponse, after } from "next/server";
import { z } from "zod";
import { flushTelemetry, isTelemetryEnabled } from "@/lib/telemetry";
import { auth } from "@/lib/auth";
import {
  generateChatReply,
  generateChatReplyStream,
  hasImageInputProvider,
  type ChatMessage,
  type ChatReply,
  type ChatToolActivity,
  type ChatToolApprovalResponse,
} from "@/lib/chat";
import { chatToolApprovalSecret, chatToolSelectionEnabled } from "@/lib/chat-engine-config";
import {
  MAX_APPROVAL_REASON_CHARACTERS,
  MAX_PENDING_APPROVALS,
  parsePendingToolApproval,
  parsePendingToolApprovals,
  type PendingToolApproval,
} from "@/lib/chat-approval";
import { CHAT_PAUSE_AFTER_MS } from "@repo/chat-engine/chat";
import { fenceUntrusted } from "@repo/chat-engine/chat-tools";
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
  getChatThreadPlanForUser,
  getContractRevisionForUser,
  getContractTextForUser,
  recordChatApprovalDecisionForUser,
  updateChatAssistantMessageForUser,
  updateChatThreadTitleForUser,
} from "@/lib/server-db";
import {
  checkQuotations,
  extractQuotations,
  type ChatQuoteChecks,
  type QuoteCheck,
} from "@/lib/chat-quote-checks";
import { checkReplyQuotations } from "@/lib/check-reply-quotations";
import { isContractToolName } from "@/lib/contract-evidence";
import type { ChatPlan } from "@/lib/chat-plan";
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
import { suggestedBudget, validChoice } from "@/lib/chat-runs/choice";
import { taskAccess, taskContractsEnabled } from "@/lib/chat-runs/policy";
import { GenerationTimings } from "@/lib/generation-timings";

const CHAT_SYSTEM_PROMPT = `
You are SignLoop's assistant. Help with the user's task directly, including writing, research, calculations and document work.
When the task concerns a contract, explain its language in clear, practical terms.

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

// Earlier steps of the same reply may already have run.
const ABANDONED_APPROVAL_NOTE =
  "[The user moved on before answering every approval request in the last step. No changes from that step were applied.]";
// A reply that ran out of time, which the user moved on from instead of continuing it.
const OUT_OF_TIME_NOTE =
  "[This reply ran out of time before it finished; the user did not continue it.]";
// Given to the model when the user presses Continue on a reply that ran out of time.
const CONTINUE_TURN_NOTE =
  "Your previous reply ran out of time partway through this task. Carry on from where it stopped, using the tool results above; do not repeat steps that already have results. Then give the complete answer.";

/** A saved message as earlier history: cut-off and unanswered replies say so to the model. */
function historyContent(message: ChatMessageRecord): string {
  if (message.role !== "assistant") return message.content;
  const note = message.interrupted
    ? INTERRUPTED_REPLY_NOTE
    : message.pendingApprovals?.length
      ? ABANDONED_APPROVAL_NOTE
      : message.paused
        ? OUT_OF_TIME_NOTE
        : null;
  return note
    ? message.content
      ? `${message.content}\n\n${note}`
      : note
    : message.content;
}
/** A saved user or assistant message as earlier history for the model. */
function toEarlierHistoryMessage(message: ChatMessageRecord): ChatMessage {
  return {
    role: message.role,
    content: historyContent(message),
    // Never replay an unresolved approval request into a later turn.
    agentMessages: message.pendingApprovals?.length
      ? undefined
      : message.agentMessages,
    contractEvidence: message.contractEvidence,
    webSources: message.webSources,
    ...(message.files?.length
      ? { fileIds: message.files.map((file) => file.id) }
      : {}),
  };
}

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

function isInvalidToolApprovalError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AI_InvalidToolApprovalError" ||
      error.name === "AI_InvalidToolApprovalSignatureError" ||
      error.name === "AI_ToolCallNotFoundForApprovalError")
  );
}

class CheckpointError extends Error {}

function getPublicChatErrorMessage(error: unknown): string {
  if (error instanceof CheckpointError) return error.message;
  if (isInvalidToolApprovalError(error)) {
    return "That approval request is no longer valid.";
  }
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

const approvalResumeSchema = z.strictObject({
  approvalId: z.string().trim().min(1).max(200),
  approved: z.boolean(),
  reason: z
    .string()
    .trim()
    .max(MAX_APPROVAL_REASON_CHARACTERS)
    .refine((reason) => !reason.includes("\u0000"))
    .optional(),
});

/** Answer given to requests of a paused step that the stored list never showed the owner. */
const UNSHOWN_APPROVAL_REASON =
  "Not shown to the owner: request at most a few writes at a time.";

/** Match the cards to the signed calls in the last step, excluding any earlier, completed steps. */
function pendingRequestIds(
  agentMessages: ChatMessageRecord["agentMessages"],
  pending: readonly PendingToolApproval[],
): string[] | null {
  if (!agentMessages?.length || !pending.length) return null;
  let index = agentMessages.length - 1;
  while (agentMessages[index]?.role === "tool") index--;
  const step = agentMessages[index];
  if (step?.role !== "assistant" || !Array.isArray(step.content)) return null;
  const calls = step.content.filter((part) => part.type === "tool-call");
  const requests = step.content.filter(
    (part) => part.type === "tool-approval-request",
  );
  const ids = requests.map((part) => part.approvalId);
  if (
    new Set(ids).size !== ids.length ||
    new Set(requests.map((request) => request.toolCallId)).size !==
      requests.length ||
    new Set(pending.map((item) => item.approvalId)).size !== pending.length ||
    new Set(calls.map((call) => call.toolCallId)).size !== calls.length
  )
    return null;
  // A step may have run reads alongside the writes that are waiting for approval.
  for (const message of agentMessages.slice(index + 1)) {
    if (message.role !== "tool") return null;
    for (const part of message.content) {
      if (
        part.type === "tool-approval-response" ||
        requests.some((request) => request.toolCallId === part.toolCallId)
      )
        return null;
    }
  }
  for (const card of pending) {
    const request = requests.find(
      (part) => part.approvalId === card.approvalId,
    );
    if (!request?.signature) return null;
    const call = calls.find((part) => part.toolCallId === request.toolCallId);
    if (
      call?.toolName !== card.tool ||
      !isDeepStrictEqual(call.input, card.input)
    )
      return null;
  }
  return ids;
}

/** Never offer a button for a step too large to fit in saved history. */
function checkedApprovals(reply: ChatReply): PendingToolApproval[] | undefined {
  const pending = parsePendingToolApprovals(reply.pendingApprovals);
  if (
    (reply.pendingApprovals?.length &&
      (!pending || !pendingRequestIds(reply.agentMessages, pending))) ||
    (reply.paused && !reply.agentMessages?.length)
  ) {
    throw new CheckpointError(
      "This step could not be saved for later. Try asking for one smaller change at a time.",
    );
  }
  return pending;
}

/**
 * Name the contract each request would change, read owner-scoped, so the approval card shows the
 * user's title rather than an id. A request for a contract the user does not own keeps no title;
 * its tool reports the contract as missing if it is approved.
 */
async function withContractTitles(
  userId: string,
  approvals: readonly PendingToolApproval[],
  known: Map<string, string | null> = new Map(),
): Promise<PendingToolApproval[]> {
  const contractIdOf = (approval: PendingToolApproval) =>
    typeof approval.input.contractId === "string" &&
    isUuid(approval.input.contractId)
      ? approval.input.contractId.toLowerCase()
      : null;
  const missing = [
    ...new Set(
      approvals
        .map(contractIdOf)
        .filter((id): id is string => id !== null && !known.has(id)),
    ),
  ];
  await Promise.all(
    missing.map(async (id) => {
      const contract = await getContractRevisionForUser(userId, id).catch(
        () => null,
      );
      known.set(id, contract?.title ?? null);
    }),
  );
  return approvals.map((approval) => {
    const id = contractIdOf(approval);
    const title = id ? known.get(id) : null;
    return title ? { ...approval, contractTitle: title } : approval;
  });
}

function mergeToolActivity(
  prior: unknown,
  next: readonly ChatToolActivity[] | undefined,
): ChatToolActivity[] {
  const merged = new Map<string, ChatToolActivity>();
  if (Array.isArray(prior)) {
    for (const item of prior) {
      if (
        isRecord(item) &&
        typeof item.id === "string" &&
        typeof item.query === "string" &&
        (item.status === "running" ||
          item.status === "complete" ||
          item.status === "error")
      ) {
        merged.set(item.id, item as ChatToolActivity);
      }
    }
  }
  for (const item of next ?? []) {
    const existing = merged.get(item.id);
    merged.set(item.id, {
      ...existing,
      ...item,
      query: item.query || existing?.query || "",
    });
  }
  return [...merged.values()];
}

function mergeContractEvidence(
  prior: ChatReply["contractEvidence"],
  next: ChatReply["contractEvidence"],
): ChatReply["contractEvidence"] {
  if (!prior?.length) return next;
  if (!next?.length) return prior;
  const merged = new Map<string, { id: string; revision: string }>();
  for (const ref of [...prior, ...next]) {
    merged.set(`${ref.id}:${ref.revision}`, ref);
  }
  return [...merged.values()];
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
  /** Pending owner-approval tool requests when the turn paused before completing. */
  pendingApprovals?: PendingToolApproval[];
  /** The turn ran out of time partway and can be continued. */
  paused?: boolean;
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
          ...(input.pendingApprovals?.length
            ? { pendingApprovals: input.pendingApprovals }
            : {}),
          ...(input.paused ? { paused: "out_of_time" } : {}),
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

const QUOTE_REPAIR_PREFIX =
  "Quotation verification failed for your previous answer.";

function formatUnverifiedQuotesFeedback(
  missing: readonly QuoteCheck[],
  contractId: string,
): string {
  const listed = missing.map((item) => `- "${item.quote}"`).join("\n");
  return [
    QUOTE_REPAIR_PREFIX,
    "The following quotation(s) were not found verbatim in the contract text:",
    fenceUntrusted(listed),
    `Call read_contract with contractId ${contractId} to inspect the exact wording (and check_quotes to verify your draft quotes), then rewrite your complete answer using only verbatim quotations from the contract text—or explain the point in plain prose without quoting text that is not in the contract. Do not apologize or mention this check; output only the corrected answer.`,
  ].join("\n\n");
}

/**
 * In-loop quotation verifier for a focused chat. Returns repair feedback when any quotation in the
 * model's answer fails checkQuotations, or null when every quotation verifies (or none are present,
 * or the contract text cannot be read).
 */
async function verifyFocusedReplyQuotations(input: {
  userId: string;
  focusContract: ChatFocusContractRecord;
  reply: string;
}): Promise<string | null> {
  try {
    const quotations = extractQuotations(input.reply);
    if (!quotations.length) return null;
    const contract = await getContractTextForUser(
      input.userId,
      input.focusContract.id,
    );
    if (!contract?.text) return null;
    const checks = checkQuotations(quotations, contract.text);
    const missing = checks.filter((check) => check.status === "not_found");
    if (!missing.length) return null;
    return formatUnverifiedQuotesFeedback(missing, input.focusContract.id);
  } catch (error) {
    console.error("Chat quotation verification failed:", error);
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
function completedReplyForClient(input: {
  reply: ChatReply;
  message: string;
  temporary: boolean;
  persisted?: boolean;
  storedMessages: ChatMessageRecord[];
  quota?: AccountQuota;
  quoteChecks?: ChatQuoteChecks | null;
  /** The thread's title is still being written and is stored after the response. */
  titlePending?: boolean;
  /** The plan this turn left (update_plan), when it changed it; null once cleared. */
  plan?: ChatPlan | null;
}): Record<string, unknown> {
  const { reply, message, temporary, persisted = true, storedMessages } = input;
  const saved =
    persisted && !temporary
      ? storedMessages.find((item) => item.role === "assistant")
      : undefined;
  const files =
    persisted && !temporary
      ? saved?.files
      : reply.files?.map(({ text: _text, ...file }) => file);

  return {
    storedMessages: storedMessages.map(toPublicChatMessage),
    message:
      !persisted && !message.trim()
        ? "This step could not be saved. Restore the chat to check its status."
        : assistantMessageForClient(
            message,
            storedMessages,
            persisted && !temporary,
          ),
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
    ...(saved?.pendingApprovals?.length
      ? { pendingApprovals: saved.pendingApprovals }
      : {}),
    ...(input.titlePending ? { titlePending: true } : {}),
    ...(saved?.paused ? { paused: saved.paused } : {}),
    ...(input.plan !== undefined ? { plan: input.plan } : {}),
    ...(temporary && reply.files?.length
      ? {
          documents: reply.files.map(
            ({ data: _data, ...document }) => document,
          ),
        }
      : {}),
    ...(files?.length ? { files } : {}),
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
    ...(reply?.pendingApprovals?.length
      ? { pendingApprovals: reply.pendingApprovals }
      : {}),
    ...(reply?.paused ? { paused: reply.paused } : {}),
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
    const isApprovalResume = isRecord(body) && body.approval !== undefined;
    // Continue resumes a saved reply that ran out of time, as an approval resumes one that waits.
    const isContinueResume = isRecord(body) && body.continue !== undefined;
    const isResume = isApprovalResume || isContinueResume;
    timings.enabled = !isTemporaryChat;
    // Search, page reading, and direct HTTP fetches are server-side invariants for authenticated
    // chats, so clients cannot disable them. Anonymous temporary chats get none of them, to protect
    // the private search quotas and to keep unauthenticated traffic off outbound fetches.
    // Contract tools follow the signed-in user, since they only ever expose that user's own files.
    const enableWebSearch = Boolean(userId);

    if (isApprovalResume && isTemporaryChat) {
      return NextResponse.json(
        { error: "Temporary chats do not support tool approvals." },
        { status: 400 },
      );
    }
    if (isContinueResume) {
      if (isTemporaryChat || isApprovalResume || !isRecord(body) || body.continue !== true)
        return NextResponse.json(
          { error: "Invalid continue request." },
          { status: 400 },
        );
      if (body.messages !== undefined)
        return NextResponse.json(
          { error: "Do not send messages with a continue request." },
          { status: 400 },
        );
    }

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

    let approvalResponse: ChatToolApprovalResponse | null = null;
    // Every answer the resumed step needs: earlier stored ones, this one, and refusals.
    let approvalResponses: ChatToolApprovalResponse[] = [];
    if (isApprovalResume) {
      if (isRecord(body) && body.messages !== undefined) {
        return NextResponse.json(
          { error: "Do not send messages with a tool approval response." },
          { status: 400 },
        );
      }
      const parsedApproval = approvalResumeSchema.safeParse(
        isRecord(body) ? body.approval : null,
      );
      if (!parsedApproval.success) {
        return NextResponse.json(
          { error: "Invalid approval response." },
          { status: 400 },
        );
      }
      approvalResponse = parsedApproval.data;
    }

    const approvalSecret =
      userId && !isTemporaryChat ? chatToolApprovalSecret() : null;
    if (isApprovalResume && !approvalSecret) {
      return NextResponse.json(
        { error: "Tool approvals are not configured." },
        { status: 400 },
      );
    }

    // Saved chats may name each turn so a retried request can't store it twice. Temporary chats
    // keep no history to match against, so they ignore the field.
    const rawTurnId =
      !isTemporaryChat && !isResume && isRecord(body)
        ? (body.turnId ?? null)
        : null;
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
      !isTemporaryChat && !isResume && isRecord(body)
        ? (body.focusContractId ?? null)
        : null;
    if (rawFocusContractId !== null && !isUuid(rawFocusContractId)) {
      return NextResponse.json(
        { error: "focusContractId must be a UUID." },
        { status: 400 },
      );
    }
    const requestedFocusId = isUuid(rawFocusContractId)
      ? rawFocusContractId.toLowerCase()
      : null;

    let conversationMessages: ChatMessage[] = [];
    let latestUserMessage: ChatMessage | null = null;
    if (!isResume) {
      const parsedMessages = isTemporaryChat
        ? parseClientChatMessages(body)
        : parseLatestClientUserMessage(body);
      if (!parsedMessages.ok) {
        return NextResponse.json(
          { error: parsedMessages.error },
          { status: parsedMessages.status },
        );
      }

      conversationMessages = parsedMessages.messages;
      latestUserMessage = conversationMessages.at(-1)!;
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
    }
    // The task option is also the client's declaration that it understands
    // the web-only acknowledgement event. Legacy requests stay request-scoped.
    const choice = isRecord(body) ? body.task : undefined;
    const compute = isRecord(body) ? body.taskCompute : undefined;
    const calendar = isRecord(body) ? body.taskCalendar : undefined;
    let calendarSelection;
    if (calendar !== undefined) {
      const { calendarSelection: schema } = await import("@/lib/chat-runs/calendar/access");
      const parsed = schema.safeParse(calendar);
      if (!parsed.success || (choice !== 30 && choice !== 60) || compute || requestedFocusId || latestUserMessage?.fileIds?.length)
        return NextResponse.json({error:"Choose a timed calendar task in a general saved chat without files or code."}, {status:400});
      calendarSelection = parsed.data;
    }
    if (compute !== undefined && (compute !== true || (choice !== 30 && choice !== 60)))
      return NextResponse.json({ error: "Choose a timed task to run code." }, { status: 400 });
    if (choice !== undefined && req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      return NextResponse.json({ error: "Send a JSON task request." }, { status: 415 });
    if (choice !== undefined &&
        (!validChoice(choice) || !userId || isTemporaryChat || isResume ||
          !turnId || !isRecord(body) || body.stream !== true)) {
      return NextResponse.json({ error: "Tasks require a saved, named, streaming turn." }, { status: 400 });
    }
    if (userId && turnId && latestUserMessage && choice !== undefined) {
      const routed = choice === "auto" && !requestedFocusId && Boolean(taskAccess(userId)?.automatic);
      const budget = choice === 30 || choice === 60 ? choice
        : routed ? suggestedBudget(latestUserMessage.content) : null;
      // Content-free routing label for "Generation timings" (scripts/short-latency-report.ts).
      // "auto-*" only when the rule ran: a `task: "auto"` turn it did not route (automatic
      // selection off, or a contract chat) carries no label.
      if (taskAccess(userId) && (choice !== "auto" || routed))
        timings.selection = choice === "short" ? "short" : routed ? (budget ? "auto-task" : "auto-short") : "task";
      if (budget) {
        if (requestedFocusId && (compute || !taskContractsEnabled(userId))) return NextResponse.json({ error: "Use a quick reply in this contract chat." }, { status: 400 });
        const { acceptRun, getRunSnapshot, RunError } = await import("@/lib/chat-runs/store");
        const { taskFailure, taskJson, taskReceipt, missingRun, eventHeaders } = await import("@/lib/chat-runs/http");
        try {
          const accepted = await acceptRun(
            { userId, threadId }, turnId, {
              text: latestUserMessage.content,
              files: (latestUserMessage.fileIds ?? []).map((id) => ({ id })),
              budgetMinutes: budget,
              ...(requestedFocusId ? { focusContractId: requestedFocusId } : {}),
              ...(compute === true ? { compute: true } : {}),
              ...(calendarSelection ? {calendar:calendarSelection}:{}),
            }, operationSignal,
          );
          if ("replay" in accepted) {
            timings.outcome = "reused";
            return new Response(JSON.stringify({ type: "done", ...toReplayedTurnResult(accepted.replay) }) + "\n",
              { headers: eventHeaders });
          }
          // Dispatch after commit even if the observer has already gone away.
          // The outbox remains due after an unavailable or ambiguous start.
          const { dispatchTask } = await import("@/lib/chat-runs/dispatch");
          await dispatchTask(accepted.id);
          const snapshot = await getRunSnapshot(userId, accepted.id);
          if (!snapshot) return missingRun();
          timings.outcome = accepted.duplicate ? "reused" : "success";
          return taskReceipt({
            id: snapshot.id, threadId: snapshot.threadId, turnId, status: snapshot.status,
          }, accepted.quota);
        } catch (error) {
          // The slot and guests come only from the composer's fields. When
          // acceptance refuses them, name the first problem and its field so
          // the composer can show it there. A retry of a turn already accepted
          // replays above, even once its slot has started.
          if (calendarSelection && error instanceof RunError && error.code === "calendar") {
            const { calendarProblem } = await import("@/lib/chat-runs/calendar/access");
            const problem = await calendarProblem(userId, calendarSelection).catch(() => null);
            if (problem) return taskJson({ error: problem.problem, field: problem.field }, 400);
          }
          return taskFailure(error);
        }
      }
    }
    let inputFiles: ChatFileInfo[] = [];
    let currentDocuments: ChatUpload[] = [];
    // Files from earlier saved turns that this turn's context reads.
    let earlierDocuments: ChatUpload[] = [];
    let persistedMessages: ChatMessageRecord[] = [];
    let pendingAssistantMessage: ChatMessageRecord | null = null;
    // The contract this turn is about, owned by the user as of this request; null when unfocused.
    let focusContract: ChatFocusContractRecord | null = null;
    // The saved chat's plan as earlier turns left it (update_plan); null for none or temporary chat.
    let threadPlan: ChatPlan | null = null;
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
      if (!release && choice !== undefined && turnId && latestUserMessage && !requestedFocusId) {
        // A lost acknowledgement can be retried after the automatic routing
        // switch changes. Never take another lease or charge on this path.
        const { getActiveRunId, getRunSnapshot, inputDigest } = await import("@/lib/chat-runs/store");
        const run = await getActiveRunId({ userId, threadId });
        if (run?.turnId === turnId) {
          const existing = await getRunSnapshot(userId, run.id);
          if (existing && inputDigest(existing.input) === inputDigest({
            text: latestUserMessage.content,
            files: (latestUserMessage.fileIds ?? []).map((id) => ({ id })),
            budgetMinutes: existing.input.budgetMinutes,
          })) {
            timings.outcome = "reused";
            const { taskReceipt } = await import("@/lib/chat-runs/http");
            return taskReceipt({ ...run, threadId: existing.threadId, status: existing.status });
          }
        }
      }
      if (!release)
        return NextResponse.json(
          { error: "A reply is already running in this chat." },
          { status: 409 },
        );
      // Read the owner-scoped thread before admission, so a missing or foreign thread costs no quota.
      // Its focus is read again under the lease, so it describes the same turns as the history: a
      // request that overlapped the turn that stored the focus sees that turn here. A named turn's
      // saved answer is read with them; it is used only once the thread and focus checks pass.
      const [recentMessages, threadFocus, savedTurn, savedPlan] =
        await timings.measure("history", () =>
          Promise.all([
            getRecentChatMessagesForThreadForUser(
              userId,
              threadId,
              isResume ? MAX_CHAT_MESSAGES : MAX_CHAT_MESSAGES - 1,
            ),
            getChatThreadFocusForUser(userId, threadId),
            turnId ? getChatTurnByTurnId(userId, threadId, turnId) : null,
            getChatThreadPlanForUser(userId, threadId),
          ]),
        );
      if (!recentMessages)
        return NextResponse.json(
          { error: "Chat thread not found" },
          { status: 404 },
        );
      threadPlan = savedPlan ?? null;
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

      if (isApprovalResume && approvalResponse) {
        // Only the newest message can wait for the owner, and only for requests it still lists
        // unanswered: an answered, abandoned or unknown request is refused before any quota.
        const lastMessage = recentMessages.at(-1);
        const pendingList =
          lastMessage?.role === "assistant"
            ? (lastMessage.pendingApprovals ?? [])
            : [];
        const target = pendingList.find(
          (item) => item.approvalId === approvalResponse!.approvalId,
        );
        const requestIds = pendingRequestIds(lastMessage?.agentMessages, pendingList);
        if (!lastMessage || !target || target.decision || !requestIds) {
          return NextResponse.json(
            { error: "No pending approval matches that approvalId." },
            { status: 409 },
          );
        }
        const decision = {
          approved: approvalResponse.approved,
          ...(approvalResponse.reason ? { reason: approvalResponse.reason } : {}),
        };
        // A step that asked for several writes resumes once each has an answer. Until then an
        // answer is only stored: nothing runs and no quota is spent.
        if (
          pendingList.some(
            (item) => item !== target && item.decision === undefined,
          )
        ) {
          const recorded = await recordChatApprovalDecisionForUser({
            userId,
            threadId,
            messageId: lastMessage.id,
            approvalId: target.approvalId,
            decision,
          });
          if (recorded.status !== "recorded")
            return NextResponse.json(
              { error: "No pending approval matches that approvalId." },
              { status: 409 },
            );
          timings.outcome = "reused";
          const result = toReplayedTurnResult(recorded.messages);
          if (isRecord(body) && body.stream === true)
            return new Response(
              `${JSON.stringify({ type: "done", ...result })}\n`,
              {
                headers: {
                  "Content-Type": "application/x-ndjson; charset=utf-8",
                  "Cache-Control": "no-cache, no-transform",
                },
              },
            );
          return NextResponse.json(result);
        }
        const listedIds = new Set(pendingList.map((item) => item.approvalId));
        approvalResponses = [
          ...pendingList.flatMap((item) =>
            item.decision && item !== target
              ? [{ approvalId: item.approvalId, ...item.decision }]
              : [],
          ),
          { approvalId: target.approvalId, ...decision },
          // Requests past the stored list's cap were never shown, so they are refused.
          ...requestIds
            .filter((id) => !listedIds.has(id))
            .map((id) => ({
              approvalId: id,
              approved: false,
              reason: UNSHOWN_APPROVAL_REASON,
            })),
        ];
        pendingAssistantMessage = lastMessage;
        persistedMessages = recentMessages;
        const earlierHistory = boundCanonicalChatHistory(
          recentMessages
            .slice(0, -1)
            .filter(
              (message) =>
                message.role === "user" || message.role === "assistant",
            )
            .map(toEarlierHistoryMessage),
          JSON.stringify(lastMessage.agentMessages ?? []).length,
        );
        conversationMessages = [
          ...earlierHistory,
          {
            role: "assistant",
            content: lastMessage.content,
            agentMessages: lastMessage.agentMessages,
            awaitingApproval: true,
            approvalResponses,
            fileIds: lastMessage.files?.map((file) => file.id),
            contractEvidence: lastMessage.contractEvidence,
            webSources: lastMessage.webSources,
          },
        ];
      } else if (isContinueResume) {
        // Only the newest reply can be continued, and only while it is still paused for time: a
        // second Continue, or one after the conversation moved on, is refused before any quota.
        const lastMessage = recentMessages.at(-1);
        if (lastMessage?.role !== "assistant" || !lastMessage.paused || !lastMessage.agentMessages?.length) {
          return NextResponse.json(
            { error: "There is no paused reply to continue in this chat." },
            { status: 409 },
          );
        }
        pendingAssistantMessage = lastMessage;
        persistedMessages = recentMessages;
        const earlierHistory = boundCanonicalChatHistory(
          recentMessages
            .slice(0, -1)
            .filter(
              (message) =>
                message.role === "user" || message.role === "assistant",
            )
            .map(toEarlierHistoryMessage),
          JSON.stringify(lastMessage.agentMessages ?? []).length,
        );
        conversationMessages = [
          ...earlierHistory,
          {
            role: "assistant",
            content: lastMessage.content,
            agentMessages: lastMessage.agentMessages,
            pausedForTime: true,
            fileIds: lastMessage.files?.map((file) => file.id),
            contractEvidence: lastMessage.contractEvidence,
            webSources: lastMessage.webSources,
          },
        ];
      } else {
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
            .map(toEarlierHistoryMessage),
          latestUserMessage!.content.length,
        );
        conversationMessages = [...canonicalMessages, latestUserMessage!];
      }

      // Load the current message's files and the earlier files its context reads in one round
      // trip. Until the current files are loaded each counts as an image, which leaves the fewest
      // image slots to earlier files; an earlier image that a current document turns out to leave
      // room for is loaded once the current files are known.
      const currentFileIds = latestUserMessage?.fileIds ?? [];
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
    const promptMessages: ChatMessage[] = [
      {
        role: "system",
        content:
          personality === "bare-llm" ? BARE_LLM_SYSTEM_PROMPT : CHAT_SYSTEM_PROMPT,
      },
      ...(isContinueResume
        ? [{ role: "system" as const, content: CONTINUE_TURN_NOTE }]
        : []),
      ...conversationMessages,
    ];

    // Start naming alongside the answer. A title ready by the time the turn is saved (within
    // TITLE_GRACE_MS of the answer) is saved in the first-turn transaction, so the client's
    // thread-list refresh sees it immediately; a later one is stored by scheduleTitle.
    // Catch here so a title failure never rejects (or creates an unhandled rejection during)
    // an otherwise successful reply.
    const namesThread =
      !isTemporaryChat &&
      !isResume &&
      persistedMessages.length === 0 &&
      latestUserMessage !== null;
    if (namesThread) detachTitle = abortWith(operationSignal, titleController);
    const generatedTitle = namesThread
      ? generateChatTitle(latestUserMessage!.content, {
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
    const verifyAnswer = checksQuotations
      ? (answer: string) =>
          verifyFocusedReplyQuotations({
            userId: userId!,
            focusContract: focusContract!,
            reply: answer,
          })
      : undefined;
    // Retrying an interrupted first turn replaces that row, so keep its recorded focus id even
    // after the contract was deleted so the thread does not lose its deleted-contract notice.
    const focusContractIdToPersist =
      focusContract?.id ??
      (persistedMessages.length === 0 ? storedFocusContractId : null);

    const enableContractWrites = Boolean(
      userId && !isTemporaryChat && approvalSecret,
    );
    // The SDK checks the signed calls before executing them. Consume the whole answered step
    // once, even when several writes run concurrently. A lost connection or failed follow-up
    // model call can then never leave an already executed approval available for a second run.
    let writeClaim: Promise<void> | undefined;
    const consumeApproval = async () => {
      if (
        !userId ||
        !pendingAssistantMessage ||
        !approvalResponse ||
        !approvalResponses.some((item) => item.approved)
      )
        throw new Error("No approved changes are pending.");
      const claimed = await updateChatAssistantMessageForUser({
        userId,
        threadId,
        messageId: pendingAssistantMessage.id,
        expected: { approvalId: approvalResponse.approvalId },
        content:
          "Your approval was received. If the reply was interrupted, check the contract before requesting the change again.",
        metadata: {
          consumedApprovalId: approvalResponse.approvalId,
          contractEvidence: pendingAssistantMessage.contractEvidence,
        },
        signal: operationSignal,
      });
      if (!claimed) throw new Error("This approval is no longer pending.");
    };
    const beforeContractWrite = () => (writeClaim ??= consumeApproval());
    // Contract titles read for this turn's approval requests, by lowercased contract id.
    const approvalTitles = new Map<string, string | null>();
    const persistCompletedOrPausedTurn = async (input: {
      reply: ChatReply;
      assistantMessage: string;
      quoteChecks: ChatQuoteChecks | null;
      pendingApprovals?: PendingToolApproval[];
      paused: boolean;
      generatedTitle: string | null;
    }): Promise<ChatMessageRecord[]> => {
      const mergedToolActivity = pendingAssistantMessage
        ? mergeToolActivity(
            pendingAssistantMessage.toolActivity,
            input.reply.toolActivity,
          )
        : input.reply.toolActivity;
      const mergedEvidence = withQuoteCheckEvidence(
        pendingAssistantMessage
          ? mergeContractEvidence(
              pendingAssistantMessage.contractEvidence,
              input.reply.contractEvidence,
            )
          : input.reply.contractEvidence,
        input.quoteChecks,
      );
      // A resumed reply (an answered approval, or Continue) replaces the paused one in place.
      if (
        pendingAssistantMessage &&
        userId &&
        (approvalResponse || isContinueResume)
      ) {
        if (writeClaim) await writeClaim;
        const updated = await updateChatAssistantMessageForUser({
          userId,
          threadId,
          messageId: pendingAssistantMessage.id,
          expected: approvalResponse
            ? writeClaim
              ? { consumedApprovalId: approvalResponse.approvalId }
              : { approvalId: approvalResponse.approvalId }
            : { pausedForTime: true },
          content: input.assistantMessage,
          generatedFiles: input.reply.files,
          signal: operationSignal,
          metadata: {
            model: input.reply.model ?? null,
            provider: input.reply.provider ?? null,
            agentMessages: input.reply.agentMessages ?? [],
            contractEvidence: mergedEvidence,
            webSources: input.reply.webSearch?.sources ?? [],
            toolActivity: mergedToolActivity ?? [],
            ...(input.quoteChecks ? { quoteChecks: input.quoteChecks } : {}),
            ...(input.pendingApprovals?.length
              ? { pendingApprovals: input.pendingApprovals }
              : {}),
            ...(input.paused ? { paused: "out_of_time" } : {}),
            ...(input.reply.files?.length
              ? {
                  files: input.reply.files.map((file) =>
                    savedChatFile(file, threadId),
                  ),
                }
              : {}),
          },
        });
        if (!updated) {
          throw new Error("The paused reply is no longer waiting to be resumed.");
        }
        return updated;
      }
      return persistChatMessages({
        userId,
        threadId,
        turnId,
        latestUserMessage: latestUserMessage!,
        assistantMessage: input.assistantMessage,
        agentMessages: input.reply.agentMessages,
        contractEvidence: mergedEvidence,
        webSources: input.reply.webSearch?.sources,
        toolActivity: mergedToolActivity,
        assistantModel: input.reply.model ?? null,
        assistantProvider: input.reply.provider ?? null,
        temporary: isTemporaryChat,
        generatedTitle: input.generatedTitle,
        inputFiles,
        generatedFiles: input.reply.files,
        focusContractId: focusContractIdToPersist,
        quoteChecks: input.quoteChecks,
        pendingApprovals: input.pendingApprovals,
        paused: input.paused,
        signal: operationSignal,
      });
    };
    // Saved chats keep a plan and can resume a reply, so only they get update_plan and the pause.
    const resumable = Boolean(userId && !isTemporaryChat);

    // The two transports share the same tools, checkpoint validation and saved reply.
    let turnSaved = false;
    // Undefined means update_plan did not run. Null means it cleared the plan.
    let latestPlan: ChatPlan | null | undefined;
    const generationOptions = (
      controller?: ReadableStreamDefaultController<Uint8Array>,
    ): NonNullable<Parameters<typeof generateChatReply>[1]> => ({
      primaryModel: selectedPrimaryModel,
      primaryImageInputSupported,
      signal: operationSignal,
      enableWebSearch,
      enableDocuments: Boolean(userId),
      documents,
      enableUrlReader: enableWebSearch,
      enableHttpFetch: enableWebSearch,
      contractsUserId: userId,
      toolSelection: chatToolSelectionEnabled() ? {
        resuming: isApprovalResume
          ? pendingAssistantMessage?.pendingApprovals?.map(({ tool }) => tool)
          : undefined,
      } : undefined,
      focusContract,
      enableContractWrites,
      beforeContractWrite,
      previousDownloadCount: pendingAssistantMessage?.files?.length,
      toolApprovalSecret: approvalSecret,
      verifyAnswer,
      recordTelemetry: !isTemporaryChat,
      onTiming: isTemporaryChat ? undefined : timings.mark,
      enableImageGeneration: modelSnapshot.imageGenerationAvailable,
      userId,
      ...(resumable
        ? {
            pauseAfterMs: CHAT_PAUSE_AFTER_MS,
            plan: {
              threadId,
              plan: threadPlan,
              onPlan: (plan) => {
                latestPlan = plan;
                if (controller && !operationSignal.aborted)
                  controller.enqueue(streamEvent({ type: "plan", plan }));
              },
            },
          }
        : {}),
    });

    const finishReply = async (reply: ChatReply) => {
      const { message, webSearch, readSources, figures } = reply;
      endGeneration();
      timings.mark("generation_complete");
      const parsedApprovals = checkedApprovals(reply);
      const pendingApprovals =
        parsedApprovals && userId
          ? await withContractTitles(userId, parsedApprovals, approvalTitles)
          : undefined;
      const awaitingApproval = Boolean(pendingApprovals?.length);
      const paused = !awaitingApproval && reply.paused === "out_of_time";
      const assistantMessage =
        awaitingApproval || paused
          ? message
          : appendWebSourcesToMessage(message, webSearch?.sources ?? [], {
              readThisTurn: readSources,
              figures,
              unmatchedFigureNotice:
                "_The source text does not show these figures directly. Check the calculations before relying on them._",
            });

      const [quoteChecks, title] = await Promise.all([
        checksQuotations && !awaitingApproval && !paused
          ? checkReplyQuotations({ userId, focusContract, reply: message })
          : null,
        timings.measure("title_wait", () =>
          titleWithin(generatedTitle, TITLE_GRACE_MS),
        ),
      ]);
      let storedMessages: ChatMessageRecord[] = [];
      let persisted = true;
      try {
        storedMessages = await timings.measure("persistence", async () =>
          persistCompletedOrPausedTurn({
            reply,
            assistantMessage,
            quoteChecks,
            pendingApprovals,
            paused,
            generatedTitle: title ?? null,
          }),
        );
        turnSaved = !isTemporaryChat;
        if (turnSaved && title === undefined && userId && namesThread)
          scheduleTitle(userId);
      } catch (error) {
        if (
          streaming &&
          (req.signal.aborted ||
            disconnect.signal.aborted ||
            isAbortError(error))
        )
          throw error;
        // Keep a generated answer visible even if it could not be saved. Only a saved
        // checkpoint may offer approval or Continue controls.
        persisted = false;
        console.error("Chat persist failed:", error);
      }
      timings.outcome = persisted ? "success" : "unpersisted";
      return completedReplyForClient({
        reply: pendingAssistantMessage
          ? {
              ...reply,
              toolActivity: mergeToolActivity(
                pendingAssistantMessage.toolActivity,
                reply.toolActivity,
              ),
            }
          : reply,
        message: assistantMessage,
        temporary: isTemporaryChat,
        persisted,
        storedMessages,
        quota,
        quoteChecks,
        titlePending: titleScheduled,
        plan: latestPlan,
      });
    };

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
          let readContracts = false;
          let approvalsShown = 0;
          let interruption: ChatTurnInterruption = "stopped";

          try {
            for await (const chunk of generateChatReplyStream(promptMessages, generationOptions(controller))) {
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

              if (chunk.type === "revision") {
                if (chunk.text) timings.mark("first_output");
                streamedText = chunk.text;
                controller.enqueue(
                  streamEvent({ type: "revision", text: chunk.text }),
                );
                continue;
              }

              if (chunk.type === "tool") {
                timings.mark("first_output");
                if (isContractToolName(chunk.activity.tool))
                  readContracts = true;
                controller.enqueue(streamEvent(chunk));
                continue;
              }

              if (chunk.type === "approval") {
                timings.mark("first_output");
                readContracts = true;
                const request = parsePendingToolApproval(chunk.request);
                if (request && userId && approvalsShown < MAX_PENDING_APPROVALS) {
                  approvalsShown++;
                  const [named] = await withContractTitles(
                    userId,
                    [request],
                    approvalTitles,
                  );
                  controller.enqueue(
                    streamEvent({ type: "approval", request: named }),
                  );
                }
                continue;
              }

              if (chunk.type === "done") {
                const completed = await finishReply(chunk.reply);
                if (req.signal.aborted || disconnect.signal.aborted) return;
                controller.enqueue(streamEvent({ type: "done", ...completed }));
                sentDone = true;
                continue;
              }

              // Every chunk is handled above. One this route does not know must end the turn as
              // an error, never settle it as a finished reply.
              chunk satisfies never;
              throw new Error("Unknown chat stream chunk.");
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
            // lease, so a retry cannot start until the interrupted turn is on record. Never
            // overwrite a pending-approval turn if its resume attempt was interrupted.
            if (
              !sentDone &&
              !turnSaved &&
              !isResume &&
              latestUserMessage &&
              userId &&
              !isTemporaryChat
            ) {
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

    const reply = await generateChatReply(promptMessages, generationOptions());
    const completed = await finishReply(reply);
    timings.mark("response_ready");
    return NextResponse.json(completed, { headers: rateLimitHeaders(quota) });
  } catch (error: unknown) {
    timings.outcome = "error";
    console.error("Chat API error:", error);
    return NextResponse.json(
      { error: getPublicChatErrorMessage(error) },
      { status: isInvalidToolApprovalError(error) ? 400 : 500 },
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
