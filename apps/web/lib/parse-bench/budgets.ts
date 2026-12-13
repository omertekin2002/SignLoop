import { PARSE_DEADLINE_MS } from "@/lib/parse-deadline";
import type { ParseBenchExpectation } from "@/lib/parse-bench/fixtures";

// Regression budgets for the parse benchmark (`bun run bench:parse`). Each fixture runs in its own
// process, so its peak RSS is that one parse's alone. The numbers are a baseline, not Vercel's: the
// benchmark machine has more than Vercel's 1 vCPU, and the scanned fixture's pages hold one short
// block of text, so its OCR time is a lower bound (a dense scan can use the whole 70 s OCR budget).

/**
 * A fixture fails when it takes more than 80% of the parse function's own deadline (150 s): past
 * that, slower hardware than the benchmark's, or a cold start, could reach the deadline and turn a
 * successful parse into "Upload processing timed out".
 */
export const PARSE_TIME_BUDGET_MS = Math.floor(PARSE_DEADLINE_MS * 0.8);

/**
 * Vercel runs functions with 2 GB (1 vCPU) by default, and on the Hobby plan this project uses
 * always with 2 GB, which cannot be configured ("On Hobby, they will always execute with 2 GB
 * (1 vCPU)", https://vercel.com/docs/functions/configuring-functions/memory, read 2026-12-13).
 */
export const VERCEL_FUNCTION_MEMORY_BYTES = 2048 * 1024 * 1024;

/**
 * A fixture fails when its process's peak RSS passes 80% of that memory, the same headroom as the
 * time budget. The deployed function also holds the Next.js server runtime (the benchmark's child
 * runs only a bundle of the parser), the request and the response; with Fluid compute an instance
 * can serve more than one invocation within its 2 GB; and a larger real document can use more than
 * these fixtures do.
 */
export const PARSE_MEMORY_BUDGET_BYTES = Math.floor(
  VERCEL_FUNCTION_MEMORY_BYTES * 0.8,
);

export type ParseBenchBudgets = {
  timeMs: number;
  memoryBytes: number;
};

export const PARSE_BENCH_BUDGETS: ParseBenchBudgets = Object.freeze({
  timeMs: PARSE_TIME_BUDGET_MS,
  memoryBytes: PARSE_MEMORY_BUDGET_BYTES,
});

/** One fixture's measurement, written by the child process. */
export type ParseBenchResult = {
  fixture: string;
  /** Size of the fixture file. */
  bytes: number;
  /** Time spent in parseDocument, from the first byte in memory to its outcome. */
  wallMs: number;
  /** The child process's peak resident set size (`process.resourceUsage().maxRSS`), in bytes. */
  peakRssBytes: number;
  /** Resident set size just before parsing started (Node, the bundle and the file's bytes). */
  startRssBytes: number;
  ok: boolean;
  /** The outcome's method, or its error kind when the parse failed. */
  method: string;
  sparseTextPages: number[];
  ocrPages: number[];
  textLength: number;
  /**
   * Characters read from each page, for an entry that reads pages one by one (the drawn-page
   * render and OCR entry, see DRAWN_PAGE_RENDER_BENCH in fixtures.ts).
   */
  pageTextLengths?: { page: number; chars: number }[];
};

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(0)} MiB`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
const pages = (list: readonly number[]) =>
  list.length ? `[${list.join(", ")}]` : "none";

/** Budget failures across a run, one message each; empty when every fixture is within budget. */
export function budgetViolations(
  results: readonly ParseBenchResult[],
  budgets: ParseBenchBudgets = PARSE_BENCH_BUDGETS,
): string[] {
  const violations: string[] = [];
  for (const result of results) {
    if (result.wallMs > budgets.timeMs) {
      violations.push(
        `${result.fixture}: took ${seconds(result.wallMs)}, over the ${seconds(budgets.timeMs)} budget (80% of the parse deadline)`,
      );
    }
    if (result.peakRssBytes > budgets.memoryBytes) {
      violations.push(
        `${result.fixture}: peak RSS ${mib(result.peakRssBytes)}, over the ${mib(budgets.memoryBytes)} budget (80% of Vercel's 2 GB)`,
      );
    }
  }
  return violations;
}

/**
 * Differences between what a fixture's parse reported and what it was built to exercise. A
 * mismatch means the timing measured something else (OCR busy or unavailable, a page no longer
 * flagged), so it fails the run like a budget does.
 */
export function expectationMismatches(
  result: ParseBenchResult,
  expected: ParseBenchExpectation,
): string[] {
  if (!result.ok) {
    return [`${result.fixture}: parse failed (${result.method})`];
  }
  const mismatches: string[] = [];
  if (result.method !== expected.method) {
    mismatches.push(
      `${result.fixture}: method ${result.method}, expected ${expected.method}`,
    );
  }
  for (const key of ["sparseTextPages", "ocrPages"] as const) {
    if (pages(result[key]) !== pages(expected[key])) {
      mismatches.push(
        `${result.fixture}: ${key} ${pages(result[key])}, expected ${pages(expected[key])}`,
      );
    }
  }
  if (result.textLength === 0) {
    mismatches.push(`${result.fixture}: no text extracted`);
  }
  return mismatches;
}

/** A result's text length, followed by each page's when it has them: "2,400 (p5 1,200, p6 1,200)". */
function textChars(result: ParseBenchResult): string {
  const total = result.textLength.toLocaleString("en-US");
  if (!result.pageTextLengths?.length) return total;
  const perPage = result.pageTextLengths
    .map(({ page, chars }) => `p${page} ${chars.toLocaleString("en-US")}`)
    .join(", ");
  return `${total} (${perPage})`;
}

/** The results as a fixed-width table, one fixture per row. */
export function formatResultsTable(
  results: readonly ParseBenchResult[],
): string {
  const header = [
    "fixture",
    "size",
    "wall",
    "peak RSS",
    "method",
    "sparse pages",
    "OCR'd pages",
    "text chars",
  ];
  const rows = results.map((result) => [
    result.fixture,
    `${(result.bytes / 1024 / 1024).toFixed(2)} MiB`,
    seconds(result.wallMs),
    mib(result.peakRssBytes),
    result.method,
    pages(result.sparseTextPages),
    pages(result.ocrPages),
    textChars(result),
  ]);
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => row[column]!.length)),
  );
  const line = (cells: string[]) =>
    cells.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd();
  return [
    line(header),
    line(widths.map((width) => "-".repeat(width))),
    ...rows.map(line),
  ].join("\n");
}
