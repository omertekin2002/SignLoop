import { ProjectDifferenceSchema, type ProjectDifference } from "@/lib/schemas";
import { PROJECT_CONTEXT_HEADING } from "@/lib/project-context-used";
import { PROJECT_DIFFERENCES_LIST } from "@/lib/project-difference-citations";
import { isRecord } from "@/lib/utils";

/** The contract page card's heading and its nav label. */
export const PROJECT_DIFFERENCES_HEADING = "Against your project";

/**
 * Always shown inside the card: what the comparison covered and what it can't say. It never says
 * which side is right, and never that the contract matches the project.
 */
export const PROJECT_DIFFERENCES_NOTE = `SignLoop compared the contract with the parts of your project documents it read (see ${PROJECT_CONTEXT_HEADING}). It lists differences it could quote on both sides; it doesn't say which version is right, and it can't show what either document leaves out.`;

/** The card's text when the analysis stored no difference. Never "the contract matches your project". */
export const PROJECT_DIFFERENCES_EMPTY =
  "SignLoop found no differences it could quote on both sides.";

/** Labels a project quotation, so it is never read as the contract's text. */
export const PROJECT_QUOTATION_LABEL = "From your project:";

/** One stored difference, with its index in the stored `project_differences` (its citation reference). */
export type ProjectDifferenceItem = { index: number; difference: ProjectDifference };

export type ProjectDifferencesView = {
  /** The well-formed stored differences, in stored order. */
  items: ProjectDifferenceItem[];
  /** `project_differences_unverified`: proposed differences the server could not verify. */
  unverified: number;
};

/**
 * The differences an analysis stored between the contract and its project's documents
 * (`project_differences`, stored by finalizeAnalysisResult), when it stored the list: null for a
 * contract in no project, an analysis stored before the list existed, or a value that is not a list.
 * An empty list is a view with no items. Entries that are not a verified difference (a leftover
 * proposal, a missing citation) are skipped and not counted.
 */
export function projectDifferencesView(result: unknown): ProjectDifferencesView | null {
  if (!isRecord(result)) return null;
  const stored = result[PROJECT_DIFFERENCES_LIST];
  if (!Array.isArray(stored)) return null;
  const items = stored.flatMap((entry, index) => {
    const parsed = ProjectDifferenceSchema.safeParse(entry);
    return parsed.success ? [{ index, difference: parsed.data }] : [];
  });
  const unverified = result.project_differences_unverified;
  return {
    items,
    unverified:
      typeof unverified === "number" && Number.isSafeInteger(unverified) && unverified > 0
        ? unverified
        : 0,
  };
}

/** "1 more possible difference wasn't shown…", "3 more possible differences weren't shown…". */
export function projectDifferencesUnverifiedLine(count: number): string {
  return count === 1
    ? "1 more possible difference wasn't shown because its quotations couldn't be verified."
    : `${count} more possible differences weren't shown because their quotations couldn't be verified.`;
}
