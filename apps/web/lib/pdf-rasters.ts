import { withAbort } from "@repo/chat-engine/bounded-response";
import type { RawRaster } from "@/lib/png-encode";

export type PdfDocumentProxy = Awaited<
  ReturnType<(typeof import("unpdf"))["getDocumentProxy"]>
>;

/**
 * A raster at least this many pixels on either side can hold page content (a page, or a strip of
 * one); smaller ones are stamps, logos or placeholders.
 */
export const MIN_CONTENT_RASTER_SIDE = 300;

// PDF.js's decoded image kinds (ImageKind in pdf.js's shared util).
const GRAYSCALE_1BPP = 1;
const RGB_24BPP = 2;
const RGBA_32BPP = 3;

type DecodedImage = {
  width?: number;
  height?: number;
  kind?: number;
  data?: Uint8Array | Uint8ClampedArray;
};

/** Unpack PDF.js's 1-bit rows (padded to whole bytes, a set bit is white) to 8-bit gray. */
function unpackBlackAndWhite(
  data: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array | null {
  const rowBytes = Math.ceil(width / 8);
  if (data.length < rowBytes * height) return null;
  const gray = new Uint8Array(width * height);
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const byte = data[row * rowBytes + (column >> 3)]!;
      gray[row * width + column] = byte & (0x80 >> (column & 7)) ? 255 : 0;
    }
  }
  return gray;
}

type ImageSize = { width?: unknown; height?: unknown };

/**
 * Whether an image-painting operator paints a raster that can hold page content: one whose width
 * or height reaches MIN_CONTENT_RASTER_SIDE, or whose size PDF.js does not report. Sizes come from
 * the operator's arguments, so nothing is decoded. Solid-color masks and non-image operators never
 * count.
 */
function paintsContentRaster(
  ops: Record<string, number>,
  operator: number,
  args: unknown[] | null | undefined,
): boolean {
  const contentSized = (size: ImageSize | undefined) =>
    typeof size?.width !== "number" ||
    typeof size.height !== "number" ||
    size.width >= MIN_CONTENT_RASTER_SIDE ||
    size.height >= MIN_CONTENT_RASTER_SIDE;
  switch (operator) {
    case ops.paintImageXObject:
      // [objectId, width, height]
      return contentSized({ width: args?.[1], height: args?.[2] });
    case ops.paintImageXObjectRepeat:
      // [objectId, scaleX, scaleY, positions]: the image's own size is not in the arguments.
      return true;
    case ops.paintImageMaskXObject:
    case ops.paintImageMaskXObjectRepeat:
    case ops.paintInlineImageXObject:
    case ops.paintInlineImageXObjectGroup:
      return contentSized(args?.[0] as ImageSize | undefined);
    case ops.paintImageMaskXObjectGroup: {
      const images = args?.[0];
      return (
        !Array.isArray(images) ||
        images.some((image) => contentSized(image as ImageSize))
      );
    }
    default:
      return false;
  }
}

export type Matrix = [number, number, number, number, number, number];
/** [minX, minY, maxX, maxY] in the page's coordinates. */
type Box = [number, number, number, number];
/**
 * What a painting operator draws under: the transform in effect, the clip (a box, "unknown" for a
 * clip that is not a plain upright rectangle, or null for none), the stroke width in the
 * transform's units, and the names of the settings that change how an image shows (see
 * IMAGE_SETTINGS) and are not at their plain value.
 */
type PaintState = {
  matrix: Matrix;
  clip: Box | "unknown" | null;
  lineWidth: number;
  altered: Set<string>;
};

/**
 * The ExtGState entries, as PDF.js's setGState passes them, that change how an image shows, each
 * with the value that leaves it as painted: fill opacity, blend mode, soft mask and transfer
 * function.
 */
const IMAGE_SETTINGS: Record<string, unknown> = {
  ca: 1,
  BM: "source-over",
  SMask: false,
  TR: null,
};
/** The entries that do not affect an image: stroke and text settings. */
const OTHER_SETTINGS = new Set([
  "LW",
  "LC",
  "LJ",
  "ML",
  "D",
  "RI",
  "FL",
  "Font",
  "CA",
]);

