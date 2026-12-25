import { getDocumentProxy, getResolvedPDFJS } from "unpdf";
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument } from "@/lib/document-parser";
import { classifyUnreadPage } from "@/lib/pdf-rasters";
import {
  buildMixedPdf,
  MIXED_PDF_LAYOUT,
  PDF_MIME_TYPE,
} from "@/lib/parse-bench/fixtures";
import { getExtractionWarning } from "@/lib/upload-pipeline";

const { scannedPage, vectorOnlyPages } = MIXED_PDF_LAYOUT;

describe("vector-only PDF pages (known gap)", () => {
  let mixedPdfBytes: Uint8Array;

  beforeAll(async () => {
    mixedPdfBytes = await buildMixedPdf();
  }, 30_000);

  it("builds vector-only pages with no text layer and no image, around a scanned page", async () => {
    const { OPS } = await getResolvedPDFJS();
    const imageOps = new Set<number>([
      OPS.paintImageXObject,
      OPS.paintInlineImageXObject,
      OPS.paintImageMaskXObject,
      OPS.paintImageXObjectRepeat,
    ]);
    const pdf = await getDocumentProxy(new Uint8Array(mixedPdfBytes));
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
          // What a later slice can tell the user: the page is drawn as vector paths, not blank.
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

  it("flags the vector-only pages as sparse and does not OCR them, while the scanned page is read", async () => {
    const outcome = await parseDocument(
      Buffer.from(mixedPdfBytes),
      PDF_MIME_TYPE,
      AbortSignal.timeout(60_000),
    );

    // KNOWN GAP, pinned on purpose. OCR reads only a page's largest embedded raster
    // (largestPageRaster in lib/pdf-rasters.ts), and these pages have none, so they are never read
    // and the warning calls them possibly scanned. Later slices of "Read the whole document"
    // (#274's Direction) say why such a page wasn't read, then render it for OCR; update this test
    // when they change what parseDocument reports for these pages.
    expect(outcome).toMatchObject({
      ok: true,
      method: "pdf_ocr",
      sparseTextPages: [...vectorOnlyPages],
      ocrPages: [scannedPage],
    });
    if (!outcome.ok) return;
    for (const page of vectorOnlyPages) {
      expect(outcome.ocrPages).not.toContain(page);
    }
    expect(outcome.text).toContain("Termination fee: 250 USD");
    expect(
      getExtractionWarning({
        method: outcome.method,
        confidence: outcome.confidence,
        sparseTextPages: outcome.sparseTextPages,
        ocrPages: outcome.ocrPages,
        ocrConfidence: outcome.ocrConfidence,
      }),
    ).toContain(
      `Pages ${vectorOnlyPages.join("–")} have little or no selectable text. Any text on them is included, but if they are scanned images, their content is missing from the analysis.`,
    );
  }, 60_000);
});
