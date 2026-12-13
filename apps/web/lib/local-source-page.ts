import {
  SOURCE_PAGE_SIZE,
  type SourceCitation,
  type SourcePage,
} from "@/lib/source-citation-types";

/**
 * The revision a stored contract text carries: `sha256:` and the hex SHA-256 of its UTF-8 bytes, as
 * `CONTRACT_CONTENT_REVISION` computes it in SQL (lib/server-db.ts). Runs in the browser (and in
 * Node), so a page that holds its text can check a report's citations against it.
 */
export async function sourceTextRevision(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `sha256:${hex}`;
}

/**
 * One page of a text the browser already holds, in the shape `GET /api/contracts/<id>/source`
 * returns (`SourcePageSchema`), with the same checks: the requested revision must be the text's, a
 * page past the end is out of range, and a citation's quotation must be the text between its
 * offsets. Code points throughout, like the route. Throws an Error naming the problem otherwise.
 */
export function localSourcePage({
  contractId,
  text,
  revision,
  offset,
  requestedRevision,
  citation,
  extractionWarning = null,
}: {
  contractId: string;
  text: string;
  /** `sourceTextRevision(text)`. */
  revision: string;
  offset: number;
  /** The revision the request names, as a citation's request does. */
  requestedRevision?: string;
  /** The citation to highlight, when the request opens a quotation. */
  citation?: SourceCitation | null;
  extractionWarning?: string | null;
}): SourcePage {
  if (requestedRevision !== undefined && requestedRevision !== revision)
    throw new Error(
      "Source changed. The text used by this analysis is no longer available. Open the current source separately.",
    );
  const chars = Array.from(text);
  const total = chars.length;
  if (!Number.isInteger(offset) || offset < 0 || (offset > 0 && offset >= total))
    throw new Error("Source page is out of range");
  if (
    citation &&
    (citation.revision !== revision ||
      citation.contract_id.toLowerCase() !== contractId.toLowerCase() ||
      citation.end > total ||
      chars.slice(citation.start, citation.end).join("") !== citation.quote)
  )
    throw new Error(
      "This quotation could not be verified against the analyzed contract excerpt",
    );
  const pageChars = chars.slice(offset, offset + SOURCE_PAGE_SIZE);
  const end = offset + pageChars.length;
  return {
    contractId,
    revision,
    text: pageChars.join(""),
    offset,
    totalCharacters: total,
    nextOffset: end < total ? end : null,
    previousOffset: offset > 0 ? Math.max(0, offset - SOURCE_PAGE_SIZE) : null,
    extractionWarning,
    highlight:
      citation && citation.start >= offset && citation.end <= end ? citation : null,
  };
}
