import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RawRaster } from "./png-encode";
import { getExtractionWarning } from "./upload-pipeline";

// Scanned-page OCR inside extractTextFromPdf, with the PDF parser, the page rasters, the drawn-page
// renderer and the OCR engine mocked. The real engine and parser run in
// pdf-extraction.integration.test.ts, and on real drawn pages in pdf-drawn-ocr.test.ts.

const mocks = vi.hoisted(() => ({
  createWorker: vi.fn(),
  getDocumentProxy: vi.fn(),
  largestPageRaster: vi.fn(),
  classifyUnreadPage: vi.fn(),
  renderDrawnPage: vi.fn(),
}));

vi.mock("tesseract.js", () => ({
  createWorker: mocks.createWorker,
  OEM: { LSTM_ONLY: 1 },
}));
vi.mock("unpdf", () => ({ getDocumentProxy: mocks.getDocumentProxy }));
vi.mock("@/lib/pdf-rasters", () => ({
  largestPageRaster: mocks.largestPageRaster,
  classifyUnreadPage: mocks.classifyUnreadPage,
}));
vi.mock("@/lib/pdf-path-raster", () => ({
  DRAWN_PAGE_RENDER_SCALE: 200 / 72,
  MAX_DRAWN_PAGE_PIXELS: 2_000 * 2_600,
  renderDrawnPage: mocks.renderDrawnPage,
}));

const CLAUSE =
  "The Supplier will deliver the services described in Schedule A within thirty days. ";
const PAGE = { width: 1275, height: 1650 };

type Recognition = { data: { text: string; confidence: number } };

function pdfPages(pageTexts: string[]) {
  return {
    numPages: pageTexts.length,
    destroy: vi.fn().mockResolvedValue(undefined),
    getPage: vi.fn((pageNumber: number) =>
      Promise.resolve({
        cleanup: vi.fn(),
        getAnnotations: vi.fn().mockResolvedValue([]),
        getTextContent: vi.fn().mockResolvedValue({
          items: [{ str: pageTexts[pageNumber - 1] }],
        }),
      }),
    ),
  };
}

/** Give these pages a raster of this size; other pages paint none. */
function rasters(sizes: Record<number, { width: number; height: number }>) {
  mocks.largestPageRaster.mockImplementation(
    async (
      _pdf: unknown,
      pageNumber: number,
      accept: (size: { width: number; height: number }) => boolean,
    ): Promise<RawRaster | null> => {
      const size = sizes[pageNumber];
      if (!size || !accept(size)) return null;
      // The size check is what matters here; a small stand-in keeps the PNG encoding cheap.
      return {
        data: new Uint8Array(16).fill(255),
        width: 4,
        height: 4,
        channels: 1,
      };
    },
  );
}

function fakeWorker(
  ...results: Array<Recognition | Promise<Recognition> | Error>
) {
  const recognize = vi.fn();
  for (const result of results) {
    if (result instanceof Error) recognize.mockRejectedValueOnce(result);
    else recognize.mockReturnValueOnce(Promise.resolve(result));
  }
  return { recognize, terminate: vi.fn().mockResolvedValue(undefined) };
}

const read = (text: string, confidence = 90): Recognition => ({
  data: { text, confidence },
});

/** The unreadPageReasons of these pages, all left unread for one reason. */
const because = (reason: string, ...pages: number[]) =>
  pages.map((page) => ({ page, reason }));

/** These pages are drawn only as vector paths and render to a small stand-in raster. */
function drawnPages(pages: number[]) {
  mocks.classifyUnreadPage.mockImplementation(
    async (_pdf: unknown, pageNumber: number) =>
      pages.includes(pageNumber) ? "drawn" : "unknown",
  );
  mocks.renderDrawnPage.mockImplementation(
    async (_pdf: unknown, pageNumber: number): Promise<RawRaster | null> =>
      pages.includes(pageNumber)
        ? {
            data: new Uint8Array(16).fill(255),
            width: 4,
            height: 4,
            channels: 1,
          }
        : null,
  );
}

