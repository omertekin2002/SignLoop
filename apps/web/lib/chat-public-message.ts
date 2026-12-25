import type { ChatMessageRecord } from "@/lib/server-db";

/**
 * Saved chats rewrite generated images to attachment URLs while persisting. The finished reply
 * the browser keeps should be that stored text. A failed persist, or a temporary chat that never
 * persists, still has to show the drafted reply — that is where the image bytes live.
 */
export function assistantMessageForClient(
  drafted: string,
  storedMessages: readonly { role: string; content: string }[],
  persisted: boolean,
): string {
  if (!persisted) return drafted;
  for (let index = storedMessages.length - 1; index >= 0; index -= 1) {
    const message = storedMessages[index];
    if (message?.role === "assistant" && message.content) return message.content;
  }
  return drafted;
}

/** Keep agent replay state on the server; the UI only needs the answer and tool activity. */
export function toPublicChatMessage(message: ChatMessageRecord) {
  return {
    id: message.id,
    threadId: message.threadId,
    role: message.role,
    content: message.content,
    position: message.position,
    createdAt: message.createdAt,
    model: message.model,
    provider: message.provider,
    toolActivity: message.toolActivity,
    ...(message.files?.length ? { files: message.files } : {}),
    ...(message.refs?.length ? { refs: message.refs } : {}),
    ...(message.computation ? { computation: message.computation } : {}),
    ...(message.taskDetails ? { taskDetails: message.taskDetails } : {}),
    // A reloaded thread needs the turn id to retry an interrupted turn, and the flag to mark it.
    ...(message.turnId ? { turnId: message.turnId } : {}),
    ...(message.interrupted ? { interrupted: message.interrupted } : {}),
    // A focused reply's quotation checks, so they survive a reload.
    ...(message.quoteChecks ? { quoteChecks: message.quoteChecks } : {}),
    // Pending owner-approval requests, so the approval card survives a reload.
    ...(message.pendingApprovals?.length
      ? { pendingApprovals: message.pendingApprovals }
      : {}),
    // How a unified turn ended, its progress notes, and "Keep working" when it may be used.
    ...(message.turn ? { turn: message.turn } : {}),
    // A reply that ran out of time, so Continue survives a reload.
    ...(message.paused ? { paused: message.paused } : {}),
    // A reply continued as a background task, so "Continue in background" is not offered again
    // once that task ended without an answer.
    ...(message.escalated ? { escalated: message.escalated } : {}),
  };
}
