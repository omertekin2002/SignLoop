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
