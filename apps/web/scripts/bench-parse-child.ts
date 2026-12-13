// One fixture's parse for `bun run bench:parse`. scripts/bench-parse.ts bundles this file for Node
// (the parse function's runtime) and runs it once per fixture, so the process's peak RSS belongs to
// that one parse. It calls the real parseDocument with the route's deadline: no mocks, no network.
//
// With --render-drawn=<pages> it instead renders those pages with renderDrawnPage
// (lib/pdf-path-raster.ts) and OCRs each one, as slice 3 of "Read the whole document" would. That
// is not yet part of parseDocument; it is measured here, under the same deadline and budgets.
//
// Usage: node bench-parse-child.mjs <fixture name> <file> <mime type> <result JSON path>
//          [--render-drawn=<page>,<page>...]

import { readFile, writeFile } from "node:fs/promises";
import { parseDocument } from "@/lib/document-parser";
import type { ParseBenchResult } from "@/lib/parse-bench/budgets";
import { DRAWN_PAGE_RENDER_METHOD } from "@/lib/parse-bench/fixtures";
import { PARSE_DEADLINE_MS } from "@/lib/parse-deadline";
import {
  DRAWN_PAGE_RENDER_SCALE,
  MAX_DRAWN_PAGE_PIXELS,
  renderDrawnPage,
} from "@/lib/pdf-path-raster";
import { encodePng } from "@/lib/png-encode";
import { extractTextFromImage } from "@/lib/text-extraction";

const [fixture, file, mimeType, resultPath, mode] = process.argv.slice(2);
const renderPages = mode?.startsWith("--render-drawn=")
  ? mode.slice("--render-drawn=".length).split(",").map(Number)
  : null;
if (
  !fixture ||
  !file ||
  !mimeType ||
  !resultPath ||
  (mode !== undefined && !renderPages?.every(Number.isInteger))
) {
  console.error(
    "Usage: bench-parse-child <fixture> <file> <mime type> <result path> [--render-drawn=<pages>]",
  );
  process.exit(2);
}

type Measured = Pick<
  ParseBenchResult,
  | "ok"
  | "method"
  | "sparseTextPages"
  | "ocrPages"
  | "textLength"
  | "pageTextLengths"
>;

/** Render each page of `pages` and OCR it, one page at a time, as parsing would. */
async function renderAndRead(
  buffer: Buffer,
  pages: number[],
  signal: AbortSignal,
): Promise<Measured> {
  const { getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const pageTextLengths: { page: number; chars: number }[] = [];
  const unread: number[] = [];
  try {
    for (const page of pages) {
      const raster = await renderDrawnPage(pdf, page, {
        scale: DRAWN_PAGE_RENDER_SCALE,
        maxPixels: MAX_DRAWN_PAGE_PIXELS,
        signal,
      });
      if (!raster) {
        unread.push(page);
        continue;
      }
      const png = encodePng(raster);
      const { text } = await extractTextFromImage(
        Buffer.from(png.buffer, png.byteOffset, png.length),
        { signal },
      );
      const chars = text.trim().length;
      if (chars === 0) unread.push(page);
      else pageTextLengths.push({ page, chars });
    }
  } finally {
    await pdf.destroy();
  }
  return {
    ok: true,
    method: DRAWN_PAGE_RENDER_METHOD,
    sparseTextPages: unread,
    ocrPages: pageTextLengths.map(({ page }) => page),
    textLength: pageTextLengths.reduce((total, { chars }) => total + chars, 0),
    pageTextLengths,
  };
}

const buffer = await readFile(file);
const startRssBytes = process.memoryUsage().rss;
const started = performance.now();
const signal = AbortSignal.timeout(PARSE_DEADLINE_MS);
let measured: Measured;
if (renderPages) {
  measured = await renderAndRead(buffer, renderPages, signal);
} else {
  const outcome = await parseDocument(buffer, mimeType, signal);
  measured = {
    ok: outcome.ok,
    method: outcome.ok ? outcome.method : outcome.kind,
    sparseTextPages: outcome.ok ? outcome.sparseTextPages : [],
    ocrPages: outcome.ok ? (outcome.ocrPages ?? []) : [],
    textLength: outcome.ok ? outcome.text.length : 0,
  };
}
const wallMs = performance.now() - started;

const result: ParseBenchResult = {
  fixture,
  bytes: buffer.byteLength,
  wallMs: Math.round(wallMs),
  // Kilobytes on Linux and macOS, as Node documents it.
  peakRssBytes: process.resourceUsage().maxRSS * 1024,
  startRssBytes,
  ...measured,
};
await writeFile(resultPath, JSON.stringify(result));
// A cached OCR worker is unref'd, but exit at once rather than wait for anything else to settle.
process.exit(0);
