import {
  appendBezierCurve,
  BlendMode,
  clip,
  concatTransformationMatrix,
  degrees,
  drawObject,
  endPath,
  fill,
  lineTo,
  moveTo,
  PDFDocument,
  PDFName,
  PDFOperator,
  PDFOperatorNames,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  rgb,
  setDashPattern,
  setFillingGrayscaleColor,
  setLineCap,
  setLineWidth,
  LineCapStyle,
  stroke,
  type PDFPage,
} from "pdf-lib";
import { getDocumentProxy } from "unpdf";
import { describe, expect, it } from "vitest";
import {
  buildMixedPdf,
  MIXED_PDF_LAYOUT,
  vectorOnlyPageLines,
} from "@/lib/parse-bench/fixtures";
import { encodePng, type RawRaster } from "@/lib/png-encode";
import { extractTextFromImage } from "@/lib/text-extraction";
import {
  DRAWN_PAGE_RENDER_SCALE,
  MAX_DRAWN_PAGE_PIXELS,
  renderDrawnPage,
  type RenderDrawnPageOptions,
} from "./pdf-path-raster";
import type { PdfDocumentProxy } from "./pdf-rasters";

// Runs the installed PDF.js on small synthetic pages built with pdf-lib. Pages are 100 × 100 points
// and render at scale 1, so a PDF point is a pixel; PDF's y axis points up, so a shape at PDF y
// lies at raster row 100 − y.

const SIDE = 100;
const OPTIONS: RenderDrawnPageOptions = { scale: 1, maxPixels: SIDE * SIDE };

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

async function onePagePdf(
  draw: (page: PDFPage, document: PDFDocument) => void | Promise<void>,
  size: [number, number] = [SIDE, SIDE],
) {
  const document = await PDFDocument.create();
  await draw(document.addPage(size), document);
  return new Uint8Array(await document.save());
}

async function render(
  draw: (page: PDFPage, document: PDFDocument) => void | Promise<void>,
  options: RenderDrawnPageOptions = OPTIONS,
) {
  const bytes = await onePagePdf(draw);
  return withPdf(bytes, (pdf) => renderDrawnPage(pdf, 1, options));
}

const operator = (name: PDFOperatorNames) => PDFOperator.of(name);

/** The gray value at PDF point (x, y), sampled at the centre of the pixel it falls in. */
function at(raster: RawRaster, x: number, y: number): number {
  const column = Math.floor(x);
  const row = Math.floor(raster.height - y);
  return raster.data[row * raster.width + column]!;
}

/** How many pixels are darker than mid-gray. */
function darkPixels(raster: RawRaster): number {
  let count = 0;
  for (const value of raster.data) if (value < 128) count++;
  return count;
}

/** The bounding box of dark pixels, as [minColumn, minRow, maxColumn, maxRow]. */
function darkBounds(raster: RawRaster): [number, number, number, number] {
  let bounds: [number, number, number, number] = [Infinity, Infinity, -1, -1];
  raster.data.forEach((value, index) => {
    if (value >= 128) return;
    const column = index % raster.width;
    const row = Math.floor(index / raster.width);
    bounds = [
      Math.min(bounds[0], column),
      Math.min(bounds[1], row),
      Math.max(bounds[2], column),
      Math.max(bounds[3], row),
    ];
  });
  return bounds;
}

/** A circle of radius `r` around (cx, cy) as four Bézier quarter arcs. */
function circlePath(page: PDFPage, cx: number, cy: number, r: number) {
  const k = 0.5523 * r;
  page.pushOperators(
    moveTo(cx + r, cy),
    appendBezierCurve(cx + r, cy + k, cx + k, cy + r, cx, cy + r),
    appendBezierCurve(cx - k, cy + r, cx - r, cy + k, cx - r, cy),
    appendBezierCurve(cx - r, cy - k, cx - k, cy - r, cx, cy - r),
    appendBezierCurve(cx + k, cy - r, cx + r, cy - k, cx + r, cy),
  );
}

