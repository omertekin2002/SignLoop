import {
  appendBezierCurve,
  beginText,
  clip,
  closePath,
  concatTransformationMatrix,
  drawObject,
  endPath,
  endText,
  fill,
  lineTo,
  moveText,
  moveTo,
  PDFDocument,
  PDFHexString,
  PDFName,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  rgb,
  setFontAndSize,
  showText,
  StandardFonts,
  type PDFPage,
} from "pdf-lib";
import { getDocumentProxy, getResolvedPDFJS } from "unpdf";
import { describe, expect, it, vi } from "vitest";
import {
  buildMixedPdf,
  dejaVuSans,
  lineOutline,
  MIXED_PDF_LAYOUT,
} from "@/lib/parse-bench/fixtures";
import {
  classifyUnreadPage,
  MAX_BLANK_STRAIGHT_SEGMENTS,
  MIN_CONTENT_RASTER_SIDE,
  type PdfDocumentProxy,
} from "./pdf-rasters";

// Runs the installed PDF.js on synthetic pages built with pdf-lib.

/** The bytes of a one-page PDF (US Letter) with `draw` applied to its page. */
async function onePagePdf(draw: (page: PDFPage) => void | Promise<void>) {
  const document = await PDFDocument.create();
  await draw(document.addPage([612, 792]));
  return new Uint8Array(await document.save());
}

async function withPdf<T>(
  bytes: Uint8Array,
  read: (pdf: PdfDocumentProxy) => Promise<T>,
): Promise<T> {
  const pdf = await getDocumentProxy(bytes.slice());
  try {
    return await read(pdf);
  } finally {
    await pdf.destroy();
  }
}

async function classify(draw: (page: PDFPage) => void | Promise<void>) {
  const bytes = await onePagePdf(draw);
  return withPdf(bytes, (pdf) => classifyUnreadPage(pdf, 1));
}

/** Draw `text` as filled DejaVu Sans outlines (the fixtures' vector-only text), 10 pt tall. */
async function outlines(page: PDFPage, text: string, y = 700) {
  const font = await dejaVuSans();
  page.drawSvgPath(lineOutline(font, text), {
    x: 72,
    y,
    scale: 10 / font.unitsPerEm,
    color: rgb(0, 0, 0),
  });
}

/** Paint a blank DeviceGray raster of this many pixels, 1/4 point per pixel. */
function raster(page: PDFPage, width: number, height: number, name = "Im0") {
  const stream = page.doc.context.flateStream(
    new Uint8Array(width * height).fill(255),
    {
      Type: "XObject",
      Subtype: "Image",
      Width: width,
      Height: height,
      ColorSpace: "DeviceGray",
      BitsPerComponent: 8,
    },
  );
  page.node.setXObject(PDFName.of(name), page.doc.context.register(stream));
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(width / 4, 0, 0, height / 4, 10, 10),
    drawObject(name),
    popGraphicsState(),
  );
}

/** A page border and one horizontal rule: 5 straight segments. */
function borderAndRule(page: PDFPage) {
  page.drawRectangle({
    x: 36,
    y: 36,
    width: 540,
    height: 720,
    borderColor: rgb(0, 0, 0),
    borderWidth: 1,
  });
  page.drawLine({
    start: { x: 72, y: 700 },
    end: { x: 540, y: 700 },
    thickness: 1,
  });
}

