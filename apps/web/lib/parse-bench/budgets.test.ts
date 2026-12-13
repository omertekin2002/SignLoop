import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  budgetViolations,
  expectationMismatches,
  formatResultsTable,
  PARSE_BENCH_BUDGETS,
  PARSE_MEMORY_BUDGET_BYTES,
  PARSE_TIME_BUDGET_MS,
  type ParseBenchResult,
} from "@/lib/parse-bench/budgets";
import {
  DRAWN_PAGE_RENDER_BENCH,
  MIXED_PDF_LAYOUT,
} from "@/lib/parse-bench/fixtures";
import { PARSE_DEADLINE_MS } from "@/lib/parse-deadline";

const MIB = 1024 * 1024;

function result(overrides: Partial<ParseBenchResult> = {}): ParseBenchResult {
  return {
    fixture: "sample",
    bytes: 1_000,
    wallMs: 1_000,
    peakRssBytes: 200 * MIB,
    startRssBytes: 70 * MIB,
    ok: true,
    method: "pdf_parse",
    sparseTextPages: [],
    ocrPages: [],
    textLength: 100,
    ...overrides,
  };
}

describe("parse benchmark budgets", () => {
  it("budgets 80% of the parse deadline and of Vercel's 2 GB function memory", () => {
    expect(PARSE_DEADLINE_MS).toBe(150_000);
    expect(PARSE_TIME_BUDGET_MS).toBe(120_000);
    expect(PARSE_MEMORY_BUDGET_BYTES).toBe(Math.floor(2048 * MIB * 0.8));
    expect(PARSE_BENCH_BUDGETS).toEqual({
      timeMs: PARSE_TIME_BUDGET_MS,
      memoryBytes: PARSE_MEMORY_BUDGET_BYTES,
    });
  });

  it("is the deadline the parse route aborts at", () => {
    const route = readFileSync(
      new URL("../../app/api/internal/parse/route.ts", import.meta.url),
      "utf8",
    );
    expect(route).toContain(
      'import { PARSE_DEADLINE_MS } from "@/lib/parse-deadline";',
    );
    expect(route).toContain("AbortSignal.timeout(PARSE_DEADLINE_MS)");
    expect(route).not.toMatch(/const PARSE_DEADLINE_MS\b/);
  });

  it("passes results within both budgets, including exactly at them", () => {
    expect(
      budgetViolations([
        result(),
        result({
          fixture: "edge",
          wallMs: PARSE_TIME_BUDGET_MS,
          peakRssBytes: PARSE_MEMORY_BUDGET_BYTES,
        }),
      ]),
    ).toEqual([]);
  });

  it("fails a fixture over the time budget", () => {
    expect(
      budgetViolations([
        result(),
        result({ fixture: "slow", wallMs: PARSE_TIME_BUDGET_MS + 1_500 }),
      ]),
    ).toEqual([
      "slow: took 121.50 s, over the 120.00 s budget (80% of the parse deadline)",
    ]);
  });

  it("fails a fixture over the memory budget", () => {
    expect(
      budgetViolations([
        result({ fixture: "heavy", peakRssBytes: 1_700 * MIB }),
      ]),
    ).toEqual([
      "heavy: peak RSS 1700 MiB, over the 1638 MiB budget (80% of Vercel's 2 GB)",
    ]);
  });

  it("reports both budgets for one fixture, and applies the budgets it is given", () => {
    expect(
      budgetViolations([result({ wallMs: 2_000, peakRssBytes: 300 * MIB })], {
        timeMs: 1_500,
        memoryBytes: 250 * MIB,
      }),
    ).toHaveLength(2);
  });
});

describe("parse benchmark expectations", () => {
  const expected = {
    method: "pdf_ocr" as const,
    sparseTextPages: [5, 6],
    ocrPages: [4],
  };

  it("accepts a result that matches what the fixture exercises", () => {
    expect(
      expectationMismatches(
        result({ method: "pdf_ocr", sparseTextPages: [5, 6], ocrPages: [4] }),
        expected,
      ),
    ).toEqual([]);
  });

  it("names every difference, so a run that skipped OCR is not taken as a fast one", () => {
    expect(
      expectationMismatches(
        result({ method: "pdf_parse", sparseTextPages: [4, 5, 6], ocrPages: [] }),
        expected,
      ),
    ).toEqual([
      "sample: method pdf_parse, expected pdf_ocr",
      "sample: sparseTextPages [4, 5, 6], expected [5, 6]",
      "sample: ocrPages none, expected [4]",
    ]);
  });

  it("fails a failed parse or an empty text", () => {
    expect(
      expectationMismatches(result({ ok: false, method: "unavailable" }), expected),
    ).toEqual(["sample: parse failed (unavailable)"]);
    expect(
      expectationMismatches(
        result({ textLength: 0 }),
        { method: "pdf_parse", sparseTextPages: [], ocrPages: [] },
      ),
    ).toEqual(["sample: no text extracted"]);
  });
});

describe("parse benchmark table", () => {
  it("prints one aligned row per fixture with every measurement", () => {
    const table = formatResultsTable([
      result({
        fixture: "mixed-pdf",
        bytes: 512 * 1024,
        wallMs: 812,
        peakRssBytes: 224 * MIB,
        method: "pdf_ocr",
        sparseTextPages: [5, 6],
        ocrPages: [4],
        textLength: 19_261,
      }),
    ]);
    const [header, rule, row] = table.split("\n");
    expect(header).toMatch(
      /^fixture\s+size\s+wall\s+peak RSS\s+method\s+sparse pages\s+OCR'd pages\s+text chars$/,
    );
    expect(rule).toMatch(/^[- ]+$/);
    expect(row).toMatch(
      /^mixed-pdf\s+0\.50 MiB\s+0\.81 s\s+224 MiB\s+pdf_ocr\s+\[5, 6\]\s+\[4\]\s+19,261$/,
    );
  });

  it("prints each page's characters for the drawn-page render entry", () => {
    const table = formatResultsTable([
      result({
        fixture: "vector-pages-render-ocr",
        method: "path_raster_ocr",
        ocrPages: [5, 6],
        textLength: 4_775,
        pageTextLengths: [
          { page: 5, chars: 2_387 },
          { page: 6, chars: 2_388 },
        ],
      }),
    ]);
    expect(table.split("\n")[2]).toMatch(
      /\s+\[5, 6\]\s+4,775 \(p5 2,387, p6 2,388\)$/,
    );
  });
});

describe("drawn-page render entry", () => {
  it("expects every vector-only page of the mixed PDF to be rendered and read", () => {
    expect(DRAWN_PAGE_RENDER_BENCH.pages).toEqual(MIXED_PDF_LAYOUT.vectorOnlyPages);
    expect(DRAWN_PAGE_RENDER_BENCH.description).toContain(
      "not yet part of parseDocument",
    );
    expect(
      expectationMismatches(
        result({
          method: "path_raster_ocr",
          ocrPages: [5],
          sparseTextPages: [6],
        }),
        DRAWN_PAGE_RENDER_BENCH.expected,
      ),
    ).toEqual([
      "sample: sparseTextPages [6], expected none",
      "sample: ocrPages [5], expected [5, 6]",
    ]);
  });
});
