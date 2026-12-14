import { withAbort } from "@repo/chat-engine/bounded-response";
import type { RawRaster } from "@/lib/png-encode";
import {
  concatenate,
  isNumberList,
  type Matrix,
  packedPaths,
  PathCode,
  pathRectangle,
  type PdfDocumentProxy,
} from "@/lib/pdf-rasters";

// A small rasterizer for PDF pages drawn only as vector paths (classifyUnreadPage's "drawn"), so OCR
// can read text whose letters are outlines. It fills and strokes PDF.js's own constructPath
// operators into 8-bit gray pixels, with no native or WebAssembly dependency. It is not a general
// PDF renderer: a page that shows anything else (text, images, shadings, patterns, soft masks,
// non-rectangular clips) is left to the caller as unread.

/**
 * The scale PDF OCR renders drawn pages at: 200 dpi (PDF units are 1/72 inch). Body text of 10 pt
 * comes out about 28 pixels tall, which Tesseract reads well, and a US Letter page is 1,700 × 2,200.
 */
export const DRAWN_PAGE_RENDER_SCALE = 200 / 72;

/**
 * The most pixels one rendered page may have: a 2,000 × 2,600 page, which holds US Letter, A4 and
 * US Legal at 200 dpi. As 8-bit gray that is 5.2 MB, plus a row of coverage and the PNG encoded from
 * it, so one page can't allocate past a fixed bound however large its declared size.
 */
export const MAX_DRAWN_PAGE_PIXELS = 2_000 * 2_600;

export type RenderDrawnPageOptions = {
  /** Device pixels per PDF unit (1/72 inch); see DRAWN_PAGE_RENDER_SCALE. */
  scale: number;
  signal?: AbortSignal;
  /** The largest width × height to render; a larger page returns null. See MAX_DRAWN_PAGE_PIXELS. */
  maxPixels: number;
};

/** The page shows something this rasterizer does not model. */
class Unrenderable extends Error {}

/** [minX, minY, maxX, maxY] in device pixels. */
type Box = [number, number, number, number];

/** A paint colour: 8-bit gray, null for transparent (paints nothing), or "unknown" (a pattern). */
type Paint = number | null | "unknown";

type GraphicsState = {
  matrix: Matrix;
  clip: Box;
  lineWidth: number;
  lineCap: number;
  dash: readonly number[];
  dashPhase: number;
  fill: Paint;
  stroke: Paint;
  fillAlpha: number;
  strokeAlpha: number;
};

/** A run of device-space points, [x0, y0, x1, y1, ...]; `closed` when the path closed it. */
type Subpath = { points: number[]; closed: boolean };

/** Vertical samples per pixel row; each contributes its horizontal span coverage. */
const SUBSAMPLES = 4;
/** The most line segments one curve is flattened to. */
const MAX_CURVE_SEGMENTS = 256;
/** Corners of the polygon a round join or cap is drawn as. */
const ROUND_CORNERS = 12;
/**
 * The most dashes and gaps one stroke operation may be cut into: a 2,000-pixel line with 1-pixel
 * dashes is 2,000. A finer pattern makes the page unrenderable instead of using unbounded time.
 */
const MAX_DASHES_PER_STROKE = 50_000;
/** How long to compute before letting timers (an abort) run. */
const YIELD_EVERY_MS = 25;

const LINE_CAP_ROUND = 1;
const LINE_CAP_SQUARE = 2;

/**
 * Render one PDF page whose content is drawn only as vector paths to 8-bit gray pixels on white,
 * for OCR: `ceil(width × scale)` by `ceil(height × scale)` of the page's visible box, rotated as the
 * page is shown.
 *
 * It reads the page's operator list once and follows the graphics state that affects geometry and
 * colour (save and restore, transforms, line width, cap and dash, gray or RGB fill and stroke
 * colours, constant opacity), forms and annotation appearances. Each constructPath is flattened to
 * line segments and scanline-filled with anti-aliasing (SUBSAMPLES rows per pixel, exact horizontal
 * coverage): nonzero winding for `f`, even-odd for `f*`, fill then stroke for the operators that do
 * both. Strokes are filled outlines of the line width, at least one device pixel wide, with round
 * joins; non-uniform scaling and miter joins are approximated, which OCR does not notice.
 *
 * It returns null, so the caller leaves the page flagged as unread, when the page shows anything
 * else: text-showing operators, images, shadings, patterns, a clip that is not an upright rectangle,
 * soft masks, blend modes, transfer functions, optional content, or an operator it does not know.
 * Likewise when the page would be wider × taller than `maxPixels`, so one page's memory stays
 * bounded. It never throws for page content; an aborted `signal` rejects with its reason. The
 * page's decoded objects are released before it returns.
 */
