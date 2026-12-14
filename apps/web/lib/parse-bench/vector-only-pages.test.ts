import { getDocumentProxy, getResolvedPDFJS } from "unpdf";
import { describe, expect, it } from "vitest";
import { parseDocument } from "@/lib/document-parser";
import { classifyUnreadPage } from "@/lib/pdf-rasters";
import {
  buildMixedPdf,
  clauseText,
  MIXED_PDF_LAYOUT,
  PARSE_BENCH_FIXTURES,
  PDF_MIME_TYPE,
  vectorOnlyPageLines,
} from "@/lib/parse-bench/fixtures";
import { buildPageCoverage } from "@/lib/page-coverage";
import { getExtractionWarning } from "@/lib/upload-pipeline";

const { scannedPage, vectorOnlyPages } = MIXED_PDF_LAYOUT;

/** The opening words of a text page of the mixed PDF: its first clause starts the page. */
const firstWordsOf = (page: number) =>
  clauseText(page * 12)
    .split(" ")
    .slice(0, 6)
    .join(" ");

describe("vector-only PDF pages", () => {
  it("builds vector-only pages with no text layer and no image, around a scanned page", async () => {
    const bytes = await buildMixedPdf();
    const { OPS } = await getResolvedPDFJS();
    const imageOps = new Set<number>([
      OPS.paintImageXObject,
      OPS.paintInlineImageXObject,
      OPS.paintImageMaskXObject,
      OPS.paintImageXObjectRepeat,
    ]);
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    try {
      expect(pdf.numPages).toBe(MIXED_PDF_LAYOUT.pages);
      for (let number = 1; number <= pdf.numPages; number++) {
        const page = await pdf.getPage(number);
        const text = await page.getTextContent();
        const { fnArray } = await page.getOperatorList();
        const paintsImage = fnArray.some((op) => imageOps.has(op));
        if (vectorOnlyPages.includes(number)) {
          // Letter shapes drawn as filled paths: no text operators, no raster for OCR to read.
          expect(text.items).toHaveLength(0);
          expect(paintsImage).toBe(false);
          // PDF.js folds each path and its fill into one constructPath operation.
          expect(fnArray).toContain(OPS.constructPath);
          // What lets parsing render the page for OCR: it is drawn as vector paths, not blank.
          expect(await classifyUnreadPage(pdf, number)).toBe("drawn");
        } else if (number === scannedPage) {
          expect(text.items).toHaveLength(0);
          expect(paintsImage).toBe(true);
        } else {
          expect(text.items.length).toBeGreaterThan(0);
          expect(paintsImage).toBe(false);
        }
        page.cleanup();
      }
    } finally {
      await pdf.destroy();
    }
  });

  it("reads the vector-only pages by OCR from a rendering, in page order, alongside the scanned page", async () => {
    const outcome = await parseDocument(
      Buffer.from(await buildMixedPdf()),
      PDF_MIME_TYPE,
      AbortSignal.timeout(60_000),
    );

    // OCR reads the scanned page from its raster and the vector-only pages from a rendering of
    // their paths (renderDrawnPage in lib/pdf-path-raster.ts), so no page is left unread.
    expect(outcome).toMatchObject({
      ok: true,
      method: "pdf_ocr",
      ocrPages: [scannedPage, ...vectorOnlyPages],
    });
    if (!outcome.ok) return;
    expect(outcome.sparseTextPages).toEqual([]);
    expect(outcome.text).toContain("Termination fee: 250 USD");

    // Each vector-only page's text lands in page order, between the scanned page's text and the
    // next text page's. Consecutive pages share clauses, so each search starts where the previous
    // one matched: the page's first line, then its last.
    const text = outcome.text.replace(/\s+/g, " ");
    let previous = text.indexOf("Termination fee: 250 USD");
    expect(previous).toBeGreaterThan(0);
    for (const page of vectorOnlyPages) {
      const lines = vectorOnlyPageLines(page);
      for (const line of [lines[0]!, lines.at(-1)!]) {
        const at = text.indexOf(line, previous + 1);
        expect(at, `page ${page}: "${line}"`).toBeGreaterThan(previous);
        previous = at;
      }
    }
    const nextTextPage = Math.max(...vectorOnlyPages) + 1;
    expect(
      text.indexOf(firstWordsOf(nextTextPage), previous + 1),
    ).toBeGreaterThan(previous);

    // The existing OCR warning covers them; no page is called unread.
    const warning = getExtractionWarning({
      method: outcome.method,
      confidence: outcome.confidence,
      sparseTextPages: outcome.sparseTextPages,
      ocrPages: outcome.ocrPages,
      ocrConfidence: outcome.ocrConfidence,
    });
    expect(warning).toContain(
      `Pages ${scannedPage}–${vectorOnlyPages.at(-1)} were read by OCR`,
    );
    expect(warning).not.toContain("little or no selectable text");

    // The stored per-page coverage matches the fixture: every page counted, the scanned and
    // vector-only pages read by OCR, none unread.
    const mixed = PARSE_BENCH_FIXTURES.find(({ name }) => name === "mixed-pdf")!;
    expect(outcome.pageCount).toBe(MIXED_PDF_LAYOUT.pages);
    expect(buildPageCoverage(outcome)).toEqual({
      version: 1,
      pageCount: MIXED_PDF_LAYOUT.pages,
      ocrPages: mixed.expected.ocrPages,
      unreadPages: mixed.expected.sparseTextPages.map((page) => ({
        page,
        reason: expect.any(String),
      })),
    });
  }, 60_000);
});
