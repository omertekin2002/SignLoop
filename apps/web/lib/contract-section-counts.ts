import type { AnalysisResult } from "@/lib/schemas";
import { regionalComparisonsView } from "@/lib/regional-comparisons";
import { isRecord } from "@/lib/utils";

/** What a collapsed card's toggle says when its card lists nothing. */
export const NONE_IDENTIFIED_COUNT = "None identified";

/**
 * How many items each reference card on the contract page and `/sample` renders, read from the same
 * fields with the same filters as the cards: the obligations card lists each non-blank string in
 * `obligations` (`ListedSources` and `groupObligationsByParty`), Key dates every entry of
 * `key_dates`, Findings and draft emails every entry of `red_flags` and of
 * `next_actions.email_templates`, and Regional comparisons the records `regionalComparisonsView`
 * keeps. `regionalComparisons` is null when the page shows no card of them (none, or withheld).
 */
export type ContractSectionCounts = {
  obligations: number;
  keyDates: number;
  findings: number;
  draftEmails: number;
  regionalComparisons: number | null;
};

const entries = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function contractSectionCounts(result: unknown): ContractSectionCounts {
  const report = isRecord(result) ? result : {};
  const nextActions = isRecord(report.next_actions) ? report.next_actions : {};
  const comparisons = regionalComparisonsView(report as Partial<AnalysisResult>);
  return {
    obligations: entries(report.obligations).filter(
      (item) => typeof item === "string" && Boolean(item.trim()),
    ).length,
    keyDates: entries(report.key_dates).length,
    findings: entries(report.red_flags).length,
    draftEmails: entries(nextActions.email_templates).length,
    regionalComparisons:
      comparisons && comparisons.status !== "withheld" ? comparisons.items.length : null,
  };
}

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** "7 obligations", "1 obligation", or "None identified". */
export function obligationsCountLabel(count: number): string {
  return count ? plural(count, "obligation", "obligations") : NONE_IDENTIFIED_COUNT;
}

/** "3 key dates", "1 key date", or "None identified". */
export function keyDatesCountLabel(count: number): string {
  return count ? plural(count, "key date", "key dates") : NONE_IDENTIFIED_COUNT;
}

/** "4 findings, 2 draft emails", "1 finding, no draft emails", or "None identified". */
export function findingsCountLabel(findings: number, draftEmails: number): string {
  if (!findings && !draftEmails) return NONE_IDENTIFIED_COUNT;
  return [
    findings ? plural(findings, "finding", "findings") : "no findings",
    draftEmails ? plural(draftEmails, "draft email", "draft emails") : "no draft emails",
  ].join(", ");
}

/** "2 documents" or "1 document": the project context documents an analysis read. */
export function projectContextCountLabel(count: number): string {
  return plural(count, "document", "documents");
}

/** "2 differences", "1 difference", or "No differences found": the Against your project card's toggle. */
export function projectDifferencesCountLabel(count: number): string {
  return count ? plural(count, "difference", "differences") : "No differences found";
}

/** "2 comparisons", "1 comparison", or "None identified". */
export function regionalComparisonsCountLabel(count: number): string {
  return count ? plural(count, "comparison", "comparisons") : NONE_IDENTIFIED_COUNT;
}
