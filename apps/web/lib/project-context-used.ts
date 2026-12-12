import {
  ProjectContextRecordSchema,
  type ProjectContextDocumentRead,
  type ProjectContextRecord,
} from "@/lib/schemas";
import { isRecord } from "@/lib/utils";

/** The contract page card's and the briefs' heading. */
export const PROJECT_CONTEXT_HEADING = "Project context used";

/** Shown with every list of the project documents an analysis read. */
export const PROJECT_CONTEXT_NOTE =
  "Used as background for the analysis. SignLoop doesn't quote project documents as contract evidence.";

/**
 * The analysis's record of the project context it read (`project_context`, stored by the analyze
 * route), when there is something to show: null for a contract in no project, an analysis stored
 * before the record existed, a malformed record, or a project that had no documents to read.
 */
export function projectContextUsed(result: unknown): ProjectContextRecord | null {
  if (!isRecord(result)) return null;
  const parsed = ProjectContextRecordSchema.safeParse(result.project_context);
  if (!parsed.success) return null;
  const { documents, notRead } = parsed.data;
  return documents.length || notRead ? parsed.data : null;
}

const characters = (count: number) => count.toLocaleString("en-US");

/** The stored type as the project page shows it: "prior_contract" reads "prior contract". */
export function projectContextTypeLabel(documentType: string): string {
  return documentType.replace(/_/g, " ").replace(/\s+/g, " ").trim() || "other";
}

/** "read 3,000 of 41,200 characters", or "whole document, 1,234 characters". */
export function projectContextReadLabel(document: ProjectContextDocumentRead): string {
  return document.truncated
    ? `read ${characters(document.charactersRead)} of ${characters(document.charactersTotal)} characters`
    : `whole document, ${characters(document.charactersTotal)} ${document.charactersTotal === 1 ? "character" : "characters"}`;
}

/** "Client brief (brief) · read 3,000 of 41,200 characters". */
export function projectContextDocumentLine(document: ProjectContextDocumentRead): string {
  return `${document.title} (${projectContextTypeLabel(document.documentType)}) · ${projectContextReadLabel(document)}`;
}

/** "1 more document wasn't read", "3 more documents weren't read". */
export function projectContextNotReadLine(notRead: number): string {
  return notRead === 1
    ? "1 more document wasn't read"
    : `${notRead} more documents weren't read`;
}

/**
 * How the contract's project changed since its latest analysis read it (`projectContextChange` on
 * `GET /api/contracts/[id]`, computed by `getContractByIdForUser`). Null there when nothing changed.
 */
export type ProjectContextChange = {
  /**
   * Readable documents now in the project that the analysis's prompt would have read ahead of the
   * documents it lists: added since, or while it ran.
   */
  added: number;
  /** Documents the analysis read that are no longer in the project, with their recorded titles. */
  removed: { id: string; title: string }[];
};

/** Marks a removed document's line in the "Project context used" card and the briefs. */
export const PROJECT_CONTEXT_DELETED_MARKER = "(deleted from the project since)";

/** The ids of the documents the change says were deleted, for marking their lines. */
export function removedProjectDocumentIds(
  change: ProjectContextChange | null | undefined,
): ReadonlySet<string> {
  return new Set((change?.removed ?? []).map((document) => document.id.toLowerCase()));
}

/** Whether a recorded document is one the change says was deleted. */
export function projectDocumentRemoved(
  removedIds: ReadonlySet<string>,
  document: { id: string | null },
): boolean {
  return Boolean(document.id && removedIds.has(document.id.toLowerCase()));
}

/** "1 document added, 2 documents it read were deleted"; a part with a count of 0 is left out. */
export function projectContextChangeSummary(change: ProjectContextChange): string {
  const removed = change.removed.length;
  return [
    change.added > 0
      ? `${change.added} ${change.added === 1 ? "document" : "documents"} added`
      : null,
    removed > 0
      ? `${removed} ${removed === 1 ? "document it read was" : "documents it read were"} deleted`
      : null,
  ]
    .filter((part): part is string => part !== null)
    .join(", ");
}

/**
 * The caution the contract page shows, and both briefs carry, when the project's documents changed
 * after the latest analysis. `readDocuments` is whether the analysis read any project document (the
 * "Project context used" list is not empty); `rerun` adds the page's call to re-run it, which the
 * briefs leave out.
 */
export function projectContextChangeCaution(
  change: ProjectContextChange,
  { readDocuments, rerun }: { readDocuments: boolean; rerun: boolean },
): string {
  return [
    `Your project's documents changed after this analysis: ${projectContextChangeSummary(change)}.`,
    readDocuments
      ? `The analysis used the documents listed under ${PROJECT_CONTEXT_HEADING}.`
      : "The analysis read none of the project's documents.",
    rerun ? "Re-run it to read the project as it is now." : null,
  ]
    .filter((sentence): sentence is string => sentence !== null)
    .join(" ");
}

/** The change worth showing: null when there is none, or it reports nothing. */
export function projectContextChangeToShow(
  change: ProjectContextChange | null | undefined,
): ProjectContextChange | null {
  return change && (change.added > 0 || change.removed.length > 0) ? change : null;
}