/**
 * A stroke wider than this many points can black out a line of text, as a marker or a thick line
 * drawn over it does; rules, underlines and pen strokes are thinner.
 */
const MAX_THIN_STROKE_WIDTH = 2;

/** How far past the visible area a raster may reach, as a share of its own width and height. */
const VISIBLE_AREA_SLACK = 0.005;

export function concatenate(matrix: Matrix, next: ArrayLike<number>): Matrix {
  const [a, b, c, d, e, f] = matrix;
  return [
    a * next[0]! + c * next[1]!,
    b * next[0]! + d * next[1]!,
    a * next[2]! + c * next[3]!,
    b * next[2]! + d * next[3]!,
    a * next[4]! + c * next[5]! + e,
    b * next[4]! + d * next[5]! + f,
  ];
}

function toPage(matrix: Matrix, x: number, y: number): [number, number] {
  return [
    matrix[0] * x + matrix[2] * y + matrix[4],
    matrix[1] * x + matrix[3] * y + matrix[5],
  ];
}

/**
 * The width, in points, of a stroke painted in `state`: its line width under the transform's
 * largest stretch. NaN when either is unknown.
 */
function strokeWidth(state: PaintState): number {
  const [a, b, c, d] = state.matrix;
  const squares = a * a + b * b + c * c + d * d;
  const determinant = a * d - b * c;
  const stretch = Math.sqrt(
    (squares +
      Math.sqrt(Math.max(0, squares * squares - 4 * determinant ** 2))) /
      2,
  );
  return Math.abs(state.lineWidth) * stretch;
}

export function isNumberList(
  value: unknown,
  length: number,
): value is ArrayLike<number> {
  return (
    (Array.isArray(value) || ArrayBuffer.isView(value)) &&
    (value as unknown as ArrayLike<unknown>).length === length &&
    Array.from(value as unknown as ArrayLike<unknown>).every(
      (item) => typeof item === "number",
    )
  );
}

/**
 * Narrow the clip to `box`, a rectangle in the current coordinates, or to an unknown shape when
 * `box` is null. Under a rotated or skewed transform the rectangle is no longer upright, so the
 * clip becomes unknown as well.
 */
function narrowClip(state: PaintState, box: ArrayLike<number> | null): void {
  if (state.clip === "unknown") return;
  const [a, b, c, d] = state.matrix;
  const upright = (b === 0 && c === 0) || (a === 0 && d === 0);
  if (!box || !upright) {
    state.clip = "unknown";
    return;
  }
  const [x1, y1] = toPage(state.matrix, box[0]!, box[1]!);
  const [x2, y2] = toPage(state.matrix, box[2]!, box[3]!);
  const previous = state.clip;
  state.clip = [
    Math.max(Math.min(x1, x2), previous?.[0] ?? -Infinity),
    Math.max(Math.min(y1, y2), previous?.[1] ?? -Infinity),
    Math.min(Math.max(x1, x2), previous?.[2] ?? Infinity),
    Math.min(Math.max(y1, y2), previous?.[3] ?? Infinity),
  ];
}

/**
 * The rectangle a constructPath operator draws, as [minX, minY, maxX, maxY], or null when its path
 * is anything else. PDF.js 5 passes [paint operator, [path], bounds]; the path of a PDF `re`
 * rectangle is moveTo (0), three lineTo (1) and closePath (4), each followed by its coordinates.
 */
export function pathRectangle(
  args: unknown[] | null | undefined,
): ArrayLike<number> | null {
  const paths: unknown = args?.[1];
  const path: unknown = Array.isArray(paths) ? paths[0] : null;
  const bounds: unknown = args?.[2];
  if (!isNumberList(path, 13) || !isNumberList(bounds, 4)) return null;
  const [move, x0, y0, line1, x1, y1, line2, x2, y2, line3, x3, y3, close] =
    Array.from(path);
  const isRectangle =
    move === 0 &&
    line1 === 1 &&
    line2 === 1 &&
    line3 === 1 &&
    close === 4 &&
    y0 === y1 &&
    x1 === x2 &&
    y2 === y3 &&
    x3 === x0;
  return isRectangle ? bounds : null;
}

