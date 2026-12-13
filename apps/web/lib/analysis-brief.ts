import type { AnalysisResult } from "@/lib/schemas";
import { formatNoticePeriod, isNoticePeriodStated } from "@/lib/notice-period";
import { formatAutoRenew, isRenewalStated } from "@/lib/renewal";
import { isPaymentStated } from "@/lib/payment";
import { isTermStated } from "@/lib/term";
import {
  LISTED_EXIT_RIGHTS,
  LISTED_FEES,
  LISTED_OBLIGATIONS,
  LISTED_PENALTIES,
  listedCitationRef,
  type KnownListedFact,
} from "@/lib/listed-citations";
import { keyDateCitationRef } from "@/lib/key-date-citations";
import {
  EXIT_RIGHTS_HEADING,
  EXIT_RIGHTS_NOTE,
  exitRightHolderLine,
  listedExitRights,
} from "@/lib/exit-rights";
import {
  OBLIGATION_OWNER_LEGACY_NOTE,
  OBLIGATION_OWNER_NOTE,
  groupObligationsByParty,
  obligationGroupsNote,
  obligationOwnerLabel,
  recordsObligationOwners,
  storedObligationOwner,
  type ListedObligation,
} from "@/lib/obligation-attribution";
import {
  anyListedPartiesLine,
  listedPartiesLine,
  type PaidListedFact,
  PAYMENT_PARTIES_NOTE,
  paymentPartiesLine,
  paymentPartiesNotePlacement,
} from "@/lib/payment-parties";
import {
  clarifyBeforeSigning,
  type ClarifyChecklist,
  KEY_DATE_LABELS,
  NO_VERIFIED_QUOTATION,
  NOT_SPECIFIED,
  quotationStatusLine,
  UNCLEAR_ATTRIBUTIONS_HEADING,
  UNCLEAR_KIND_LABELS,
  UNCLEAR_KIND_SECTIONS,
} from "@/lib/analysis-clarify";
import {
  UNCLEAR_CLARIFICATION_BRIEF_LABEL,
  unclearClarificationDraft,
} from "@/lib/unclear-clarification";
import { regionalComparisonsView } from "@/lib/regional-comparisons";
import { projectDifferenceCitationRef } from "@/lib/project-difference-citations";
import {
  PROJECT_DIFFERENCES_EMPTY,
  PROJECT_DIFFERENCES_HEADING,
  PROJECT_DIFFERENCES_NOTE,
  PROJECT_QUOTATION_LABEL,
  projectDifferencesUnverifiedLine,
  projectDifferencesView,
} from "@/lib/project-differences-view";
import {
  PROJECT_CONTEXT_DELETED_MARKER,
  PROJECT_CONTEXT_HEADING,
  PROJECT_CONTEXT_NOTE,
  projectContextChangeCaution,
  projectContextChangeToShow,
  projectContextNotReadLine,
  projectContextReadLabel,
  projectContextTypeLabel,
  projectContextUsed,
  projectDocumentRemoved,
  removedProjectDocumentIds,
  type ProjectContextChange,
} from "@/lib/project-context-used";
import {
  YOUR_SIDE_HEADING,
  YOUR_SIDE_NOTE,
  buildYourSide,
  type YourSideItem,
} from "@/lib/your-side";
import {
  citationForReport,
  JURISDICTION_CITATION,
  NOTICE_CITATION,
  PAYMENT_CITATION,
  RENEWAL_CITATION,
  SourceRevisionSchema,
  TERM_CITATION,
  type CitationRef,
} from "@/lib/source-citations";
import {
  analysisSourceRevision,
  clarifyChecklistKeys,
  matchClarifyDecisions,
  type ClarifyChecklistKeys,
  type ClarifyDecisionRef,
} from "@/lib/clarify-keys";
import {
  CLARIFY_DECISION_STATE_LABELS,
  type ClarifyDecisionState,
} from "@/lib/clarify-decisions";
import type {
  AttributionMove,
  ChecklistItemRef,
  DraftComparison,
  DraftComparisonSideSummary,
  FactChange,
  FindingSide,
  UnclearSide,
} from "@/lib/draft-comparison";
import {
  ATTRIBUTION_MOVE_LABELS,
  ATTRIBUTION_MOVES_HEADING,
  ATTRIBUTION_MOVES_NOTE,
  attributionMoveLabel,
  COMPARISON_GROUPS,
  EARLIER_DECISION,
  FACT_LABELS,
  factValue,
  NOT_A_REDLINE,
  PARTIAL_COMPARISON,
  PARTIAL_COMPARISON_DETAIL,
  SAME_TEXT_NOTE,
  staleSideNote,
  unsourcedSideNote,
} from "@/lib/draft-comparison-labels";
import { formatDate, isRecord } from "@/lib/utils";

/** The stored disclaimer's schema default, for reports saved without one. */
const DEFAULT_DISCLAIMER = "This is an AI analysis, not legal advice.";

/**
 * One of the person's stored decisions on a "Before you sign" item, as the decisions API returns it
 * (`StoredClarifyDecision` in `components/clarify-decisions.tsx`); only what the brief shows.
 */
export type BriefDecision = ClarifyDecisionRef & {
  state: ClarifyDecisionState;
  reason: string;
  /** The item's wording when the decision was saved, shown once the item is gone. */
  itemLabel: string;
  updatedAt: string | Date;
};

/** The contract's decisions, or why they are not available. */
export type BriefDecisions =
  | { status: "loaded"; decisions: readonly BriefDecision[] }
  | { status: "loading" }
  | { status: "error" };

/**
 * The comparison of this contract's latest analysis with an earlier draft's
 * (`GET /api/contracts/:id/compare`), or why it is not available. `unavailable` means the earlier
 * draft was deleted or has no analysis.
 */
export type BriefComparison =
  | { status: "loaded"; earlierTitle: string | null; comparison: DraftComparison }
  | { status: "loading" | "error" | "unavailable"; earlierTitle?: string | null };

export type AnalysisBriefInput = {
  /** What the contract page already holds; `id` checks that citations belong to this contract. */
  contract: {
    id: string;
    title?: string | null;
    status?: string | null;
    extractionWarning?: string | null;
  };
  analysis: {
    createdAt?: string | Date | null;
    riskBadge?: string | null;
    resultJson?: Partial<AnalysisResult> | null;
  };
  /** True when a newer analysis of this contract exists. */
  historical?: boolean;
  /** IANA zone for dates; the runtime's local zone when omitted, as the page shows them. */
  timeZone?: string;
  /**
   * The person's own decisions on the checklist's items, listed under "Your decisions" after
   * "Before you sign". Left out, the brief has no such section.
   */
  decisions?: BriefDecisions;
  /**
   * What changed since an earlier draft, listed under "Changes from the earlier draft" after the
   * person's decisions. Left out, the brief has no such section.
   */
  comparison?: BriefComparison;
  /**
   * The party the person confirmed, when the latest analysis still lists it (`listedConfirmedParty`):
   * the identity section names it and the obligations are grouped by it, as on the page. Left out
   * or null, the brief is unchanged.
   */
  party?: string | null;
  /**
   * True only when the brief is made from the contract's latest analysis. With `party`, the brief
   * then adds "Your side" after Jurisdiction (`buildYourSide`). `party` is passed for an earlier
   * analysis too, so this flag, not `historical`, decides; left out, the brief is unchanged.
   */
  latest?: boolean;
  /**
   * How the project's documents changed since the latest analysis read them (the contract's
   * `projectContextChange`). Used only with `latest`: "Project context used" then carries the
   * caution and marks each deleted document, and "Against your project" marks the project
   * quotations from them. Left out or null, the brief is unchanged.
   */
  projectContextChange?: ProjectContextChange | null;
  /**
   * True only for the public `/sample` page's fixed analysis of a fictional agreement: the brief
   * then says so after its identity list, names the party as chosen on that page rather than
   * confirmed, closes with the sample's export line and is saved as `signloop-sample-brief-…`.
   * Left out, the brief is unchanged.
   */
  sample?: boolean;
};

