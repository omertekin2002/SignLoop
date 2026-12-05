import {
  clarifyBeforeSigning,
  type ClarifyCoverageGap,
  type ClarifyUnclearKind,
} from "@/lib/analysis-clarify";
import { contractSourceRevision } from "@/lib/analysis-sources";
import type { ClarifyDecisionState } from "@/lib/clarify-decisions";
import {
  analysisSourceRevision,
  clarifyChecklistKeys,
  matchClarifyDecisions,
  questionDecisionKey,
  type ClarifyDecisionRef,
  type ClarifyKeyedItem,
} from "@/lib/clarify-keys";
import { listedExitRights, storedExitRightHolder } from "@/lib/exit-rights";
import { keyDateCitationRef } from "@/lib/key-date-citations";
import {
  LISTED_EXIT_RIGHTS,
  LISTED_FEES,
  LISTED_OBLIGATIONS,
  LISTED_PENALTIES,
  listedCitationRef,
  listedContainer,
  type KnownListedFact,
} from "@/lib/listed-citations";
import { isNoticePeriodStated } from "@/lib/notice-period";
import { storedObligationOwner } from "@/lib/obligation-attribution";
import { isPaymentStated } from "@/lib/payment";
import {
  storedListedParties,
  storedPaymentParties,
  type PaymentParties,
} from "@/lib/payment-parties";
import { isRenewalStated } from "@/lib/renewal";
import {
  citationForReport,
  createQuoteMatcher,
  normalizeQuotation,
  NOTICE_CITATION,
  PAYMENT_CITATION,
  RENEWAL_CITATION,
  TERM_CITATION,
  type CitationRef,
} from "@/lib/source-citations";
import { isSubstantiveText } from "@/lib/substantive-text";
import { isTermStated } from "@/lib/term";
import { isRecord } from "@/lib/utils";

/**
 * What changed between an earlier draft of a contract and a later one, read only from each side's
 * latest stored analysis and current text. Pure and deterministic: no database, no model call, no
 * clock, and the same inputs always give the same output in the same order. Nothing is matched
 * fuzzily: "still in the text" is the quotation verifier's exact match (`createQuoteMatcher`), and
 * values, types and listed items are compared after `normalizeQuotation`, trimming and lowercasing.
 *
 * A missing or malformed part of either analysis is treated as not stated; nothing here throws on
 * stored JSON.
 */

/** One side of the comparison: a contract, its current text and its latest analysis. */
export type DraftComparisonSide = {
  contractId: string;
  /** The contract's current extracted text. */
  text: string | null;
  /** The contract's current extraction warning, as the page shows it. */
  extractionWarning?: string | null;
  /**
   * The contract's status, when known. Anything but `ANALYZED` marks its latest analysis stale, as
   * the contract page does: the text changed after that analysis ran.
   */
  status?: string | null;
  analysis: {
    id: string;
    createdAt: string;
    /** The stored `result_json`, unvalidated. */
    resultJson: unknown;
  };
};

export type NoticeValue = { days: number | null; text: string | null };
export type RenewalValue = { autoRenew: boolean | null; period: string | null };
export type PaymentValue = { amount: string | null; frequency: string | null };
export type TermValue = {
  start: string | null;
  end: string | null;
  minimumTerm: string | null;
};
export type ListedValue = { text: string };
export type KeyDateValue = { type: string | null; date: string };

type FactValues = {
  notice: NoticeValue;
  renewal: RenewalValue;
  payment: PaymentValue;
  term: TermValue;
  fee: ListedValue;
  penalty: ListedValue;
  obligation: ListedValue;
  "key-date": KeyDateValue;
};
export type FactKind = keyof FactValues;

/**
 * - `unchanged`: the same value, and its earlier verified quotation (if any) is still in the later text.
 * - `wordingChanged`: the same value, but its earlier verified quotation is no longer in the later text.
 * - `changed`: a singular fact stated on both sides with different values.
 * - `added` / `removed`: stated only in the later / only in the earlier analysis.
 */
export type FactStatus =
  | "unchanged"
  | "wordingChanged"
  | "changed"
  | "added"
  | "removed";

/** A fact as one side states it, with that side's verified quotation, or null without one. */
export type FactSide<V> = { value: V; quotation: string | null };

export type FactChange = {
  [K in FactKind]: {
    kind: K;
    status: FactStatus;
    before: FactSide<FactValues[K]> | null;
    after: FactSide<FactValues[K]> | null;
  };
}[FactKind];

/**
 * A decision the owner recorded on a "Before you sign" item, as the comparison shows it: only what
 * the page needs, never the item label or source revision. It is the owner's own words.
 */
export type ComparedDecision = {
  id: string;
  state: ClarifyDecisionState;
  reason: string;
  updatedAt: string;
};

/** A stored decision as `compareDrafts` takes it: what matching needs, and what it shows. */
export type DraftComparisonDecision = ClarifyDecisionRef & ComparedDecision;

