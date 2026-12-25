import { readFile } from "node:fs/promises";
import fontkit, { type Font } from "@pdf-lib/fontkit";
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from "pdf-lib";
import type { ExtractionMethod } from "@/lib/text-extraction";
import { encodePng } from "@/lib/png-encode";
import { MAX_PDF_OCR_PAGES } from "@/lib/text-extraction";
import { MAX_DIRECT_UPLOAD_FILE_SIZE } from "@/lib/upload-constants";

// Synthetic documents for the parse benchmark (`bun run bench:parse`) and the vector-only gap test
// (`vector-only-gap.test.ts`). Every fixture is built in memory from fixed text with the installed
// pdf-lib and docx packages, plus two committed files: `lib/fixtures/pdf-ocr-raster-page.pdf` (the
// scanned page) and `lib/fonts/DejaVuSans.ttf` (outlines for the vector-only pages). Nothing is
// random except a seeded generator, and no fixture holds a user document.

export const PDF_MIME_TYPE = "application/pdf";
export const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/**
 * The method the drawn-page benchmark entry reports: pages rendered by renderDrawnPage
 * (lib/pdf-path-raster.ts) and read by OCR, which parseDocument does not do yet.
 */
export const DRAWN_PAGE_RENDER_METHOD = "path_raster_ocr";

/** What parseDocument should report for a fixture; a mismatch means the benchmark measured something else. */
export type ParseBenchExpectation = {
  method: ExtractionMethod | typeof DRAWN_PAGE_RENDER_METHOD;
  sparseTextPages: number[];
  ocrPages: number[];
};

export type ParseBenchFixture = {
  name: string;
  description: string;
  mimeType: string;
  expected: ParseBenchExpectation;
  /** Inclusive size bounds the built file must fall within, when its size is the point. */
  bytesRange?: readonly [number, number];
  build(): Promise<Uint8Array>;
};

// US Letter, one-inch margins, as the committed fixtures use.
const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN = 72;
const FONT_SIZE = 10;
const LEADING = 13;
const LINE_CHARACTERS = 95;
const LINES_PER_PAGE = Math.floor((PAGE_HEIGHT - 2 * MARGIN) / LEADING);

const PARTIES = ["the Supplier", "the Customer", "each party", "the Licensee"];
const SUBJECTS = [
  "deliver the services described in Schedule",
  "pay each undisputed invoice listed in Schedule",
  "keep confidential the information identified in Schedule",
  "maintain the insurance cover set out in Schedule",
  "give written notice of any change described in Schedule",
];
const CONDITIONS = [
  "within thirty days of a written request",
  "for as long as this Agreement remains in force",
  "unless the other party agrees otherwise in writing",
  "subject to the limits of liability in clause 14",
  "at its own cost and without undue delay",
];