/** The notice a sample brief carries after its identity list. */
export const SAMPLE_BRIEF_NOTICE =
  "**Fictional sample.** Every name and clause is invented. This brief was built in your browser from SignLoop's fixed sample analysis; nothing was uploaded or saved, and no model ran. It is not legal advice.";

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function texts(values: unknown): string[] {
  return Array.isArray(values)
    ? values.map(text).filter((value): value is string => value !== null)
    : [];
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

// Backslash escapes work for every ASCII punctuation character in CommonMark. These are the ones
// that can start emphasis, code, links, HTML, tables, strikethrough or math anywhere in a line.
const INLINE_SIGNIFICANT = /[\\`*_[\]<>#|~$]/g;

/** One line of contract or model text, made inert wherever it lands in the brief. */
function escapeLine(line: string): string {
  return (
    line
      // Leading indentation would start a code block inside a quote or list item.
      .trimStart()
      .replace(INLINE_SIGNIFICANT, "\\$&")
      // An entity such as &copy; would render as a different character.
      .replace(/&(?=#?[a-z0-9]+;)/gi, "\\&")
      // A line that opens with a list marker or a setext underline changes the block structure.
      .replace(/^([-+=])/, "\\$1")
      .replace(/^(\d+)([.)])/, "$1\\$2")
  );
}

/** Text placed on one line: a heading, a list item, or after a label. */
function inline(value: string): string {
  return escapeLine(value.replace(/\s+/g, " ").trim());
}

function blockquote(value: string): string[] {
  return value
    .trim()
    .split(/\r\n?|\n/)
    .map((line) => (line.trim() ? `> ${escapeLine(line)}` : ">"));
}

/** A fence longer than any backtick run in the text, so the text cannot close it. */
function fenced(value: string): string[] {
  const longestRun = Math.max(
    0,
    ...(value.match(/`+/g) ?? []).map((run) => run.length),
  );
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return [`${fence}text`, ...value.trim().split(/\r\n?|\n/), fence];
}

function slug(value: string): string {
  return (
    value
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 60)
      .replace(/^-+|-+$/g, "") || "contract"
  );
}

/**
 * The quotation behind a finding or the governing-law proposal. It counts as verified only when
 * the page would offer it as a source match: a verified citation for this contract and for the
 * revision the report was analysed against. A model proposal without one is shown as unverified.
 */
function quotation(
  result: Partial<AnalysisResult>,
  contractId: string,
  ref: CitationRef,
  cited: unknown,
): string[] {
  const verified = citationForReport(result, contractId, ref);
  if (verified) {
    return [
      "**Verified quotation** (matched in the extracted contract text; this confirms the wording, not the interpretation):",
      "",
      ...blockquote(verified.quote),
    ];
  }
  const proposed = text(record(record(cited).evidence).quote);
  return proposed
    ? [
        "**Unverified quotation** (proposed by the analysis, not matched in the extracted contract text):",
        "",
        ...blockquote(proposed),
      ]
    : [];
}

function bulletList(values: string[], indent = ""): string[] {
  return values.map((value) => `${indent}- ${inline(value)}`);
}

function labelled(label: string, value: string | null): string {
  return `- **${label}:** ${value === null ? NOT_SPECIFIED : inline(value)}`;
}

function identitySection(input: AnalysisBriefInput, title: string): string[] {
  const result = input.analysis.resultJson ?? {};
  const risk =
    text(input.analysis.riskBadge) ?? text(result.risk_badge) ?? "UNKNOWN";
  const revision = SourceRevisionSchema.safeParse(record(result.source).revision);
  const lines = [
    `# Decision brief: ${inline(title)}`,
    "",
    labelled("Contract", title),
    labelled(
      "Analyzed",
      formatDate(input.analysis.createdAt, "MMM d, yyyy HH:mm", "", input.timeZone) ||
        "Unknown date",
    ),
    `- **Risk level:** ${inline(risk)}`,
  ];
  if (input.party) {
    lines.push(
      `- **Your party:** ${inline(input.party)} (${input.sample ? "chosen on the sample page" : "confirmed by you"})`,
    );
  }
  // The schema restricts a revision to "sha256:" and hex digits, so a code span is safe.
  if (revision.success) lines.push(`- **Source revision:** \`${revision.data}\``);
  if (input.sample) lines.push("", SAMPLE_BRIEF_NOTICE);
  if (input.contract.status !== "ANALYZED") {
    lines.push(
      "",
      "**Outdated analysis.** This analysis uses older evidence. The contract or project context has changed; analyze again for a current result.",
    );
  }
  if (input.historical) {
    lines.push(
      "",
      "**Earlier analysis.** A newer analysis of this contract exists.",
    );
  }
  return lines;
}

function coverageSection(
  extractionWarning: string | null,
  reportNotices: string[],
): string[] {
  const lines = ["## Coverage", ""];
  if (extractionWarning) {
    lines.push(`- **Text extraction:** ${inline(extractionWarning)}`);
  }
  if (reportNotices.length) {
    lines.push("- **Analysis coverage:**", ...bulletList(reportNotices, "  "));
  }
  if (!extractionWarning && !reportNotices.length) {
    lines.push("No extraction or coverage notices were recorded for this analysis.");
  }
  return lines;
}

/**
 * "Project context used": the project documents the analysis read as background and how much of
 * each, from its stored record. Empty (and left out) when the analysis has no record to show, so a
 * brief without one is unchanged. With `change` (the latest analysis only), it adds after its note
 * the caution that the project's documents changed since and marks each deleted document; an analysis
 * that read none of them then gets the section for the caution alone.
 */
function projectContextSection(
  result: Partial<AnalysisResult>,
  change: ProjectContextChange | null,
): string[] {
  const record = projectContextUsed(result);
  const caution = change
    ? projectContextChangeCaution(change, {
        readDocuments: Boolean(record?.documents.length),
        rerun: false,
      })
    : null;
  if (!record) return caution ? [`## ${PROJECT_CONTEXT_HEADING}`, "", caution] : [];
  const removed = removedProjectDocumentIds(change);
  return [
    `## ${PROJECT_CONTEXT_HEADING}`,
    "",
    PROJECT_CONTEXT_NOTE,
    "",
    ...(caution ? [caution, ""] : []),
    ...record.documents.map(
      (document) =>
        `- **${inline(document.title)}** (${inline(projectContextTypeLabel(document.documentType))}): ${projectContextReadLabel(document)}${projectDocumentRemoved(removed, document) ? ` ${PROJECT_CONTEXT_DELETED_MARKER}` : ""}`,
    ),
    ...(record.notRead ? [`- ${projectContextNotReadLine(record.notRead)}`] : []),
  ];
}