export async function renderDrawnPage(
  pdf: PdfDocumentProxy,
  pageNumber: number,
  options: RenderDrawnPageOptions,
): Promise<RawRaster | null> {
  const { signal } = options;
  signal?.throwIfAborted();
  try {
    return await renderPage(pdf, pageNumber, options);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof Unrenderable) return null;
    // Anything else page content can cause (a malformed operator list, PDF.js failing to read it)
    // leaves the page unread as well.
    return null;
  }
}

async function renderPage(
  pdf: PdfDocumentProxy,
  pageNumber: number,
  { scale, signal, maxPixels }: RenderDrawnPageOptions,
): Promise<RawRaster | null> {
  if (!(scale > 0) || !Number.isFinite(scale)) return null;
  const { getResolvedPDFJS } = await import("unpdf");
  const { OPS } = await getResolvedPDFJS();
  const ops = OPS as Record<string, number>;
  const page = await withAbort(pdf.getPage(pageNumber), signal);
  try {
    const viewport = page.getViewport({ scale });
    const width = Math.ceil(viewport.width);
    const height = Math.ceil(viewport.height);
    if (!(width > 0 && height > 0) || width * height > maxPixels) return null;
    const { fnArray, argsArray } = await withAbort(
      page.getOperatorList(),
      signal,
    );

    let lastYield = performance.now();
    const canvas: Canvas = {
      data: new Uint8Array(width * height).fill(255),
      width,
      height,
      coverage: new Float32Array(width + 1),
      pace: async () => {
        if (performance.now() - lastYield <= YIELD_EVERY_MS) return;
        await new Promise((resolve) => setImmediate(resolve));
        signal?.throwIfAborted();
        lastYield = performance.now();
      },
    };
    const pageMatrix = viewport.transform as unknown as Matrix;
    const initial = (): GraphicsState => ({
      matrix: [...pageMatrix] as Matrix,
      clip: [0, 0, width, height],
      lineWidth: 1,
      lineCap: 0,
      dash: [],
      dashPhase: 0,
      fill: 0,
      stroke: 0,
      fillAlpha: 1,
      strokeAlpha: 1,
    });
    let state = initial();
    const saved: GraphicsState[] = [];
    const save = () => saved.push({ ...state, clip: [...state.clip] as Box });
    const restore = () => {
      state = saved.pop() ?? state;
    };
    const ignored = new Set(
      [
        "dependency",
        "setLineJoin",
        "setMiterLimit",
        "setRenderingIntent",
        "setFlatness",
        "beginMarkedContent",
        "endMarkedContent",
        "markPoint",
        "markPointProps",
        "beginCompat",
        "endCompat",
        "setStrokeColorSpace",
        "setFillColorSpace",
        // Text state that shows nothing by itself; the text-showing operators are not modelled.
        "beginText",
        "endText",
        "setCharSpacing",
        "setWordSpacing",
        "setHScale",
        "setLeading",
        "setFont",
        "setTextRenderingMode",
        "setTextRise",
        "moveText",
        "setLeadingMoveText",
        "setTextMatrix",
        "nextLine",
        "setCharWidth",
        "setCharWidthAndBounds",
      ].map((name) => ops[name]),
    );
    const paints = new Map<
      number,
      { fill?: "nonzero" | "evenodd"; stroke?: true }
    >([
      [ops.fill!, { fill: "nonzero" }],
      [ops.eoFill!, { fill: "evenodd" }],
      [ops.stroke!, { stroke: true }],
      [ops.closeStroke!, { stroke: true }],
      [ops.fillStroke!, { fill: "nonzero", stroke: true }],
      [ops.closeFillStroke!, { fill: "nonzero", stroke: true }],
      [ops.eoFillStroke!, { fill: "evenodd", stroke: true }],
      [ops.closeEOFillStroke!, { fill: "evenodd", stroke: true }],
      [ops.endPath!, {}],
    ]);

    // A clip operator applies to the path that the next constructPath draws.
    let clipPending = false;
    for (let index = 0; index < fnArray.length; index++) {
      await canvas.pace();
      const operator = fnArray[index]!;
      const args: unknown[] | null | undefined = argsArray[index];
      if (ignored.has(operator)) continue;
      switch (operator) {
        case ops.save:
          save();
          break;
        case ops.restore:
          restore();
          break;
        case ops.transform:
          if (!isNumberList(args, 6)) throw new Unrenderable("transform");
          state.matrix = concatenate(state.matrix, args);
          break;
        case ops.setLineWidth:
          state.lineWidth = number(args?.[0]);
          break;
        case ops.setLineCap:
          state.lineCap = number(args?.[0]);
          break;
        case ops.setDash:
          setDash(state, args?.[0], args?.[1]);
          break;
        case ops.setFillRGBColor:
          state.fill = hexGray(args?.[0]);
          break;
        case ops.setStrokeRGBColor:
          state.stroke = hexGray(args?.[0]);
          break;
        case ops.setFillTransparent:
          state.fill = null;
          break;
        case ops.setStrokeTransparent:
          state.stroke = null;
          break;
        case ops.setFillColorN:
          // A pattern or shading: fine to set, not to paint with.
          state.fill = "unknown";
          break;
        case ops.setStrokeColorN:
          state.stroke = "unknown";
          break;
        case ops.setGState:
          setGState(state, args?.[0]);
          break;
        case ops.beginMarkedContentProps:
          // Optional content (a layer) may be switched off; this can't tell.
          if (args?.[0] === "OC") throw new Unrenderable("optional content");
          break;
        case ops.beginGroup: {
          const group = args?.[0] as
            | { smask?: unknown; matrix?: unknown; bbox?: unknown }
            | null
            | undefined;
          // A soft mask, or a group composited as a whole at an opacity, is not modelled.
          if (group?.smask || state.fillAlpha < 1 || state.strokeAlpha < 1) {
            throw new Unrenderable("transparency group");
          }
          save();
          // A form with a group gets its bounding box here, under the form's matrix; PDF.js then
          // passes paintFormXObjectBegin no box, so this is the form's clip.
          if (group?.bbox) {
            const matrix = group.matrix ?? [1, 0, 0, 1, 0, 0];
            if (!isNumberList(matrix, 6))
              throw new Unrenderable("group matrix");
            clipToRectangle(
              state,
              isNumberList(group.bbox, 4) ? group.bbox : null,
              concatenate(state.matrix, matrix),
            );
          }
          break;
        }
        case ops.endGroup:
        case ops.paintFormXObjectEnd:
        case ops.endAnnotation:
          restore();
          break;
        case ops.paintFormXObjectBegin: {
          // [matrix, bounding box]: the form is drawn under its matrix, clipped to its box.
          save();
          const [matrix, box] = args ?? [];
          if (matrix) {
            if (!isNumberList(matrix, 6)) throw new Unrenderable("form matrix");
            state.matrix = concatenate(state.matrix, matrix);
          }
          if (box) clipToRectangle(state, isNumberList(box, 4) ? box : null);
          break;
        }
        case ops.beginAnnotation: {
          // [id, rectangle, transform, matrix]: an appearance starts from the page's coordinates
          // and a fresh graphics state, clipped to its rectangle, drawn under both matrices.
          save();
          state = initial();
          const [, rectangle, transform, matrix] = args ?? [];
          if (rectangle) {
            clipToRectangle(
              state,
              isNumberList(rectangle, 4) ? rectangle : null,
            );
          }
          for (const next of [transform, matrix]) {
            if (!isNumberList(next, 6)) throw new Unrenderable("annotation");
            state.matrix = concatenate(state.matrix, next);
          }
          break;
        }
        case ops.clip:
        case ops.eoClip:
          clipPending = true;
          break;
        case ops.constructPath: {
          const paths = packedPaths(args);
          const paint = paints.get(args?.[0] as number);
          if (!paths || !paint) throw new Unrenderable("path");
          const subpaths = devicePaths(paths, state.matrix);
          if (paint.fill) {
            await fillShape(canvas, state, subpaths, paint.fill);
          }
          if (paint.stroke) {
            await strokeShape(canvas, state, subpaths);
          }
          if (clipPending) clipToRectangle(state, pathRectangle(args));
          clipPending = false;
          break;
        }
        default:
          // Text shown, images, shadings, Type3 glyph paths and anything newer.
          throw new Unrenderable(`operator ${operator}`);
      }
    }
    return { data: canvas.data, width, height, channels: 1 };
  } finally {
    page.cleanup();
  }
}

