// Dependency-free so source-citations can resolve project-difference citations without importing schemas.

/**
 * Each stored project difference (`project_differences`, at the report's root) holds a verified
 * contract quotation (`contract_citation`) and a verified quotation of a project document
 * (`project_citation`). Only the contract quotation is contract evidence: the source viewer names it
 * by the difference's index in the stored list (`project-difference-<n>`), and nothing resolves the
 * project quotation as a contract citation.
 */
export const PROJECT_DIFFERENCES_LIST = "project_differences"; // PROJECT_DIFFERENCES in lib/project-differences.ts
const PROJECT_DIFFERENCE_PREFIX = "project-difference";

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** A citation reference to the contract quotation of the difference at an index in `project_differences`. */
export type ProjectDifferenceCitationRef = `project-difference-${number}`;

export function projectDifferenceCitationRef(index: number): ProjectDifferenceCitationRef {
  return `${PROJECT_DIFFERENCE_PREFIX}-${index}`;
}

/** The references project differences accept: `project-difference-` and an index of at most three digits. */
export const PROJECT_DIFFERENCE_CITATION_PATTERN = /^project-difference-(\d{1,3})$/;

/** The index a reference names in `project_differences`, or null when it is not such a reference. */
export function projectDifferenceCitationIndex(ref: unknown): number | null {
  const match =
    typeof ref === "string" ? PROJECT_DIFFERENCE_CITATION_PATTERN.exec(ref) : null;
  return match ? Number(match[1]) : null;
}

export function isProjectDifferenceCitationRef(
  ref: unknown,
): ref is ProjectDifferenceCitationRef {
  return projectDifferenceCitationIndex(ref) !== null;
}

/**
 * The contract citation a project-difference reference names in a stored report, or null. Only a
 * stored difference (one with a `project_citation`, which a model's proposal never has) is read, and
 * only its `contract_citation`: the project quotation is never returned. This is looser than the
 * card's check (`projectDifferencesView` parses the whole entry), on purpose: what it returns is
 * still checked as a contract citation of this contract and revision before anything is shown.
 */
export function storedProjectDifferenceCitation(report: unknown, ref: unknown): unknown {
  const index = projectDifferenceCitationIndex(ref);
  if (index === null || !isObject(report)) return null;
  const differences = report[PROJECT_DIFFERENCES_LIST];
  if (!Array.isArray(differences)) return null;
  const entry = differences[index];
  return isObject(entry) && isObject(entry.project_citation)
    ? (entry.contract_citation ?? null)
    : null;
}