function jurisdictionSection(
  result: Partial<AnalysisResult>,
  contractId: string,
): string[] {
  const ranWith = text(result.comparison_jurisdiction);
  const proposed = text(record(result.proposed_jurisdiction).jurisdiction);
  const lines = ["## Jurisdiction", ""];
  if (ranWith) {
    lines.push(`**Confirmed:** ${inline(ranWith)} (confirmed when this analysis ran).`);
    if (proposed && proposed !== ranWith) {
      lines.push("", `The governing-law clause names ${inline(proposed)}.`);
    }
  } else if (proposed) {
    lines.push(
      `**Proposed, not confirmed:** ${inline(proposed)}, named by the governing-law clause.`,
    );
  } else {
    lines.push("**Not confirmed.** No jurisdiction was confirmed when this analysis ran.");
  }
  if (proposed) {
    const quote = quotation(
      result,
      contractId,
      JURISDICTION_CITATION,
      result.proposed_jurisdiction,
    );
    if (quote.length) lines.push("", ...quote);
  }

  const comparisons = regionalComparisonsView(result);
  if (comparisons?.status === "withheld") {
    lines.push(
      "",
      "Regional comparisons are not included: no jurisdiction was confirmed when this analysis ran, and what is typical or allowed depends on where the contract applies. This analysis describes risks from the contract text alone.",
    );
  } else if (comparisons) {
    lines.push(
      "",
      "### Regional comparisons",
      "",
      comparisons.status === "confirmed"
        ? "Compared with typical practice in the confirmed jurisdiction. General information, not legal advice."
        : "Generated without a confirmed jurisdiction. Treat as general information, not local law.",
      "",
    );
    for (const item of comparisons.items) {
      const topic = text(item.topic) ?? "Comparison";
      const label = text(item.label);
      const where = text(item.jurisdiction);
      lines.push(
        `- **${inline(topic)}**${label ? ` (${inline(label)})` : ""}`,
        ...(where ? [`  - Jurisdiction: ${inline(where)}`] : []),
        `  - Typical: ${inline(text(item.typical_range) ?? NOT_SPECIFIED)}`,
        `  - Your contract: ${inline(text(item.yours) ?? NOT_SPECIFIED)}`,
      );
    }
  }
  return lines;
}

/**
 * One "Your side" item: its text with a reference to the section that already shows its verified
 * quotation (never the quotation again), or the "No verified quotation" marker, then the line saying
 * who owes, pays or holds it.
 */
function yourSideItemLines(
  result: Partial<AnalysisResult>,
  contractId: string,
  item: YourSideItem,
): string[] {
  const cited = citationForReport(result, contractId, item.ref);
  return [
    `- ${inline(item.text)} (${
      cited ? `quoted under ${inline(item.source)}` : `**${NO_VERIFIED_QUOTATION}**`
    })`,
    ...(item.detail ? [`  - **${inline(item.detail)}**`] : []),
  ];
}

/**
 * The confirmed party's side, from the same builder as the page's card (`buildYourSide`): caution
 * lines, the reading note, each non-empty group and the Unclear count. Empty when the brief is not
 * made from the latest analysis, has no confirmed party, or has nothing to say.
 */
function yourSideSection(input: AnalysisBriefInput): string[] {
  if (!input.latest) return [];
  const result = input.analysis.resultJson ?? {};
  const side = buildYourSide({
    report: result,
    contractId: input.contract.id,
    party: input.party,
    stale: input.contract.status !== "ANALYZED",
    extractionWarning: input.contract.extractionWarning,
  });
  if (!side) return [];
  const lines = [`## ${YOUR_SIDE_HEADING}`, ""];
  for (const caution of side.cautions) lines.push(`**${inline(caution)}**`, "");
  lines.push(inline(YOUR_SIDE_NOTE));
  for (const group of side.groups) {
    lines.push("", `### ${inline(group.heading)}`);
    if (group.ownerLine) lines.push("", `**${inline(group.ownerLine)}**`);
    for (const list of group.lists) {
      lines.push("");
      if (list.heading) lines.push(`#### ${inline(list.heading)}`, "");
      lines.push(...list.items.flatMap((item) => yourSideItemLines(result, input.contract.id, item)));
    }
  }
  if (side.unclearLine) lines.push("", inline(side.unclearLine));
  if (side.unquotedLine) lines.push("", inline(side.unquotedLine));
  return lines;
}

/**
 * A summary fact's line with its evidence: the verified quotation of the clause stating it, a marker
 * when a stated fact has none, or the line alone when the fact is unknown.
 */
function quotedFactLines(
  line: string,
  stated: boolean,
  result: Partial<AnalysisResult>,
  contractId: string,
  ref: CitationRef,
  indent = "    ",
  caveat = "it shows where this value comes from, not that this reading is correct",
): string[] {
  if (!stated) return [line];
  const cited = citationForReport(result, contractId, ref);
  if (!cited) return [`${line} (**${NO_VERIFIED_QUOTATION}**)`];
  return [
    line,
    `${indent}- **Verified quotation** (matched in the extracted contract text; ${caveat}):`,
    ...blockquote(cited.quote).map((quoted) => `${indent}  ${quoted}`),
  ];
}

/**
 * A cited list's items with their evidence: each item as a bullet at `indent`, then the verified
 * quotation of the clause stating that item or a marker on its line. Empty when none are listed.
 */
function listedItemLines(
  result: Partial<AnalysisResult>,
  container: Record<string, unknown>,
  fact: KnownListedFact,
  contractId: string,
  indent: string,
  detail?: (item: unknown) => string | null,
): string[] {
  const listed = container[fact.list];
  return listedEntryLines(
    result,
    (Array.isArray(listed) ? listed : []).map((item: unknown, index) => ({ item, index })),
    fact,
    contractId,
    indent,
    detail,
  );
}

/** `listedItemLines` for chosen entries, each keeping its position in the stored list. */
function listedEntryLines(
  result: Partial<AnalysisResult>,
  entries: readonly { item: unknown; index: number }[],
  fact: KnownListedFact,
  contractId: string,
  indent: string,
  detail?: (item: unknown) => string | null,
): string[] {
  return entries.flatMap(
    ({ item, index }) => {
      const value = text(item);
      if (!value) return [];
      const [line = "", ...quotation] = quotedFactLines(
        `${indent}- ${inline(value)}`,
        true,
        result,
        contractId,
        listedCitationRef(fact, index),
        `${indent}  `,
      );
      // A detail line (who owes an obligation, who pays a fee) sits under the item, before its
      // quotation. An item without one has none.
      const extra = detail?.(item);
      return extra
        ? [line, `${indent}  - ${extra}`, ...quotation]
        : [line, ...quotation];
    },
  );
}

/**
 * A cited summary list (cancellation penalties, fees) under its label line, with each item's
 * evidence (`listedItemLines`) at `itemIndent`. None listed keeps its unchanged wording.
 */
function listedLines(
  result: Partial<AnalysisResult>,
  group: Record<string, unknown>,
  fact: KnownListedFact,
  label: string,
  contractId: string,
  itemIndent: string,
  detail?: (item: unknown) => string | null,
): string[] {
  const items = listedItemLines(result, group, fact, contractId, itemIndent, detail);
  return items.length ? [label, ...items] : [`${label} None listed`];
}

/** The notice period with its evidence, or the unchanged "Not specified" when none is stated. */
function noticePeriodLines(
  result: Partial<AnalysisResult>,
  cancellation: Record<string, unknown>,
  contractId: string,
): string[] {
  const notice = {
    notice_period_days:
      typeof cancellation.notice_period_days === "number"
        ? cancellation.notice_period_days
        : null,
    notice_period_text: text(cancellation.notice_period_text),
  };
  return quotedFactLines(
    `  - Notice period: ${inline(formatNoticePeriod(notice))}`,
    isNoticePeriodStated(notice),
    result,
    contractId,
    NOTICE_CITATION,
  );
}

/**
 * Renewal with its evidence: both lines, then the verified quotation of the clause stating them or
 * a marker on the period line. Unknown renewal keeps its unchanged lines.
 */
function renewalLines(
  result: Partial<AnalysisResult>,
  renewal: Record<string, unknown>,
  contractId: string,
): string[] {
  const lines = [
    `  - Automatic renewal: ${formatAutoRenew(renewal.auto_renew, "Unknown")}`,
    `  - Renewal period: ${inline(text(renewal.renewal_period) ?? NOT_SPECIFIED)}`,
  ];
  return [
    lines[0]!,
    ...quotedFactLines(
      lines[1]!,
      isRenewalStated(renewal),
      result,
      contractId,
      RENEWAL_CITATION,
    ),
  ];
}