function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Unrenderable("number");
  }
  return value;
}

/** A "#rrggbb" colour, as PDF.js passes every gray, RGB and CMYK colour, as 8-bit luma. */
function hexGray(value: unknown): number {
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) {
    throw new Unrenderable("colour");
  }
  const channel = (offset: number) =>
    Number.parseInt(value.slice(offset, offset + 2), 16);
  return Math.round(
    0.299 * channel(1) + 0.587 * channel(3) + 0.114 * channel(5),
  );
}

function setDash(state: GraphicsState, dash: unknown, phase: unknown): void {
  if (!Array.isArray(dash) || !dash.every((item) => typeof item === "number")) {
    throw new Unrenderable("dash");
  }
  const lengths = dash as number[];
  if (lengths.some((length) => !(length >= 0))) throw new Unrenderable("dash");
  // All zero lengths, like an empty array, draw a solid line. An odd-length array repeats to
  // alternate dashes and gaps: [10] is [10, 10], [2, 3, 4] is [2, 3, 4, 2, 3, 4].
  state.dash = !lengths.some((length) => length > 0)
    ? []
    : lengths.length % 2
      ? [...lengths, ...lengths]
      : [...lengths];
  state.dashPhase =
    typeof phase === "number" && Number.isFinite(phase) ? phase : 0;
}