/** Clause `n` of the synthetic agreement: fixed wording, so every build has the same text. */
export function clauseText(n: number): string {
  const section = Math.floor(n / 10) + 1;
  return (
    `${section}.${(n % 10) + 1} ${capitalize(PARTIES[n % PARTIES.length]!)} shall ` +
    `${SUBJECTS[n % SUBJECTS.length]!} ${(n % 26) + 1} ` +
    `${CONDITIONS[(n * 3) % CONDITIONS.length]!}, and any dispute about clause ` +
    `${section}.${(n % 10) + 1} is settled under clause ${(n % 40) + 20}.`
  );
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Greedy word wrap at a fixed character count; Helvetica at 10 pt fits about 95 per line. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** One full page of wrapped clauses for synthetic page `pageIndex` (12 new clauses per page). */
function pageLines(pageIndex: number): string[] {
  const lines: string[] = [];
  for (let n = pageIndex * 12; lines.length < LINES_PER_PAGE; n++) {
    lines.push(...wrap(clauseText(n), LINE_CHARACTERS));
  }
  return lines.slice(0, LINES_PER_PAGE);
}

function newPdf(): Promise<PDFDocument> {
  // No producer, creator or dates, so a build is byte-for-byte repeatable.
  return PDFDocument.create({ updateMetadata: false });
}

function savePdf(document: PDFDocument): Promise<Uint8Array> {
  return document.save({ useObjectStreams: false });
}

/** A page of selectable text: the clauses of synthetic page `pageIndex`, in standard Helvetica. */
function addTextPage(
  document: PDFDocument,
  font: PDFFont,
  pageIndex: number,
  lines = pageLines(pageIndex),
): PDFPage {
  const page = document.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  lines.forEach((line, index) => {
    page.drawText(line, {
      x: MARGIN,
      y: PAGE_HEIGHT - MARGIN - (index + 1) * LEADING,
      size: FONT_SIZE,
      font,
      color: rgb(0, 0, 0),
    });
  });
  return page;
}

let rasterPage: Promise<Uint8Array> | null = null;

/** The committed one-page scan (`lib/fixtures/pdf-ocr-raster-page.pdf`, see its README). */
function scannedPageSource(): Promise<Uint8Array> {
  rasterPage ??= readFile(
    new URL("../fixtures/pdf-ocr-raster-page.pdf", import.meta.url),
  ).then((bytes) => new Uint8Array(bytes));
  return rasterPage;
}

/** Copy the scanned page in as its own objects, so each copy carries its own raster as a real scan would. */
async function addScannedPage(document: PDFDocument): Promise<void> {
  const source = await PDFDocument.load(await scannedPageSource(), {
    updateMetadata: false,
  });
  const [page] = await document.copyPages(source, [0]);
  document.addPage(page!);
}

let outlineFont: Promise<Font> | null = null;

export function dejaVuSans(): Promise<Font> {
  outlineFont ??= readFile(
    new URL("../fonts/DejaVuSans.ttf", import.meta.url),
  ).then((bytes) => fontkit.create(bytes));
  return outlineFont;
}

/**
 * One line of text as a single filled SVG path: DejaVu Sans glyph outlines laid out by fontkit,
 * moved along the pen position, with y negated because pdf-lib reads SVG paths with y pointing
 * down while font outlines point up.
 */
export function lineOutline(font: Font, text: string): string {
  const run = font.layout(text);
  let pen = 0;
  const parts: string[] = [];
  run.glyphs.forEach((glyph, index) => {
    const position = run.positions[index]!;
    let coordinate = 0;
    const svg = glyph.path
      .toSVG()
      .replace(/-?\d+(?:\.\d+)?(?:e-?\d+)?/g, (number) => {
        const value = Number(number);
        const moved =
          coordinate++ % 2 === 0
            ? value + pen + position.xOffset
            : -(value + position.yOffset);
        return String(Math.round(moved * 100) / 100);
      });
    if (svg) parts.push(svg);
    pen += position.xAdvance;
  });
  return parts.join("");
}

/**
 * The lines a vector-only page draws as outlines, top to bottom: the first 30 of synthetic page
 * `pageIndex` (the mixed PDF uses its page number). Fewer lines than a text page keeps the content
 * stream small; it is still a full-looking page.
 */
export function vectorOnlyPageLines(pageIndex: number): string[] {
  return pageLines(pageIndex).slice(0, 30);
}

/**
 * A page whose text is drawn only as filled vector paths: real letter shapes (so a later OCR of
 * the rendered page could read them), but no text operators, fonts or images. This is the page
 * SignLoop cannot read today.
 */
async function addVectorOnlyPage(
  document: PDFDocument,
  pageIndex: number,
): Promise<void> {
  const font = await dejaVuSans();
  const page = document.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  const scale = FONT_SIZE / font.unitsPerEm;
  vectorOnlyPageLines(pageIndex).forEach((line, index) => {
    page.drawSvgPath(lineOutline(font, line), {
      x: MARGIN,
      y: PAGE_HEIGHT - MARGIN - (index + 1) * LEADING,
      scale,
      color: rgb(0, 0, 0),
    });
  });
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

export const LONG_DIGITAL_PDF_PAGES = 120;

/** A long contract with a text layer on every page. */
export async function buildLongDigitalPdf(): Promise<Uint8Array> {
  const document = await newPdf();
  const font = await document.embedFont(StandardFonts.Helvetica);
  for (let page = 0; page < LONG_DIGITAL_PDF_PAGES; page++) {
    addTextPage(document, font, page);
  }
  return savePdf(document);
}

/** A scan of exactly as many pages as OCR reads per PDF, so a parse reaches MAX_PDF_OCR_PAGES. */
export async function buildScannedPdf(): Promise<Uint8Array> {
  const document = await newPdf();
  for (let page = 0; page < MAX_PDF_OCR_PAGES; page++) {
    await addScannedPage(document);
  }
  return savePdf(document);
}

/**
 * The mixed PDF's page layout. Its vector-only pages are today's known gap: they have neither
 * selectable text nor a raster, so OCR never sees them and they stay flagged as sparse.
 */
export const MIXED_PDF_LAYOUT = Object.freeze({
  pages: 8,
  scannedPage: 4,
  vectorOnlyPages: Object.freeze([5, 6]),
});

let mixedPdf: Promise<Uint8Array> | undefined;

async function createMixedPdf(): Promise<Uint8Array> {
  const document = await newPdf();
  const font = await document.embedFont(StandardFonts.Helvetica);
  for (let page = 1; page <= MIXED_PDF_LAYOUT.pages; page++) {
    if (page === MIXED_PDF_LAYOUT.scannedPage) await addScannedPage(document);
    else if (MIXED_PDF_LAYOUT.vectorOnlyPages.includes(page)) {
      await addVectorOnlyPage(document, page);
    } else addTextPage(document, font, page);
  }
  return savePdf(document);
}

/**
 * Digital pages around one scanned page and two vector-only pages. Built once per process, because
 * two benchmark entries use it; each caller gets its own copy.
 */
export async function buildMixedPdf(): Promise<Uint8Array> {
  mixedPdf ??= createMixedPdf();
  return (await mixedPdf).slice();
}

export const LARGE_DOCX_PARAGRAPHS = 6_000;

/**
 * A long Word contract, about 1.1 million characters. The docx package stamps the creation time
 * into its core properties and ZIP entries, so bytes differ between builds; the text never does.
 */
export async function buildLargeDocx(): Promise<Uint8Array> {
  const children: Paragraph[] = [];
  for (let n = 0; n < LARGE_DOCX_PARAGRAPHS; n++) {
    if (n % 50 === 0) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          children: [new TextRun(`Schedule ${n / 50 + 1}`)],
        }),
      );
    }
    children.push(new Paragraph({ children: [new TextRun(clauseText(n))] }));
  }
  const buffer = await Packer.toBuffer(
    new Document({ sections: [{ children }] }),
  );
  return new Uint8Array(buffer);
}

