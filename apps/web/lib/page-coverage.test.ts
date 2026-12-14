import { describe, expect, it } from "vitest";
import {
  buildPageCoverage,
  pageCoverageSchema,
  parsePageCoverage,
  type PageCoverageInput,
} from "@/lib/page-coverage";

describe("buildPageCoverage", () => {
  it("records a fully digital PDF as its page count with no OCR'd or unread pages", () => {
    expect(
      buildPageCoverage({ method: "pdf_parse", pageCount: 120, sparseTextPages: [] }),
    ).toEqual({ version: 1, pageCount: 120, ocrPages: [], unreadPages: [] });
  });

  it("records a mixed PDF's OCR'd pages and its unread pages with their reasons, in page order", () => {
    expect(
      buildPageCoverage({
        method: "pdf_ocr",
        pageCount: 14,
        ocrPages: [9, 2, 4],
        sparseTextPages: [13, 11],
        unreadPageReasons: [
          { page: 13, reason: "ocr_cap" },
          { page: 11, reason: "drawing_not_rendered" },
        ],
      }),
    ).toEqual({
      version: 1,
      pageCount: 14,
      ocrPages: [2, 4, 9],
      unreadPages: [
        { page: 11, reason: "drawing_not_rendered" },
        { page: 13, reason: "ocr_cap" },
      ],
    });
  });

  it("records a scanned PDF's unread pages", () => {
    expect(
      buildPageCoverage({
        method: "pdf_scanned",
        pageCount: 3,
        sparseTextPages: [1, 2, 3],
        unreadPageReasons: [1, 2, 3].map((page) => ({ page, reason: "blank" as const })),
      }),
    ).toEqual({
      version: 1,
      pageCount: 3,
      ocrPages: [],
      unreadPages: [1, 2, 3].map((page) => ({ page, reason: "blank" })),
    });
  });

  it("records an unread page without a reason as unknown instead of dropping it", () => {
    // An older parse answer has no reasons at all; a partial list leaves the rest unknown.
    expect(
      buildPageCoverage({ method: "pdf_parse", pageCount: 5, sparseTextPages: [2, 4] }),
    ).toMatchObject({
      unreadPages: [
        { page: 2, reason: "unknown" },
        { page: 4, reason: "unknown" },
      ],
    });
    expect(
      buildPageCoverage({
        method: "pdf_parse",
        pageCount: 5,
        sparseTextPages: [2, 4],
        unreadPageReasons: [{ page: 4, reason: "image_unusable" }],
      }),
    ).toMatchObject({
      unreadPages: [
        { page: 2, reason: "unknown" },
        { page: 4, reason: "image_unusable" },
      ],
    });
  });

  it.each(["word_parse", "plain_text", "tesseract_ocr"])(
    "records nothing for a %s answer, even one carrying a page count",
    (method) => {
      expect(buildPageCoverage({ method, pageCount: 2, sparseTextPages: [] })).toBeNull();
    },
  );

  it("records nothing for a PDF answer without a page count", () => {
    expect(buildPageCoverage({ method: "pdf_parse", sparseTextPages: [] })).toBeNull();
    expect(
      buildPageCoverage({ method: "pdf_ocr", ocrPages: [1], sparseTextPages: [] }),
    ).toBeNull();
  });

  const inconsistent: Array<[string, PageCoverageInput]> = [
    ["a zero page count", { method: "pdf_parse", pageCount: 0 }],
    ["a fractional page count", { method: "pdf_parse", pageCount: 2.5 }],
    ["an OCR'd page past the page count", { method: "pdf_ocr", pageCount: 3, ocrPages: [4] }],
    ["an unread page past the page count", { method: "pdf_parse", pageCount: 3, sparseTextPages: [4] }],
    ["page zero", { method: "pdf_parse", pageCount: 3, sparseTextPages: [0] }],
    [
      "a page both OCR'd and unread",
      { method: "pdf_ocr", pageCount: 3, ocrPages: [2], sparseTextPages: [2] },
    ],
    ["a duplicate OCR'd page", { method: "pdf_ocr", pageCount: 3, ocrPages: [2, 2] }],
    ["a duplicate unread page", { method: "pdf_parse", pageCount: 3, sparseTextPages: [1, 1] }],
    [
      "two reasons for one page",
      {
        method: "pdf_parse",
        pageCount: 3,
        sparseTextPages: [1],
        unreadPageReasons: [
          { page: 1, reason: "blank" },
          { page: 1, reason: "ocr_cap" },
        ],
      },
    ],
    [
      "a reason for a page that is not unread",
      {
        method: "pdf_parse",
        pageCount: 3,
        sparseTextPages: [1],
        unreadPageReasons: [{ page: 2, reason: "blank" }],
      },
    ],
  ];
  it.each(inconsistent)("records nothing for %s", (_name, input) => {
    expect(buildPageCoverage(input)).toBeNull();
  });
});

describe("parsePageCoverage", () => {
  const stored = {
    version: 1,
    pageCount: 4,
    ocrPages: [2],
    unreadPages: [{ page: 3, reason: "ocr_budget" }],
  };

  it("reads back a stored coverage unchanged", () => {
    expect(parsePageCoverage(stored)).toEqual(stored);
    expect(pageCoverageSchema.parse(stored)).toEqual(stored);
  });

  it.each([
    ["null", null],
    ["a string", JSON.stringify(stored)],
    ["another version", { ...stored, version: 2 }],
    ["an unknown reason", { ...stored, unreadPages: [{ page: 3, reason: "lost" }] }],
    ["a missing field", { version: 1, pageCount: 4, ocrPages: [] }],
    ["a page past the page count", { ...stored, ocrPages: [5] }],
    ["a page both OCR'd and unread", { ...stored, ocrPages: [3] }],
    [
      "a duplicate unread page",
      {
        ...stored,
        unreadPages: [
          { page: 3, reason: "ocr_budget" },
          { page: 3, reason: "ocr_cap" },
        ],
      },
    ],
  ])("treats %s as no coverage", (_name, value) => {
    expect(parsePageCoverage(value)).toBeNull();
  });
});