/** Apply an ExtGState's entries, as PDF.js's setGState passes them: [[key, value], ...]. */
function setGState(state: GraphicsState, entries: unknown): void {
  if (!Array.isArray(entries)) throw new Unrenderable("graphics state");
  for (const entry of entries) {
    const [key, value]: unknown[] = Array.isArray(entry) ? entry : [];
    switch (key) {
      case "LW":
        state.lineWidth = number(value);
        break;
      case "LC":
        state.lineCap = number(value);
        break;
      case "D": {
        const [dash, phase] = Array.isArray(value) ? value : [];
        setDash(state, dash, phase);
        break;
      }
      case "ca":
        state.fillAlpha = Math.min(1, Math.max(0, number(value)));
        break;
      case "CA":
        state.strokeAlpha = Math.min(1, Math.max(0, number(value)));
        break;
      case "BM":
        if (value !== "source-over") throw new Unrenderable("blend mode");
        break;
      case "SMask":
        if (value !== false) throw new Unrenderable("soft mask");
        break;
      case "TR":
        if (value !== null && value !== undefined) {
          throw new Unrenderable("transfer function");
        }
        break;
      case "LJ":
      case "ML":
      case "RI":
      case "FL":
      case "Font":
        break;
      default:
        throw new Unrenderable(`graphics state ${String(key)}`);
    }
  }
}

/**
 * Narrow the clip to `box`, a rectangle in the coordinates `matrix` (by default the current
 * transform) maps to the page, or fail when `box` is null (a clip path that is not a rectangle) or
 * the transform is rotated or skewed by other than a quarter turn, so the rectangle is no longer
 * upright on the page.
 */
function clipToRectangle(
  state: GraphicsState,
  box: ArrayLike<number> | null,
  matrix: Matrix = state.matrix,
): void {
  const [a, b, c, d, e, f] = matrix;
  const upright = (b === 0 && c === 0) || (a === 0 && d === 0);
  if (!box || !upright) throw new Unrenderable("clip");
  const x1 = a * box[0]! + c * box[1]! + e;
  const y1 = b * box[0]! + d * box[1]! + f;
  const x2 = a * box[2]! + c * box[3]! + e;
  const y2 = b * box[2]! + d * box[3]! + f;
  const [minX, minY, maxX, maxY] = state.clip;
  state.clip = [
    Math.max(Math.min(x1, x2), minX),
    Math.max(Math.min(y1, y2), minY),
    Math.min(Math.max(x1, x2), maxX),
    Math.min(Math.max(y1, y2), maxY),
  ];
}