/**
 * Every decision stored on each side's contract (`listClarifyDecisionsForUser`), owner-scoped by the
 * caller. Only those `matchClarifyDecisions` attaches to that side's latest analysis are shown.
 */
export type DraftComparisonDecisions = {
  earlier: readonly DraftComparisonDecision[];
  later: readonly DraftComparisonDecision[];
};

/**
 * An item's place in its side's "Before you sign" checklist: its key (`clarifyChecklistKeys`), or
 * null when it has none or the key names more than one item (ambiguous), and the decision the
 * contract page shows on it, or null.
 */
export type ChecklistItemRef = {
  itemKey: string | null;
  decision: ComparedDecision | null;
};

/** One finding (`red_flags` entry) as one side stored it. */
export type FindingSide = ChecklistItemRef & {
  /** Its 1-based position in that side's stored findings: "Finding N". */
  number: number;
  type: string | null;
  /** 0 to 10, or null when the analysis gave none. */
  severity: number | null;
  explanation: string | null;
  /** Its verified quotation, or null without one. */
  quotation: string | null;
};

export type FindingPair = {
  /**
   * `unchanged` when paired by type and verified quotation; `changed` when paired by type alone,
   * which happens only when exactly one finding on each side has that type.
   */
  status: "unchanged" | "changed";
  earlier: FindingSide;
  later: FindingSide;
};

/** Findings of one type that could pair in more than one way, so none of them is paired. */
export type AmbiguousFindings = {
  type: string | null;
  earlier: FindingSide[];
  later: FindingSide[];
};

export type DraftComparisonFindings = {
  paired: FindingPair[];
  /** Earlier findings left unpaired whose verified quotation is no longer in the later text. */
  textRemoved: FindingSide[];
  /**
   * Earlier findings left unpaired whose quotation is still in the later text, or that had none:
   * the later analysis did not flag them again, which is not evidence of a fix.
   */
  notReflagged: FindingSide[];
  /** Later findings left unpaired. */
  new: FindingSide[];
  ambiguous: AmbiguousFindings[];
};

export type DraftComparisonQuestions = {
  /** Asked by both analyses (as the later one words it). */
  unchanged: string[];
  /** Asked only by the later analysis. */
  new: string[];
  /** Asked only by the earlier analysis. */
  noLongerAsked: string[];
};

/** One question as one side's checklist asks it, with its item key and decision. */
export type QuestionSide = ChecklistItemRef & { text: string };

/**
 * `DraftComparisonQuestions` again, in the same order, with each side's item key and decision:
 * `unchanged[i]` is `questions.unchanged[i]` (its `later.text`), and so on.
 */
export type DraftComparisonQuestionItems = {
  unchanged: { earlier: QuestionSide; later: QuestionSide }[];
  new: QuestionSide[];
  noLongerAsked: QuestionSide[];
};

/**
 * One quoted item whose party is Unclear (`ClarifyChecklist.unclear`) as one side's checklist lists
 * it, with its item key and decision.
 */
export type UnclearSide = ChecklistItemRef & {
  kind: ClarifyUnclearKind;
  /** The stored item text, as "Before you sign" shows it. */
  value: string;
  /** Its verified quotation's text. */
  quotation: string;
};

/**
 * Unclear items paired across the drafts by kind and verified quotation text (offsets ignored, so
 * text inserted before a clause leaves its item paired). Nothing pairs by kind alone or by wording.
 */
export type DraftComparisonUnclear = {
  /** Listed as Unclear on both drafts, with the same kind and quotation. */
  paired: { earlier: UnclearSide; later: UnclearSide }[];
  /** Earlier items left unpaired whose quotation is no longer in the later text. */
  textRemoved: UnclearSide[];
  /**
   * Earlier items left unpaired whose quotation is still in the later text: the later analysis
   * doesn't list them as Unclear. That says nothing about who the later analysis names, if anyone.
   */
  noLongerUnclear: UnclearSide[];
  /** Later items left unpaired. */
  new: UnclearSide[];
};

/** The kinds of item whose party an analysis records, in the order their moves are listed. */
export type AttributionMoveKind = "obligation" | "payment" | "fee" | "penalty" | "exit-right";

/**
 * Who owes, pays or holds one item, as one analysis stores it: the obligation's owner, the payer
 * and payee of the payment, a fee or a penalty, or the exit right's holder (a party or `"either"`).
 * null is Unclear.
 */
type AttributionReadings = {
  obligation: { owed_by: string | null };
  payment: PaymentParties;
  fee: PaymentParties;
  penalty: PaymentParties;
  "exit-right": { held_by: string | null };
};

/** One side of a moved item: its stored text, its verified quotation (or null) and its reading. */
export type AttributionMoveSide<R> = { text: string; quotation: string | null; reading: R };

