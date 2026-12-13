// Imported by the chat client, so it must not pull runtime values from "ai" into the browser bundle.
import type { ChatMessage } from "@/lib/chat";
import { isPlainAssistantReplay } from "@repo/chat-engine/chat-history-shared";
import { MAX_CHAT_IMAGE_CONTEXT } from "@/lib/chat-files-constants";

export const MAX_CHAT_MESSAGES = 30;
export const MAX_CHAT_MESSAGE_LENGTH = 4_000;
export const MAX_CHAT_TOTAL_MESSAGE_LENGTH = 60_000;
export const MAX_CHAT_REQUEST_BODY_BYTES = 128 * 1024;
// Only authenticated requests may carry the larger temporary-document payload.
export const MAX_CHAT_DOCUMENT_REQUEST_BODY_BYTES = 3 * 1024 * 1024;
/** `{"messages":[]}`: the framing `boundTemporaryChatHistory` measures messages within. */
const MESSAGES_ENVELOPE_BYTES = JSON.stringify({ messages: [] }).length;

/**
 * Replace generated image payloads before a message is sent back to a text model or copied.
 * The chat client shows a streamed image as a browser `blob:` URL, which compacts the same way.
 */
export function compactInlineImageDataUris(text: string): string {
  return text
    .replace(
      /!\[([^\]]*)\]\(\s*(?:data:image\/[a-z0-9.+-]+;base64,[^)]+|blob:[^)\s]+\s*)\)/gi,
      (_match, alt: string) =>
        `[generated image${alt?.trim() ? `: ${alt.trim()}` : ""}]`,
    )
    .replace(
      /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{200,}/gi,
      "[generated image data]",
    );
}

/** Keep the newest canonical messages inside the same per-message and total character budgets. */
export function boundCanonicalChatHistory(
  messages: readonly ChatMessage[],
  reservedCharacters = 0,
): ChatMessage[] {
  let remainingCharacters = Math.max(
    0,
    MAX_CHAT_TOTAL_MESSAGE_LENGTH - Math.max(0, Math.trunc(reservedCharacters)),
  );
  const selected: ChatMessage[] = [];
  let includedSources = false;
  let imageCount = 0;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (selected.length >= MAX_CHAT_MESSAGES) break;
    const message = messages[index];
    if (!message || (message.role !== "user" && message.role !== "assistant"))
      continue;

    const content = compactInlineImageDataUris(message.content.trim()).slice(
      0,
      MAX_CHAT_MESSAGE_LENGTH,
    );
    if (!content) continue;
    // Receipts are server-owned dependencies of the prose (including tool-free followups that
    // inherited them). Never keep the text without them, or replacing the source contract could
    // no longer invalidate it.
    const contractEvidence = message.contractEvidence?.length
      ? message.contractEvidence
      : undefined;
    const evidenceSize = contractEvidence
      ? JSON.stringify({ contractEvidence }).length
      : 0;
    const requiredSize = content.length + evidenceSize;
    if (requiredSize > remainingCharacters) break;

    // Catalogs accumulate across turns. Only the newest retained copy is read by generation.
    const sourceSize =
      !includedSources && message.webSources?.length
        ? JSON.stringify({ webSources: message.webSources }).length
        : 0;
    const includeSources =
      sourceSize > 0 && sourceSize + requiredSize <= remainingCharacters;
    const agentMessages =
      message.agentMessages?.length &&
      !isPlainAssistantReplay(message.agentMessages)
        ? message.agentMessages
        : undefined;
    const agentStateSize = JSON.stringify({ agentMessages }).length;
    const includeAgentState =
      message.role === "assistant" &&
      agentMessages?.length &&
      agentStateSize + requiredSize + (includeSources ? sourceSize : 0) <=
        remainingCharacters;
    selected.push({
      role: message.role,
      content,
      ...(message.fileIds ? { fileIds: message.fileIds } : {}),
      ...(message.documents ? { documents: message.documents } : {}),
      ...(message.role === "user" && message.images?.length
        ? { images: message.images.slice(0, Math.max(0, MAX_CHAT_IMAGE_CONTEXT - imageCount)) }
        : {}),
      ...(includeAgentState
        ? {
            agentMessages,
          }
        : {}),
      ...(includeSources ? { webSources: message.webSources } : {}),
      ...(contractEvidence ? { contractEvidence } : {}),
    });
    imageCount += selected.at(-1)?.images?.length ?? 0;
    if (includeSources) includedSources = true;
    remainingCharacters -=
      requiredSize +
      (includeAgentState ? agentStateSize : 0) +
      (includeSources ? sourceSize : 0);
  }

  return selected.reverse();
}

/** Bound history for transport; the runtime retains the full text for display. */
export function boundTemporaryChatHistory(
  messages: readonly ChatMessage[],
): ChatMessage[] {
  const latest = messages.at(-1);
  if (!latest) return [];
  // Never silently truncate the user's new request; server validation gives a useful error.
  const history = boundCanonicalChatHistory(
    messages.slice(-MAX_CHAT_MESSAGES, -1),
    latest.content.length,
  );
  // Reserve visual context for the newest user turn before keeping earlier images.
  let imageSlots = MAX_CHAT_IMAGE_CONTEXT - (latest.images?.length ?? 0);
  for (const message of [...history].reverse()) {
    if (!message.images) continue;
    message.images = message.images.slice(0, Math.max(0, imageSlots));
    imageSlots -= message.images.length;
  }
  const encoder = new TextEncoder();
  const result = [...history, latest];
  const maxBytes = result.some((message) => message.documents?.length || message.images?.length)
    ? MAX_CHAT_DOCUMENT_REQUEST_BODY_BYTES
    : MAX_CHAT_REQUEST_BODY_BYTES;
  // Measure each message once. `JSON.stringify({ messages })` is the ASCII framing
  // `{"messages":[` + `]}` around the messages' own JSON joined by commas, so its UTF-8 size is
  // their sizes plus the framing; well-formed JSON.stringify escapes lone surrogates, so no
  // multi-byte sequence spans two messages.
  const sizes = result.map(
    (message) => encoder.encode(JSON.stringify(message)).byteLength,
  );
  let bytes =
    MESSAGES_ENVELOPE_BYTES +
    sizes.reduce((total, size) => total + size, 0) +
    result.length -
    1;
  let start = 0;
  // Reserve framing space for thread/mode fields and account for Unicode and JSON escaping.
  while (result.length - start > 1 && bytes > maxBytes - 2048) {
    bytes -= sizes[start]! + 1;
    start += 1;
  }
  return start ? result.slice(start) : result;
}
