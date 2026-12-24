import { CHAT_PAUSE_AFTER_MS } from "@repo/chat-engine/chat";
import { fenceUntrusted } from "@repo/chat-engine/chat-tools";
import type { ChatGenerationOptions } from "@/lib/chat";
import type { PendingToolApproval } from "@/lib/chat-approval";
import { chatToolSelectionEnabled } from "@/lib/chat-engine-config";
import {
  checkQuotations,
  extractQuotations,
  type QuoteCheck,
} from "@/lib/chat-quote-checks";
import {
  getContractTextForUser,
  type ChatFocusContractRecord,
} from "@/lib/server-db";

/** What one turn knows about itself; the engine options below follow from it. */
export type ChatTurnGeneration = Pick<
  ChatGenerationOptions,
  | "primaryModel"
  | "primaryImageInputSupported"
  | "signal"
  | "enableWebSearch"
  | "documents"
  | "beforeContractWrite"
  | "previousDownloadCount"
  | "documentAccess"
  | "onTiming"
  | "enableImageGeneration"
> & {
  /** The signed-in owner, or null for a signed-out visitor. */
  userId: string | null;
  /** A temporary chat is never saved: no writes, plan, pause, quotation check or telemetry. */
  temporary: boolean;
  /** The chat holds a unified turn, whose content is never traced, so neither is its replay. */
  restricted?: boolean;
  focusContract: ChatFocusContractRecord | null;
  /** Signs approval requests. Without it the contract write tools stay off. */
  approvalSecret: string | null;
  /** The approvals this turn resumes from, whose tools must stay on the menu. */
  resumingApprovals?: readonly PendingToolApproval[];
  plan: NonNullable<ChatGenerationOptions["plan"]>;
};

/** Only a saved chat about one of the user's contracts has its reply's quotations checked. */
export function checksReplyQuotations(turn: {
  userId: string | null;
  temporary: boolean;
  focusContract: ChatFocusContractRecord | null;
}): boolean {
  return Boolean(turn.userId && !turn.temporary && turn.focusContract);
}

/** The engine options of one chat turn, the same for every transport that runs it. */
export function chatGenerationOptions(
  turn: ChatTurnGeneration,
): ChatGenerationOptions {
  const { userId, temporary, focusContract, approvalSecret } = turn;
  return {
    primaryModel: turn.primaryModel,
    primaryImageInputSupported: turn.primaryImageInputSupported,
    signal: turn.signal,
    enableWebSearch: turn.enableWebSearch,
    enableDocuments: Boolean(userId),
    documents: turn.documents,
    enableUrlReader: turn.enableWebSearch,
    enableHttpFetch: turn.enableWebSearch,
    contractsUserId: userId,
    toolSelection: chatToolSelectionEnabled()
      ? { resuming: turn.resumingApprovals?.map(({ tool }) => tool) }
      : undefined,
    focusContract,
    enableContractWrites: Boolean(userId && !temporary && approvalSecret),
    beforeContractWrite: turn.beforeContractWrite,
    previousDownloadCount: turn.previousDownloadCount,
    ...(turn.documentAccess ? { documentAccess: turn.documentAccess } : {}),
    toolApprovalSecret: approvalSecret,
    verifyAnswer: checksReplyQuotations(turn)
      ? (answer) =>
          verifyFocusedReplyQuotations({
            userId: userId!,
            focusContract: focusContract!,
            reply: answer,
          })
      : undefined,
    recordTelemetry: !temporary && !turn.restricted,
    onTiming: temporary ? undefined : turn.onTiming,
    enableImageGeneration: turn.enableImageGeneration,
    userId,
    // Saved chats keep a plan and can resume a reply, so only they get update_plan and the pause.
    ...(userId && !temporary
      ? { pauseAfterMs: CHAT_PAUSE_AFTER_MS, plan: turn.plan }
      : {}),
  };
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