/**
 * One paired item whose party the two analyses read differently. `toUnclear`: a named party (or
 * "either") became Unclear. `toOtherParty`: a different party or "either", including a change of
 * payee alone. Unclear on the earlier draft and named on the later one is never a move.
 */
export type AttributionMove = {
  [K in AttributionMoveKind]: {
    kind: K;
    move: "toUnclear" | "toOtherParty";
    earlier: AttributionMoveSide<AttributionReadings[K]>;
    later: AttributionMoveSide<AttributionReadings[K]>;
  };
}[AttributionMoveKind];

export type DraftComparisonSideSummary = {
  contractId: string;
  analysisId: string;
  analysisCreatedAt: string;
  /** The analysis's source revision (`analysisSourceRevision`), or null without a verified one. */
  sourceRevision: string | null;
  /** Its coverage gaps, as "Before you sign" lists them (extraction warning included). */
  coverageGaps: ClarifyCoverageGap[];
  /**
   * True when the analysis describes an earlier version of the contract's text: its source revision
   * is known and differs from the current text's, or the contract's status isn't `ANALYZED`. Its
   * findings and facts still compare, but they may not describe the current text.
   */
  stale: boolean;
  /**
   * Whether a decision can be recorded on this side's items now: its analysis is not stale and has
   * a verified source revision. (The analysis compared is always the contract's latest.)
   */
  canCarryDecisions: boolean;
};