/**
 * The payment amount and frequency with their evidence, as top-level lines of Payments and fees:
 * both lines, then the verified quotation of the clause stating them or a marker on the frequency
 * line. Unknown payment keeps its unchanged values. Each fee has its own quotation (`listedLines`).
 * When the analysis records who pays whom and the payment is stated, a "Who pays" line follows, in
 * the page's wording (`paymentPartiesLine`), with the confirmed `party` as "You".
 */
function paymentLines(
  result: Partial<AnalysisResult>,
  payments: Record<string, unknown>,
  contractId: string,
  party: string | null,
): string[] {
  const amount = text(payments.amount);
  const frequency = text(payments.frequency);
  const whoPays = paymentPartiesLine(result, party);
  return [
    `- **Amount:** ${inline(amount ?? NOT_SPECIFIED)}`,
    ...quotedFactLines(
      `- **Frequency:** ${inline(frequency ?? NOT_SPECIFIED)}`,
      isPaymentStated({ amount, frequency }),
      result,
      contractId,
      PAYMENT_CITATION,
      "  ",
    ),
    ...(whoPays
      ? [`- **Who pays:** ${inline(whoPays)}`, `  - ${inline(PAYMENT_PARTIES_NOTE)}`]
      : []),
  ];
}

/**
 * The term with its evidence: start, end and minimum term, then the verified quotation of the
 * clause stating the term or a marker on the minimum-term line. An unknown term keeps its unchanged
 * lines.
 */
function termLines(
  result: Partial<AnalysisResult>,
  term: Record<string, unknown>,
  contractId: string,
): string[] {
  const start = text(term.start);
  const end = text(term.end);
  const minimumTerm = text(term.minimum_term);
  return [
    `  - Start: ${inline(start ?? NOT_SPECIFIED)}`,
    `  - End: ${inline(end ?? NOT_SPECIFIED)}`,
    ...quotedFactLines(
      `  - Minimum term: ${inline(minimumTerm ?? NOT_SPECIFIED)}`,
      isTermStated({ start, end, minimum_term: minimumTerm }),
      result,
      contractId,
      TERM_CITATION,
    ),
  ];
}

/**
 * What the contract is: its description, parties and key points (without lines that repeat a
 * coverage notice). None of these has a citation slot, so none is marked as unquoted.
 */
function overviewSection(result: Partial<AnalysisResult>, keyPoints: string[]): string[] {
  const parties = texts(result.parties);
  const lines = [
    "## Overview",
    "",
    labelled("What it is", text(record(result.summary).what_it_is)),
    ...(parties.length
      ? ["- **Parties:**", ...bulletList(parties, "  ")]
      : ["- **Parties:** None identified in this analysis."]),
  ];
  if (keyPoints.length) {
    lines.push("- **Key points:**", ...bulletList(keyPoints, "  "));
  }
  return lines;
}

function paymentsSection(
  result: Partial<AnalysisResult>,
  contractId: string,
  party: string | null,
): string[] {
  const payments = record(record(result.summary).payments);
  // The reading note shows once: under the payment's "Who pays" line, or else on the fees' label.
  const feesLabel =
    paymentPartiesNotePlacement(result) === "fees"
      ? `- **Fees:** ${inline(PAYMENT_PARTIES_NOTE)}`
      : "- **Fees:**";
  return [
    "## Payments and fees",
    "",
    ...paymentLines(result, payments, contractId, party),
    ...listedLines(
      result,
      payments,
      LISTED_FEES,
      feesLabel,
      contractId,
      "  ",
      whoPaysDetail(LISTED_FEES, result, party),
    ),
  ];
}

/** The bold "who pays" line under one fee or penalty (`listedPartiesLine`), or null for none. */
function whoPaysDetail(
  fact: PaidListedFact,
  result: Partial<AnalysisResult>,
  party: string | null,
): (item: unknown) => string | null {
  return (item) => {
    const whoPays = listedPartiesLine(fact, result, item, party);
    return whoPays ? `**${inline(whoPays)}**` : null;
  };
}

/**
 * "Ways to end it" under the cancellation, as the page shows it: the reading note on its label, then
 * each exit right with its bold holder line and its evidence. Nothing for a report that lists none,
 * as reports stored before exit rights do.
 */
function exitRightsLines(
  result: Partial<AnalysisResult>,
  contractId: string,
  party: string | null,
): string[] {
  const listed = listedExitRights(result);
  if (!listed.length) return [];
  return [
    `  - ${EXIT_RIGHTS_HEADING}: ${inline(EXIT_RIGHTS_NOTE)}`,
    ...listedEntryLines(result, listed, LISTED_EXIT_RIGHTS, contractId, "    ", (item) => {
      const holder = exitRightHolderLine(result, item, party);
      return holder ? `**${inline(holder)}**` : null;
    }),
  ];
}

function termSection(
  result: Partial<AnalysisResult>,
  contractId: string,
  party: string | null,
): string[] {
  const summary = record(result.summary);
  const cancellation = record(summary.cancellation);
  // The reading note shows once, on the penalties' label, when any penalty says who pays it.
  const penaltiesLabel = anyListedPartiesLine(LISTED_PENALTIES, result)
    ? `  - Penalties: ${inline(PAYMENT_PARTIES_NOTE)}`
    : "  - Penalties:";
  return [
    "## Term, renewal and how it ends",
    "",
    "- **Term:**",
    ...termLines(result, record(summary.term), contractId),
    "- **Renewal:**",
    ...renewalLines(result, record(summary.renewal), contractId),
    "- **Cancellation:**",
    `  - How to cancel: ${inline(text(cancellation.how) ?? NOT_SPECIFIED)}`,
    ...exitRightsLines(result, contractId, party),
    ...noticePeriodLines(result, cancellation, contractId),
    ...listedLines(
      result,
      cancellation,
      LISTED_PENALTIES,
      penaltiesLabel,
      contractId,
      "    ",
      whoPaysDetail(LISTED_PENALTIES, result, party),
    ),
  ];
}

/**
 * Each obligation with its evidence and, when the analysis records it, who owes it ("Owed by
 * ‹party›" or "Unclear who owes this"), as the page shows. A report stored before attributions
 * keeps its earlier line and no labels. With the confirmed `party`, an attributed report's
 * obligations are grouped as the page groups them (`groupObligationsByParty`).
 */
function obligationsSection(
  result: Partial<AnalysisResult>,
  contractId: string,
  party: string | null,
): string[] {
  const groups = groupObligationsByParty(result, party);
  if (groups && party) {
    const items = (listed: readonly ListedObligation[]) =>
      listedEntryLines(result, listed, LISTED_OBLIGATIONS, contractId, "");
    return [
      "## Obligations in the contract",
      "",
      OBLIGATION_OWNER_NOTE,
      "",
      inline(obligationGroupsNote(party)),
      ...groups.flatMap((group) => [
        "",
        `### ${inline(group.heading)}`,
        ...(group.ownerLine ? ["", `**${inline(group.ownerLine)}**`] : []),
        ...group.lists.flatMap((list) => [
          "",
          ...(list.heading ? [`#### ${inline(list.heading)}`, ""] : []),
          ...items(list.items),
        ]),
      ]),
    ];
  }
  const attributed = recordsObligationOwners(result);
  const obligations = listedItemLines(
    result,
    record(result),
    LISTED_OBLIGATIONS,
    contractId,
    "",
    attributed
      ? (item) =>
          `**${inline(obligationOwnerLabel(storedObligationOwner(result, item) ?? null))}**`
      : undefined,
  );
  return [
    "## Obligations in the contract",
    "",
    attributed ? OBLIGATION_OWNER_NOTE : OBLIGATION_OWNER_LEGACY_NOTE,
    "",
    ...(obligations.length ? obligations : ["None identified in this analysis."]),
  ];
}