/** How many line segments a curve whose control polygon is `length` pixels long is flattened to. */
function curveSegments(length: number): number {
  // The error of a flattened curve falls with the square of its segment count.
  return Math.min(
    MAX_CURVE_SEGMENTS,
    Math.max(1, Math.ceil(Math.sqrt(length * 2))),
  );
}

/** A packed PDF.js path, transformed to device pixels, with its curves flattened to lines. */
function devicePaths(
  paths: readonly ArrayLike<number>[],
  matrix: Matrix,
): Subpath[] {
  const [a, b, c, d, e, f] = matrix;
  const subpaths: Subpath[] = [];
  let current: Subpath | null = null;
  // The current point, and the start of the current subpath, in device pixels.
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  const open = () => {
    if (!current) {
      current = { points: [x, y], closed: false };
      subpaths.push(current);
      startX = x;
      startY = y;
    }
    return current;
  };
  for (const codes of paths) {
    for (let index = 0; index < codes.length;) {
      const code = codes[index]!;
      const at = (offset: number): [number, number] => {
        const px = codes[index + offset]!;
        const py = codes[index + offset + 1]!;
        return [a * px + c * py + e, b * px + d * py + f];
      };
      switch (code) {
        case PathCode.moveTo:
          [x, y] = at(1);
          current = null;
          open();
          index += 3;
          break;
        case PathCode.lineTo: {
          const points = open().points;
          [x, y] = at(1);
          points.push(x, y);
          index += 3;
          break;
        }
        case PathCode.curveTo: {
          const points = open().points;
          const [x1, y1] = at(1);
          const [x2, y2] = at(3);
          const [x3, y3] = at(5);
          const segments = curveSegments(
            Math.hypot(x1 - x, y1 - y) +
              Math.hypot(x2 - x1, y2 - y1) +
              Math.hypot(x3 - x2, y3 - y2),
          );
          for (let step = 1; step <= segments; step++) {
            const t = step / segments;
            const u = 1 - t;
            points.push(
              u * u * u * x +
                3 * u * u * t * x1 +
                3 * u * t * t * x2 +
                t * t * t * x3,
              u * u * u * y +
                3 * u * u * t * y1 +
                3 * u * t * t * y2 +
                t * t * t * y3,
            );
          }
          [x, y] = [x3, y3];
          index += 7;
          break;
        }
        case PathCode.quadraticCurveTo: {
          const points = open().points;
          const [x1, y1] = at(1);
          const [x2, y2] = at(3);
          const segments = curveSegments(
            Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1),
          );
          for (let step = 1; step <= segments; step++) {
            const t = step / segments;
            const u = 1 - t;
            points.push(
              u * u * x + 2 * u * t * x1 + t * t * x2,
              u * u * y + 2 * u * t * y1 + t * t * y2,
            );
          }
          [x, y] = [x2, y2];
          index += 5;
          break;
        }
        case PathCode.closePath:
          if (current) (current as Subpath).closed = true;
          // The next segment starts a new subpath at this one's start.
          current = null;
          [x, y] = [startX, startY];
          index += 1;
          break;
        default:
          throw new Unrenderable("path code");
      }
    }
  }
  return subpaths;
}

type Canvas = {
  data: Uint8Array;
  width: number;
  height: number;
  /** One pixel row's accumulated coverage, plus a spare cell for spans ending at the right edge. */
  coverage: Float32Array;
  /** Once YIELD_EVERY_MS has passed, let timers run and reject if the signal was aborted. */
  pace: () => Promise<void>;
};

async function fillShape(
  canvas: Canvas,
  state: GraphicsState,
  subpaths: Subpath[],
  rule: "nonzero" | "evenodd",
): Promise<void> {
  if (state.fill === null || state.fillAlpha === 0) return;
  if (state.fill === "unknown") throw new Unrenderable("pattern fill");
  await fillPolygons(
    canvas,
    subpaths.map((subpath) => subpath.points),
    rule,
    state.fill,
    state.fillAlpha,
    state.clip,
  );
}

/**
 * The device-space stretch of the current transform, as the square root of its area scale: exact
 * for the uniform scales and rotations pages use.
 */