/**
 * Whether a raster painted in `state` shows in full: every corner of it lies inside the page's
 * visible box and inside the clip, give or take VISIBLE_AREA_SLACK (placement is often a fraction
 * of a point off; a strip that thin holds no text).
 */
function showsInFull(state: PaintState, view: Box): boolean {
  if (state.clip === "unknown") return false;
  const corners = [
    toPage(state.matrix, 0, 0),
    toPage(state.matrix, 1, 0),
    toPage(state.matrix, 1, 1),
    toPage(state.matrix, 0, 1),
  ];
  const xs = corners.map(([x]) => x);
  const ys = corners.map(([, y]) => y);
  const slackX = (Math.max(...xs) - Math.min(...xs)) * VISIBLE_AREA_SLACK;
  const slackY = (Math.max(...ys) - Math.min(...ys)) * VISIBLE_AREA_SLACK;
  return [view, state.clip].every(
    (box) =>
      !box ||
      corners.every(
        ([x, y]) =>
          x >= box[0] - slackX &&
          x <= box[2] + slackX &&
          y >= box[1] - slackY &&
          y <= box[3] + slackY,
      ),
  );
}

function toRaster(image: DecodedImage): RawRaster | null {
  const { width, height, kind, data } = image;
  if (!data || !width || !height) return null;
  if (kind === GRAYSCALE_1BPP) {
    const gray = unpackBlackAndWhite(data, width, height);
    return gray ? { data: gray, width, height, channels: 1 } : null;
  }
  const channels = kind === RGB_24BPP ? 3 : kind === RGBA_32BPP ? 4 : null;
  if (!channels || data.length !== width * height * channels) return null;
  return { data, width, height, channels };
}

/**
 * Whether PDF.js left something out of a page's operator list, which is `length` long: the page's
 * list read from `strict`, the same document opened with stopAtErrors, differs in length (see
 * largestPageRaster).
 */
async function leftOut(
  strict: PdfDocumentProxy,
  pageNumber: number,
  length: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const strictPage = await strict.getPage(pageNumber);
  try {
    const complete = await withAbort(strictPage.getOperatorList(), signal);
    return complete.fnArray.length !== length;
  } finally {
    strictPage.cleanup();
  }
}

/**
 * The largest raster painted on a PDF page, decoded to raw pixels, or null when the page paints
 * none that PDF.js can decode here (vector-only pages, stencil masks, or encodings such as JBIG2
 * or JPX that fail to decode in Node). Like unpdf's extractImages, it reads image XObjects from
 * the page's operator list; unlike it, it also accepts PDF.js's packed 1-bit images, the usual
 * form of black-and-white scans. `accept` sees each candidate's size before its pixels are
 * converted, so a raster too small or too large for OCR is never copied. The page's decoded
 * objects are released before this returns.
 *
 * It also returns null when anything that can cover the raster is painted after it: a filled
 * path (a whiteout or redaction box), a shading, another image, or a stroke wider than
 * MAX_THIN_STROKE_WIDTH (a marker or thick line drawn over text). OCR reads the raster alone,
 * so it would otherwise read text that the page does not show. Thin strokes and text on top are
 * allowed; they cannot hide a page of text.
 *
 * And it returns null when the page paints another content-sized raster (see
 * MIN_CONTENT_RASTER_SIDE), before or after the largest: a page scanned as several tiles or
 * strips would otherwise lose the text in all but one of them while counting as read. Small
 * stamps and logos beside the raster are allowed.
 *
 * And it returns null when the raster does not show in full: part of it lies outside the page's
 * visible box (the crop box) or the clip it is painted under, or that clip is not a plain
 * rectangle. OCR would otherwise read text that the page cuts off.
 *
 * Likewise when the raster may not show as its own pixels: it is painted with an opacity below
 * 1, a blend mode, a soft mask or a transfer function, inside a soft mask's own drawing, or in
 * optional content (a layer, which can be switched off).
 *
 * `strict` is the same document opened with PDF.js's stopAtErrors. PDF.js leaves out what it
 * cannot use, such as an image over the document's maxImageSize, without a trace in the operator
 * list, so a page could count as read from a stamp while its real scan was dropped. With
 * stopAtErrors the page's list ends at the first such error instead, so when the two lists differ
 * in length something was left out and this returns null.
 */