describe("renderDrawnPage", () => {
  it("fills a square over exactly the pixels it covers, on white", async () => {
    const raster = await render((page) => {
      page.pushOperators(rectangle(10, 10, 20, 20), fill());
    });

    expect(raster).toMatchObject({ width: SIDE, height: SIDE, channels: 1 });
    expect(raster!.data).toHaveLength(SIDE * SIDE);
    expect(darkPixels(raster!)).toBe(400);
    // Columns 10–29, rows 70–89.
    expect(darkBounds(raster!)).toEqual([10, 70, 29, 89]);
    expect(at(raster!, 20, 20)).toBe(0);
    expect(at(raster!, 5, 5)).toBe(255);
    expect(at(raster!, 35, 20)).toBe(255);
  });

  it("anti-aliases an edge that falls inside a pixel", async () => {
    const raster = await render((page) => {
      // Its left edge splits column 10 in half.
      page.pushOperators(rectangle(10.5, 10, 9.5, 20), fill());
    });

    expect(at(raster!, 10, 20)).toBeGreaterThan(100);
    expect(at(raster!, 10, 20)).toBeLessThan(155);
    expect(at(raster!, 15, 20)).toBe(0);
  });

  it("paints gray and RGB colours as their gray level, and constant opacity over what is beneath", async () => {
    const raster = await render((page) => {
      page.pushOperators(
        setFillingGrayscaleColor(0.5),
        rectangle(0, 0, 20, 20),
        fill(),
      );
      // Pure green's luma is 0.587 of white.
      page.drawRectangle({
        x: 30,
        y: 0,
        width: 20,
        height: 20,
        color: rgb(0, 1, 0),
      });
      page.drawRectangle({
        x: 60,
        y: 0,
        width: 20,
        height: 20,
        color: rgb(0, 0, 0),
        opacity: 0.25,
      });
    });

    expect(at(raster!, 10, 10)).toBeCloseTo(128, -1);
    expect(at(raster!, 40, 10)).toBeCloseTo(150, -1);
    // A quarter of black over white.
    expect(at(raster!, 70, 10)).toBeCloseTo(191, -1);
  });

  it("fills with the nonzero rule for f and the even-odd rule for f*", async () => {
    const nested = (page: PDFPage, paint: PDFOperatorNames) =>
      page.pushOperators(
        // Both rectangles wind the same way, so nonzero fills the inner one too.
        rectangle(10, 10, 80, 80),
        rectangle(30, 30, 40, 40),
        operator(paint),
      );
    const nonzero = await render((page) =>
      nested(page, PDFOperatorNames.FillNonZero),
    );
    const evenOdd = await render((page) =>
      nested(page, PDFOperatorNames.FillEvenOdd),
    );

    expect(at(nonzero!, 50, 50)).toBe(0);
    expect(at(nonzero!, 20, 20)).toBe(0);
    expect(at(evenOdd!, 50, 50)).toBe(255);
    expect(at(evenOdd!, 20, 20)).toBe(0);
    expect(darkPixels(nonzero!)).toBe(6400);
    expect(darkPixels(evenOdd!)).toBe(6400 - 1600);
  });

  it("applies the fill rule to a self-overlapping path", async () => {
    // A five-pointed star drawn in one stroke: its centre is wound twice.
    const star = (page: PDFPage, paint: PDFOperatorNames) => {
      const points = [0, 2, 4, 1, 3].map((n) => {
        const angle = Math.PI / 2 + (n * 2 * Math.PI) / 5;
        return [50 + 40 * Math.cos(angle), 50 + 40 * Math.sin(angle)] as const;
      });
      page.pushOperators(
        moveTo(...points[0]!),
        ...points.slice(1).map(([x, y]) => lineTo(x, y)),
        operator(paint),
      );
    };
    const nonzero = await render((page) =>
      star(page, PDFOperatorNames.FillNonZero),
    );
    const evenOdd = await render((page) =>
      star(page, PDFOperatorNames.FillEvenOdd),
    );

    expect(at(nonzero!, 50, 50)).toBe(0);
    expect(at(evenOdd!, 50, 50)).toBe(255);
    // A point of the star is inside under both rules.
    expect(at(nonzero!, 50, 85)).toBe(0);
    expect(at(evenOdd!, 50, 85)).toBe(0);
  });

  it("strokes a line across its width, and a hairline at least one pixel wide", async () => {
    const raster = await render((page) => {
      page.pushOperators(
        setLineWidth(4),
        moveTo(10, 50),
        lineTo(90, 50),
        stroke(),
      );
      page.pushOperators(
        setLineWidth(0),
        moveTo(10, 20),
        lineTo(90, 20),
        stroke(),
      );
    });

    // PDF y 48–52: rows 48–51.
    for (const y of [48.5, 49.5, 50.5, 51.5])
      expect(at(raster!, 50, y)).toBe(0);
    expect(at(raster!, 50, 46.5)).toBe(255);
    expect(at(raster!, 50, 53.5)).toBe(255);
    // Butt caps: nothing past the ends.
    expect(at(raster!, 8.5, 50)).toBe(255);
    expect(at(raster!, 91.5, 50)).toBe(255);
    // The hairline straddles rows 79 and 80 (PDF y 19.5–20.5), half each.
    expect(at(raster!, 50, 20.5)).toBeLessThan(160);
    expect(at(raster!, 50, 19.5)).toBeLessThan(160);
    expect(at(raster!, 50, 22.5)).toBe(255);
  });

  it("draws round and square caps, joins and dashes", async () => {
    const raster = await render((page) => {
      page.pushOperators(
        setLineWidth(6),
        setLineCap(LineCapStyle.Round),
        moveTo(20, 80),
        lineTo(80, 80),
        stroke(),
        setLineCap(LineCapStyle.Projecting),
        moveTo(20, 60),
        lineTo(80, 60),
        stroke(),
        // A right-angle corner: the outside of the bend is filled.
        setLineCap(LineCapStyle.Butt),
        moveTo(20, 40),
        lineTo(50, 40),
        lineTo(50, 10),
        stroke(),
        setDashPattern([10, 10], 0),
        moveTo(60, 30),
        lineTo(100, 30),
        stroke(),
      );
    });

    // Round cap: past the end on the axis, not at the corner of a square cap.
    expect(at(raster!, 18.5, 80)).toBe(0);
    expect(at(raster!, 17.5, 82.5)).toBeGreaterThan(200);
    // Square cap: the corner past the end is covered.
    expect(at(raster!, 17.5, 62.5)).toBe(0);
    // The join covers the bend.
    expect(at(raster!, 50, 40)).toBe(0);
    expect(at(raster!, 51.5, 41.5)).toBeLessThan(128);
    // Dashes: on 60–70, off 70–80, on 80–90.
    expect(at(raster!, 65, 30)).toBe(0);
    expect(at(raster!, 75, 30)).toBe(255);
    expect(at(raster!, 85, 30)).toBe(0);
    expect(at(raster!, 95, 30)).toBe(255);
  });

  it("repeats an odd-length dash array before applying its phase", async () => {
    const raster = await render((page) => {
      // [10] is [10, 10]: phase 15 starts 5 units into the first gap.
      page.pushOperators(
        setLineWidth(4),
        setDashPattern([10], 15),
        moveTo(0, 50),
        lineTo(100, 50),
        stroke(),
      );
    });

    expect(at(raster!, 2.5, 50)).toBe(255);
    expect(at(raster!, 10, 50)).toBe(0);
    expect(at(raster!, 20, 50)).toBe(255);
    expect(at(raster!, 30, 50)).toBe(0);
  });

  it("fills and strokes with each colour for B", async () => {
    const raster = await render((page) => {
      page.drawRectangle({
        x: 20,
        y: 20,
        width: 60,
        height: 60,
        color: rgb(0.5, 0.5, 0.5),
        borderColor: rgb(0, 0, 0),
        borderWidth: 4,
      });
    });

    expect(at(raster!, 50, 50)).toBeCloseTo(128, -1);
    expect(at(raster!, 20, 50)).toBe(0);
    expect(at(raster!, 50, 79.5)).toBe(0);
    expect(at(raster!, 50, 84.5)).toBe(255);
  });

  it("keeps a curve inside its bounding box", async () => {
    const raster = await render((page) => {
      circlePath(page, 50, 50, 30);
      page.pushOperators(fill());
    });

    const [minColumn, minRow, maxColumn, maxRow] = darkBounds(raster!);
    expect(minColumn).toBeGreaterThanOrEqual(20);
    expect(minRow).toBeGreaterThanOrEqual(20);
    expect(maxColumn).toBeLessThanOrEqual(79);
    expect(maxRow).toBeLessThanOrEqual(79);
    // It is a disc, not its box: the box's corners stay white, its area is about πr².
    expect(at(raster!, 22.5, 22.5)).toBe(255);
    expect(at(raster!, 50, 50)).toBe(0);
    expect(darkPixels(raster!)).toBeGreaterThan(Math.PI * 30 * 30 * 0.97);
    expect(darkPixels(raster!)).toBeLessThan(Math.PI * 30 * 30 * 1.03);
  });

  it("places shapes under transforms, and restores the transform on Q", async () => {
    const raster = await render((page) => {
      page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(1, 0, 0, 1, 50, 0),
        rectangle(0, 0, 10, 10),
        fill(),
        pushGraphicsState(),
        // Doubled, then moved 10 units of the doubled space: x 70–90, y 20–40.
        concatTransformationMatrix(2, 0, 0, 2, 0, 0),
        rectangle(10, 10, 10, 10),
        fill(),
        popGraphicsState(),
        popGraphicsState(),
        // Back in page space.
        rectangle(0, 0, 10, 10),
        fill(),
      );
    });

    expect(at(raster!, 55, 5)).toBe(0);
    expect(at(raster!, 5, 5)).toBe(0);
    expect(at(raster!, 80, 30)).toBe(0);
    expect(at(raster!, 65, 30)).toBe(255);
    expect(darkPixels(raster!)).toBe(100 + 100 + 400);
  });

  it("cuts a shape at a rectangle clip, and the clip ends at Q", async () => {
    const raster = await render((page) => {
      page.pushOperators(
        pushGraphicsState(),
        rectangle(0, 0, 50, 100),
        clip(),
        endPath(),
        rectangle(10, 60, 80, 30),
        fill(),
        popGraphicsState(),
        rectangle(10, 10, 80, 30),
        fill(),
      );
    });

    expect(at(raster!, 30, 75)).toBe(0);
    expect(at(raster!, 70, 75)).toBe(255);
    // Unclipped after Q.
    expect(at(raster!, 70, 25)).toBe(0);
    expect(darkPixels(raster!)).toBe(40 * 30 + 80 * 30);
  });

  it("clips a form to its bounding box, with or without a transparency group", async () => {
    for (const group of [false, true]) {
      const raster = await render((page, document) => {
        // A 100 × 100 square in a form whose box is 20 × 20, moved to (30, 30).
        const form = document.context.formXObject(
          [rectangle(0, 0, 100, 100), fill()],
          {
            BBox: [0, 0, 20, 20],
            Matrix: [1, 0, 0, 1, 30, 30],
            ...(group ? { Group: { Type: "Group", S: "Transparency" } } : {}),
          },
        );
        page.node.setXObject(
          PDFName.of("Fm0"),
          document.context.register(form),
        );
        page.pushOperators(drawObject("Fm0"));
      });

      expect(darkPixels(raster!)).toBe(400);
      expect(at(raster!, 40, 40)).toBe(0);
      expect(at(raster!, 60, 60)).toBe(255);
    }
  });

  it("renders the page as it is shown: crop box and rotation", async () => {
    const bytes = await onePagePdf(
      (page) => {
        page.setRotation(degrees(90));
        page.pushOperators(rectangle(0, 0, 10, 10), fill());
      },
      [100, 50],
    );
    const raster = await withPdf(bytes, (pdf) =>
      renderDrawnPage(pdf, 1, OPTIONS),
    );

    // Turned a quarter clockwise: 50 wide, 100 tall, and the bottom-left corner is now top-left.
    expect(raster).toMatchObject({ width: 50, height: 100 });
    expect(darkBounds(raster!)).toEqual([0, 0, 9, 9]);
  });

  it("sizes the raster as the page times the scale, rounded up", async () => {
    const raster = await render(
      (page) => page.pushOperators(rectangle(0, 0, 10, 10), fill()),
      { scale: 2.5, maxPixels: MAX_DRAWN_PAGE_PIXELS },
    );

    expect(raster).toMatchObject({ width: 250, height: 250 });
    expect(darkPixels(raster!)).toBe(25 * 25);
  });

  it.each([
    [
      "an image",
      async (page: PDFPage, document: PDFDocument) => {
        const png = encodePng({
          data: new Uint8Array(16).fill(0),
          width: 4,
          height: 4,
          channels: 1,
        });
        page.drawImage(await document.embedPng(png), {
          x: 10,
          y: 10,
          width: 20,
          height: 20,
        });
      },
    ],
    [
      "selectable text",
      (page: PDFPage) => void page.drawText("Hello", { x: 10, y: 50 }),
    ],
    [
      "a clip that is not a rectangle",
      (page: PDFPage) => {
        page.pushOperators(
          moveTo(0, 0),
          lineTo(100, 0),
          lineTo(50, 100),
          clip(),
          endPath(),
        );
        page.pushOperators(rectangle(10, 10, 80, 80), fill());
      },
    ],
    [
      "a rectangle clip under a rotation",
      (page: PDFPage) => {
        const turn = Math.SQRT1_2;
        page.pushOperators(
          concatTransformationMatrix(turn, turn, -turn, turn, 50, 0),
          rectangle(0, 0, 40, 40),
          clip(),
          endPath(),
          rectangle(0, 0, 40, 40),
          fill(),
        );
      },
    ],
    [
      "a dash pattern too fine to draw",
      (page: PDFPage) =>
        page.pushOperators(
          setDashPattern([0.0001, 0.0001], 0),
          moveTo(0, 50),
          lineTo(100, 50),
          stroke(),
        ),
    ],
    [
      "a soft mask or blend mode",
      (page: PDFPage) =>
        page.drawRectangle({
          x: 10,
          y: 10,
          width: 20,
          height: 20,
          color: rgb(0, 0, 0),
          blendMode: BlendMode.Multiply,
        }),
    ],
  ])("returns null for a page with %s", async (_name, draw) => {
    await expect(render(draw)).resolves.toBeNull();
  });

  it("returns null for a page over maxPixels, before reading its content", async () => {
    const draw = (page: PDFPage) =>
      page.pushOperators(rectangle(0, 0, 10, 10), fill());

    await expect(
      render(draw, { scale: 1, maxPixels: SIDE * SIDE - 1 }),
    ).resolves.toBeNull();
    await expect(
      render(draw, { scale: 1, maxPixels: SIDE * SIDE }),
    ).resolves.not.toBeNull();
    // 2,000 × 2,600 pixels is the default cap: a 720 × 936 pt page fits at 200 dpi, a larger one doesn't.
    expect(MAX_DRAWN_PAGE_PIXELS).toBe(5_200_000);
    expect(DRAWN_PAGE_RENDER_SCALE).toBeCloseTo(200 / 72);
  });

  it("returns null for a page it can't read rather than throwing", async () => {
    const bytes = await onePagePdf((page) =>
      page.pushOperators(rectangle(0, 0, 10, 10), fill()),
    );
    await withPdf(bytes, async (pdf) => {
      await expect(renderDrawnPage(pdf, 2, OPTIONS)).resolves.toBeNull();
      await expect(
        renderDrawnPage(pdf, 1, { scale: 0, maxPixels: SIDE * SIDE }),
      ).resolves.toBeNull();
    });
  });

  it("rejects with the abort reason when its signal is aborted", async () => {
    const bytes = await onePagePdf((page) =>
      page.pushOperators(rectangle(0, 0, 10, 10), fill()),
    );
    await withPdf(bytes, async (pdf) => {
      const reason = new Error("stop");
      await expect(
        renderDrawnPage(pdf, 1, {
          ...OPTIONS,
          signal: AbortSignal.abort(reason),
        }),
      ).rejects.toBe(reason);

      // Aborted while the page's operator list is being read.
      const controller = new AbortController();
      const rendering = renderDrawnPage(pdf, 1, {
        ...OPTIONS,
        signal: controller.signal,
      });
      controller.abort(reason);
      await expect(rendering).rejects.toBe(reason);
    });
  });

  it("lets an abort through while one path with many tall edges is being filled", async () => {
    const side = 1_000;
    const bytes = await onePagePdf(
      (page) => {
        // One constructPath of 3,000 full-height rectangles: thousands of active edges per row.
        for (let n = 0; n < 3_000; n++) {
          page.pushOperators(rectangle((n % 1_000) + 0.1, 0, 0.5, side));
        }
        page.pushOperators(fill());
      },
      [side, side],
    );
    await withPdf(bytes, async (pdf) => {
      const started = performance.now();
      await expect(
        renderDrawnPage(pdf, 1, {
          scale: 1,
          maxPixels: side * side,
          signal: AbortSignal.timeout(200),
        }),
      ).rejects.toMatchObject({ name: "TimeoutError" });
      expect(performance.now() - started).toBeLessThan(2_000);
    });
  }, 30_000);
});