/** Each key date with its evidence, for display only (no deadlines are derived from them). */
function keyDatesSection(
  result: Partial<AnalysisResult>,
  contractId: string,
): string[] {
  // Each date keeps its index in the stored list, which names its quotation (`key-date-<n>`).
  const keyDates = (Array.isArray(result.key_dates) ? result.key_dates : [])
    .map((date, index) => ({ date: record(date), index }))
    .filter(({ date }) => text(date.date));
  const lines = ["## Key dates", ""];
  if (!keyDates.length) {
    lines.push("None identified in this analysis.");
    return lines;
  }
  for (const { date, index } of keyDates) {
    const type = KEY_DATE_LABELS[String(date.type)] ?? "Date";
    const from = text(date.derived_from);
    lines.push(
      ...quotedFactLines(
        `- **${type}:** ${inline(text(date.date)!)}${from ? ` (from: ${inline(from)})` : ""}`,
        true,
        result,
        contractId,
        keyDateCitationRef(index),
        "  ",
        "it shows which clause this date comes from, not that the date was worked out correctly",
      ),
    );
  }
  return lines;
}

function findingsLines(
  result: Partial<AnalysisResult>,
  contractId: string,
): string[] {
  const flags = Array.isArray(result.red_flags) ? result.red_flags : [];
  const lines = ["### Findings", ""];
  if (!flags.length) {
    lines.push("No red flags were identified in this analysis.");
    return lines;
  }
  flags.forEach((value, index) => {
    const flag = record(value);
    const severity =
      typeof flag.severity === "number" && Number.isFinite(flag.severity)
        ? Math.max(0, Math.min(10, flag.severity))
        : null;
    const confidence =
      typeof flag.confidence === "number" && Number.isFinite(flag.confidence)
        ? flag.confidence
        : null;
    const where = text(flag.where);
    if (index > 0) lines.push("");
    lines.push(
      `#### ${index + 1}. ${inline(text(flag.type) ?? "Risk")}`,
      "",
      `- **Severity:** ${severity === null ? "Not provided" : `${severity}/10`}`,
      `- **Confidence:** ${confidence === null ? "Not provided" : `${confidence}%`}`,
      ...(where ? [`- **Found in:** ${inline(where)}`] : []),
      "",
      inline(text(flag.explanation) ?? "No explanation provided."),
    );
    const quote = quotation(result, contractId, index, flag);
    lines.push("", ...(quote.length ? quote : ["No source quotation."]));
  });
  return lines;
}

/** The analysis's draft emails. Its questions are in the checklist (`clarifySection`). */
function draftEmailLines(result: Partial<AnalysisResult>): string[] {
  const actions = record(result.next_actions);
  const emails = (Array.isArray(actions.email_templates) ? actions.email_templates : [])
    .map(record)
    .filter((email) => text(email.subject) || text(email.body));
  const lines = ["### Draft emails", ""];
  if (!emails.length) {
    lines.push("No draft emails were suggested in this analysis.");
    return lines;
  }
  lines.push(
    "These are drafts generated by the analysis. Review and adapt them before you use them.",
  );
  emails.forEach((email, index) => {
    const body = text(email.body);
    lines.push(
      "",
      `#### Draft ${index + 1}: ${inline(text(email.subject) ?? "Untitled")}`,
      "",
      ...(body ? fenced(body) : ["No body provided."]),
    );
  });
  return lines;
}

function findingsSection(
  result: Partial<AnalysisResult>,
  contractId: string,
): string[] {
  return [
    "## Findings and draft emails",
    "",
    ...findingsLines(result, contractId),
    "",
    ...draftEmailLines(result),
  ];
}

/**
 * "Against your project": the differences the analysis stored between the contract and the project
 * documents it read (`projectDifferencesView`), as the contract page's card lists them. Empty (and
 * left out) unless the analysis stored a `project_differences` list, so a brief without one is
 * unchanged. Each difference's contract side carries its quotation through `quotation`, like every
 * other contract quotation; its project side is labelled with the document's title and is never
 * called a verified quotation, because it is not contract text. With `change` (the latest analysis
 * only), a quotation from a document deleted from the project since carries the deleted marker.
 * Display only: nothing here counts towards Before you sign, Your side or the counts.
 */
function projectDifferencesSection(
  result: Partial<AnalysisResult>,
  contractId: string,
  change: ProjectContextChange | null,
): string[] {
  const view = projectDifferencesView(result);
  if (!view) return [];
  const removed = removedProjectDocumentIds(change);
  const lines = [`## ${PROJECT_DIFFERENCES_HEADING}`, "", PROJECT_DIFFERENCES_NOTE];
  if (!view.items.length) lines.push("", PROJECT_DIFFERENCES_EMPTY);
  for (const { index, difference } of view.items) {
    const project = difference.project_citation;
    const contractQuote = quotation(
      result,
      contractId,
      projectDifferenceCitationRef(index),
      difference,
    );
    const deleted = projectDocumentRemoved(removed, { id: project.document_id });
    const documentTitle = text(project.title);
    lines.push(
      "",
      `### ${inline(difference.topic)}`,
      "",
      `**The contract says:** ${inline(difference.contract_says)}`,
      "",
      ...(contractQuote.length ? contractQuote : [`**${NO_VERIFIED_QUOTATION}**`]),
      "",
      `**Your project says:** ${inline(difference.project_says)}`,
      "",
      `**${PROJECT_QUOTATION_LABEL}${documentTitle ? ` ${inline(documentTitle)}` : ""}**${deleted ? ` ${PROJECT_CONTEXT_DELETED_MARKER}` : ""}`,
      "",
      ...blockquote(project.quote),
    );
  }
  if (view.unverified > 0) {
    lines.push("", projectDifferencesUnverifiedLine(view.unverified));
  }
  return lines;
}

/**
 * What to clarify before signing (`clarifyBeforeSigning`), as one checklist: templated text and
 * escaped stored values only. It never says there is nothing to clarify, and lists every coverage
 * gap again even though the Coverage section above has them. Each Unclear item carries the
 * question of SignLoop's clarification template (`unclearClarificationDraft`), labelled as SignLoop's.
 */
function clarifySection(
  checklist: ClarifyChecklist,
  result: Partial<AnalysisResult>,
  contractId: string,
): string[] {
  const lines = [
    "## Before you sign: what to clarify",
    "",
    "Built from this analysis. Each entry points to the full fact or finding in the sections below.",
  ];
  if (checklist.coverageGaps.length) {
    lines.push(
      "",
      "### Coverage gaps",
      "",
      ...checklist.coverageGaps.map(
        (gap) => `- **${gap.label}:** ${inline(gap.text)}`,
      ),
    );
  }
  const status = quotationStatusLine(checklist);
  if (status) {
    lines.push("", status);
  } else if (checklist.unverified.length) {
    lines.push(
      "",
      "### Stated without a verified quotation",
      "",
      ...checklist.unverified.map(
        (fact) =>
          `- **${fact.fact}:** ${inline(fact.value)} (${NO_VERIFIED_QUOTATION})`,
      ),
    );
  }
  if (checklist.unclear.length) {
    lines.push(
      "",
      `### ${UNCLEAR_ATTRIBUTIONS_HEADING}`,
      "",
      ...checklist.unclear.flatMap((item) => {
        // SignLoop's own template question, never the analysis's: only the question, since the
        // item's section already quotes the clause.
        const draft = unclearClarificationDraft(item, result, contractId);
        return [
          `- **${UNCLEAR_KIND_LABELS[item.kind]}:** ${inline(item.value)} (${inline(
            item.question,
          )}; quoted under ${UNCLEAR_KIND_SECTIONS[item.kind]})`,
          ...(draft
            ? [`  - ${UNCLEAR_CLARIFICATION_BRIEF_LABEL}: ${inline(draft.question)}`]
            : []),
        ];
      }),
    );
  }
  if (checklist.unstated.length) {
    lines.push(
      "",
      "### Not stated",
      "",
      ...checklist.unstated.map((fact) => `- **${fact.fact}:** ${NOT_SPECIFIED}`),
    );
  }
  if (checklist.findings.length) {
    lines.push(
      "",
      "### Findings",
      "",
      ...checklist.findings.map(
        (finding) =>
          `- **Finding ${finding.number}:** ${inline(finding.type)} (${
            finding.severity === null
              ? "severity not provided"
              : `severity ${finding.severity}/10`
          })`,
      ),
    );
  }
  if (checklist.questions.length) {
    lines.push(
      "",
      "### Questions to ask",
      "",
      "Suggested by the analysis. Review and adapt them before you use them.",
      "",
      ...checklist.questions.map(
        (question, index) => `${index + 1}. ${inline(question)}`,
      ),
    );
  }
  return lines;
}

