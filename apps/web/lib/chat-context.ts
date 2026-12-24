import type { ChatMessage } from "@/lib/chat";
import {
  isChatImage,
  MAX_CHAT_DOCUMENT_CONTEXT,
  MAX_CHAT_IMAGE_CONTEXT,
  type ChatDocument,
  type ChatImage,
  type ChatUpload,
} from "@/lib/chat-files-shared";
import {
  getChatDocumentsForUser,
  type ChatMessageRecord,
} from "@/lib/server-db";

// What a chat turn tells the model besides the new message: the system prompt, earlier messages as
// history, and which of the thread's files it reads. Shared by the request-bound reply
// (app/api/chat/route.ts) and unified turns (lib/chat-turns/context.ts).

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

export function chatSystemPrompt(personality: string): string {
  return personality === "bare-llm" ? BARE_LLM_SYSTEM_PROMPT : CHAT_SYSTEM_PROMPT;
}

// Later turns read a partial reply as history; label it so the model never takes it as finished.
const INTERRUPTED_REPLY_NOTE =
  "[This reply was interrupted before it finished.]";

// Earlier steps of the same reply may already have run.
const ABANDONED_APPROVAL_NOTE =
  "[The user moved on before answering every approval request in the last step. No changes from that step were applied.]";
// A reply that ran out of time, which the user moved on from instead of continuing it.
const OUT_OF_TIME_NOTE =
  "[This reply ran out of time before it finished; the user did not continue it.]";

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
export function toEarlierHistoryMessage(message: ChatMessageRecord): ChatMessage {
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

/**
 * The current message's files and the earlier files its context reads, in one round trip; null
 * when a current file is not in the thread. Until the current files are loaded each counts as an
 * image, which leaves the fewest image slots to earlier files; an earlier image that a current
 * document turns out to leave room for is loaded once the current files are known.
 */
export async function loadContextFiles(input: {
  userId: string;
  threadId: string;
  conversationMessages: readonly ChatMessage[];
  savedMessages: readonly ChatMessageRecord[];
  currentFileIds: readonly string[];
  /** Awaited with the ids of files before anything of them is loaded. */
  beforeLoad?: (ids: readonly string[]) => Promise<void>;
}): Promise<{ current: ChatUpload[]; earlier: ChatUpload[] } | null> {
  const { userId, threadId, conversationMessages, currentFileIds } = input;
  const earlierFiles = new Map(
    input.savedMessages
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
  await input.beforeLoad?.([...currentFileIds, ...earlierIds]);
  const [current, earlier] = await Promise.all([
    currentFileIds.length
      ? getChatDocumentsForUser(userId, threadId, currentFileIds)
      : [],
    earlierIds.length
      ? getChatDocumentsForUser(userId, threadId, earlierIds)
      : [],
  ]);
  if (loadingIds.size !== current.length) return null;
  const currentFiles = new Map(current.map((file) => [file.id, file]));
  const loadedIds = new Set(earlierIds);
  const missingIds = earlierContextFileIds(
    conversationMessages,
    new Set(currentFiles.keys()),
    (id) =>
      currentFiles.has(id)
        ? isChatImage(currentFiles.get(id)!.mediaType)
        : isEarlierImage(id),
  ).filter((id) => !loadedIds.has(id));
  if (missingIds.length) await input.beforeLoad?.(missingIds);
  return {
    current,
    earlier: missingIds.length
      ? [
          ...earlier,
          ...(await getChatDocumentsForUser(userId, threadId, missingIds)),
        ]
      : earlier,
  };
}

/**
 * Choose the documents and images the turn reads, newest first within the context limits, and
 * attach each chosen image to the message that brought it.
 */
export function selectContextFiles(
  conversationMessages: readonly ChatMessage[],
  files: readonly ChatUpload[],
): { documents: ChatDocument[]; images: ChatImage[]; messages: ChatMessage[] } {
  let documentCharacters = 0;
  const documents: ChatDocument[] = [];
  const images: ChatImage[] = [];
  const documentById = new Map(files.map((file) => [file.id, file]));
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
  const messages = [...conversationMessages].reverse()
    .map(({ images: attachedImages, ...message }) => {
      const ids = message.fileIds ?? attachedImages?.map((file) => file.id) ?? [];
      const selected = message.role === "user"
        ? images.filter((image) => remainingImageIds.has(image.id) && ids.includes(image.id))
        : [];
      for (const image of selected) remainingImageIds.delete(image.id);
      return { ...message, ...(selected.length ? { images: selected } : {}) };
    }).reverse();
  return { documents, images, messages };
}