describe("renderDrawnPage on the mixed PDF's vector-only pages", () => {
  const normalise = (text: string) =>
    text.replace(/\s+/g, " ").trim().toLowerCase();

  it("renders each page so the real OCR engine reads its text", async () => {
    const bytes = await buildMixedPdf();
    await withPdf(bytes, async (pdf) => {
      for (const pageNumber of MIXED_PDF_LAYOUT.vectorOnlyPages) {
        const raster = await renderDrawnPage(pdf, pageNumber, {
          scale: DRAWN_PAGE_RENDER_SCALE,
          maxPixels: MAX_DRAWN_PAGE_PIXELS,
        });
        // US Letter at 200 dpi.
        expect(raster).toMatchObject({
          width: 1700,
          height: 2200,
          channels: 1,
        });

        const png = encodePng(raster!);
        const result = await extractTextFromImage(
          Buffer.from(png.buffer, png.byteOffset, png.length),
        );
        const text = normalise(result.text);
        const lines = vectorOnlyPageLines(pageNumber);
        // A whole known line, word for word: the page's first clause line.
        expect(text).toContain(normalise(lines[0]!));
        // And nearly every line is read in full.
        const readLines = lines.filter((line) =>
          text.includes(normalise(line)),
        );
        expect(readLines.length).toBeGreaterThanOrEqual(lines.length * 0.8);
      }
    });
  }, 120_000);
});