/** Each keyed checklist item's key with the wording the brief gives it, in checklist order. */
function keyedItemLabels(
  checklist: ClarifyChecklist,
  keys: ClarifyChecklistKeys,
): Map<string, string> {
  const labels = new Map<string, string>();
  const add = (key: string | undefined, label: string) => {
    if (key !== undefined && !labels.has(key)) labels.set(key, label);
  };
  checklist.unverified.forEach((fact, index) =>
    add(keys.unverified[index]?.key, `**${inline(fact.fact)}:** ${inline(fact.value)}`),
  );
  checklist.unclear.forEach((item, index) =>
    add(
      keys.unclear[index]?.key,
      `**${UNCLEAR_KIND_LABELS[item.kind]}:** ${inline(item.value)}`,
    ),
  );
  checklist.unstated.forEach((fact, index) =>
    add(keys.unstated[index]?.key, `**${inline(fact.fact)}:** ${NOT_SPECIFIED}`),
  );
  checklist.findings.forEach((finding, index) =>
    add(keys.findings[index]?.key, `**Finding ${finding.number}:** ${inline(finding.type)}`),
  );
  checklist.questions.forEach((question, index) =>
    add(keys.questions[index]?.key, `**Question ${index + 1}:** ${inline(question)}`),
  );
  return labels;
}

/** A decision's state, date and reason, as sub-items of its item's line. */
function decisionLines(decision: BriefDecision, timeZone: string | undefined): string[] {
  const state = CLARIFY_DECISION_STATE_LABELS[decision.state] ?? "Unknown";
  const updated = formatDate(decision.updatedAt, "MMM d, yyyy", "", timeZone) || "Unknown date";
  const reason = typeof decision.reason === "string" ? decision.reason.trim() : "";
  return [
    `  - Your decision: ${state}`,
    `  - Last updated: ${updated}`,
    ...(reason
      ? ["  - Your reason:", ...blockquote(reason).map((line) => `    ${line}`)]
      : ["  - Your reason: None given."]),
  ];
}

/**
 * The person's own decisions on "Before you sign" items, matched to the exported analysis as the
 * page matches them (`matchClarifyDecisions`): attached ones under their item, in checklist order;
 * every other one, with the wording it was saved with, under "From earlier analyses". Reasons are
 * the person's own text and escaped like any other. Nothing here changes another section.
 */
function decisionsSection(
  checklist: ClarifyChecklist,
  input: AnalysisBriefInput,
  decisions: BriefDecisions,
): string[] {
  const lines = ["## Your decisions", ""];
  if (decisions.status === "loading") {
    lines.push(
      "Your decisions are not included: they had not finished loading when this brief was made. Try again in a moment.",
    );
    return lines;
  }
  if (decisions.status === "error") {
    lines.push(
      "Your decisions are not included: they could not be loaded. They have not been lost.",
    );
    return lines;
  }
  if (!decisions.decisions.length) {
    lines.push("You haven't recorded any decisions.");
    return lines;
  }
  lines.push(
    "These are your own notes on the items in Before you sign, in your own words. They are not part of the analysis.",
  );

  const keys = clarifyChecklistKeys(checklist, {
    contractId: input.contract.id,
    resultJson: input.analysis.resultJson,
  });
  const { matched, earlier } = matchClarifyDecisions(
    decisions.decisions,
    keys,
    analysisSourceRevision(input.contract.id, input.analysis.resultJson),
  );
  for (const [key, label] of keyedItemLabels(checklist, keys)) {
    const decision = matched.get(key);
    if (decision) lines.push("", `- ${label}`, ...decisionLines(decision, input.timeZone));
  }
  if (earlier.length) {
    lines.push(
      "",
      "### From earlier analyses",
      "",
      "You recorded these on an earlier analysis or an earlier version of the contract's text. Each is shown with the item's wording when you saved it.",
    );
    for (const decision of earlier) {
      lines.push(
        "",
        `- **Item when saved:** ${inline(text(decision.itemLabel) ?? "Unnamed item")}`,
        "  - No longer matches an item in this analysis.",
        ...decisionLines(decision, input.timeZone),
      );
    }
  }
  return lines;
}

/** A list that may be missing from a stored or fetched comparison. */
function list<T>(value: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(value) ? value : [];
}

/** One side's verified quotation of a compared item, or the marker that it has none. */
function comparedQuotation(quote: string | null | undefined, indent: string): string[] {
  const value = text(quote);
  return value
    ? [`${indent}- Verified quotation:`, ...blockquote(value).map((line) => `${indent}  ${line}`)]
    : [`${indent}- ${NO_VERIFIED_QUOTATION}`];
}

/**
 * The person's decision on an earlier draft's item, read-only and labelled as theirs on that
 * draft: the brief never says it applies to this one.
 */
function earlierDecisionLines(item: ChecklistItemRef | null | undefined, indent: string): string[] {
  const decision = item?.decision;
  if (!decision) return [];
  const state = CLARIFY_DECISION_STATE_LABELS[decision.state] ?? "Unknown";
  const reason = typeof decision.reason === "string" ? decision.reason.trim() : "";
  return [
    `${indent}- ${EARLIER_DECISION} ${state}`,
    ...(reason
      ? [
          `${indent}  - Your reason:`,
          ...blockquote(reason).map((line) => `${indent}    ${line}`),
        ]
      : [`${indent}  - Your reason: None given.`]),
  ];
}

/** A compared finding: its type and severity, explanation and verified quotation. */
function comparedFindingLines(finding: FindingSide, indent: string, label?: string): string[] {
  const severity =
    typeof finding.severity === "number" && Number.isFinite(finding.severity)
      ? `severity ${finding.severity}/10`
      : "severity not provided";
  const explanation = text(finding.explanation);
  return [
    `${indent}- ${label ? `${label}: ` : ""}**${inline(text(finding.type) ?? "Finding")}** (${severity})`,
    ...(explanation ? [`${indent}  - ${inline(explanation)}`] : []),
    ...comparedQuotation(finding.quotation, `${indent}  `),
  ];
}

/** A compared fact: each side's value and verified quotation. */
function comparedFactLines(change: FactChange): string[] {
  const side = (label: string, which: "before" | "after") => {
    const value = factValue(change, which);
    return [
      `  - ${label}: ${value === null ? "Not stated" : inline(value)}`,
      ...(change[which] ? comparedQuotation(change[which]!.quotation, "    ") : []),
    ];
  };
  return [
    `- **${FACT_LABELS[change.kind] ?? "Fact"}**`,
    ...side("Earlier draft", "before"),
    ...side("This draft", "after"),
  ];
}

/** One group of changes under its page label and count, or nothing when it is empty. */
function comparisonGroup(
  group: { title: string; description?: string },
  count: number,
  items: string[],
): string[] {
  if (!count) return [];
  return [
    "",
    `#### ${group.title} (${count})`,
    ...(group.description ? ["", group.description] : []),
    "",
    ...items,
  ];
}