/** A promise that rejects with the signal's reason once it aborts, and never settles otherwise. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason)),
  );
}

// Each test gets a fresh module instance, so no cached OCR engine or queue carries over.
async function loadExtraction() {
  vi.resetModules();
  return import("./text-extraction");
}

beforeEach(() => {
  mocks.createWorker.mockReset();
  mocks.getDocumentProxy.mockReset();
  mocks.largestPageRaster.mockReset();
  mocks.classifyUnreadPage.mockReset();
  mocks.renderDrawnPage.mockReset();
  // A page with no usable raster is, unless a test says otherwise, one nothing can be said of.
  mocks.classifyUnreadPage.mockResolvedValue("unknown");
  mocks.renderDrawnPage.mockResolvedValue(null);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("scanned PDF page OCR", () => {
  it("reads every page of a scanned PDF in page order with one engine start", async () => {
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", "", ""]));
    rasters({ 1: PAGE, 2: PAGE, 3: PAGE });
    const worker = fakeWorker(
      read("Page one terms.", 90),
      read("Page two terms.", 80),
      read("Page three terms.", 70),
    );
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf } = await loadExtraction();

    await expect(extractTextFromPdf(Buffer.from("%PDF-1.7"))).resolves.toEqual({
      text: "Page one terms. Page two terms. Page three terms.",
      method: "pdf_ocr",
      pageCount: 3,
      confidence: 99,
      ocrPages: [1, 2, 3],
      ocrConfidence: 80,
    });
    expect(mocks.createWorker).toHaveBeenCalledOnce();
    expect(worker.recognize).toHaveBeenCalledTimes(3);
    // Each recognition gets a PNG file, which is what tesseract.js reads.
    const [image] = worker.recognize.mock.calls[0]!;
    expect(Buffer.isBuffer(image)).toBe(true);
    expect(image.subarray(1, 4).toString("latin1")).toBe("PNG");
  });

  it("OCRs only the sparse pages of a text PDF and keeps the text layer of the others", async () => {
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages([CLAUSE.repeat(3), "SCAN-0002", CLAUSE.repeat(3)]),
    );
    rasters({ 1: PAGE, 2: PAGE, 3: PAGE });
    const worker = fakeWorker(read("Schedule B. Fees: 2,000 USD monthly."));
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf } = await loadExtraction();

    const result = await extractTextFromPdf(Buffer.from("%PDF-1.7"));

    // Page 2's own selectable text ("SCAN-0002") is kept ahead of its OCR text.
    expect(result).toEqual({
      text: [
        CLAUSE.repeat(3).trim(),
        "SCAN-0002 Schedule B. Fees: 2,000 USD monthly.",
        CLAUSE.repeat(3).trim(),
      ].join(" "),
      method: "pdf_ocr",
      pageCount: 3,
      confidence: 99,
      ocrPages: [2],
      ocrConfidence: 90,
    });
    expect(mocks.largestPageRaster).toHaveBeenCalledOnce();
    expect(mocks.largestPageRaster).toHaveBeenCalledWith(
      expect.anything(),
      2,
      expect.any(Function),
      expect.anything(),
      expect.anything(),
    );
  });

  it("checks page images against a strict reading of the PDF, opened only when a page needs OCR", async () => {
    const lenient = pdfPages(["", ""]);
    const strict = pdfPages(["", ""]);
    mocks.getDocumentProxy
      .mockResolvedValueOnce(lenient)
      .mockResolvedValueOnce(strict);
    rasters({ 1: PAGE });
    mocks.createWorker.mockResolvedValueOnce(fakeWorker(read("Page one.")));
    const { extractTextFromPdf } = await loadExtraction();

    await extractTextFromPdf(Buffer.from("%PDF-1.7"));

    expect(mocks.getDocumentProxy).toHaveBeenCalledTimes(2);
    expect(mocks.getDocumentProxy).toHaveBeenLastCalledWith(
      expect.any(Uint8Array),
      { maxImageSize: 25_000_000, stopAtErrors: true },
    );
    expect(mocks.largestPageRaster).toHaveBeenCalledWith(
      lenient,
      1,
      expect.any(Function),
      expect.anything(),
      strict,
    );
    expect(lenient.destroy).toHaveBeenCalledOnce();
    expect(strict.destroy).toHaveBeenCalledOnce();

    // A PDF whose pages all have text is opened once.
    mocks.getDocumentProxy.mockReset();
    mocks.getDocumentProxy.mockResolvedValue(pdfPages([CLAUSE.repeat(3)]));
    await extractTextFromPdf(Buffer.from("%PDF-1.7"));
    expect(mocks.getDocumentProxy).toHaveBeenCalledOnce();
  });

  it("leaves pages flagged when the PDF cannot be opened strictly", async () => {
    mocks.getDocumentProxy
      .mockResolvedValueOnce(pdfPages(["", "SCAN", ""]))
      .mockRejectedValueOnce(new Error("Invalid XRef stream"));
    rasters({ 1: PAGE, 2: PAGE, 3: PAGE });
    const { extractTextFromPdf } = await loadExtraction();

    await expect(extractTextFromPdf(Buffer.from("%PDF-1.7"))).resolves.toEqual({
      text: "SCAN",
      method: "pdf_scanned",
      pageCount: 3,
      confidence: 0,
      sparseTextPages: [1, 2, 3],
      unreadPageReasons: because("ocr_unavailable", 1, 2, 3),
    });
    expect(mocks.largestPageRaster).not.toHaveBeenCalled();
    expect(mocks.createWorker).not.toHaveBeenCalled();
  });

  it.each([
    ["below the minimum size", { width: 299, height: 1650 }],
    ["above 25,000,000 pixels", { width: 5_001, height: 5_000 }],
  ])("skips a raster %s and leaves its page flagged", async (_label, size) => {
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages([CLAUSE.repeat(3), "", CLAUSE.repeat(3)]),
    );
    rasters({ 2: size });
    // The page paints a raster that can hold content, as a scan does, but not one OCR reads.
    mocks.classifyUnreadPage.mockResolvedValue("scanned");
    const { extractTextFromPdf } = await loadExtraction();

    await expect(extractTextFromPdf(Buffer.from("%PDF-1.7"))).resolves.toEqual({
      text: [CLAUSE.repeat(3).trim(), CLAUSE.repeat(3).trim()].join(" "),
      method: "pdf_parse",
      pageCount: 3,
      confidence: 66,
      sparseTextPages: [2],
      unreadPageReasons: because("image_unusable", 2),
    });
    // No usable raster, so the OCR engine is never started.
    expect(mocks.createWorker).not.toHaveBeenCalled();
  });

  it("accepts rasters at the minimum size and at the pixel limit", async () => {
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", ""]));
    rasters({
      1: { width: 300, height: 300 },
      2: { width: 5_000, height: 5_000 },
    });
    mocks.createWorker.mockResolvedValueOnce(
      fakeWorker(read("First page."), read("Second page.")),
    );
    const { extractTextFromPdf } = await loadExtraction();

    await expect(
      extractTextFromPdf(Buffer.from("%PDF-1.7")),
    ).resolves.toMatchObject({ method: "pdf_ocr", ocrPages: [1, 2] });
  });

  it("stops at the page cap and leaves the later pages flagged", async () => {
    const { MAX_PDF_OCR_PAGES } = await loadExtraction();
    const pageCount = MAX_PDF_OCR_PAGES + 2;
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages(Array.from({ length: pageCount }, () => "")),
    );
    rasters(
      Object.fromEntries(
        Array.from({ length: pageCount }, (_, i) => [i + 1, PAGE]),
      ),
    );
    const worker = fakeWorker(
      ...Array.from({ length: pageCount }, (_, i) => read(`Page ${i + 1}.`)),
    );
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf } = await loadExtraction();

    const result = await extractTextFromPdf(Buffer.from("%PDF-1.7"));

    expect(worker.recognize).toHaveBeenCalledTimes(MAX_PDF_OCR_PAGES);
    expect(result.ocrPages).toEqual(
      Array.from({ length: MAX_PDF_OCR_PAGES }, (_, i) => i + 1),
    );
    expect(result.sparseTextPages).toEqual([11, 12]);
    // Pages past the cap are named as not reached, without being looked at.
    expect(result.unreadPageReasons).toEqual(because("ocr_cap", 11, 12));
    expect(mocks.classifyUnreadPage).not.toHaveBeenCalled();
    expect(result).toMatchObject({ method: "pdf_ocr", confidence: 83 });
  });

  it("stops when the recognition budget is spent and leaves the later pages flagged", async () => {
    const { PDF_OCR_BUDGET_MS } = await loadExtraction();
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", "", ""]));
    rasters({ 1: PAGE, 2: PAGE, 3: PAGE });
    const worker = fakeWorker();
    // Each page takes 60% of the budget: the second still starts, the third does not.
    worker.recognize.mockImplementation(async () => {
      now += PDF_OCR_BUDGET_MS * 0.6;
      return read("Read page.");
    });
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf } = await loadExtraction();

    const result = await extractTextFromPdf(Buffer.from("%PDF-1.7"));

    expect(worker.recognize).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      method: "pdf_ocr",
      ocrPages: [1, 2],
      sparseTextPages: [3],
      unreadPageReasons: because("ocr_budget", 3),
    });
  });

  it("ends a recognition that outlasts the remaining budget and keeps the pages read before it", async () => {
    const { PDF_OCR_BUDGET_MS } = await loadExtraction();
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", "", ""]));
    rasters({ 1: PAGE, 2: PAGE, 3: PAGE });
    const worker = fakeWorker();
    worker.recognize
      .mockImplementationOnce(async () => {
        // Leave 20 ms of the budget for page 2, whose recognition never finishes.
        now += PDF_OCR_BUDGET_MS - 20;
        return read("First page.");
      })
      .mockImplementationOnce(() => new Promise(() => {}));
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf } = await loadExtraction();

    const result = await extractTextFromPdf(Buffer.from("%PDF-1.7"));

    expect(result).toMatchObject({
      text: "First page.",
      method: "pdf_ocr",
      ocrPages: [1],
      sparseTextPages: [2, 3],
      // Page 2 was cut off by the budget, and page 3 was not reached.
      unreadPageReasons: because("ocr_budget", 2, 3),
    });
    // The busy worker cannot be reused, so it is terminated.
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("stops waiting for a page image that outlasts the remaining budget", async () => {
    const { PDF_OCR_BUDGET_MS } = await loadExtraction();
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages([CLAUSE.repeat(4), "", "", "", CLAUSE.repeat(4)]),
    );
    mocks.largestPageRaster
      .mockImplementationOnce(async () => {
        // Page 2 paints no image but leaves only 20 ms of the budget.
        now += PDF_OCR_BUDGET_MS - 20;
        return null;
      })
      // Page 3's images never finish decoding; only the signal ends the wait.
      .mockImplementationOnce(
        (_pdf: unknown, _page: number, _accept: unknown, signal: AbortSignal) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason)),
          ),
      );
    const { extractTextFromPdf } = await loadExtraction();

    await expect(extractTextFromPdf(Buffer.from("%PDF-1.7"))).resolves.toEqual({
      text: [CLAUSE.repeat(4).trim(), CLAUSE.repeat(4).trim()].join(" "),
      method: "pdf_parse",
      pageCount: 5,
      confidence: 40,
      sparseTextPages: [2, 3, 4],
      // Page 3 ran past the budget; pages 2 (waiting to be classified) and 4 were not reached.
      unreadPageReasons: because("ocr_budget", 2, 3, 4),
    });
    // Page 4 is not tried once the budget is spent.
    expect(mocks.largestPageRaster).toHaveBeenCalledTimes(2);
    expect(mocks.createWorker).not.toHaveBeenCalled();
  });

  it("keeps the rest of the result when OCR fails on a page", async () => {
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages([CLAUSE.repeat(4), "", "", CLAUSE.repeat(4), CLAUSE.repeat(4)]),
    );
    rasters({ 2: PAGE, 3: PAGE });
    const worker = fakeWorker(
      read("Signed by both parties."),
      new Error("RuntimeError: memory access out of bounds"),
    );
    mocks.createWorker
      .mockResolvedValueOnce(worker)
      .mockResolvedValueOnce(fakeWorker(read("Next upload.")));
    const { extractTextFromPdf, extractTextFromImage } = await loadExtraction();

    const result = await extractTextFromPdf(Buffer.from("%PDF-1.7"));

    expect(result).toEqual({
      text: [
        CLAUSE.repeat(4).trim(),
        "Signed by both parties.",
        CLAUSE.repeat(4).trim(),
        CLAUSE.repeat(4).trim(),
      ].join(" "),
      method: "pdf_ocr",
      pageCount: 5,
      confidence: 80,
      sparseTextPages: [3],
      unreadPageReasons: because("ocr_unavailable", 3),
      ocrPages: [2],
      ocrConfidence: 90,
    });
    expect(worker.terminate).toHaveBeenCalledOnce();
    // The failed engine is not reused: the next job starts a fresh one.
    await expect(
      extractTextFromImage(Buffer.from("image")),
    ).resolves.toMatchObject({ text: "Next upload." });
    expect(mocks.createWorker).toHaveBeenCalledTimes(2);
  });

  it("returns today's scanned result when the OCR engine cannot start", async () => {
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", "SCAN", ""]));
    rasters({ 1: PAGE, 2: PAGE, 3: PAGE });
    mocks.createWorker.mockRejectedValueOnce(new Error("wasm failed to load"));
    const { extractTextFromPdf } = await loadExtraction();

    await expect(extractTextFromPdf(Buffer.from("%PDF-1.7"))).resolves.toEqual({
      text: "SCAN",
      method: "pdf_scanned",
      pageCount: 3,
      confidence: 0,
      sparseTextPages: [1, 2, 3],
      unreadPageReasons: because("ocr_unavailable", 1, 2, 3),
    });
  });

  it("leaves pages flagged when a page image cannot be read", async () => {
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages([CLAUSE.repeat(3), "", CLAUSE.repeat(3)]),
    );
    mocks.largestPageRaster.mockRejectedValue(new Error("JBIG2 decode failed"));
    const { extractTextFromPdf } = await loadExtraction();

    await expect(
      extractTextFromPdf(Buffer.from("%PDF-1.7")),
    ).resolves.toMatchObject({
      method: "pdf_parse",
      sparseTextPages: [2],
      unreadPageReasons: because("unknown", 2),
    });
    expect(mocks.createWorker).not.toHaveBeenCalled();
  });

  it("leaves an OCR'd page that yields no text flagged", async () => {
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages([CLAUSE.repeat(3), "", CLAUSE.repeat(3)]),
    );
    rasters({ 2: PAGE });
    mocks.createWorker.mockResolvedValueOnce(fakeWorker(read("  \n ", 0)));
    const { extractTextFromPdf } = await loadExtraction();

    await expect(
      extractTextFromPdf(Buffer.from("%PDF-1.7")),
    ).resolves.toMatchObject({
      method: "pdf_parse",
      sparseTextPages: [2],
      unreadPageReasons: because("ocr_no_text", 2),
    });
  });

  it("names every unread page of a scanned PDF whose pages have no usable raster", async () => {
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages(["", "SCAN", "", "", ""]),
    );
    rasters({});
    const { extractTextFromPdf } = await loadExtraction();

    await expect(extractTextFromPdf(Buffer.from("%PDF-1.7"))).resolves.toEqual({
      text: "SCAN",
      method: "pdf_scanned",
      pageCount: 5,
      confidence: 0,
      sparseTextPages: [1, 2, 3, 4, 5],
      unreadPageReasons: because("unknown", 1, 2, 3, 4, 5),
    });
    expect(mocks.createWorker).not.toHaveBeenCalled();
  });

  it("names every page of a scanned PDF whose OCR yields no text", async () => {
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", "", ""]));
    rasters({ 1: PAGE, 2: PAGE, 3: PAGE });
    mocks.createWorker.mockResolvedValueOnce(
      fakeWorker(read("", 0), read(" \n", 0), read("", 0)),
    );
    const { extractTextFromPdf } = await loadExtraction();

    await expect(extractTextFromPdf(Buffer.from("%PDF-1.7"))).resolves.toEqual({
      text: "",
      method: "pdf_scanned",
      pageCount: 3,
      confidence: 0,
      sparseTextPages: [1, 2, 3],
      unreadPageReasons: because("ocr_no_text", 1, 2, 3),
    });
  });

  it("takes one OCR queue slot for all of a PDF's pages", async () => {
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", ""]));
    rasters({ 1: PAGE, 2: PAGE });
    let finishFirstPage!: (value: Recognition) => void;
    const worker = fakeWorker(
      new Promise<Recognition>((resolve) => {
        finishFirstPage = resolve;
      }),
      read("PDF page two."),
      read("Image text."),
    );
    mocks.createWorker.mockResolvedValueOnce(worker);
    const {
      extractTextFromPdf,
      extractTextFromImage,
      ExtractionUnavailableError,
    } = await loadExtraction();

    const pdfJob = extractTextFromPdf(Buffer.from("%PDF-1.7"));
    await vi.waitFor(() => expect(worker.recognize).toHaveBeenCalledOnce());
    // One active job (the PDF) plus one waiter is the limit.
    const imageJob = extractTextFromImage(Buffer.from("image"));
    await expect(
      extractTextFromImage(Buffer.from("excess image")),
    ).rejects.toBeInstanceOf(ExtractionUnavailableError);

    finishFirstPage(read("PDF page one."));
    await expect(pdfJob).resolves.toMatchObject({
      text: "PDF page one. PDF page two.",
      ocrPages: [1, 2],
    });
    // The image waited for both of the PDF's pages rather than running between them.
    await expect(imageJob).resolves.toMatchObject({ text: "Image text." });
    expect(worker.recognize).toHaveBeenCalledTimes(3);
    expect(mocks.createWorker).toHaveBeenCalledOnce();
  });

  it("leaves pages flagged without waiting when the OCR queue is full", async () => {
    let finishImage!: (value: Recognition) => void;
    const worker = fakeWorker(
      new Promise<Recognition>((resolve) => {
        finishImage = resolve;
      }),
      read("Queued image."),
    );
    mocks.createWorker.mockResolvedValueOnce(worker);
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", ""]));
    rasters({ 1: PAGE, 2: PAGE });
    const { extractTextFromPdf, extractTextFromImage } = await loadExtraction();

    const active = extractTextFromImage(Buffer.from("active"));
    await vi.waitFor(() => expect(worker.recognize).toHaveBeenCalledOnce());
    const queued = extractTextFromImage(Buffer.from("queued"));

    await expect(extractTextFromPdf(Buffer.from("%PDF-1.7"))).resolves.toEqual({
      text: "",
      method: "pdf_scanned",
      pageCount: 2,
      confidence: 0,
      sparseTextPages: [1, 2],
      unreadPageReasons: because("ocr_unavailable", 1, 2),
    });

    finishImage(read("Active image."));
    await expect(active).resolves.toMatchObject({ text: "Active image." });
    await expect(queued).resolves.toMatchObject({ text: "Queued image." });
  });

  it("stops and rejects when the caller aborts during recognition", async () => {
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", ""]));
    rasters({ 1: PAGE, 2: PAGE });
    const worker = fakeWorker(new Promise<Recognition>(() => {}));
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf } = await loadExtraction();
    const controller = new AbortController();

    const job = extractTextFromPdf(Buffer.from("%PDF-1.7"), {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(worker.recognize).toHaveBeenCalledOnce());
    controller.abort();

    await expect(job).rejects.toThrow(/Failed to parse PDF/);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });
});

describe("drawn PDF page OCR", () => {
  it("reads a page drawn as vector paths from its rendering, in page order with scanned pages, with one engine start", async () => {
    const lenient = pdfPages([CLAUSE.repeat(3), "", "", "", CLAUSE.repeat(3)]);
    const strict = pdfPages(["", "", "", "", ""]);
    mocks.getDocumentProxy
      .mockResolvedValueOnce(lenient)
      .mockResolvedValueOnce(strict);
    rasters({ 2: PAGE });
    drawnPages([3, 4]);
    const worker = fakeWorker(
      read("Scanned schedule.", 90),
      read("Drawn page three.", 80),
      read("Drawn page four.", 70),
    );
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf } = await loadExtraction();

    await expect(extractTextFromPdf(Buffer.from("%PDF-1.7"))).resolves.toEqual({
      text: [
        CLAUSE.repeat(3).trim(),
        "Scanned schedule. Drawn page three. Drawn page four.",
        CLAUSE.repeat(3).trim(),
      ].join(" "),
      method: "pdf_ocr",
      pageCount: 5,
      confidence: 99,
      ocrPages: [2, 3, 4],
      ocrConfidence: 80,
    });
    expect(mocks.createWorker).toHaveBeenCalledOnce();
    expect(worker.recognize).toHaveBeenCalledTimes(3);
    // A rendered page reaches the engine as a PNG file too.
    const [image] = worker.recognize.mock.calls[1]!;
    expect(image.subarray(1, 4).toString("latin1")).toBe("PNG");
    // Only pages without a usable raster are classified, against the strict reading as well.
    expect(mocks.classifyUnreadPage.mock.calls.map(([, page]) => page)).toEqual(
      [3, 4],
    );
    expect(mocks.classifyUnreadPage).toHaveBeenCalledWith(
      lenient,
      3,
      expect.any(AbortSignal),
      strict,
    );
    expect(mocks.renderDrawnPage).toHaveBeenCalledTimes(2);
    expect(mocks.renderDrawnPage).toHaveBeenCalledWith(lenient, 3, {
      scale: 200 / 72,
      maxPixels: 2_000 * 2_600,
      signal: expect.any(AbortSignal),
    });
  });

  it.each([
    ["blank", "blank"],
    ["unknown", "unknown"],
    ["scanned", "image_unusable"],
  ] as const)(
    "leaves a page classified %s flagged without rendering it or starting the engine",
    async (content, reason) => {
      mocks.getDocumentProxy.mockResolvedValue(
        pdfPages([CLAUSE.repeat(3), "", CLAUSE.repeat(3)]),
      );
      mocks.largestPageRaster.mockResolvedValue(null);
      mocks.classifyUnreadPage.mockResolvedValue(content);
      const { extractTextFromPdf } = await loadExtraction();

      await expect(
        extractTextFromPdf(Buffer.from("%PDF-1.7")),
      ).resolves.toEqual({
        text: [CLAUSE.repeat(3).trim(), CLAUSE.repeat(3).trim()].join(" "),
        method: "pdf_parse",
        pageCount: 3,
        confidence: 66,
        sparseTextPages: [2],
        unreadPageReasons: because(reason, 2),
      });
      expect(mocks.classifyUnreadPage).toHaveBeenCalledOnce();
      expect(mocks.renderDrawnPage).not.toHaveBeenCalled();
      expect(mocks.createWorker).not.toHaveBeenCalled();
    },
  );

  it("leaves a drawn page the renderer refuses flagged, and starts no engine", async () => {
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages([CLAUSE.repeat(3), "", CLAUSE.repeat(3)]),
    );
    mocks.largestPageRaster.mockResolvedValue(null);
    mocks.classifyUnreadPage.mockResolvedValue("drawn");
    // renderDrawnPage returns null for a drawn page that also shows text, an image or a shading.
    mocks.renderDrawnPage.mockResolvedValue(null);
    const { extractTextFromPdf } = await loadExtraction();

    await expect(
      extractTextFromPdf(Buffer.from("%PDF-1.7")),
    ).resolves.toMatchObject({
      method: "pdf_parse",
      sparseTextPages: [2],
      unreadPageReasons: because("drawing_not_rendered", 2),
    });
    expect(mocks.renderDrawnPage).toHaveBeenCalledOnce();
    expect(mocks.createWorker).not.toHaveBeenCalled();
  });

  it("leaves a drawn page flagged when classifying or rendering it fails, and reads the next", async () => {
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", "", ""]));
    mocks.largestPageRaster.mockResolvedValue(null);
    drawnPages([1, 2, 3]);
    mocks.classifyUnreadPage.mockRejectedValueOnce(new Error("bad page"));
    mocks.renderDrawnPage.mockRejectedValueOnce(new Error("bad operator"));
    const worker = fakeWorker(read("Drawn page three."));
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf } = await loadExtraction();

    await expect(
      extractTextFromPdf(Buffer.from("%PDF-1.7")),
    ).resolves.toMatchObject({
      method: "pdf_ocr",
      ocrPages: [3],
      sparseTextPages: [1, 2],
      unreadPageReasons: because("unknown", 1, 2),
    });
    expect(worker.recognize).toHaveBeenCalledOnce();
  });

  it("leaves a rendered page that OCR finds no text on flagged", async () => {
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", ""]));
    mocks.largestPageRaster.mockResolvedValue(null);
    drawnPages([1, 2]);
    mocks.createWorker.mockResolvedValueOnce(
      fakeWorker(read("  \n "), read("Drawn page two.")),
    );
    const { extractTextFromPdf } = await loadExtraction();

    await expect(
      extractTextFromPdf(Buffer.from("%PDF-1.7")),
    ).resolves.toMatchObject({
      text: "Drawn page two.",
      method: "pdf_ocr",
      ocrPages: [2],
      sparseTextPages: [1],
      unreadPageReasons: because("ocr_no_text", 1),
    });
  });

  it("reads a fully drawn PDF up to the page cap, and the warning names the pages past it", async () => {
    const { MAX_PDF_OCR_PAGES } = await loadExtraction();
    const pageCount = MAX_PDF_OCR_PAGES + 2;
    const pages = Array.from({ length: pageCount }, (_, i) => i + 1);
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(pages.map(() => "")));
    mocks.largestPageRaster.mockResolvedValue(null);
    drawnPages(pages);
    const worker = fakeWorker(
      ...pages.map((page) => read(`Drawn page ${page}.`)),
    );
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf } = await loadExtraction();

    const result = await extractTextFromPdf(Buffer.from("%PDF-1.7"));

    expect(mocks.createWorker).toHaveBeenCalledOnce();
    expect(worker.recognize).toHaveBeenCalledTimes(MAX_PDF_OCR_PAGES);
    // Pages past the cap are neither classified nor rendered.
    expect(mocks.classifyUnreadPage).toHaveBeenCalledTimes(MAX_PDF_OCR_PAGES);
    expect(mocks.renderDrawnPage).toHaveBeenCalledTimes(MAX_PDF_OCR_PAGES);
    expect(result).toMatchObject({
      method: "pdf_ocr",
      ocrPages: pages.slice(0, MAX_PDF_OCR_PAGES),
      sparseTextPages: [11, 12],
      unreadPageReasons: because("ocr_cap", 11, 12),
    });
    expect(result.text).toContain("Drawn page 1. Drawn page 2.");
    expect(result.text).not.toContain("Drawn page 11.");
    const warning = getExtractionWarning({
      method: result.method,
      confidence: result.confidence ?? null,
      sparseTextPages: result.sparseTextPages,
      unreadPageReasons: result.unreadPageReasons,
      ocrPages: result.ocrPages,
      ocrConfidence: result.ocrConfidence,
    });
    expect(warning).toContain("Pages 1–10 were read by OCR");
    expect(warning).toContain(
      "Pages 11–12 were not read by OCR: SignLoop reads at most 10 pages per document by OCR.",
    );
    expect(warning).not.toMatch(/blank|scanned/i);
  });

  it.each([
    ["classifying", "classifyUnreadPage"],
    ["rendering", "renderDrawnPage"],
  ] as const)(
    "stops %s a drawn page that outlasts the remaining budget, without throwing",
    async (_label, slow) => {
      const { PDF_OCR_BUDGET_MS } = await loadExtraction();
      let now = 1_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      mocks.getDocumentProxy.mockResolvedValue(
        pdfPages([CLAUSE.repeat(4), "", "", "", CLAUSE.repeat(4)]),
      );
      mocks.largestPageRaster.mockResolvedValue(null);
      drawnPages([2, 3, 4]);
      // Page 3's classification or rendering never finishes on its own.
      const original = mocks[slow].getMockImplementation()!;
      mocks[slow].mockImplementation(
        (pdf: unknown, page: number, third: unknown, fourth: unknown) => {
          if (page !== 3) return original(pdf, page, third, fourth);
          const signal =
            slow === "renderDrawnPage"
              ? (third as { signal: AbortSignal }).signal
              : (third as AbortSignal);
          return untilAborted(signal);
        },
      );
      const worker = fakeWorker();
      // Reading page 2 leaves only 20 ms of the budget for page 3.
      worker.recognize.mockImplementation(async () => {
        now += PDF_OCR_BUDGET_MS - 20;
        return read("Drawn page two.");
      });
      mocks.createWorker.mockResolvedValueOnce(worker);
      const { extractTextFromPdf } = await loadExtraction();

      await expect(
        extractTextFromPdf(Buffer.from("%PDF-1.7")),
      ).resolves.toMatchObject({
        method: "pdf_ocr",
        ocrPages: [2],
        sparseTextPages: [3, 4],
        unreadPageReasons: because("ocr_budget", 3, 4),
      });
      // Every page is first tried for a raster; drawn page 4 is not tried once the budget is spent.
      expect(mocks.largestPageRaster).toHaveBeenCalledTimes(3);
      expect(mocks[slow]).toHaveBeenCalledTimes(2);
      expect(worker.recognize).toHaveBeenCalledOnce();
    },
  );

  it("leaves drawn pages flagged when the budget is already spent", async () => {
    const { PDF_OCR_BUDGET_MS } = await loadExtraction();
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", "", ""]));
    mocks.largestPageRaster.mockImplementationOnce(async () => {
      // Reading page 1's images spends the whole budget.
      now += PDF_OCR_BUDGET_MS;
      return null;
    });
    drawnPages([1, 2, 3]);
    mocks.renderDrawnPage.mockImplementation(
      (_pdf: unknown, _page: number, { signal }: { signal: AbortSignal }) =>
        untilAborted(signal),
    );
    const { extractTextFromPdf } = await loadExtraction();

    await expect(
      extractTextFromPdf(Buffer.from("%PDF-1.7")),
    ).resolves.toMatchObject({
      method: "pdf_scanned",
      sparseTextPages: [1, 2, 3],
      unreadPageReasons: because("ocr_budget", 1, 2, 3),
    });
    expect(mocks.largestPageRaster).toHaveBeenCalledOnce();
    expect(mocks.classifyUnreadPage).not.toHaveBeenCalled();
    expect(mocks.renderDrawnPage).not.toHaveBeenCalled();
    expect(mocks.createWorker).not.toHaveBeenCalled();
  });

  it("reads scanned pages before drawn ones, so drawings cannot crowd a later scan out of the cap", async () => {
    const { MAX_PDF_OCR_PAGES } = await loadExtraction();
    const pageCount = MAX_PDF_OCR_PAGES + 2;
    const scannedPage = pageCount;
    const drawn = Array.from({ length: pageCount - 1 }, (_, i) => i + 1);
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages(Array.from({ length: pageCount }, () => "")),
    );
    rasters({ [scannedPage]: PAGE });
    drawnPages(drawn);
    const worker = fakeWorker();
    worker.recognize.mockImplementation(async () => read("Read page."));
    mocks.createWorker.mockResolvedValueOnce(worker);
    const { extractTextFromPdf } = await loadExtraction();

    const result = await extractTextFromPdf(Buffer.from("%PDF-1.7"));

    expect(worker.recognize).toHaveBeenCalledTimes(MAX_PDF_OCR_PAGES);
    // The scan is read first; the drawn pages share what is left of the cap, in page order.
    expect(result).toMatchObject({
      method: "pdf_ocr",
      ocrPages: [...drawn.slice(0, MAX_PDF_OCR_PAGES - 1), scannedPage],
      sparseTextPages: drawn.slice(MAX_PDF_OCR_PAGES - 1),
      unreadPageReasons: because(
        "ocr_cap",
        ...drawn.slice(MAX_PDF_OCR_PAGES - 1),
      ),
    });
    expect(mocks.classifyUnreadPage).toHaveBeenCalledTimes(
      MAX_PDF_OCR_PAGES - 1,
    );
  });

  it("rejects when the caller aborts while a page is being classified", async () => {
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", ""]));
    mocks.largestPageRaster.mockResolvedValue(null);
    mocks.classifyUnreadPage.mockImplementation(
      (_pdf: unknown, _page: number, signal: AbortSignal) =>
        untilAborted(signal),
    );
    const { extractTextFromPdf } = await loadExtraction();
    const controller = new AbortController();

    const job = extractTextFromPdf(Buffer.from("%PDF-1.7"), {
      signal: controller.signal,
    });
    await vi.waitFor(() =>
      expect(mocks.classifyUnreadPage).toHaveBeenCalledOnce(),
    );
    controller.abort();

    await expect(job).rejects.toThrow(/Failed to parse PDF/);
    expect(mocks.renderDrawnPage).not.toHaveBeenCalled();
    expect(mocks.createWorker).not.toHaveBeenCalled();
  });

  it("rejects when the caller aborts while a drawn page is rendering", async () => {
    mocks.getDocumentProxy.mockResolvedValue(pdfPages(["", ""]));
    mocks.largestPageRaster.mockResolvedValue(null);
    drawnPages([1, 2]);
    mocks.renderDrawnPage.mockImplementation(
      (_pdf: unknown, _page: number, { signal }: { signal: AbortSignal }) =>
        untilAborted(signal),
    );
    const { extractTextFromPdf } = await loadExtraction();
    const controller = new AbortController();

    const job = extractTextFromPdf(Buffer.from("%PDF-1.7"), {
      signal: controller.signal,
    });
    await vi.waitFor(() =>
      expect(mocks.renderDrawnPage).toHaveBeenCalledOnce(),
    );
    controller.abort();

    await expect(job).rejects.toThrow(/Failed to parse PDF/);
    expect(mocks.createWorker).not.toHaveBeenCalled();
  });
});

describe("unread page reasons", () => {
  it("gives every unread page exactly one reason, and none to a page that was read", async () => {
    // Pages 1 and 7 have text; 2 is a scan OCR reads; 3 is blank; 4 is drawn in a way the renderer
    // refuses; 5 is a scan OCR finds no text on; 6 paints a scan too small to read.
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages([CLAUSE.repeat(4), "", "", "", "", "", CLAUSE.repeat(4)]),
    );
    rasters({ 2: PAGE, 5: PAGE, 6: { width: 100, height: 100 } });
    const classes: Record<number, string> = {
      3: "blank",
      4: "drawn",
      6: "scanned",
    };
    mocks.classifyUnreadPage.mockImplementation(
      async (_pdf: unknown, pageNumber: number) =>
        classes[pageNumber] ?? "unknown",
    );
    mocks.renderDrawnPage.mockResolvedValue(null);
    mocks.createWorker.mockResolvedValueOnce(
      fakeWorker(read("Signed schedule."), read(" \n", 0)),
    );
    const { extractTextFromPdf } = await loadExtraction();

    const result = await extractTextFromPdf(Buffer.from("%PDF-1.7"));

    expect(result).toMatchObject({
      method: "pdf_ocr",
      ocrPages: [2],
      sparseTextPages: [3, 4, 5, 6],
    });
    expect(result.unreadPageReasons).toEqual([
      { page: 3, reason: "blank" },
      { page: 4, reason: "drawing_not_rendered" },
      { page: 5, reason: "ocr_no_text" },
      { page: 6, reason: "image_unusable" },
    ]);
    // Each unread page is described by its own reason in the stored warning.
    const warning = getExtractionWarning({
      method: result.method,
      confidence: result.confidence ?? null,
      sparseTextPages: result.sparseTextPages,
      unreadPageReasons: result.unreadPageReasons,
      ocrPages: result.ocrPages,
      ocrConfidence: result.ocrConfidence,
    });
    expect(warning).toMatch(/^Page 2 was read by OCR/);
    expect(warning).toContain("The image on page 6 could not be read by OCR");
    expect(warning).toContain("Page 4 is drawn in a way SignLoop can't render");
    expect(warning).toContain("OCR found no text on page 5.");
    expect(warning).toContain("Page 3 appears blank");
  });

  it("gives no reasons for a PDF whose every page has text", async () => {
    mocks.getDocumentProxy.mockResolvedValue(
      pdfPages([CLAUSE.repeat(3), CLAUSE.repeat(3)]),
    );
    const { extractTextFromPdf } = await loadExtraction();

    const result = await extractTextFromPdf(Buffer.from("%PDF-1.7"));

    expect(result).toMatchObject({ method: "pdf_parse", confidence: 100 });
    expect(result).not.toHaveProperty("sparseTextPages");
    expect(result).not.toHaveProperty("unreadPageReasons");
  });
});