function stretch(matrix: Matrix): number {
  return Math.sqrt(Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]));
}

async function strokeShape(
  canvas: Canvas,
  state: GraphicsState,
  subpaths: Subpath[],
): Promise<void> {
  if (state.stroke === null || state.strokeAlpha === 0) return;
  if (state.stroke === "unknown") throw new Unrenderable("pattern stroke");
  const scale = stretch(state.matrix);
  const half = Math.max(1, Math.abs(state.lineWidth) * scale) / 2;
  const dash = state.dash.map((length) => length * scale);
  const budget = { dashes: MAX_DASHES_PER_STROKE };
  const polygons: number[][] = [];
  for (const subpath of subpaths) {
    const points = [...subpath.points];
    if (subpath.closed) points.push(points[0]!, points[1]!);
    const pieces = dash.length
      ? dashed(points, dash, state.dashPhase * scale, budget)
      : [points];
    for (const piece of pieces) {
      strokeOutline(
        piece,
        half,
        state.lineCap,
        subpath.closed && !dash.length,
        polygons,
      );
    }
  }
  await fillPolygons(
    canvas,
    polygons,
    "nonzero",
    state.stroke,
    state.strokeAlpha,
    state.clip,
  );
}

/**
 * Split a polyline into the pieces a dash pattern draws, starting `phase` pixels into it. Each dash
 * or gap ended spends one of `budget.dashes`; a pattern too fine to draw within it (or too fine for
 * floating point to step along the line) makes the page unrenderable rather than looping on.
 */
function dashed(
  points: number[],
  dash: number[],
  phase: number,
  budget: { dashes: number },
): number[][] {
  const cycle = dash.reduce((total, length) => total + length, 0);
  if (!(cycle > 0) || !Number.isFinite(cycle)) throw new Unrenderable("dash");
  let lineLength = 0;
  for (let index = 2; index < points.length; index += 2) {
    lineLength += Math.hypot(
      points[index]! - points[index - 2]!,
      points[index + 1]! - points[index - 1]!,
    );
  }
  // Fail early, before any work, when the line holds more dashes than the budget.
  if ((lineLength / cycle) * dash.length > budget.dashes) {
    throw new Unrenderable("dash pattern too fine");
  }
  const spend = () => {
    if (--budget.dashes < 0) throw new Unrenderable("dash pattern too fine");
  };
  let dashIndex = 0;
  let remaining = dash[0]!;
  // Skip `phase` into the pattern.
  let skip = ((phase % cycle) + cycle) % cycle;
  while (skip > 0) {
    spend();
    if (skip >= remaining) {
      skip -= remaining;
      dashIndex = (dashIndex + 1) % dash.length;
      remaining = dash[dashIndex]!;
    } else {
      remaining -= skip;
      skip = 0;
    }
  }
  const pieces: number[][] = [];
  let piece: number[] | null =
    dashIndex % 2 === 0 ? [points[0]!, points[1]!] : null;
  for (let index = 2; index < points.length; index += 2) {
    let x0 = points[index - 2]!;
    let y0 = points[index - 1]!;
    const x1 = points[index]!;
    const y1 = points[index + 1]!;
    let length = Math.hypot(x1 - x0, y1 - y0);
    while (length > remaining) {
      spend();
      // The dash or gap ends inside this segment.
      const t = remaining / length;
      x0 += (x1 - x0) * t;
      y0 += (y1 - y0) * t;
      length -= remaining;
      if (piece) {
        piece.push(x0, y0);
        pieces.push(piece);
        piece = null;
      } else {
        piece = [x0, y0];
      }
      dashIndex = (dashIndex + 1) % dash.length;
      remaining = dash[dashIndex]!;
    }
    remaining -= length;
    piece?.push(x1, y1);
  }
  if (piece && piece.length >= 4) pieces.push(piece);
  return pieces;
}

/** A regular polygon around (x, y): a round join or cap. */
function disc(x: number, y: number, radius: number): number[] {
  const points: number[] = [];
  for (let corner = 0; corner < ROUND_CORNERS; corner++) {
    const angle = (corner / ROUND_CORNERS) * 2 * Math.PI;
    points.push(x + radius * Math.cos(angle), y + radius * Math.sin(angle));
  }
  return points;
}

