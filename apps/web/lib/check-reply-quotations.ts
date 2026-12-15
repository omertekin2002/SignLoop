import {
  checkQuotations,
  extractQuotations,
  type ChatQuoteChecks,
} from "@/lib/chat-quote-checks";
import {
  getContractTextForUser,
  type ChatFocusContractRecord,
} from "@/lib/server-db";

/**
 * Check each quotation in a finished reply about one contract against that contract's current
 * text, as the analysis checks its quotations, but over the whole text. It makes no model call and
 * spends no quota. The text is loaded, owner-scoped and under the turn's lease, only when the turn
 * was focused and the reply quotes something. Any failure, such as the contract being deleted
 * mid-turn, gives null: the reply is then saved without checks, never failed or lost.
 *
 * The checked text and the returned revision come from the same row, so the checks always describe
 * that revision. Saved chats (the chat route) and saved tasks (chat-runs/focus-quotes.ts) share it.
 */
export async function checkReplyQuotations(input: {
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
  } catch {
    // The error may carry SQL or contract details; report only the stage.
    console.error("Chat quotation check failed.");
    return null;
  }
}
