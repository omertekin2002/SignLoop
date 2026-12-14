import { PDFDocument, rgb, StandardFonts, type PDFPage } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePng } from "./png-encode";

// Drawn-page OCR inside extractTextFromPdf on small PDFs built in memory with pdf-lib: the
// installed PDF.js, classifyUnreadPage and renderDrawnPage run for real, and only the OCR engine is
// mocked, so each test sees which pages reach it. pdf-ocr.test.ts covers the loop's bounds with
// everything mocked; parse-bench/vector-only-pages.test.ts runs the real engine on the mixed PDF.

const mocks = vi.hoisted(() => ({ createWorker: vi.fn() }));

vi.mock("tesseract.js", () => ({
  createWorker: mocks.createWorker,
  OEM: { LSTM_ONLY: 1 },
}));

// 300 points square: rendered at 200 dpi, 834 pixels a side.
const SIDE = 300;
const RENDERED_SIDE = Math.ceil((SIDE * 200) / 72);

/** Letter-like outlines: closed curves, as a glyph drawn as a path is. */
function drawShapes(page: PDFPage) {
  for (let row = 0; row < 3; row++) {
    for (let column = 0; column < 4; column++) {
      page.drawSvgPath("M 0 0 C 0 -20 20 -20 20 0 C 20 20 0 20 0 0 Z", {
        x: 40 + column * 60,
        y: 240 - row * 80,
        color: rgb(0, 0, 0),
      });
    }
  }
}

/** A rule and a border: straight lines only, which classifyUnreadPage calls blank. */
function drawRule(page: PDFPage) {
  page.drawLine({
    start: { x: 40, y: 150 },
    end: { x: 260, y: 150 },
    thickness: 1,
    color: rgb(0, 0, 0),
  });
}

type PageKind = "drawn" | "blank" | "drawn+text" | "drawn+image";

async function buildPdf(kinds: PageKind[]): Promise<Buffer> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  // A 2×2 stamp: too small to hold page content, but an image the renderer does not draw.
  const stamp = await document.embedPng(
    encodePng({ data: new Uint8Array(4), width: 2, height: 2, channels: 1 }),
  );
  for (const kind of kinds) {
    const page = document.addPage([SIDE, SIDE]);
    if (kind === "blank") {
      drawRule(page);
      continue;
    }
    drawShapes(page);
    // A page number in a font: selectable text the renderer does not draw.
    if (kind === "drawn+text") {
      page.drawText("p. 3", { x: 140, y: 20, size: 10, font });
    }
    if (kind === "drawn+image") {
      page.drawImage(stamp, { x: 140, y: 10, width: 20, height: 20 });
    }
  }
  return Buffer.from(await document.save());
}

function fakeWorker() {
  let call = 0;
  const recognize = vi.fn(async () => {
    call += 1;
    return { data: { text: `Rendered page text ${call}.`, confidence: 88 } };
  });
  return { recognize, terminate: vi.fn().mockResolvedValue(undefined) };
}

