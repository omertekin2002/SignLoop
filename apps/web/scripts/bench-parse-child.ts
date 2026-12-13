// One fixture's parse for `bun run bench:parse`. scripts/bench-parse.ts bundles this file for Node
// (the parse function's runtime) and runs it once per fixture, so the process's peak RSS belongs to
// that one parse. It calls the real parseDocument with the route's deadline: no mocks, no network.
//
// Usage: node bench-parse-child.mjs <fixture name> <file> <mime type> <result JSON path>

import { readFile, writeFile } from "node:fs/promises";
import { parseDocument } from "@/lib/document-parser";
import type { ParseBenchResult } from "@/lib/parse-bench/budgets";
import { PARSE_DEADLINE_MS } from "@/lib/parse-deadline";

const [fixture, file, mimeType, resultPath] = process.argv.slice(2);
if (!fixture || !file || !mimeType || !resultPath) {
  console.error(
    "Usage: bench-parse-child <fixture> <file> <mime type> <result path>",
  );
  process.exit(2);
}

const buffer = await readFile(file);
const startRssBytes = process.memoryUsage().rss;
const started = performance.now();
const outcome = await parseDocument(
  buffer,
  mimeType,
  AbortSignal.timeout(PARSE_DEADLINE_MS),
);
const wallMs = performance.now() - started;

const result: ParseBenchResult = {
  fixture,
  bytes: buffer.byteLength,
  wallMs: Math.round(wallMs),
  // Kilobytes on Linux and macOS, as Node documents it.
  peakRssBytes: process.resourceUsage().maxRSS * 1024,
  startRssBytes,
  ok: outcome.ok,
  method: outcome.ok ? outcome.method : outcome.kind,
  sparseTextPages: outcome.ok ? outcome.sparseTextPages : [],
  ocrPages: outcome.ok ? (outcome.ocrPages ?? []) : [],
  textLength: outcome.ok ? outcome.text.length : 0,
};
await writeFile(resultPath, JSON.stringify(result));
// A cached OCR worker is unref'd, but exit at once rather than wait for anything else to settle.
process.exit(0);