describe("classifyUnreadPage", () => {
  it("tells the mixed fixture's scanned page from its vector-only pages", async () => {
    await withPdf(await buildMixedPdf(), async (pdf) => {
      expect(await classifyUnreadPage(pdf, MIXED_PDF_LAYOUT.scannedPage)).toBe(
        "scanned",
      );
      for (const page of MIXED_PDF_LAYOUT.vectorOnlyPages) {
        expect(await classifyUnreadPage(pdf, page)).toBe("drawn");
      }
    });
  });

  it("calls a page with no content, or only a border and a rule, blank", async () => {
    expect(await classify(() => {})).toBe("blank");
    expect(await classify(borderAndRule)).toBe("blank");
  });

  it("calls a page blank under page-sized clips and a white background", async () => {
    expect(
      await classify((page) => {
        page.pushOperators(rectangle(0, 0, 612, 792), clip(), endPath());
        page.drawRectangle({
          x: 0,
          y: 0,
          width: 612,
          height: 792,
          color: rgb(1, 1, 1),
        });
        borderAndRule(page);
      }),
    ).toBe("blank");
  });

  it("does not count a page's little selectable text, such as a page number", async () => {
    expect(
      await classify(async (page) => {
        const font = await page.doc.embedFont(StandardFonts.Helvetica);
        page.drawText("Page 3", { x: 290, y: 30, size: 9, font });
      }),
    ).toBe("blank");
  });

  it("calls a page with one short word drawn as glyph outlines drawn", async () => {
    expect(await classify((page) => outlines(page, "Fee"))).toBe("drawn");
    // Letters with only straight edges have no curves; their segments outnumber a border's.
    expect(await classify((page) => outlines(page, "TILE"))).toBe("drawn");
  });

  it("counts straight segments up to MAX_BLANK_STRAIGHT_SEGMENTS as blank", async () => {
    /** `count` horizontal rules, one segment each. */
    const rules = (count: number) => (page: PDFPage) => {
      for (let index = 0; index < count; index++) {
        page.drawLine({
          start: { x: 72, y: 100 + index * 20 },
          end: { x: 540, y: 100 + index * 20 },
          thickness: 1,
        });
      }
    };
    expect(await classify(rules(MAX_BLANK_STRAIGHT_SEGMENTS))).toBe("blank");
    expect(await classify(rules(MAX_BLANK_STRAIGHT_SEGMENTS + 1))).toBe(
      "drawn",
    );
  });

  it("counts a curved clip, as text filled through its outline draws, as drawn", async () => {
    expect(
      await classify((page) =>
        page.pushOperators(
          moveTo(72, 700),
          appendBezierCurve(80, 720, 100, 720, 108, 700),
          closePath(),
          clip(),
          endPath(),
        ),
      ),
    ).toBe("drawn");
  });

  it("calls a page with text in a Type3 font drawn", async () => {
    expect(
      await classify((page) => {
        const { context } = page.doc;
        const box = context.register(
          context.stream("1000 0 0 0 750 750 d1 0 0 750 750 re f"),
        );
        const font = context.register(
          context.obj({
            Type: "Font",
            Subtype: "Type3",
            FontBBox: [0, 0, 750, 750],
            FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
            CharProcs: { box },
            Encoding: {
              Type: "Encoding",
              Differences: [65, PDFName.of("box")],
            },
            FirstChar: 65,
            LastChar: 65,
            Widths: [1000],
          }),
        );
        page.node.setFontDictionary(PDFName.of("T3"), font);
        page.pushOperators(
          beginText(),
          setFontAndSize("T3", 12),
          moveText(72, 700),
          showText(PDFHexString.of("4141")),
          endText(),
        );
      }),
    ).toBe("drawn");
  });

  it("calls a page with only a small stamp blank, and one with a stamp and outlines drawn", async () => {
    const side = MIN_CONTENT_RASTER_SIDE - 1;
    expect(await classify((page) => raster(page, side, side))).toBe("blank");
    expect(
      await classify(async (page) => {
        raster(page, side, side);
        await outlines(page, "Fee");
      }),
    ).toBe("drawn");
    expect(
      await classify((page) => raster(page, MIN_CONTENT_RASTER_SIDE, 40)),
    ).toBe("scanned");
  });

  it("calls a page unknown, never blank, when PDF.js left out its only large image", async () => {
    // The 640×400 scan is over this limit, so PDF.js drops it and the page looks empty.
    const limit = { maxImageSize: 200_000 };
    const bytes = await onePagePdf((page) => raster(page, 640, 400));
    const pdf = await getDocumentProxy(bytes.slice(), limit);
    const strict = await getDocumentProxy(bytes.slice(), {
      ...limit,
      stopAtErrors: true,
    });
    try {
      // On its own the lenient reading shows an empty page.
      expect(await classifyUnreadPage(pdf, 1)).toBe("blank");
      expect(await classifyUnreadPage(pdf, 1, undefined, strict)).toBe(
        "unknown",
      );
    } finally {
      await pdf.destroy();
      await strict.destroy();
    }
  });

  it("agrees with a strict reading that shows the page in full", async () => {
    const bytes = await onePagePdf((page) => outlines(page, "Fee"));
    const pdf = await getDocumentProxy(bytes.slice());
    const strict = await getDocumentProxy(bytes.slice(), {
      stopAtErrors: true,
    });
    try {
      expect(await classifyUnreadPage(pdf, 1, undefined, strict)).toBe("drawn");
    } finally {
      await pdf.destroy();
      await strict.destroy();
    }
  });

  it("calls a page unknown when PDF.js cannot read its operator list", async () => {
    await withPdf(await onePagePdf(borderAndRule), async (pdf) => {
      const page = await pdf.getPage(1);
      vi.spyOn(page, "getOperatorList").mockRejectedValue(
        new Error("Bad content stream"),
      );
      vi.spyOn(pdf, "getPage").mockResolvedValue(page);
      expect(await classifyUnreadPage(pdf, 1)).toBe("unknown");
    });
  });

  it("rejects when its signal is aborted", async () => {
    await withPdf(await onePagePdf(borderAndRule), async (pdf) => {
      const signal = AbortSignal.abort(new Error("Parse cancelled"));
      await expect(classifyUnreadPage(pdf, 1, signal)).rejects.toThrow(
        "Parse cancelled",
      );
    });
  });

  it("reads paths in the form the installed PDF.js packs them", async () => {
    // classifyUnreadPage counts segments from this form. If a pdf.js upgrade changes it, update
    // pathSegments in pdf-rasters.ts with this test, or every drawn page would read as blank.
    const bytes = await onePagePdf((page) =>
      page.pushOperators(
        moveTo(10, 20),
        lineTo(30, 20),
        appendBezierCurve(40, 30, 50, 40, 60, 50),
        closePath(),
        fill(),
      ),
    );
    const { OPS } = await getResolvedPDFJS();
    await withPdf(bytes, async (pdf) => {
      const page = await pdf.getPage(1);
      const { fnArray, argsArray } = await page.getOperatorList();
      expect(fnArray).toEqual([OPS.constructPath]);
      const [paint, paths, bounds] = argsArray[0] as unknown[];
      expect(paint).toBe(OPS.fill);
      expect(paths).toEqual([
        // moveTo (0), lineTo (1), curveTo (2) and closePath (4), each followed by its coordinates.
        new Float32Array([0, 10, 20, 1, 30, 20, 2, 40, 30, 50, 40, 60, 50, 4]),
      ]);
      expect(bounds).toEqual(new Float32Array([10, 20, 60, 50]));
      page.cleanup();
      expect(await classifyUnreadPage(pdf, 1)).toBe("drawn");
    });
  });
});