/** Coverage first: the partial and stale notices, each side's gaps, then that it is not a redline. */
function comparisonNotices(
  comparison: DraftComparison,
  titles: { earlier: string; later: string },
): string[] {
  const sides: { side: DraftComparisonSideSummary | undefined; title: string }[] = [
    { side: comparison.earlier, title: titles.earlier },
    { side: comparison.later, title: titles.later },
  ];
  const notes: string[] = [];
  if (comparison.partial) {
    notes.push(`**${PARTIAL_COMPARISON}.** ${PARTIAL_COMPARISON_DETAIL}`, "");
  }
  const items = [
    ...sides.flatMap(({ side, title }) => (side?.stale ? [`- ${inline(staleSideNote(title))}`] : [])),
    ...sides.flatMap(({ side, title }) =>
      list(side?.coverageGaps).map(
        (gap) => `- **${inline(title)} · ${inline(gap.label)}:** ${inline(gap.text)}`,
      ),
    ),
    ...sides.flatMap(({ side, title }) =>
      side && side.sourceRevision === null ? [`- ${inline(unsourcedSideNote(title))}`] : [],
    ),
    ...(comparison.revisionsDiffer === false ? [`- ${SAME_TEXT_NOTE}`] : []),
  ];
  if (items.length) notes.push(...items, "");
  notes.push(`**${NOT_A_REDLINE}**`);
  return notes;
}

/** Whether the comparison lists anything other than unchanged items, as the page decides it. */
function comparisonHasDifferences(comparison: DraftComparison): boolean {
  const findings = comparison.findings;
  const unclear = comparison.unclear;
  return (
    list(unclear?.textRemoved).length > 0 ||
    list(unclear?.noLongerUnclear).length > 0 ||
    list(unclear?.new).length > 0 ||
    list(findings?.textRemoved).length > 0 ||
    list(findings?.notReflagged).length > 0 ||
    list(findings?.new).length > 0 ||
    list(findings?.ambiguous).length > 0 ||
    list(findings?.paired).some((pair) => pair.status === "changed") ||
    list(comparison.facts).some((fact) => fact.status !== "unchanged") ||
    list(comparison.questions?.new).length > 0 ||
    list(comparison.questions?.noLongerAsked).length > 0 ||
    list(comparison.attributionMoves).length > 0
  );
}

function comparisonFindingsLines(comparison: DraftComparison): string[] {
  const findings = comparison.findings;
  const paired = list(findings?.paired);
  const changed = paired.filter((pair) => pair.status === "changed");
  const unchanged = paired.filter((pair) => pair.status !== "changed");
  const earlierOnly = (finding: FindingSide) => [
    ...comparedFindingLines(finding, ""),
    ...earlierDecisionLines(finding, "  "),
  ];
  const groups = [
    ...comparisonGroup(
      COMPARISON_GROUPS.findingsTextRemoved,
      list(findings?.textRemoved).length,
      list(findings?.textRemoved).flatMap(earlierOnly),
    ),
    ...comparisonGroup(
      COMPARISON_GROUPS.findingsNotReflagged,
      list(findings?.notReflagged).length,
      list(findings?.notReflagged).flatMap(earlierOnly),
    ),
    ...comparisonGroup(
      COMPARISON_GROUPS.findingsNew,
      list(findings?.new).length,
      list(findings?.new).flatMap((finding) => comparedFindingLines(finding, "")),
    ),
    ...comparisonGroup(
      COMPARISON_GROUPS.findingsChanged,
      changed.length,
      changed.flatMap((pair) => [
        `- **${inline(text(pair.later.type) ?? "Finding")}**`,
        ...comparedFindingLines(pair.earlier, "  ", "Earlier draft"),
        ...earlierDecisionLines(pair.earlier, "    "),
        ...comparedFindingLines(pair.later, "  ", "This draft"),
      ]),
    ),
    ...comparisonGroup(
      COMPARISON_GROUPS.findingsAmbiguous,
      list(findings?.ambiguous).length,
      list(findings?.ambiguous).flatMap((group) => [
        `- **${inline(text(group.type) ?? "Finding")}**`,
        ...list(group.earlier).flatMap((finding) => [
          ...comparedFindingLines(finding, "  ", "Earlier draft"),
          ...earlierDecisionLines(finding, "    "),
        ]),
        ...list(group.later).flatMap((finding) =>
          comparedFindingLines(finding, "  ", "This draft"),
        ),
      ]),
    ),
    ...comparisonGroup(
      { title: "Unchanged findings" },
      unchanged.length,
      unchanged.flatMap((pair) => [
        `- ${inline(text(pair.later.type) ?? "Finding")}`,
        ...earlierDecisionLines(pair.earlier, "  "),
      ]),
    ),
  ];
  return [
    "### Findings",
    ...(groups.length ? groups : ["", "Neither analysis lists a finding."]),
  ];
}

/** A compared Unclear item: its kind and value, and its verified quotation. */
function comparedUnclearLines(item: UnclearSide, indent: string): string[] {
  return [
    `${indent}- **${UNCLEAR_KIND_LABELS[item.kind] ?? "Item"}:** ${inline(text(item.value) ?? "")}`,
    ...comparedQuotation(item.quotation, `${indent}  `),
  ];
}

/**
 * The Unclear items paired across the drafts, as the page groups them, or nothing at all when
 * neither side lists one, so such a brief is unchanged.
 */
function comparisonUnclearLines(comparison: DraftComparison): string[] {
  const unclear = comparison.unclear;
  const paired = list(unclear?.paired);
  const textRemoved = list(unclear?.textRemoved);
  const noLongerUnclear = list(unclear?.noLongerUnclear);
  const added = list(unclear?.new);
  if (!paired.length && !textRemoved.length && !noLongerUnclear.length && !added.length) {
    return [];
  }
  const earlierOnly = (item: UnclearSide) => [
    ...comparedUnclearLines(item, ""),
    ...earlierDecisionLines(item, "  "),
  ];
  return [
    `### ${UNCLEAR_ATTRIBUTIONS_HEADING}`,
    ...comparisonGroup(
      COMPARISON_GROUPS.unclearTextRemoved,
      textRemoved.length,
      textRemoved.flatMap(earlierOnly),
    ),
    ...comparisonGroup(
      COMPARISON_GROUPS.unclearNoLongerListed,
      noLongerUnclear.length,
      noLongerUnclear.flatMap(earlierOnly),
    ),
    ...comparisonGroup(
      COMPARISON_GROUPS.unclearNew,
      added.length,
      added.flatMap((item) => comparedUnclearLines(item, "")),
    ),
    ...comparisonGroup(
      { title: "Still Unclear on both drafts" },
      paired.length,
      paired.flatMap((pair) => [
        `- **${UNCLEAR_KIND_LABELS[pair.later.kind] ?? "Item"}:** ${inline(text(pair.later.value) ?? "")}`,
        ...earlierDecisionLines(pair.earlier, "  "),
      ]),
    ),
  ];
}

function comparisonFactsLines(comparison: DraftComparison): string[] {
  const facts = list(comparison.facts);
  const by = (status: FactChange["status"]) => facts.filter((fact) => fact.status === status);
  const unchanged = by("unchanged").length;
  const groups = [
    ...comparisonGroup(
      COMPARISON_GROUPS.factsChanged,
      by("changed").length,
      by("changed").flatMap(comparedFactLines),
    ),
    ...comparisonGroup(
      COMPARISON_GROUPS.factsAdded,
      by("added").length,
      by("added").flatMap(comparedFactLines),
    ),
    ...comparisonGroup(
      COMPARISON_GROUPS.factsRemoved,
      by("removed").length,
      by("removed").flatMap(comparedFactLines),
    ),
    ...comparisonGroup(
      COMPARISON_GROUPS.factsWordingChanged,
      by("wordingChanged").length,
      by("wordingChanged").flatMap(comparedFactLines),
    ),
  ];
  if (unchanged) {
    groups.push(
      "",
      `${unchanged} unchanged ${unchanged === 1 ? "fact" : "facts"}: the same value on both drafts, not listed here.`,
    );
  }
  return [
    "### Cited facts",
    ...(groups.length ? groups : ["", "Neither analysis states a cited fact."]),
  ];
}

