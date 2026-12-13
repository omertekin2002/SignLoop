import type {
  ClarifyUnclearAttribution,
  ClarifyUnclearKind,
} from "@/lib/analysis-clarify";
import { citationForReport } from "@/lib/source-citation-types";

/**
 * SignLoop's own clarification draft for one Unclear attribution: a fixed template, filled only
 * with the item's verified quotation and the report's stored `parties`. It is not the analysis's
 * text and never joins its draft emails.
 */
export type UnclearClarificationDraft = {
  subject: string;
  /** An editable message holding the verified quotation exactly as stored. */
  body: string;
  /** The one question it asks, as both briefs list it under the item. */
  question: string;
};

/** The caption naming the draft as SignLoop's, on the page and in tests. */
export const UNCLEAR_CLARIFICATION_LABEL =
  "Drafted by SignLoop from a fixed template, not by the analysis. Check and edit it before you send it. Edits stay in this browser and aren't saved. Not legal advice.";

/** The prefix of the brief's sub-line under each Unclear item. */
export const UNCLEAR_CLARIFICATION_BRIEF_LABEL = "Question to send (SignLoop's template)";

const QUESTIONS: Record<ClarifyUnclearKind, string> = {
  obligation: "Which party is responsible for this?",
  payment: "Which party pays this, and to whom?",
  fee: "Which party pays this fee?",
  penalty: "Which party pays this penalty?",
  "exit-right": "Which party holds this right to end the agreement?",
};

const SUBJECTS: Record<ClarifyUnclearKind, string> = {
  obligation: "Question before signing: who is responsible for this obligation",
  payment: "Question before signing: who pays this payment, and to whom",
  fee: "Question before signing: who pays this fee",
  penalty: "Question before signing: who pays this penalty",
  "exit-right": "Question before signing: who holds this right to end the agreement",
};

/** The report's stored parties, trimmed and de-duplicated, in stored order. */
function storedParties(report: unknown): string[] {
  const parties =
    report && typeof report === "object"
      ? (report as Record<string, unknown>).parties
      : undefined;
  if (!Array.isArray(parties)) return [];
  return [
    ...new Set(
      parties
        .filter((party): party is string => typeof party === "string")
        .map((party) => party.replace(/\s+/g, " ").trim())
        .filter(Boolean),
    ),
  ];
}

/** The parties as choices: "A, B or both" for two, "A, B, C or more than one of them" beyond. */
function partyChoices(parties: string[]): string | null {
  if (parties.length < 2) return null;
  return `${parties.join(", ")} or ${parties.length === 2 ? "both" : "more than one of them"}`;
}

/**
 * SignLoop's editable clarification draft for one Unclear item, or null when its quotation does
 * not resolve to a verified citation for this contract (the item's paraphrased value is never
 * offered as a quotation).
 *
 * Pure and deterministic: it reads only the item's kind and reference, the report's verified
 * citation for that reference and its stored `parties`. It takes no confirmed party, decision or
 * note, calls no model and adds no date, so it is the same for every reader of the same report.
 */
export function unclearClarificationDraft(
  item: Pick<ClarifyUnclearAttribution, "kind" | "ref">,
  report: unknown,
  contractId: string,
): UnclearClarificationDraft | null {
  const question = QUESTIONS[item.kind];
  if (!question) return null;
  const quote = citationForReport(report, contractId, item.ref)?.quote;
  if (typeof quote !== "string" || !quote.trim()) return null;

  const choices = partyChoices(storedParties(report));
  const ask = choices
    ? `Could you confirm whether it is ${choices}, and name that party in the clause?`
    : "Could you confirm which party it is, and name that party in the clause?";

  const body = [
    "Hello,",
    "",
    "I'm reviewing the draft agreement before signing, and I couldn't tell from this clause which party it applies to:",
    "",
    `"${quote}"`,
    "",
    `${question} ${ask}`,
    "",
    "Thank you.",
  ].join("\n");

  return { subject: SUBJECTS[item.kind], body, question };
}
