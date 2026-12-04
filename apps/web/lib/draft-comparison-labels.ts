import type { FactChange, FactSide } from "@/lib/draft-comparison";

/**
 * The wording "Changes since ‹title›" (`components/draft-comparison-section.tsx`) and the brief's
 * "Changes from the earlier draft" (`lib/analysis-brief.ts`) share, so both say the same thing.
 */

/** What a comparison always says about itself, so nobody reads it as a redline. */
export const NOT_A_REDLINE =
  "Comparison of the two stored analyses, not a line-by-line redline of the text.";

export const PARTIAL_COMPARISON = "Partial comparison";
export const PARTIAL_COMPARISON_DETAIL =
  "This comparison may miss changes. Check the notes below before relying on it.";

/** A side whose analysis describes an earlier version of its text. */
export function staleSideNote(title: string): string {
  return `${title}'s analysis is out of date. Re-run its analysis before relying on this comparison.`;
}

/** A side whose analysis has no verified source revision. */
export function unsourcedSideNote(title: string): string {
  return `${title}'s analysis has no verified source, so its quotations could not be checked.`;
}

export const SAME_TEXT_NOTE = "Both analyses read the same text.";

/** The comparison's groups: a title, and what the group means when that needs saying. */
export const COMPARISON_GROUPS = {
  findingsTextRemoved: {
    title: "Quotation removed from the text",
    description:
      "The earlier draft's quoted wording for these findings is no longer in this draft's text.",
  },
  findingsNotReflagged: {
    title: "Not flagged this time",
    description:
      "This draft's analysis didn't flag these again. That isn't evidence of a fix: the quoted wording is still in the text, or the finding had no verified quotation.",
  },
  findingsNew: { title: "New in this draft" },
  findingsChanged: {
    title: "Changed",
    description:
      "The same kind of finding on both drafts, with a different quotation, severity or explanation.",
  },
  findingsAmbiguous: {
    title: "Couldn't be matched",
    description:
      "Both drafts have several findings of this kind, so none of them could be paired without guessing.",
  },
  factsChanged: { title: "Changed value" },
  factsAdded: { title: "Only in this draft's analysis" },
  factsRemoved: { title: "Only in the earlier draft's analysis" },
  factsWordingChanged: {
    title: "Same value, reworded clause",
    description:
      "The value is the same, but the earlier draft's quoted wording is no longer in this draft's text.",
  },
  questionsNew: { title: "New questions" },
  questionsNoLongerAsked: { title: "No longer asked" },
  unclearTextRemoved: {
    title: "Quotation removed from the text",
    description:
      "The earlier draft's quoted wording for these items is no longer in this draft's text.",
  },
  unclearNoLongerListed: {
    title: "Not listed as Unclear this time",
    description:
      "The quoted wording is still in this draft's text, but this draft's analysis doesn't list these under Unclear. Check the item in this draft's analysis before relying on it.",
  },
  unclearNew: { title: "New in this draft" },
} as const satisfies Record<string, { title: string; description?: string }>;

/** The label of a decision recorded on the earlier draft's item: the person's own, never this draft's. */
export const EARLIER_DECISION = "Your decision on the earlier draft:";

export const FACT_LABELS: Record<FactChange["kind"], string> = {
  notice: "Notice period",
  renewal: "Renewal",
  payment: "Payment",
  term: "Term",
  fee: "Fee",
  penalty: "Cancellation penalty",
  obligation: "Obligation",
  "key-date": "Key date",
};

/** One side's value of a compared fact, in words, or null when that side doesn't state it. */
export function factValue(change: FactChange, side: "before" | "after"): string | null {
  const value = (change[side] as FactSide<unknown> | null)?.value;
  if (!value) return null;
  switch (change.kind) {
    case "notice": {
      const notice = change[side]!.value;
      return notice.text ?? (notice.days !== null ? `${notice.days} days` : null);
    }
    case "renewal": {
      const renewal = change[side]!.value;
      return (
        [
          renewal.autoRenew === true
            ? "Renews automatically"
            : renewal.autoRenew === false
              ? "Does not renew automatically"
              : null,
          renewal.period,
        ]
          .filter(Boolean)
          .join(" · ") || null
      );
    }
    case "payment": {
      const payment = change[side]!.value;
      return [payment.amount, payment.frequency].filter(Boolean).join(" · ") || null;
    }
    case "term": {
      const term = change[side]!.value;
      return (
        [
          term.start ? `Starts ${term.start}` : null,
          term.end ? `Ends ${term.end}` : null,
          term.minimumTerm ? `Minimum term ${term.minimumTerm}` : null,
        ]
          .filter(Boolean)
          .join(" · ") || null
      );
    }
    case "key-date": {
      const keyDate = change[side]!.value;
      return keyDate.type ? `${keyDate.type}: ${keyDate.date}` : keyDate.date;
    }
    default:
      return change[side]!.value.text;
  }
}
