import { z } from "zod";
import { UNREAD_PAGE_REASONS, type UnreadPageReasonEntry } from "@/lib/unread-pages";

// How an uploaded PDF contract was read, page by page: which pages OCR read, which stayed unread
// and why. Every other page was read from its text layer, so those are implied, not listed. Built
// at upload from the parse answer and stored on the contract (contracts.page_coverage_json,
// migration 030). It imports only zod and the dependency-free unread-page reasons, so the upload
// route and the database layer can share it without tracing the parsers.

export const PAGE_COVERAGE_VERSION = 1;

/** A stored per-page coverage. Read a stored value back with parsePageCoverage. */
export const pageCoverageSchema = z.object({
  version: z.literal(PAGE_COVERAGE_VERSION),
  pageCount: z.number().int().positive(),
  ocrPages: z.array(z.number().int().positive()),
  unreadPages: z.array(
    z.object({
      page: z.number().int().positive(),
      reason: z.enum(UNREAD_PAGE_REASONS),
    }),
  ),
});
export type PageCoverage = z.infer<typeof pageCoverageSchema>;

/** The parts of a successful parse answer coverage is built from. */
export type PageCoverageInput = {
  method: string;
  pageCount?: number;
  sparseTextPages?: readonly number[];
  unreadPageReasons?: readonly UnreadPageReasonEntry[];
  ocrPages?: readonly number[];
};

const PDF_METHODS = new Set(["pdf_parse", "pdf_scanned", "pdf_ocr"]);

/** Sorted copy of distinct pages within 1..pageCount, or null for a duplicate or out-of-range page. */
function checkedPages(pages: readonly number[], pageCount: number): number[] | null {
  const sorted = [...pages].sort((a, b) => a - b);
  for (let index = 0; index < sorted.length; index++) {
    const page = sorted[index]!;
    if (!Number.isInteger(page) || page < 1 || page > pageCount) return null;
    if (index > 0 && sorted[index - 1] === page) return null;
  }
  return sorted;
}

/**
 * The per-page coverage of a successful PDF parse answer, or null when there is none to record: a
 * non-PDF answer, one without pageCount (an older parse function), or an inconsistent one (a page
 * outside 1..pageCount, a duplicate, a page both OCR'd and unread, or a reason for a page that is
 * not unread). Null never claims a page was read. An unread page without a reason is `unknown`.
 */
export function buildPageCoverage(outcome: PageCoverageInput): PageCoverage | null {
  if (!PDF_METHODS.has(outcome.method)) return null;
  const { pageCount } = outcome;
  if (typeof pageCount !== "number" || !Number.isInteger(pageCount) || pageCount < 1) {
    return null;
  }
  const ocrPages = checkedPages(outcome.ocrPages ?? [], pageCount);
  const unread = checkedPages(outcome.sparseTextPages ?? [], pageCount);
  if (!ocrPages || !unread) return null;
  const unreadSet = new Set(unread);
  if (ocrPages.some((page) => unreadSet.has(page))) return null;

  const reasons = new Map<number, UnreadPageReasonEntry["reason"]>();
  for (const { page, reason } of outcome.unreadPageReasons ?? []) {
    if (!unreadSet.has(page) || reasons.has(page)) return null;
    reasons.set(page, reason);
  }
  const candidate = {
    version: PAGE_COVERAGE_VERSION,
    pageCount,
    ocrPages,
    unreadPages: unread.map((page) => ({ page, reason: reasons.get(page) ?? "unknown" })),
  };
  // An unknown reason string (not one of UNREAD_PAGE_REASONS) fails here, too.
  return parsePageCoverage(candidate);
}

/**
 * A stored coverage value, or null when it is missing or does not parse, including one whose
 * pages contradict each other or its page count.
 */
export function parsePageCoverage(value: unknown): PageCoverage | null {
  const parsed = pageCoverageSchema.safeParse(value);
  if (!parsed.success) return null;
  const { pageCount, ocrPages, unreadPages } = parsed.data;
  const ocr = checkedPages(ocrPages, pageCount);
  const unread = checkedPages(
    unreadPages.map(({ page }) => page),
    pageCount,
  );
  if (!ocr || !unread) return null;
  const unreadSet = new Set(unread);
  if (ocr.some((page) => unreadSet.has(page))) return null;
  return parsed.data;
}