/**
 * The polygons that make up a stroke of a polyline `half` pixels each side of it: a quadrilateral
 * per segment and a disc at each joint, filled together with the nonzero rule so overlaps count
 * once. Every polygon is given the same orientation so the windings add up instead of cancelling.
 */
function strokeOutline(
  points: number[],
  half: number,
  cap: number,
  closed: boolean,
  polygons: number[][],
): void {
  const add = (polygon: number[]) => polygons.push(oriented(polygon));
  const count = points.length / 2;
  const segments: [number, number, number, number][] = [];
  for (let index = 1; index < count; index++) {
    const x0 = points[2 * index - 2]!;
    const y0 = points[2 * index - 1]!;
    const x1 = points[2 * index]!;
    const y1 = points[2 * index + 1]!;
    if (x0 !== x1 || y0 !== y1) segments.push([x0, y0, x1, y1]);
  }
  if (segments.length === 0) {
    // A zero-length subpath shows only as a round or square cap.
    if (cap === LINE_CAP_ROUND) add(disc(points[0]!, points[1]!, half));
    if (cap === LINE_CAP_SQUARE) {
      const [x, y] = [points[0]!, points[1]!];
      add([
        x - half,
        y - half,
        x + half,
        y - half,
        x + half,
        y + half,
        x - half,
        y + half,
      ]);
    }
    return;
  }
  segments.forEach(([x0, y0, x1, y1], index) => {
    const length = Math.hypot(x1 - x0, y1 - y0);
    const ux = (x1 - x0) / length;
    const uy = (y1 - y0) / length;
    if (cap === LINE_CAP_SQUARE && !closed) {
      // Square caps extend the first and last segments by half the width.
      if (index === 0) [x0, y0] = [x0 - ux * half, y0 - uy * half];
      if (index === segments.length - 1) {
        [x1, y1] = [x1 + ux * half, y1 + uy * half];
      }
    }
    const nx = -uy * half;
    const ny = ux * half;
    add([
      x0 + nx,
      y0 + ny,
      x1 + nx,
      y1 + ny,
      x1 - nx,
      y1 - ny,
      x0 - nx,
      y0 - ny,
    ]);
    // Round joins between segments (and where a closed path meets its start).
    if (index > 0 || closed) add(disc(x0, y0, half));
  });
  if (cap === LINE_CAP_ROUND && !closed) {
    const [first] = segments;
    const last = segments.at(-1)!;
    add(disc(first![0], first![1], half));
    add(disc(last[2], last[3], half));
  }
}

/** The polygon, reversed when needed so its signed area is positive. */
function oriented(polygon: number[]): number[] {
  let area = 0;
  for (let index = 0; index < polygon.length; index += 2) {
    const next = (index + 2) % polygon.length;
    area +=
      polygon[index]! * polygon[next + 1]! -
      polygon[next]! * polygon[index + 1]!;
  }
  if (area >= 0) return polygon;
  const reversed: number[] = [];
  for (let index = polygon.length - 2; index >= 0; index -= 2) {
    reversed.push(polygon[index]!, polygon[index + 1]!);
  }
  return reversed;
}

/**
 * Scanline-fill closed polygons (device-space point runs, each closed implicitly) with `gray` at
 * `alpha` inside `clip`. Each pixel row is sampled at SUBSAMPLES heights; at each, the spans
 * inside the shape by `rule` add their exact horizontal coverage, so edges come out anti-aliased.
 */