export async function largestPageRaster(
  pdf: PdfDocumentProxy,
  pageNumber: number,
  accept: (size: { width: number; height: number }) => boolean,
  signal?: AbortSignal,
  strict?: PdfDocumentProxy,
): Promise<RawRaster | null> {
  const { getResolvedPDFJS } = await import("unpdf");
  const { OPS } = await getResolvedPDFJS();
  const ops = OPS as Record<string, number>;
  // Painting operators that can cover what was painted before them: fills, shadings and images
  // always, strokes when they are wide. Older pdf.js versions emit a path's painting operator on
  // its own.
  const fills = new Set(
    [
      "fill",
      "eoFill",
      "fillStroke",
      "eoFillStroke",
      "closeFillStroke",
      "closeEOFillStroke",
    ].map((name) => ops[name]),
  );
  const strokes = new Set(["stroke", "closeStroke"].map((name) => ops[name]));
  const coverings = new Set([
    ...fills,
    ops.shadingFill,
    ...Object.entries(ops)
      .filter(
        ([name]) =>
          name.startsWith("paint") && !name.startsWith("paintFormXObject"),
      )
      .map(([, value]) => value),
  ]);
  const page = await pdf.getPage(pageNumber);
  try {
    const operators = await withAbort(page.getOperatorList(), signal);
    let largest: DecodedImage | null = null;
    let largestIndex = -1;
    let largestShows = false;
    let lastCoveringIndex = -1;
    const contentRasterIndexes: number[] = [];
    // The page's visible box: its crop box, within its media box.
    const [viewX1, viewY1, viewX2, viewY2] = page.view as Box;
    const view: Box = [
      Math.min(viewX1, viewX2),
      Math.min(viewY1, viewY2),
      Math.max(viewX1, viewX2),
      Math.max(viewY1, viewY2),
    ];
    // Follow the transform and clip each operator paints under, as PDF.js's canvas does.
    const initial = (): PaintState => ({
      matrix: [1, 0, 0, 1, 0, 0],
      clip: null,
      lineWidth: 1,
      altered: new Set(),
    });
    let state = initial();
    const saved: PaintState[] = [];
    const save = () =>
      saved.push({ ...state, altered: new Set(state.altered) });
    // For each open marked-content section, whether it is optional content.
    const optionalContent: boolean[] = [];
    const restore = () => {
      state = saved.pop() ?? state;
    };
    // A clip operator applies to the path that the next constructPath draws.
    let clipPending = false;
    for (let index = 0; index < operators.fnArray.length; index++) {
      const args: unknown[] | null | undefined = operators.argsArray[index];
      switch (operators.fnArray[index]) {
        case OPS.save:
          save();
          break;
        case OPS.beginGroup: {
          save();
          // A group with `smask` is the drawing of a soft mask, not something the page shows.
          const group = args?.[0] as { smask?: unknown } | null | undefined;
          if (group?.smask) state.altered.add("mask drawing");
          break;
        }
        case OPS.beginMarkedContent:
          optionalContent.push(false);
          break;
        case OPS.beginMarkedContentProps:
          optionalContent.push(args?.[0] === "OC");
          break;
        case OPS.endMarkedContent:
          optionalContent.pop();
          break;
        case OPS.setTextRenderingMode:
          // Modes 4 to 7 add the text drawn to the clip.
          if (!(typeof args?.[0] === "number" && args[0] < 4)) {
            state.clip = "unknown";
          }
          break;
        case OPS.restore:
        case OPS.endGroup:
        case OPS.paintFormXObjectEnd:
        case OPS.endAnnotation:
          restore();
          break;
        case OPS.transform:
          if (isNumberList(args, 6)) {
            state.matrix = concatenate(state.matrix, args);
          } else {
            state.clip = "unknown";
          }
          break;
        case OPS.paintFormXObjectBegin: {
          // [matrix, bounding box]: the form is drawn under its matrix, clipped to its box.
          save();
          const [matrix, box] = args ?? [];
          if (isNumberList(matrix, 6)) {
            state.matrix = concatenate(state.matrix, matrix);
          } else if (matrix) {
            state.clip = "unknown";
          }
          if (box) narrowClip(state, isNumberList(box, 4) ? box : null);
          break;
        }
        case OPS.beginAnnotation: {
          // [id, rectangle, transform, matrix]: an annotation's appearance starts from the
          // page's own coordinates and a fresh graphics state, is clipped to its rectangle and
          // drawn under both matrices.
          save();
          state = initial();
          const [, rectangle, transform, matrix] = args ?? [];
          if (rectangle) {
            narrowClip(state, isNumberList(rectangle, 4) ? rectangle : null);
          }
          for (const next of [transform, matrix]) {
            state.matrix = isNumberList(next, 6)
              ? concatenate(state.matrix, next)
              : [NaN, NaN, NaN, NaN, NaN, NaN];
          }
          break;
        }
        case OPS.setLineWidth:
          state.lineWidth = typeof args?.[0] === "number" ? args[0] : NaN;
          break;
        case OPS.setGState: {
          // [[key, value], ...] from an ExtGState dictionary.
          const entries: unknown = args?.[0];
          for (const entry of Array.isArray(entries) ? entries : [null]) {
            const [key, value]: unknown[] = Array.isArray(entry) ? entry : [];
            if (key === "LW") {
              state.lineWidth = typeof value === "number" ? value : NaN;
            } else if (
              typeof key === "string" &&
              Object.hasOwn(IMAGE_SETTINGS, key)
            ) {
              if (value === IMAGE_SETTINGS[key]) state.altered.delete(key);
              else state.altered.add(key);
            } else if (typeof key !== "string" || !OTHER_SETTINGS.has(key)) {
              // An entry this does not know may change how an image shows.
              state.altered.add("unknown setting");
            }
          }
          break;
        }
        case OPS.clip:
        case OPS.eoClip:
          clipPending = true;
          break;
        case OPS.constructPath:
          if (clipPending) narrowClip(state, pathRectangle(args));
          clipPending = false;
          break;
      }
      // pdf.js 5 folds a path's painting operator into constructPath's first argument.
      const operator = operators.fnArray[index]!;
      const paint: unknown =
        operator === OPS.constructPath ? args?.[0] : operator;
      if (
        operator === OPS.constructPath
          ? fills.has(paint as number)
          : coverings.has(operator)
      ) {
        lastCoveringIndex = index;
      } else if (
        strokes.has(paint as number) &&
        // Also when the width is unknown (NaN).
        !(strokeWidth(state) <= MAX_THIN_STROKE_WIDTH)
      ) {
        lastCoveringIndex = index;
      }
      if (
        paintsContentRaster(
          ops,
          operators.fnArray[index]!,
          operators.argsArray[index],
        )
      ) {
        contentRasterIndexes.push(index);
      }
      if (operators.fnArray[index] !== OPS.paintImageXObject) continue;
      const key: unknown = operators.argsArray[index]?.[0];
      if (typeof key !== "string") continue;
      const objects = key.startsWith("g_") ? page.commonObjs : page.objs;
      const image = await withAbort(
        new Promise<DecodedImage | null>((resolve) =>
          objects.get(key, (decoded: unknown) =>
            resolve(decoded as DecodedImage | null),
          ),
        ),
        signal,
      );
      if (!image?.data || !image.width || !image.height) continue;
      if (
        !largest ||
        image.width * image.height > largest.width! * largest.height!
      ) {
        largest = image;
        largestIndex = index;
        largestShows =
          showsInFull(state, view) &&
          state.altered.size === 0 &&
          !optionalContent.includes(true);
      }
    }
    if (largest && lastCoveringIndex > largestIndex) return null;
    if (contentRasterIndexes.some((index) => index !== largestIndex)) {
      return null;
    }
    if (largest && !largestShows) return null;
    if (
      !largest ||
      !accept({ width: largest.width!, height: largest.height! })
    ) {
      return null;
    }
    if (
      strict &&
      (await leftOut(strict, pageNumber, operators.fnArray.length, signal))
    ) {
      return null;
    }
    return toRaster(largest);
  } finally {
    page.cleanup();
  }
}