/** Mulberry32: a small seeded generator, so the "photo" pixels are the same in every build. */
function seededBytes(seed: number, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    bytes[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
  }
  return bytes;
}

export const NEAR_LIMIT_PDF_PAGES = 40;
const NEAR_LIMIT_IMAGE_SIDE = 415;

/**
 * A PDF just under the 10 MiB upload limit (decision #34): text pages that each carry a grayscale
 * "photo" of seeded noise, which compresses to about its raw size. Each page has a text layer, so
 * no page is an OCR candidate: the fixture measures reading and expanding a file of the largest
 * size an upload may have.
 */
export async function buildNearLimitPdf(): Promise<Uint8Array> {
  const document = await newPdf();
  const font = await document.embedFont(StandardFonts.Helvetica);
  const side = NEAR_LIMIT_IMAGE_SIDE;
  for (let page = 0; page < NEAR_LIMIT_PDF_PAGES; page++) {
    const lines = pageLines(page).slice(0, 18);
    const pdfPage = addTextPage(document, font, page, lines);
    const png = encodePng({
      data: seededBytes(page + 1, side * side),
      width: side,
      height: side,
      channels: 1,
    });
    const image = await document.embedPng(png);
    // 324 pt square under the text, inside the margins.
    pdfPage.drawImage(image, { x: MARGIN, y: MARGIN, width: 324, height: 324 });
  }
  return savePdf(document);
}