export type DraftComparison = {
  earlier: DraftComparisonSideSummary;
  later: DraftComparisonSideSummary;
  /**
   * Whether the two analyses read different texts: null when either has no source revision, so
   * the answer is unknown.
   */
  revisionsDiffer: boolean | null;
  /**
   * True when the comparison may miss something: either side has a coverage gap or an extraction
   * warning, no verified source revision, no text, or a stale analysis.
   */
  partial: boolean;
  facts: FactChange[];
  findings: DraftComparisonFindings;
  questions: DraftComparisonQuestions;
  questionItems: DraftComparisonQuestionItems;
  unclear: DraftComparisonUnclear;
  /**
   * Paired items whose party moved between the drafts, read only from the attributions both
   * analyses store (`attributionMoves`). A response from before this existed has none.
   */
  attributionMoves: AttributionMove[];
};

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** A value the analysis states: some text that is not a placeholder such as "Not specified". */
function stated(value: unknown): string | null {
  const trimmed = text(value);
  return trimmed !== null && isSubstantiveText(trimmed) ? trimmed : null;
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** How values, types and listed items are compared: quotation-normalised, trimmed, lowercased. */
function valueKey(value: string | null): string {
  return value === null ? "" : normalizeQuotation(value).trim().toLowerCase();
}

/** How verified quotations are compared: as the quotation verifier normalises them. */
function quotationKey(value: string): string {
  return normalizeQuotation(value).trim();
}

/**
 * Pairs items with equal keys, in order: the first earlier item with a key takes the first later
 * item with it, and so on. `matches[i]` is the later index paired with earlier item `i`, or null.
 */
function matchInOrder<T>(
  earlier: readonly T[],
  later: readonly T[],
  key: (item: T) => string,
): { matches: (number | null)[]; unmatchedLater: number[] } {
  const queues = new Map<string, number[]>();
  later.forEach((item, index) => {
    const k = key(item);
    const queue = queues.get(k);
    if (queue) queue.push(index);
    else queues.set(k, [index]);
  });
  const matches = earlier.map((item) => queues.get(key(item))?.shift() ?? null);
  const used = new Set(matches);
  const unmatchedLater = later
    .map((_, index) => index)
    .filter((index) => !used.has(index));
  return { matches, unmatchedLater };
}

type Report = {
  result: Record<string, unknown>;
  contractId: string;
};

function quotationOf(report: Report, ref: CitationRef): string | null {
  return citationForReport(report.result, report.contractId, ref)?.quote ?? null;
}

type SingularFacts = {
  notice: FactSide<NoticeValue> | null;
  renewal: FactSide<RenewalValue> | null;
  payment: FactSide<PaymentValue> | null;
  term: FactSide<TermValue> | null;
};

function singularFacts(report: Report): SingularFacts {
  const summary = record(report.result.summary);
  const cancellation = record(summary.cancellation);
  const renewal = record(summary.renewal);
  const payments = record(summary.payments);
  const term = record(summary.term);

  const days = cancellation.notice_period_days;
  const notice: NoticeValue = {
    days:
      typeof days === "number" && Number.isSafeInteger(days) && days >= 0
        ? days
        : null,
    text: stated(cancellation.notice_period_text),
  };
  const renewalValue: RenewalValue = {
    autoRenew:
      typeof renewal.auto_renew === "boolean" ? renewal.auto_renew : null,
    period: stated(renewal.renewal_period),
  };
  const payment: PaymentValue = {
    amount: stated(payments.amount),
    frequency: stated(payments.frequency),
  };
  const termValue: TermValue = {
    start: stated(term.start),
    end: stated(term.end),
    minimumTerm: stated(term.minimum_term),
  };

  return {
    notice: isNoticePeriodStated({
      notice_period_days: notice.days,
      notice_period_text: notice.text,
    })
      ? { value: notice, quotation: quotationOf(report, NOTICE_CITATION) }
      : null,
    renewal: isRenewalStated({
      auto_renew: renewalValue.autoRenew,
      renewal_period: renewalValue.period,
    })
      ? { value: renewalValue, quotation: quotationOf(report, RENEWAL_CITATION) }
      : null,
    payment: isPaymentStated(payment)
      ? { value: payment, quotation: quotationOf(report, PAYMENT_CITATION) }
      : null,
    term: isTermStated({
      start: termValue.start,
      end: termValue.end,
      minimum_term: termValue.minimumTerm,
    })
      ? { value: termValue, quotation: quotationOf(report, TERM_CITATION) }
      : null,
  };
}

/**
 * Whether two stated notice periods are the same: their day counts when both have one, otherwise
 * their wording (or "N days" for a bare count).
 */
function sameNotice(a: NoticeValue, b: NoticeValue): boolean {
  if (a.days !== null && b.days !== null) return a.days === b.days;
  const wording = (value: NoticeValue) =>
    valueKey(value.text ?? (value.days !== null ? `${value.days} days` : null));
  return wording(a) === wording(b);
}

const SAME_VALUE: { [K in keyof SingularFacts]: (a: FactValues[K], b: FactValues[K]) => boolean } = {
  notice: sameNotice,
  renewal: (a, b) => a.autoRenew === b.autoRenew && valueKey(a.period) === valueKey(b.period),
  payment: (a, b) =>
    valueKey(a.amount) === valueKey(b.amount) &&
    valueKey(a.frequency) === valueKey(b.frequency),
  term: (a, b) =>
    valueKey(a.start) === valueKey(b.start) &&
    valueKey(a.end) === valueKey(b.end) &&
    valueKey(a.minimumTerm) === valueKey(b.minimumTerm),
};

type ListedItem<V> = { index: number; side: FactSide<V>; key: string };

function listedItems(report: Report, fact: KnownListedFact): ListedItem<ListedValue>[] {
  const items = listedContainer(fact, report.result)?.[fact.list];
  return (Array.isArray(items) ? items : []).flatMap((item: unknown, index) => {
    const value = stated(item);
    return value === null
      ? []
      : [
          {
            index,
            key: valueKey(value),
            side: {
              value: { text: value },
              quotation: quotationOf(report, listedCitationRef(fact, index)),
            },
          },
        ];
  });
}

function keyDateItems(report: Report): ListedItem<KeyDateValue>[] {
  const dates = report.result.key_dates;
  return (Array.isArray(dates) ? dates : []).flatMap((entry: unknown, index) => {
    const keyDate = record(entry);
    const date = stated(keyDate.date);
    if (date === null) return [];
    const type = text(keyDate.type);
    return [
      {
        index,
        key: JSON.stringify([valueKey(type), valueKey(date)]),
        side: {
          value: { type, date },
          quotation: quotationOf(report, keyDateCitationRef(index)),
        },
      },
    ];
  });
}

/**
 * One side's checklist items as the contract page keys them and attaches decisions to them: the
 * checklist rebuilt (`clarifyBeforeSigning`), its keys (`clarifyChecklistKeys`) and the page's own
 * matcher (`matchClarifyDecisions`) against the analysis's source revision, as
 * `hasAttachedClarifyDecision` does. A decision the page lists under "Decisions from earlier
 * analyses" is attached to nothing here either.
 */
type SideItems = {
  /** By the finding's stored position (`FindingSide.number`). */
  finding: (number: number) => ChecklistItemRef;
  /** By the question's index in the checklist's `questions`. */
  question: (index: number) => ChecklistItemRef;
  /** By the item's index in the checklist's `unclear`. */
  unclear: (index: number) => ChecklistItemRef;
};

function sideItems(
  contractId: string,
  result: Record<string, unknown>,
  checklist: ReturnType<typeof clarifyBeforeSigning>,
  decisions: readonly DraftComparisonDecision[],
): SideItems {
  const keys = clarifyChecklistKeys(checklist, { contractId, resultJson: result });
  const { matched } = matchClarifyDecisions(
    decisions,
    keys,
    analysisSourceRevision(contractId, result),
  );
  const ref = (keyed: ClarifyKeyedItem | undefined): ChecklistItemRef => {
    const itemKey = keyed && !keyed.ambiguous ? keyed.key : null;
    const decision = itemKey === null ? undefined : matched.get(itemKey);
    return {
      itemKey,
      decision: decision
        ? {
            id: decision.id,
            state: decision.state,
            reason: decision.reason,
            updatedAt: decision.updatedAt,
          }
        : null,
    };
  };
  const byNumber = new Map<number, ClarifyKeyedItem>();
  checklist.findings.forEach((finding, index) => {
    const keyed = keys.findings[index];
    if (keyed) byNumber.set(finding.number, keyed);
  });
  return {
    finding: (number) => ref(byNumber.get(number)),
    question: (index) => ref(keys.questions[index]),
    unclear: (index) => ref(keys.unclear[index]),
  };
}

function findingsOf(report: Report, items: SideItems): FindingSide[] {
  const flags = report.result.red_flags;
  return (Array.isArray(flags) ? flags : []).flatMap((entry: unknown, index) => {
    if (!isRecord(entry)) return [];
    return [
      {
        ...items.finding(index + 1),
        number: index + 1,
        type: text(entry.type),
        severity:
          typeof entry.severity === "number" && Number.isFinite(entry.severity)
            ? Math.max(0, Math.min(10, entry.severity))
            : null,
        explanation: text(entry.explanation),
        quotation: quotationOf(report, index),
      },
    ];
  });
}

function compareFindings(
  earlier: FindingSide[],
  later: FindingSide[],
  inLaterText: (quote: string) => boolean,
): DraftComparisonFindings {
  const typeKey = (finding: FindingSide) => valueKey(finding.type);
  const pairs: FindingPair[] = [];

  // First, by type and verified quotation text; offsets are ignored, so text inserted before a
  // clause leaves its finding paired.
  const quotedEarlier = earlier.filter((finding) => finding.quotation !== null);
  const quotedLater = later.filter((finding) => finding.quotation !== null);
  const byQuotation = (finding: FindingSide) =>
    JSON.stringify([typeKey(finding), quotationKey(finding.quotation ?? "")]);
  const { matches } = matchInOrder(quotedEarlier, quotedLater, byQuotation);
  const pairedEarlier = new Set<FindingSide>();
  const pairedLater = new Set<FindingSide>();
  quotedEarlier.forEach((finding, index) => {
    const match = matches[index];
    if (match === null || match === undefined) return;
    const partner = quotedLater[match]!;
    pairs.push({ status: "unchanged", earlier: finding, later: partner });
    pairedEarlier.add(finding);
    pairedLater.add(partner);
  });

  // Then by type alone, only when exactly one finding on each side has that type. Otherwise the
  // leftovers of a type both sides still hold are ambiguous: never paired by guessing.
  const count = (findings: FindingSide[]) => {
    const counts = new Map<string, number>();
    for (const finding of findings) {
      counts.set(typeKey(finding), (counts.get(typeKey(finding)) ?? 0) + 1);
    }
    return counts;
  };
  const earlierCounts = count(earlier);
  const laterCounts = count(later);
  const leftEarlier = earlier.filter((finding) => !pairedEarlier.has(finding));
  const leftLater = later.filter((finding) => !pairedLater.has(finding));
  const leftLaterTypes = new Set(leftLater.map(typeKey));

  const ambiguousByType = new Map<string, AmbiguousFindings>();
  const unpairedEarlier: FindingSide[] = [];
  const unpairedLater = new Set(leftLater);
  for (const finding of leftEarlier) {
    const type = typeKey(finding);
    if (!leftLaterTypes.has(type)) {
      unpairedEarlier.push(finding);
    } else if (earlierCounts.get(type) === 1 && laterCounts.get(type) === 1) {
      const partner = leftLater.find((candidate) => typeKey(candidate) === type)!;
      pairs.push({ status: "changed", earlier: finding, later: partner });
      unpairedLater.delete(partner);
    } else {
      const group = ambiguousByType.get(type) ?? {
        type: finding.type,
        earlier: [],
        later: leftLater.filter((candidate) => typeKey(candidate) === type),
      };
      group.earlier.push(finding);
      ambiguousByType.set(type, group);
      for (const partner of group.later) unpairedLater.delete(partner);
    }
  }

  const textRemoved: FindingSide[] = [];
  const notReflagged: FindingSide[] = [];
  for (const finding of unpairedEarlier) {
    if (finding.quotation !== null && !inLaterText(finding.quotation)) {
      textRemoved.push(finding);
    } else {
      notReflagged.push(finding);
    }
  }

  return {
    paired: pairs.sort((a, b) => a.earlier.number - b.earlier.number),
    textRemoved,
    notReflagged,
    new: leftLater.filter((finding) => unpairedLater.has(finding)),
    ambiguous: [...ambiguousByType.values()],
  };
}

function compareQuestions(
  earlier: string[],
  later: string[],
  earlierItems: SideItems,
  laterItems: SideItems,
): { questions: DraftComparisonQuestions; questionItems: DraftComparisonQuestionItems } {
  const { matches, unmatchedLater } = matchInOrder(earlier, later, questionDecisionKey);
  const earlierSide = (index: number): QuestionSide => ({
    ...earlierItems.question(index),
    text: earlier[index]!,
  });
  const laterSide = (index: number): QuestionSide => ({
    ...laterItems.question(index),
    text: later[index]!,
  });
  const unchanged: DraftComparisonQuestionItems["unchanged"] = [];
  const noLongerAsked: QuestionSide[] = [];
  earlier.forEach((_, index) => {
    const match = matches[index];
    if (match === null || match === undefined) noLongerAsked.push(earlierSide(index));
    else unchanged.push({ earlier: earlierSide(index), later: laterSide(match) });
  });
  const added = unmatchedLater.map(laterSide);
  return {
    questions: {
      unchanged: unchanged.map((pair) => pair.later.text),
      new: added.map((question) => question.text),
      noLongerAsked: noLongerAsked.map((question) => question.text),
    },
    questionItems: { unchanged, new: added, noLongerAsked },
  };
}

function unclearOf(
  report: Report,
  checklist: ReturnType<typeof clarifyBeforeSigning>,
  items: SideItems,
): UnclearSide[] {
  return checklist.unclear.flatMap((item, index) => {
    // The checklist lists only items whose quotation verifies, so this is never null in practice.
    const quotation = quotationOf(report, item.ref);
    return quotation === null
      ? []
      : [{ ...items.unclear(index), kind: item.kind, value: item.value, quotation }];
  });
}

function compareUnclear(
  earlier: UnclearSide[],
  later: UnclearSide[],
  inLaterText: (quote: string) => boolean,
): DraftComparisonUnclear {
  const { matches, unmatchedLater } = matchInOrder(earlier, later, (item) =>
    JSON.stringify([item.kind, quotationKey(item.quotation)]),
  );
  const paired: DraftComparisonUnclear["paired"] = [];
  const textRemoved: UnclearSide[] = [];
  const noLongerUnclear: UnclearSide[] = [];
  earlier.forEach((item, index) => {
    const match = matches[index];
    if (match !== null && match !== undefined) {
      paired.push({ earlier: item, later: later[match]! });
    } else if (!inLaterText(item.quotation)) {
      textRemoved.push(item);
    } else {
      noLongerUnclear.push(item);
    }
  });
  return {
    paired,
    textRemoved,
    noLongerUnclear,
    new: unmatchedLater.map((index) => later[index]!),
  };
}

/** One stated item of a kind, with its pairing key and, when it has one, its recorded party. */
type AttributedItem<R> = { key: string; side: AttributionMoveSide<R> | null };

/** The stored party of an attributed item, its Unclear (null) included, as one comparable reading. */
function readingParty(kind: AttributionMoveKind, reading: AttributionReadings[AttributionMoveKind]) {
  return kind === "obligation"
    ? (reading as AttributionReadings["obligation"]).owed_by
    : kind === "exit-right"
      ? (reading as AttributionReadings["exit-right"]).held_by
      : (reading as PaymentParties).paid_by;
}

/** A reading compared after trimming: the payer and payee together for payments, fees and penalties. */
function readingKey(kind: AttributionMoveKind, reading: AttributionReadings[AttributionMoveKind]) {
  const trim = (value: string | null) => (value === null ? null : value.trim());
  const payee =
    kind === "payment" || kind === "fee" || kind === "penalty"
      ? trim((reading as PaymentParties).paid_to)
      : null;
  return JSON.stringify([trim(readingParty(kind, reading)), payee]);
}

/** A stored payer and payee, rebuilt so its fields are always the same two, in the same order. */
function paymentReading(parties: PaymentParties | null | undefined): PaymentParties | null {
  return parties ? { paid_by: parties.paid_by, paid_to: parties.paid_to } : null;
}

/**
 * One side's stated items of a cited list (fees, penalties, obligations), as `listedItems` pairs
 * them, each with its recorded party (`read`, given the stored item text), or none when `read`
 * gives none (null or undefined) or, with `needsQuotation`, the item has no verified quotation.
 */
function attributedListed<R>(
  report: Report,
  fact: KnownListedFact,
  read: (item: string) => R | null | undefined,
  needsQuotation = false,
): AttributedItem<R>[] {
  const items = listedContainer(fact, report.result)?.[fact.list];
  return (Array.isArray(items) ? items : []).flatMap((item: unknown, index) => {
    const value = stated(item);
    if (value === null || typeof item !== "string") return [];
    const quotation = quotationOf(report, listedCitationRef(fact, index));
    const reading = read(item);
    return [
      {
        key: valueKey(value),
        side:
          reading === null || reading === undefined || (needsQuotation && quotation === null)
            ? null
            : { text: value, quotation, reading },
      },
    ];
  });
}

/** One side's listed exit rights (`listedExitRights`), each with its recorded holder, if any. */
function attributedExitRights(report: Report): AttributedItem<AttributionReadings["exit-right"]>[] {
  return listedExitRights(report.result).map(({ item, index }) => {
    const holder = storedExitRightHolder(report.result, item);
    return {
      key: valueKey(item),
      side: holder
        ? {
            text: item.trim(),
            quotation: quotationOf(report, listedCitationRef(LISTED_EXIT_RIGHTS, index)),
            reading: { held_by: holder.held_by },
          }
        : null,
    };
  });
}

/**
 * Who owes one obligation, as `storedObligationOwner` reads it, but only when the report records
 * an entry for exactly that obligation: every obligation gets one, so the entry alone doesn't say
 * whether its clause was quoted (the caller checks that).
 */
function obligationReading(
  result: Record<string, unknown>,
  item: string,
): AttributionReadings["obligation"] | null | undefined {
  const owner = storedObligationOwner(result, item);
  if (owner === undefined) return undefined;
  const entries = result.obligation_attributions as unknown[];
  return entries.some((entry) => isRecord(entry) && entry.obligation === item)
    ? { owed_by: owner }
    : null;
}

/** One side's stated payment with its recorded payer and payee, when it has a verified quotation. */
function attributedPayment(
  report: Report,
  payment: FactSide<PaymentValue> | null,
): AttributedItem<PaymentParties>[] {
  if (!payment) return [];
  const reading = paymentReading(storedPaymentParties(report.result));
  return [
    {
      key: "payment",
      side:
        reading && payment.quotation !== null
          ? {
              text: [payment.value.amount, payment.value.frequency].filter(Boolean).join(" · "),
              quotation: payment.quotation,
              reading,
            }
          : null,
    },
  ];
}

/**
 * The paired items whose party moved (`AttributionMove`), in kind order (obligation, payment, fee,
 * penalty, exit right) and the earlier draft's order within each. Items pair in order by normalised
 * text, as the facts do, and the payment whenever both drafts state one. An item counts only when
 * both analyses record parties for its kind, both have an entry for it (obligations and the payment
 * also need a verified quotation, since their entry exists without one) and the readings differ.
 */
function compareAttributions(
  earlier: Report,
  later: Report,
  payments: { earlier: FactSide<PaymentValue> | null; later: FactSide<PaymentValue> | null },
): AttributionMove[] {
  const moves: AttributionMove[] = [];
  const kind = <K extends AttributionMoveKind>(
    name: K,
    before: AttributedItem<AttributionReadings[K]>[],
    after: AttributedItem<AttributionReadings[K]>[],
  ) => {
    const { matches } = matchInOrder(before, after, (item) => item.key);
    before.forEach((item, index) => {
      const match = matches[index];
      const partner = match === null || match === undefined ? null : after[match]!;
      if (!item.side || !partner?.side) return;
      const from = item.side.reading;
      const to = partner.side.reading;
      if (readingParty(name, from) === null) return;
      if (readingKey(name, from) === readingKey(name, to)) return;
      moves.push({
        kind: name,
        move: readingParty(name, to) === null ? "toUnclear" : "toOtherParty",
        earlier: item.side,
        later: partner.side,
      } as AttributionMove);
    });
  };
  const obligations = (report: Report) =>
    attributedListed(
      report,
      LISTED_OBLIGATIONS,
      (item) => obligationReading(report.result, item),
      true,
    );
  const paid = (report: Report, fact: typeof LISTED_FEES | typeof LISTED_PENALTIES) =>
    attributedListed(report, fact, (item) =>
      paymentReading(storedListedParties(fact, report.result, item)),
    );
  kind("obligation", obligations(earlier), obligations(later));
  kind("payment", attributedPayment(earlier, payments.earlier), attributedPayment(later, payments.later));
  kind("fee", paid(earlier, LISTED_FEES), paid(later, LISTED_FEES));
  kind("penalty", paid(earlier, LISTED_PENALTIES), paid(later, LISTED_PENALTIES));
  kind("exit-right", attributedExitRights(earlier), attributedExitRights(later));
  return moves;
}

function hasText(value: string | null): boolean {
  return typeof value === "string" && /\S/.test(value);
}

const NO_DECISIONS: DraftComparisonDecisions = { earlier: [], later: [] };

/**
 * Compares the earlier draft's latest analysis with the later draft's. See `DraftComparison` for
 * what each part means; `earlier` and `later` must be two different contracts, each with its latest
 * analysis. `decisions` are each contract's stored decisions; they are only attached to items, and
 * never change what is compared or how.
 */
export function compareDrafts(
  earlierSide: DraftComparisonSide,
  laterSide: DraftComparisonSide,
  decisions: DraftComparisonDecisions = NO_DECISIONS,
): DraftComparison {
  const earlier: Report = {
    result: record(earlierSide.analysis.resultJson),
    contractId: earlierSide.contractId,
  };
  const later: Report = {
    result: record(laterSide.analysis.resultJson),
    contractId: laterSide.contractId,
  };
  const inLaterText = createQuoteMatcher(laterSide.text ?? "");
  const earlierChecklist = clarifyBeforeSigning({
    contractId: earlierSide.contractId,
    extractionWarning: earlierSide.extractionWarning,
    resultJson: earlier.result,
  });
  const laterChecklist = clarifyBeforeSigning({
    contractId: laterSide.contractId,
    extractionWarning: laterSide.extractionWarning,
    resultJson: later.result,
  });
  const earlierItems = sideItems(
    earlierSide.contractId,
    earlier.result,
    earlierChecklist,
    decisions.earlier,
  );
  const laterItems = sideItems(laterSide.contractId, later.result, laterChecklist, decisions.later);

  /** Same value on both sides: unchanged unless the earlier quotation left the later text. */
  const sameStatus = (before: FactSide<unknown>): FactStatus =>
    before.quotation !== null && !inLaterText(before.quotation)
      ? "wordingChanged"
      : "unchanged";

  const facts: FactChange[] = [];
  const earlierSingular = singularFacts(earlier);
  const laterSingular = singularFacts(later);
  const singular = <K extends keyof SingularFacts>(kind: K) => {
    const before = earlierSingular[kind] as FactSide<FactValues[K]> | null;
    const after = laterSingular[kind] as FactSide<FactValues[K]> | null;
    if (!before && !after) return;
    const status: FactStatus = !before
      ? "added"
      : !after
        ? "removed"
        : SAME_VALUE[kind](before.value, after.value)
          ? sameStatus(before)
          : "changed";
    facts.push({ kind, status, before, after } as FactChange);
  };
  singular("notice");
  singular("renewal");
  singular("payment");
  singular("term");

  const listed = <K extends "fee" | "penalty" | "obligation" | "key-date">(
    kind: K,
    before: ListedItem<FactValues[K]>[],
    after: ListedItem<FactValues[K]>[],
  ) => {
    const { matches, unmatchedLater } = matchInOrder(before, after, (item) => item.key);
    before.forEach((item, index) => {
      const match = matches[index];
      const partner = match === null || match === undefined ? null : after[match]!;
      facts.push({
        kind,
        status: partner ? sameStatus(item.side) : "removed",
        before: item.side,
        after: partner?.side ?? null,
      } as FactChange);
    });
    for (const index of unmatchedLater) {
      facts.push({ kind, status: "added", before: null, after: after[index]!.side } as FactChange);
    }
  };
  listed("fee", listedItems(earlier, LISTED_FEES), listedItems(later, LISTED_FEES));
  listed("penalty", listedItems(earlier, LISTED_PENALTIES), listedItems(later, LISTED_PENALTIES));
  listed(
    "obligation",
    listedItems(earlier, LISTED_OBLIGATIONS),
    listedItems(later, LISTED_OBLIGATIONS),
  );
  listed("key-date", keyDateItems(earlier), keyDateItems(later));

  const summary = (
    side: DraftComparisonSide,
    coverageGaps: ClarifyCoverageGap[],
  ): DraftComparisonSideSummary => {
    const sourceRevision = analysisSourceRevision(side.contractId, side.analysis.resultJson);
    const stale =
      (side.status !== undefined && side.status !== null && side.status !== "ANALYZED") ||
      (sourceRevision !== null &&
        side.text !== null &&
        sourceRevision !== contractSourceRevision(side.text));
    return {
      contractId: side.contractId,
      analysisId: side.analysis.id,
      analysisCreatedAt: side.analysis.createdAt,
      sourceRevision,
      coverageGaps,
      stale,
      canCarryDecisions: !stale && sourceRevision !== null,
    };
  };
  const earlierSummary = summary(earlierSide, earlierChecklist.coverageGaps);
  const laterSummary = summary(laterSide, laterChecklist.coverageGaps);

  return {
    earlier: earlierSummary,
    later: laterSummary,
    revisionsDiffer:
      earlierSummary.sourceRevision && laterSummary.sourceRevision
        ? earlierSummary.sourceRevision !== laterSummary.sourceRevision
        : null,
    partial:
      earlierSummary.coverageGaps.length > 0 ||
      laterSummary.coverageGaps.length > 0 ||
      earlierSummary.sourceRevision === null ||
      laterSummary.sourceRevision === null ||
      earlierSummary.stale ||
      laterSummary.stale ||
      !hasText(earlierSide.text) ||
      !hasText(laterSide.text),
    facts,
    findings: compareFindings(
      findingsOf(earlier, earlierItems),
      findingsOf(later, laterItems),
      inLaterText,
    ),
    ...compareQuestions(
      earlierChecklist.questions,
      laterChecklist.questions,
      earlierItems,
      laterItems,
    ),
    unclear: compareUnclear(
      unclearOf(earlier, earlierChecklist, earlierItems),
      unclearOf(later, laterChecklist, laterItems),
      inLaterText,
    ),
    attributionMoves: compareAttributions(earlier, later, {
      earlier: earlierSingular.payment,
      later: laterSingular.payment,
    }),
  };
}