/** What a page with little or no selectable text shows instead; see classifyUnreadPage. */
export type UnreadPageContent = "scanned" | "drawn" | "blank" | "unknown";

/**
 * A page whose paths have more straight segments than this, in all, can hold content drawn as
 * outlines. A page-sized background, a border and a rule or two stay within it (a rectangle is 4
 * segments, a rule 1). A short word of straight-edged letters drawn as outlines does not: "TILE"
 * in DejaVu Sans has about 30.
 */
export const MAX_BLANK_STRAIGHT_SEGMENTS = 10;

/**
 * PDF.js 5's path codes (DrawOPS in pdf.js's shared util) as constructPath packs them, each followed
 * by its coordinates.
 */
export const PathCode = Object.freeze({
  moveTo: 0,
  lineTo: 1,
  curveTo: 2,
  quadraticCurveTo: 3,
  closePath: 4,
});
/** How many coordinates follow each path code: moveTo and lineTo 2, curveTo 6, quadraticCurveTo 4, closePath 0. */
export const PATH_COORDINATES: readonly number[] = [2, 2, 6, 4, 0];
const STRAIGHT_CODES = new Set<number>([PathCode.lineTo, PathCode.closePath]);
const CURVED_CODES = new Set<number>([
  PathCode.curveTo,
  PathCode.quadraticCurveTo,
]);