/** The bounds the near-limit fixture must stay within to mean "close to the upload limit". */
export const NEAR_LIMIT_MIN_BYTES = 9 * 1024 * 1024;
export const NEAR_LIMIT_MAX_BYTES = MAX_DIRECT_UPLOAD_FILE_SIZE;

export const PARSE_BENCH_FIXTURES: readonly ParseBenchFixture[] = Object.freeze([
  {
    name: "long-digital-pdf",
    description: `${LONG_DIGITAL_PDF_PAGES}-page PDF with selectable text`,
    mimeType: PDF_MIME_TYPE,
    expected: { method: "pdf_parse", sparseTextPages: [], ocrPages: [] },
    build: buildLongDigitalPdf,
  },
  {
    name: "scanned-pdf",
    description: `${MAX_PDF_OCR_PAGES}-page scanned PDF (OCR page cap)`,
    mimeType: PDF_MIME_TYPE,
    expected: {
      method: "pdf_ocr",
      sparseTextPages: [],
      ocrPages: range(1, MAX_PDF_OCR_PAGES),
    },
    build: buildScannedPdf,
  },
  {
    name: "mixed-pdf",
    description: `${MIXED_PDF_LAYOUT.pages}-page PDF: text, 1 scanned, ${MIXED_PDF_LAYOUT.vectorOnlyPages.length} vector-only`,
    mimeType: PDF_MIME_TYPE,
    expected: {
      method: "pdf_ocr",
      // Today's known gap: the vector-only pages are never read.
      sparseTextPages: [...MIXED_PDF_LAYOUT.vectorOnlyPages],
      ocrPages: [MIXED_PDF_LAYOUT.scannedPage],
    },
    build: buildMixedPdf,
  },
  {
    name: "large-docx",
    description: `DOCX with ${LARGE_DOCX_PARAGRAPHS.toLocaleString("en-US")} clauses`,
    mimeType: DOCX_MIME_TYPE,
    expected: { method: "word_parse", sparseTextPages: [], ocrPages: [] },
    build: buildLargeDocx,
  },
  {
    name: "near-limit-pdf",
    description: `${NEAR_LIMIT_PDF_PAGES}-page PDF with images, just under 10 MiB`,
    mimeType: PDF_MIME_TYPE,
    expected: { method: "pdf_parse", sparseTextPages: [], ocrPages: [] },
    bytesRange: [NEAR_LIMIT_MIN_BYTES, NEAR_LIMIT_MAX_BYTES],
    build: buildNearLimitPdf,
  },
]);

/**
 * The benchmark's drawn-page entry: renderDrawnPage renders the mixed PDF's vector-only pages at
 * DRAWN_PAGE_RENDER_SCALE and OCR reads each one, in its own process like the parse fixtures. It
 * measures what slice 3 of "Read the whole document" would add to a parse. It is NOT yet part of
 * parseDocument, which still leaves these pages unread (see vector-only-gap.test.ts).
 */
export const DRAWN_PAGE_RENDER_BENCH = Object.freeze({
  name: "vector-pages-render-ocr",
  description: `mixed PDF's ${MIXED_PDF_LAYOUT.vectorOnlyPages.length} vector-only pages, rendered and OCR'd (not yet part of parseDocument)`,
  mimeType: PDF_MIME_TYPE,
  pages: MIXED_PDF_LAYOUT.vectorOnlyPages,
  expected: {
    method: DRAWN_PAGE_RENDER_METHOD,
    sparseTextPages: [],
    ocrPages: [...MIXED_PDF_LAYOUT.vectorOnlyPages],
  } satisfies ParseBenchExpectation,
  build: buildMixedPdf,
});
