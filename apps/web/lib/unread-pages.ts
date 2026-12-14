// Why a PDF page with little or no selectable text was left unread, shared by the extraction
// (lib/text-extraction.ts), the parse protocol (lib/parse-protocol.ts) and the extraction warning
// (lib/upload-pipeline.ts). Dependency-free, so the upload routes can import it without tracing
// the parsers or the OCR engine.

/**
 * The most pages OCR reads in one PDF. text-extraction re-exports it; the extraction warning
 * names it when pages were left unread because the cap was reached.
 */
export const MAX_PDF_OCR_PAGES = 10;

/**
 * Why an unread page was not read, one per page:
 *
 * - `ocr_cap`: not reached, because MAX_PDF_OCR_PAGES recognitions were used.
 * - `ocr_budget`: not reached, or cut off, because the OCR time budget ran out.
 * - `ocr_unavailable`: OCR was busy or failed to start, an earlier page's recognition failed, or
 *   the PDF could not be opened for OCR.
 * - `image_unusable`: the page shows a scanned image, but none that OCR can read: too small or
 *   over the image pixel limit, covered or cut off, or otherwise refused by largestPageRaster.
 * - `drawing_not_rendered`: the page is drawn as vector paths, but not in a way the renderer
 *   models.
 * - `ocr_no_text`: OCR read the page and found no text.
 * - `unknown`: anything else, such as a page PDF.js could not fully read.
 * - `blank`: the page shows nothing that could be text (classifyUnreadPage said `blank`).
 *
 * The order is the order the extraction warning describes them in.
 */
export const UNREAD_PAGE_REASONS = [
  "ocr_cap",
  "ocr_budget",
  "ocr_unavailable",
  "image_unusable",
  "drawing_not_rendered",
  "ocr_no_text",
  "unknown",
  "blank",
] as const;
export type UnreadPageReason = (typeof UNREAD_PAGE_REASONS)[number];

/** One unread page and why it was not read. */
export type UnreadPageReasonEntry = { page: number; reason: UnreadPageReason };