/**
 * The packed paths of a constructPath operator, each a run of path codes followed by their
 * coordinates (see PathCode), or null when its arguments are not in the form the installed PDF.js 5
 * emits: [paint operator, [packed path or null, ...], bounds], with every code known and its
 * coordinates complete. Older pdf.js versions sent separate operator and coordinate arrays; reading
 * those as packed paths would find nothing. Null entries (empty paths) are left out.
 */
export function packedPaths(
  args: unknown[] | null | undefined,
): ArrayLike<number>[] | null {
  const paths: unknown = args?.[1];
  if (typeof args?.[0] !== "number" || !Array.isArray(paths)) return null;
  const packed: ArrayLike<number>[] = [];
  for (const path of paths) {
    if (path === null) continue;
    if (!ArrayBuffer.isView(path) || path instanceof DataView) return null;
    const codes = path as unknown as ArrayLike<number>;
    for (let index = 0; index < codes.length;) {
      const coordinates = PATH_COORDINATES[codes[index]!];
      // A code PDF.js 5 does not emit, or coordinates cut short.
      if (coordinates === undefined || index + coordinates >= codes.length) {
        return null;
      }
      index += 1 + coordinates;
    }
    packed.push(codes);
  }
  return packed;
}

type PathSegments = { straight: number; curved: number };

/**
 * The straight segments (lines, and the line a closePath draws) and curved segments in a
 * constructPath operator's path, or null when its arguments are not in PDF.js 5's packed form (see
 * packedPaths).
 */
function pathSegments(args: unknown[] | null | undefined): PathSegments | null {
  const paths = packedPaths(args);
  if (!paths) return null;
  const segments = { straight: 0, curved: 0 };
  for (const codes of paths) {
    for (let index = 0; index < codes.length;) {
      const code = codes[index]!;
      if (STRAIGHT_CODES.has(code)) segments.straight++;
      else if (CURVED_CODES.has(code)) segments.curved++;
      index += 1 + PATH_COORDINATES[code]!;
    }
  }
  return segments;
}

/**
 * Whether an item of a text-showing operator's glyph list is a visible character of a Type3 font.
 * PDF.js gives those glyphs the id of the content stream that draws their shapes.
 */
function isType3Glyph(glyph: unknown): boolean {
  if (typeof glyph !== "object" || glyph === null) return false;
  const { operatorListId, isSpace } = glyph as {
    operatorListId?: unknown;
    isSpace?: unknown;
  };
  return operatorListId !== undefined && operatorListId !== null && !isSpace;
}

