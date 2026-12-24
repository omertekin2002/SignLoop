import { appendWebSourcesToMessage } from "@repo/chat-engine/web-citations";
import type { ChatReply } from "@/lib/chat";
import { checksReplyQuotations } from "@/lib/chat-generation-options";
import type { ChatQuoteChecks } from "@/lib/chat-quote-checks";
import { checkReplyQuotations } from "@/lib/check-reply-quotations";
import type { ChatFocusContractRecord } from "@/lib/server-db";

/**
 * The saved text of a reply, with its web sources, and its quotation checks. A reply that waits
 * for an approval or paused for time is `unfinished`: it keeps its own words and is not checked.
 */
export async function finishReplyContent(input: {
  reply: ChatReply;
  unfinished: boolean;
  userId: string | null;
  temporary: boolean;
  focusContract: ChatFocusContractRecord | null;
}): Promise<{ assistantMessage: string; quoteChecks: ChatQuoteChecks | null }> {
  const { message, webSearch, readSources, figures } = input.reply;
  if (input.unfinished) return { assistantMessage: message, quoteChecks: null };
  return {
    assistantMessage: appendWebSourcesToMessage(
      message,
      webSearch?.sources ?? [],
      {
        readThisTurn: readSources,
        figures,
        unmatchedFigureNotice:
          "_The source text does not show these figures directly. Check the calculations before relying on them._",
      },
    ),
    quoteChecks: checksReplyQuotations(input)
      ? await checkReplyQuotations({
          userId: input.userId,
          focusContract: input.focusContract,
          reply: message,
        })
      : null,
  };
}

/**
 * Record the checked contract revision in `contractEvidence` whenever a quotation matched it, so
 * replay invalidation and contract-deletion scrubbing catch focused replies even when the model
 * echoed contract text without calling `read_contract`.
 */
export function withQuoteCheckEvidence(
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