/** The width and height in a PNG file's header. */
function pngSize(image: Buffer): { width: number; height: number } {
  return { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
}

async function loadExtraction() {
  vi.resetModules();
  return import("./text-extraction");
}

beforeEach(() => {
  mocks.createWorker.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OCR of PDF pages drawn as vector paths", () => {
  it("builds pages the classifier and the renderer see as intended", async () => {
    const { getDocumentProxy } = await import("unpdf");
    const { classifyUnreadPage } = await import("./pdf-rasters");
    const { renderDrawnPage } = await import("./pdf-path-raster");
    const pdf = await getDocumentProxy(
      new Uint8Array(
        await buildPdf(["drawn", "blank", "drawn+text", "drawn+image"]),
      ),
    );
    try {
      const seen: Array<[string, boolean]> = [];
      for (let page = 1; page <= pdf.numPages; page++) {
        const raster = await renderDrawnPage(pdf, page, {
          scale: 1,
          maxPixels: SIDE * SIDE,
        });
        seen.push([await classifyUnreadPage(pdf, page), raster !== null]);
      }
      // The blank page would render; parsing never renders it, because it is not drawn.
      expect(seen).toEqual([
        ["drawn", true],
        ["blank", true],
        ["drawn", false],
        ["drawn", false],
      ]);
    } finally {
      await pdf.destroy();
    }
  });
  it("renders a drawn page and reads it, and leaves blank and unrenderable pages flagged", async () => {
    const worker = fakeWorker();
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf } = await loadExtraction();

    const result = await extractTextFromPdf(
      await buildPdf(["drawn", "blank", "drawn+text", "drawn+image"]),
    );

    // Page 3's own text ("p. 3") is kept, but its drawn content was not read.
    expect(result).toMatchObject({
      text: "Rendered page text 1. p. 3",
      method: "pdf_ocr",
      ocrPages: [1],
      sparseTextPages: [2, 3, 4],
      unreadPageReasons: [
        { page: 2, reason: "blank" },
        { page: 3, reason: "drawing_not_rendered" },
        { page: 4, reason: "drawing_not_rendered" },
      ],
      ocrConfidence: 88,
    });
    expect(mocks.createWorker).toHaveBeenCalledOnce();
    expect(worker.recognize).toHaveBeenCalledOnce();
    const [image] = worker.recognize.mock.calls[0] as unknown as [Buffer];
    expect(image.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect(pngSize(image)).toEqual({
      width: RENDERED_SIDE,
      height: RENDERED_SIDE,
    });
  });

  it("starts no OCR engine when no page can be rendered", async () => {
    const { extractTextFromPdf } = await loadExtraction();

    const result = await extractTextFromPdf(
      await buildPdf(["blank", "drawn+text", "drawn+image"]),
    );

    expect(result).toMatchObject({
      method: "pdf_scanned",
      sparseTextPages: [1, 2, 3],
      unreadPageReasons: [
        { page: 1, reason: "blank" },
        { page: 2, reason: "drawing_not_rendered" },
        { page: 3, reason: "drawing_not_rendered" },
      ],
    });
    expect(result.ocrPages).toBeUndefined();
    expect(mocks.createWorker).not.toHaveBeenCalled();
  });

  it("reads a fully drawn PDF up to the OCR page cap and leaves the rest flagged", async () => {
    const worker = fakeWorker();
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf, MAX_PDF_OCR_PAGES } = await loadExtraction();
    const pageCount = MAX_PDF_OCR_PAGES + 2;

    const result = await extractTextFromPdf(
      await buildPdf(Array.from({ length: pageCount }, () => "drawn")),
    );

    expect(mocks.createWorker).toHaveBeenCalledOnce();
    expect(worker.recognize).toHaveBeenCalledTimes(MAX_PDF_OCR_PAGES);
    expect(result).toMatchObject({
      method: "pdf_ocr",
      ocrPages: Array.from({ length: MAX_PDF_OCR_PAGES }, (_, i) => i + 1),
      sparseTextPages: [MAX_PDF_OCR_PAGES + 1, MAX_PDF_OCR_PAGES + 2],
      unreadPageReasons: [
        { page: MAX_PDF_OCR_PAGES + 1, reason: "ocr_cap" },
        { page: MAX_PDF_OCR_PAGES + 2, reason: "ocr_cap" },
      ],
    });
  });

  it("says a blank page is blank and pages past the cap were not reached, in the stored warning", async () => {
    const worker = fakeWorker();
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf, MAX_PDF_OCR_PAGES } = await loadExtraction();
    const { getExtractionWarning } = await import("./upload-pipeline");
    // A blank first page, then one drawn page more than OCR reads.
    const kinds: PageKind[] = [
      "blank",
      ...Array.from({ length: MAX_PDF_OCR_PAGES + 1 }, () => "drawn" as const),
    ];
    const lastPage = kinds.length;

    const result = await extractTextFromPdf(await buildPdf(kinds));

    expect(worker.recognize).toHaveBeenCalledTimes(MAX_PDF_OCR_PAGES);
    expect(result).toMatchObject({
      method: "pdf_ocr",
      sparseTextPages: [1, lastPage],
      unreadPageReasons: [
        { page: 1, reason: "blank" },
        { page: lastPage, reason: "ocr_cap" },
      ],
    });
    expect(
      getExtractionWarning({
        method: result.method,
        confidence: result.confidence ?? null,
        sparseTextPages: result.sparseTextPages,
        unreadPageReasons: result.unreadPageReasons,
        ocrPages: result.ocrPages,
        ocrConfidence: result.ocrConfidence,
      }),
    ).toBe(
      "Pages 2–11 were read by OCR (confidence 88%) and their text is included in the analysis. OCR can misread names, numbers and dates, so check those pages against the original. " +
        "Page 12 was not read by OCR: SignLoop reads at most 10 pages per document by OCR. Its content may be missing from the analysis, so verify that page in the original before relying on the analysis. " +
        "Page 1 appears blank apart from any text on it, which is included. Check it in the original.",
    );
  });
});