async function fillPolygons(
  canvas: Canvas,
  polygons: readonly number[][],
  rule: "nonzero" | "evenodd",
  gray: number,
  alpha: number,
  clip: Box,
): Promise<void> {
  const { width, height, coverage, data } = canvas;
  const clipX0 = Math.max(0, clip[0]);
  const clipY0 = Math.max(0, clip[1]);
  const clipX1 = Math.min(width, clip[2]);
  const clipY1 = Math.min(height, clip[3]);
  if (!(clipX1 > clipX0 && clipY1 > clipY0)) return;

  // Edges, top end first: x at the top, top y, bottom y, x step per unit of y, winding direction.
  const edgeX: number[] = [];
  const edgeTop: number[] = [];
  const edgeBottom: number[] = [];
  const edgeSlope: number[] = [];
  const edgeWinding: number[] = [];
  let minY = Infinity;
  let maxY = -Infinity;
  for (const points of polygons) {
    const count = points.length / 2;
    if (count < 2) continue;
    for (let index = 0; index < count; index++) {
      const next = (index + 1) % count;
      const x0 = points[2 * index]!;
      const y0 = points[2 * index + 1]!;
      const x1 = points[2 * next]!;
      const y1 = points[2 * next + 1]!;
      if (y0 === y1 || !Number.isFinite(x0 + y0 + x1 + y1)) continue;
      const down = y1 > y0;
      const top = down ? y0 : y1;
      const bottom = down ? y1 : y0;
      edgeX.push(down ? x0 : x1);
      edgeTop.push(top);
      edgeBottom.push(bottom);
      edgeSlope.push((x1 - x0) / (y1 - y0));
      edgeWinding.push(down ? 1 : -1);
      minY = Math.min(minY, top);
      maxY = Math.max(maxY, bottom);
    }
  }
  if (edgeX.length === 0) return;
  const order = edgeX
    .map((_, index) => index)
    .sort((p, q) => edgeTop[p]! - edgeTop[q]!);

  const firstRow = Math.max(Math.floor(Math.max(minY, clipY0)), 0);
  const lastRow = Math.min(Math.ceil(Math.min(maxY, clipY1)), height) - 1;
  const weight = 1 / SUBSAMPLES;
  let next = 0;
  let active: number[] = [];
  const crossings: { x: number; winding: number }[] = [];
  for (let row = firstRow; row <= lastRow; row++) {
    // A path with many tall edges can take long within one operator: let an abort through.
    await canvas.pace();
    let spanMin = Infinity;
    let spanMax = -Infinity;
    for (let sample = 0; sample < SUBSAMPLES; sample++) {
      const y = row + (sample + 0.5) / SUBSAMPLES;
      if (y < clipY0 || y >= clipY1) continue;
      while (next < order.length && edgeTop[order[next]!]! <= y) {
        active.push(order[next]!);
        next++;
      }
      active = active.filter((edge) => edgeBottom[edge]! > y);
      crossings.length = 0;
      for (const edge of active) {
        if (edgeTop[edge]! > y) continue;
        crossings.push({
          x: edgeX[edge]! + (y - edgeTop[edge]!) * edgeSlope[edge]!,
          winding: edgeWinding[edge]!,
        });
      }
      if (crossings.length < 2) continue;
      crossings.sort((p, q) => p.x - q.x);
      let winding = 0;
      for (let index = 0; index < crossings.length - 1; index++) {
        winding =
          rule === "nonzero"
            ? winding + crossings[index]!.winding
            : winding ^ 1;
        if (winding === 0) continue;
        const from = Math.max(crossings[index]!.x, clipX0);
        const to = Math.min(crossings[index + 1]!.x, clipX1);
        if (to <= from) continue;
        addSpan(coverage, from, to, weight);
        spanMin = Math.min(spanMin, from);
        spanMax = Math.max(spanMax, to);
      }
    }
    if (spanMin > spanMax) continue;
    // Blend the row's coverage into its pixels and clear it for the next row.
    const offset = row * width;
    const end = Math.min(width - 1, Math.floor(spanMax));
    for (let column = Math.floor(spanMin); column <= end; column++) {
      const share = Math.min(1, coverage[column]!) * alpha;
      coverage[column] = 0;
      if (share <= 0) continue;
      const pixel = offset + column;
      data[pixel] = Math.round(data[pixel]! * (1 - share) + gray * share);
    }
    coverage[width] = 0;
  }
}

/** Add `weight` × the share of each pixel that [from, to) covers to a row's coverage. */
function addSpan(
  coverage: Float32Array,
  from: number,
  to: number,
  weight: number,
): void {
  const first = Math.floor(from);
  const last = Math.floor(to);
  if (first === last) {
    coverage[first] = coverage[first]! + (to - from) * weight;
    return;
  }
  coverage[first] = coverage[first]! + (first + 1 - from) * weight;
  for (let column = first + 1; column < last; column++) {
    coverage[column] = coverage[column]! + weight;
  }
  coverage[last] = coverage[last]! + (to - last) * weight;
}