/**
 * The paired items whose party moved, as the page lists them: each side's party label and verified
 * quotation, under one reading note. Nothing at all when none moved, so such a brief is unchanged.
 */
function comparisonAttributionMovesLines(comparison: DraftComparison): string[] {
  const moves = list(comparison.attributionMoves);
  if (!moves.length) return [];
  const side = (move: AttributionMove, which: "earlier" | "later", label: string) => [
    `  - ${label}: ${inline(attributionMoveLabel(move, which))}`,
    ...comparedQuotation(move[which]?.quotation, "    "),
  ];
  return [
    `### ${ATTRIBUTION_MOVES_HEADING}`,
    "",
    ATTRIBUTION_MOVES_NOTE,
    "",
    ...moves.flatMap((move) => [
      `- **${ATTRIBUTION_MOVE_LABELS[move.kind] ?? "Item"}:** ${inline(text(move.later?.text) ?? text(move.earlier?.text) ?? "")}`,
      ...side(move, "earlier", "Earlier draft"),
      ...side(move, "later", "This draft"),
    ]),
  ];
}

function comparisonQuestionsLines(comparison: DraftComparison): string[] {
  const questions = comparison.questions;
  const items = comparison.questionItems;
  const noLongerAsked = list(questions?.noLongerAsked);
  const unchanged = list(questions?.unchanged);
  const groups = [
    ...comparisonGroup(
      COMPARISON_GROUPS.questionsNew,
      list(questions?.new).length,
      list(questions?.new).map((question) => `- ${inline(question)}`),
    ),
    ...comparisonGroup(
      COMPARISON_GROUPS.questionsNoLongerAsked,
      noLongerAsked.length,
      noLongerAsked.flatMap((question, index) => [
        `- ${inline(question)}`,
        ...earlierDecisionLines(list(items?.noLongerAsked)[index], "  "),
      ]),
    ),
    ...comparisonGroup(
      { title: "Unchanged questions" },
      unchanged.length,
      unchanged.flatMap((question, index) => [
        `- ${inline(question)}`,
        ...earlierDecisionLines(list(items?.unchanged)[index]?.earlier, "  "),
      ]),
    ),
  ];
  return [
    "### Questions to ask",
    ...(groups.length ? groups : ["", "Neither analysis suggests a question."]),
  ];
}

/**
 * What changed since the earlier draft, as "Changes since ‹title›" shows it on the page: coverage,
 * partial and stale notices and the "not a redline" line first, then findings, Unclear items (only
 * when either draft has one), cited facts, items whose party moved (only when any did) and questions in the page's groups and labels. "Quotation removed from the text" and "Not flagged
 * this time" stay apart; unchanged facts are only counted. Decisions shown are the person's own on
 * the earlier draft, labelled so. Everything from the contract, the model or the person is escaped.
 */
function comparisonSection(title: string, comparison: BriefComparison): string[] {
  const earlierTitle = text(comparison.earlierTitle) ?? "the earlier draft";
  const lines = ["## Changes from the earlier draft", ""];
  if (comparison.status !== "loaded") {
    lines.push(
      comparison.status === "loading"
        ? `The comparison with ${inline(earlierTitle)} is not included: it had not finished loading when this brief was made. Try again in a moment.`
        : comparison.status === "error"
          ? `The comparison with ${inline(earlierTitle)} is not included: it could not be loaded.`
          : `The comparison with ${inline(earlierTitle)} is not included: that earlier draft was deleted, or it no longer has an analysis.`,
    );
    return lines;
  }
  const data = comparison.comparison;
  lines.push(
    `Changes since ${inline(earlierTitle)}, the earlier draft, in this draft's latest analysis.`,
    "",
    ...comparisonNotices(data, {
      earlier: text(comparison.earlierTitle) ?? "The earlier draft",
      later: title,
    }),
  );
  if (!comparisonHasDifferences(data)) {
    lines.push(
      "",
      "The two stored analyses list no differences. This compares the analyses, not the text, so it does not show that the text is unchanged.",
    );
  }
  const unclearLines = comparisonUnclearLines(data);
  const moveLines = comparisonAttributionMovesLines(data);
  lines.push(
    "",
    ...comparisonFindingsLines(data),
    ...(unclearLines.length ? ["", ...unclearLines] : []),
    "",
    ...comparisonFactsLines(data),
    ...(moveLines.length ? ["", ...moveLines] : []),
    "",
    ...comparisonQuestionsLines(data),
  );
  return lines;
}

/**
 * The stored analysis as a portable Markdown decision brief. Pure: it reads only its input and
 * runs no inference. Every piece of contract or model text, and every decision reason, is escaped,
 * so it cannot change the brief's structure, and the coverage notices and extraction warning are
 * never dropped. With `decisions`, the person's own decisions follow "Before you sign" and change
 * no other section; with `comparison`, "Changes from the earlier draft" follows them, and changes
 * no other section either.
 */
export function renderAnalysisBriefMarkdown(input: AnalysisBriefInput): {
  filename: string;
  markdown: string;
} {
  const result = input.analysis.resultJson ?? {};
  const contractId = input.contract.id;
  const title = text(input.contract.title) ?? "Untitled contract";
  const coverageNotices = texts(result.coverage_notices);
  const extractionWarning = text(input.contract.extractionWarning);
  // The same de-duplication as the page: the current extraction warning is listed once.
  const reportNotices = [...new Set(coverageNotices)].filter(
    (notice) => notice !== extractionWarning,
  );
  const keyPoints = texts(result.key_points).filter(
    (point) => !coverageNotices.includes(point),
  );

  const checklist = clarifyBeforeSigning({
    contractId,
    extractionWarning: input.contract.extractionWarning,
    resultJson: input.analysis.resultJson,
  });

  const sections = [
    identitySection(input, title),
    overviewSection(result, keyPoints),
    coverageSection(extractionWarning, reportNotices),
    ...[
      projectContextSection(
        result,
        input.latest ? projectContextChangeToShow(input.projectContextChange) : null,
      ),
    ].filter((section) => section.length),
    jurisdictionSection(result, contractId),
    ...[yourSideSection(input)].filter((section) => section.length),
    clarifySection(checklist, result, contractId),
    ...(input.decisions ? [decisionsSection(checklist, input, input.decisions)] : []),
    ...(input.comparison ? [comparisonSection(title, input.comparison)] : []),
    paymentsSection(result, contractId, input.party ?? null),
    termSection(result, contractId, input.party ?? null),
    obligationsSection(result, contractId, input.party ?? null),
    keyDatesSection(result, contractId),
    findingsSection(result, contractId),
    ...[
      projectDifferencesSection(
        result,
        contractId,
        input.latest ? projectContextChangeToShow(input.projectContextChange) : null,
      ),
    ].filter((section) => section.length),
    [
      "---",
      "",
      `**Disclaimer:** ${inline(text(result.disclaimer) ?? DEFAULT_DISCLAIMER)}`,
      "",
      input.sample
        ? "Exported from SignLoop's fixed sample analysis. No model ran to produce this brief."
        : "Exported from SignLoop's stored analysis. No new analysis was run to produce this brief.",
    ],
  ];
  const date = formatDate(input.analysis.createdAt, "yyyy-MM-dd", "", input.timeZone);
  const prefix = input.sample ? "signloop-sample-brief" : "signloop-brief";
  return {
    filename: `${prefix}-${slug(title)}${date ? `-${date}` : ""}.md`,
    markdown: `${sections.map((section) => section.join("\n")).join("\n\n")}\n`,
  };
}