/**
 * What a PDF page with little or no selectable text shows, read from its operator list once:
 * nothing is decoded or rendered. Use it only for such pages; on a page of ordinary text it says
 * nothing useful, since selectable text in a font PDF.js maps to characters is not counted (it is
 * already read, like a page number on an otherwise empty page).
 *
 * - `scanned`: the page paints at least one raster that can hold page content (see
 *   MIN_CONTENT_RASTER_SIDE), as a scan does.
 * - `drawn`: no such raster, but the page draws something that can be text: a path with any
 *   curved segment (letter outlines are curves), filled, stroked or used as a clip; paths with more
 *   than MAX_BLANK_STRAIGHT_SEGMENTS straight segments in all; or text in a Type3 font, whose
 *   letters are drawn by the font's own content streams.
 * - `blank`: none of those. At most a few straight lines and boxes (rules, borders), small
 *   stamps or logos, and shadings. Paths that paint nothing do not count, and neither do plain
 *   rectangle clips, which many PDF writers emit on every page.
 * - `unknown`: PDF.js could not read the page's operator list, its paths are not in the form
 *   this reads, or `strict` (the same document opened with stopAtErrors, as for
 *   largestPageRaster) shows that PDF.js left something out, such as an image over maxImageSize.
 *
 * It errs toward `drawn`: a page is `blank` only when nothing on it could be text, so a page
 * whose content SignLoop cannot read is not reported as empty. An aborted `signal` rejects.
 */
export async function classifyUnreadPage(
  pdf: PdfDocumentProxy,
  pageNumber: number,
  signal?: AbortSignal,
  strict?: PdfDocumentProxy,
): Promise<UnreadPageContent> {
  try {
    return await classifyPage(pdf, pageNumber, signal, strict);
  } catch (error) {
    if (signal?.aborted) throw error;
    return "unknown";
  }
}

async function classifyPage(
  pdf: PdfDocumentProxy,
  pageNumber: number,
  signal: AbortSignal | undefined,
  strict: PdfDocumentProxy | undefined,
): Promise<UnreadPageContent> {
  const { getResolvedPDFJS } = await import("unpdf");
  const { OPS } = await getResolvedPDFJS();
  const ops = OPS as Record<string, number>;
  const showsText = new Set([
    ops.showText,
    ops.showSpacedText,
    ops.nextLineShowText,
    ops.nextLineSetSpacingShowText,
  ]);
  const page = await pdf.getPage(pageNumber);
  let length: number;
  let scanned = false;
  let drawn = false;
  let straight = 0;
  try {
    const { fnArray, argsArray } = await withAbort(
      page.getOperatorList(),
      signal,
    );
    length = fnArray.length;
    // A clip operator applies to the path that the next constructPath draws.
    let clipPending = false;
    for (let index = 0; index < fnArray.length; index++) {
      const operator = fnArray[index]!;
      const args: unknown[] | null | undefined = argsArray[index];
      if (paintsContentRaster(ops, operator, args)) {
        scanned = true;
      } else if (operator === OPS.clip || operator === OPS.eoClip) {
        clipPending = true;
      } else if (operator === OPS.constructPath) {
        const segments = pathSegments(args);
        if (!segments) return "unknown";
        const clips = clipPending;
        clipPending = false;
        if (args?.[0] === OPS.endPath && (!clips || pathRectangle(args))) {
          continue;
        }
        straight += segments.straight;
        if (segments.curved > 0) drawn = true;
      } else if (
        showsText.has(operator) &&
        args?.some((arg) => Array.isArray(arg) && arg.some(isType3Glyph))
      ) {
        drawn = true;
      }
    }
  } finally {
    page.cleanup();
  }
  if (strict && (await leftOut(strict, pageNumber, length, signal))) {
    return "unknown";
  }
  if (scanned) return "scanned";
  if (drawn || straight > MAX_BLANK_STRAIGHT_SEGMENTS) return "drawn";
  return "blank";
}
