import { type ReportProgress } from "@/lib/operation-progress";
import { withAbort } from "@repo/chat-engine/bounded-response";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  createUploadCleanupIntent,
  findDirectUploadIntent,
  type DirectUploadTarget,
} from "@/lib/server-db";
import { validateFileSignature, validateMimeType } from "@/lib/file-types";
import { requestParse } from "@/lib/parse-client";
import { MAX_PARSE_BYTES, type ParseOutcome } from "@/lib/parse-protocol";
import type { ExtractionMethod } from "@/lib/text-extraction";
import { buildPageCoverage, type PageCoverage } from "@/lib/page-coverage";
import {
  MAX_PDF_OCR_PAGES,
  UNREAD_PAGE_REASONS,
  type UnreadPageReason,
  type UnreadPageReasonEntry,
} from "@/lib/unread-pages";
import {
  getStorageBucketName,
  getUploadCleanupKey,
  readUploadedBlob,
  uploadObject,
} from "@/lib/object-storage";
import { getErrorMessage } from "@/lib/utils";
import {
  DIRECT_UPLOAD_PATHNAME,
  MAX_EXTRACTED_TEXT_LENGTH,
  MAX_DIRECT_UPLOAD_FILE_SIZE,
  MAX_DIRECT_UPLOAD_FILE_SIZE_MB,
  MAX_MULTIPART_UPLOAD_FILE_SIZE,
  MAX_MULTIPART_UPLOAD_FILE_SIZE_MB,
  SCANNED_PDF_RECOVERY,
} from "@/lib/upload-constants";

const MAX_MULTIPART_OVERHEAD = 64 * 1024;
const LOW_OCR_CONFIDENCE = 60;
const MAX_LISTED_PAGE_RANGES = 6;

// Shared file-upload pipeline used by both the contract-upload and project-context routes, so
// size/MIME validation, the single buffer conversion, storage, and the call to the parse-only
// function live in one place. It imports no parser: parseUpload asks app/api/internal/parse to
// extract a validated file's text, sending the bytes it already holds when they fit the parse
// call's body limit and otherwise naming the stored object for the function to read back.
// storeAndParseUpload stores and parses a received file at once.

export type UploadValidationError = {
  ok: false;
  status: number;
  error: string;
};

export type StoredUpload = {
  storageKey: string;
  bucket: string;
  storageIntentId: string;
};

/** A received upload whose size, MIME type and signature passed validation. Not parsed yet. */
export type PreparedUpload = {
  signal: AbortSignal;
  ok: true;
  // The request's text fields: multipart string parts, or a finalize request's title/documentType.
  fields: Record<string, string>;
  fileName: string;
  buffer: Buffer;
  mimeType: string;
  // Set for a direct-to-Blob upload, whose bytes are already stored under the claimed intent.
  stored: StoredUpload | null;
};

export type ExtractedText = {
  ok: true;
  text: string;
  method: ExtractionMethod | null;
  confidence: number | null;
  // Non-null when the parser rejected the file; the text/method/confidence fields are then
  // empty/null.
  extractionError: string | null;
  extractionWarning: string | null;
  // How a PDF was read page by page (lib/page-coverage.ts); null for any other file, a failed
  // parse, or a parse answer without a consistent page count.
  pageCoverage: PageCoverage | null;
};

/** "7–9, 12" style page list for [7, 8, 9, 12]; a long list ends with a count of the other pages. */
function formatPageList(pages: readonly number[]): string {
  const ranges: Array<[number, number]> = [];
  for (const page of pages) {
    const previous = ranges.at(-1);
    if (previous && page === previous[1] + 1) previous[1] = page;
    else ranges.push([page, page]);
  }
  const listed = ranges
    .slice(0, MAX_LISTED_PAGE_RANGES)
    .map(([first, last]) => (first === last ? `${first}` : `${first}–${last}`));
  const otherPages = ranges
    .slice(MAX_LISTED_PAGE_RANGES)
    .reduce((count, [first, last]) => count + last - first + 1, 0);
  if (otherPages > 0) {
    listed.push(`${otherPages} more ${otherPages === 1 ? "page" : "pages"}`);
  }
  return new Intl.ListFormat("en-US").format(listed);
}

/**
 * "Pages 7–9 and 12 …" for [7, 8, 9, 12]. A sparse page's short text (a cover title, a stamp) is
 * kept, so this must not call it unread.
 */
function describeSparseTextPages(pages: readonly number[]): string {
  const list = formatPageList(pages);
  return pages.length === 1
    ? `Page ${list} has little or no selectable text. Any text on it is included, but if it is a scanned image, its content is missing from the analysis. Verify that page in the original before relying on the analysis.`
    : `Pages ${list} have little or no selectable text. Any text on them is included, but if they are scanned images, their content is missing from the analysis. Verify those pages in the original before relying on the analysis.`;
}

/** Pages whose text was read by OCR: included, but to be checked, more firmly at low confidence. */
function describeOcrPages(
  pages: readonly number[],
  confidence: number | null,
): string {
  const list = formatPageList(pages);
  const subject =
    pages.length === 1
      ? `Page ${list} was read by OCR`
      : `Pages ${list} were read by OCR`;
  const pronoun = pages.length === 1 ? "that page" : "those pages";
  if (confidence !== null && confidence < LOW_OCR_CONFIDENCE) {
    return `${subject} with low confidence (${Math.round(confidence)}%), so the analysis may contain misread text. Verify ${pronoun} in the original before relying on the analysis.`;
  }
  const measured =
    confidence === null ? "" : ` (confidence ${Math.round(confidence)}%)`;
  return `${subject}${measured} and ${pages.length === 1 ? "its" : "their"} text is included in the analysis. OCR can misread names, numbers and dates, so check ${pronoun} against the original.`;
}

/**
 * A scanned PDF that OCR could not read: name its unread pages when they are known, and say how
 * to recover. A stored or older result without pages keeps the whole-document wording.
 */
function describeScannedPdf(pages: readonly number[] | undefined): string {
  if (!pages?.length) {
    return `This PDF appears to be scanned and may have an incomplete text layer. Verify the extracted text before relying on the analysis, or ${SCANNED_PDF_RECOVERY}.`;
  }
  const list = formatPageList(pages);
  return pages.length === 1
    ? `This PDF appears to be scanned, and page ${list} could not be read, so its content may be missing from the analysis. Check that page against the original, or ${SCANNED_PDF_RECOVERY}.`
    : `This PDF appears to be scanned, and pages ${list} could not be read, so their content may be missing from the analysis. Check those pages against the original, or ${SCANNED_PDF_RECOVERY}.`;
}

/**
 * The unread pages grouped by why they were not read, in UNREAD_PAGE_REASONS order, each group in
 * page order. A page without a reason is `unknown`; a reason for a page that is not unread is
 * ignored. Null when no page has a known reason, so the caller keeps the generic wording.
 */
function groupUnreadPages(
  pages: readonly number[] | undefined,
  reasons: readonly UnreadPageReasonEntry[] | undefined,
): Array<[UnreadPageReason, number[]]> | null {
  if (!pages?.length || !reasons?.length) return null;
  const reasonByPage = new Map(
    reasons.map(({ page, reason }) => [page, reason]),
  );
  const groups = new Map<UnreadPageReason, number[]>();
  for (const page of pages) {
    const reason = reasonByPage.get(page) ?? "unknown";
    const group = groups.get(reason);
    if (group) group.push(page);
    else groups.set(reason, [page]);
  }
  if (groups.size === 1 && groups.has("unknown")) return null;
  return UNREAD_PAGE_REASONS.flatMap((reason) => {
    const group = groups.get(reason);
    return group ? [[reason, group] as [UnreadPageReason, number[]]] : [];
  });
}

/**
 * One sentence or two for unread pages that share a known reason. Every group but `blank` says
 * its content may be missing and asks for those pages to be verified; blank pages are still named.
 * A sparse page's short text (a cover title, a stamp) is kept, so a blank page is blank apart from
 * it. `unknown` keeps the generic wording for the document's kind.
 */
function describeUnreadGroup(
  reason: UnreadPageReason,
  pages: readonly number[],
  scanned: boolean,
): string {
  const list = formatPageList(pages);
  const one = pages.length === 1;
  const subject = one ? `Page ${list}` : `Pages ${list}`;
  const wasNotRead = one ? "was not read by OCR" : "were not read by OCR";
  const missing = one
    ? "Its content may be missing from the analysis, so verify that page in the original before relying on the analysis."
    : "Their content may be missing from the analysis, so verify those pages in the original before relying on the analysis.";
  switch (reason) {
    case "ocr_cap":
      return `${subject} ${wasNotRead}: SignLoop reads at most ${MAX_PDF_OCR_PAGES} pages per document by OCR. ${missing}`;
    case "ocr_budget":
      return `${subject} ${wasNotRead}: OCR ran out of time before reading ${one ? "it" : "them"}. ${missing}`;
    case "ocr_unavailable":
      return `${subject} ${wasNotRead}: OCR was unavailable. ${missing}`;
    case "image_unusable":
      // The raster is one largestPageRaster refuses: too small or too large, covered, cut off,
      // tiled, not shown as its own pixels, or in an encoding it cannot decode.
      return one
        ? `The image on page ${list} could not be read by OCR (for example, it is too small or too large, or partly covered or cut off). ${missing}`
        : `The images on pages ${list} could not be read by OCR (for example, they are too small or too large, or partly covered or cut off). ${missing}`;
    case "drawing_not_rendered":
      return `${subject} ${one ? "is" : "are"} drawn in a way SignLoop can't render for OCR. ${missing}`;
    case "ocr_no_text":
      return `OCR found no text on ${one ? "page" : "pages"} ${list}. ${missing}`;
    case "blank":
      return one
        ? `Page ${list} appears blank apart from any text on it, which is included. Check it in the original.`
        : `Pages ${list} appear blank apart from any text on them, which is included. Check them in the original.`;
    case "unknown":
      if (!scanned) return describeSparseTextPages(pages);
      return one
        ? `Page ${list} could not be read, so its content may be missing from the analysis. Check that page against the original.`
        : `Pages ${list} could not be read, so their content may be missing from the analysis. Check those pages against the original.`;
  }
}

/**
 * The extraction warning an upload stores. When the parse says why unread PDF pages were not read
 * (unreadPageReasons), they are described by reason; otherwise, as for an older parse answer,
 * with the generic wording. Each group's page list is capped by formatPageList and there is at
 * most one group per reason, so the warning stays bounded however many pages are unread.
 */
export function getExtractionWarning(input: {
  method: ExtractionMethod | null;
  confidence: number | null;
  sparseTextPages?: readonly number[];
  unreadPageReasons?: readonly UnreadPageReasonEntry[];
  ocrPages?: readonly number[];
  ocrConfidence?: number | null;
}): string | null {
  const unreadGroups = groupUnreadPages(
    input.sparseTextPages,
    input.unreadPageReasons,
  );
  if (input.method === "pdf_scanned") {
    if (!unreadGroups) return describeScannedPdf(input.sparseTextPages);
    const groups = unreadGroups.map(([reason, pages]) =>
      describeUnreadGroup(reason, pages, true),
    );
    return `This PDF appears to be scanned. ${groups.join(" ")} To have the unread pages read, ${SCANNED_PDF_RECOVERY}.`;
  }

  const warnings: string[] = [];
  if (input.ocrPages?.length) {
    warnings.push(
      describeOcrPages(input.ocrPages, input.ocrConfidence ?? null),
    );
  }
  if (unreadGroups) {
    for (const [reason, pages] of unreadGroups) {
      warnings.push(describeUnreadGroup(reason, pages, false));
    }
  } else if (input.sparseTextPages?.length) {
    warnings.push(describeSparseTextPages(input.sparseTextPages));
  }
  if (warnings.length) return warnings.join(" ");

  if (
    input.method === "tesseract_ocr" &&
    input.confidence !== null &&
    input.confidence < LOW_OCR_CONFIDENCE
  ) {
    return `OCR confidence is low (${Math.round(input.confidence)}%). Verify the extracted text before relying on the analysis.`;
  }

  return null;
}

type BoundedBody =
  | { ok: true; body: Blob }
  | (UploadValidationError & { ok: false });

/** Buffer a request body, refusing it as soon as it exceeds maxBytes. */
async function readBoundedBody(
  req: Request,
  maxBytes: number,
  signal: AbortSignal,
  invalidError: string,
): Promise<BoundedBody> {
  const reader = req.body?.getReader();
  try {
    if (!reader)
      return { ok: false, status: 400, error: "Missing upload body" };
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await withAbort(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => {});
        return {
          ok: false,
          status: 413,
          error: "Upload request is too large.",
        };
      }
      // No defensive copy: Blob copies each chunk when it takes ownership below.
      chunks.push(value);
    }
    return { ok: true, body: new Blob(chunks) };
  } catch {
    void reader?.cancel().catch(() => {});
    return {
      ok: false,
      status: signal.aborted ? 503 : 400,
      error: signal.aborted ? "Upload timed out or was canceled." : invalidError,
    };
  } finally {
    reader?.releaseLock();
  }
}

function uploadSignal(req: Request): AbortSignal {
  return AbortSignal.any([req.signal, AbortSignal.timeout(150_000)]);
}

type UploadFormatOptions = {
  allowedExtensions: readonly string[];
  allowedMimeTypes?: readonly string[];
  unsupportedTypeError?: string;
};

/** The validation both upload paths share: size, MIME type and signature checks. */
function validateUploadedFile(input: {
  options?: UploadFormatOptions;
  buffer: Buffer;
  fileName: string;
  declaredMimeType: string;
  maxBytes: number;
  maxMb: number;
}): { ok: true; mimeType: string } | UploadValidationError {
  const { options, buffer, fileName } = input;
  if (options && !options.allowedExtensions.includes(fileName.split(".").at(-1)?.toLowerCase() ?? "")) {
    return { ok: false, status: 400, error: options.unsupportedTypeError ?? "Attach a PDF, TXT, or DOCX file." };
  }

  if (buffer.length === 0) {
    return { ok: false, status: 400, error: "The uploaded file is empty" };
  }

  if (buffer.length > input.maxBytes) {
    return {
      ok: false,
      status: 413,
      error: `File too large. Maximum size is ${input.maxMb} MB.`,
    };
  }

  const rawMimeType = input.declaredMimeType || "application/octet-stream";
  let mimeType: string;
  try {
    mimeType = validateMimeType(rawMimeType, fileName);
  } catch (error: unknown) {
    return {
      ok: false,
      status: 400,
      error: getErrorMessage(error, "Invalid file type"),
    };
  }

  if (options?.allowedMimeTypes && !options.allowedMimeTypes.includes(mimeType))
    return { ok: false, status: 400, error: options.unsupportedTypeError ?? "Attach a PDF, TXT, or DOCX file." };
  try {
    validateFileSignature(buffer, mimeType);
  } catch (error: unknown) {
    return {
      ok: false,
      status: 400,
      error: getErrorMessage(
        error,
        "File contents do not match the selected file type",
      ),
    };
  }
  return { ok: true, mimeType };
}

const PROCESSING_TIMED_OUT: UploadValidationError = {
  ok: false,
  status: 503,
  error: "Upload processing timed out or was canceled.",
};

/**
 * Turn a parse result into what the routes report: limit and content problems are the uploader's
 * to fix (422), a canceled or expired upload and transient failures are 503, and a parser failure
 * becomes `extractionError`, which each route answers with its own message.
 */
export function toExtractedText(
  outcome: ParseOutcome,
  signal: AbortSignal,
): ExtractedText | UploadValidationError {
  if (!outcome.ok && (outcome.kind === "limit" || outcome.kind === "content")) {
    return { ok: false, status: 422, error: outcome.message };
  }
  if (signal.aborted) return PROCESSING_TIMED_OUT;
  if (!outcome.ok && outcome.kind === "unavailable") {
    return { ok: false, status: 503, error: outcome.message };
  }
  if (!outcome.ok) {
    return {
      ok: true,
      text: "",
      method: null,
      confidence: null,
      extractionError: outcome.message,
      extractionWarning: null,
      pageCoverage: null,
    };
  }
  // The parse function enforces this bound too; never trust a larger answer.
  if (outcome.text.length > MAX_EXTRACTED_TEXT_LENGTH) {
    return {
      ok: false,
      status: 422,
      error: `Extracted text is too large. Maximum length is ${MAX_EXTRACTED_TEXT_LENGTH.toLocaleString("en-US")} characters.`,
    };
  }
  return {
    ok: true,
    text: outcome.text,
    method: outcome.method,
    confidence: outcome.confidence,
    extractionError: null,
    extractionWarning: getExtractionWarning(outcome),
    pageCoverage: buildPageCoverage(outcome),
  };
}

/**
 * Extract an upload's text in the parse-only function. Bytes the request already holds are sent
 * as the call's body when they fit its limit (MAX_PARSE_BYTES), so the function need not read the
 * stored object back; a larger file (a direct upload) is named by its storage key instead. The
 * upload is stored, or being stored, under its cleanup intent, so a failure here leaves the object
 * to the outbox, which deletes it once that intent is due.
 */
export async function parseUpload(
  req: Request,
  upload: Pick<PreparedUpload, "signal" | "mimeType"> & { buffer?: Buffer },
  stored: Pick<StoredUpload, "storageKey"> | null,
  progress?: ReportProgress,
): Promise<ExtractedText | UploadValidationError> {
  try {
    upload.signal.throwIfAborted();
    progress?.("extracting");
  } catch {
    return PROCESSING_TIMED_OUT;
  }
  const source =
    upload.buffer && upload.buffer.length <= MAX_PARSE_BYTES
      ? { buffer: upload.buffer }
      : stored
        ? { storageKey: stored.storageKey }
        : null;
  // Only storeAndParseUpload passes no stored object, and only with bytes that fit.
  if (!source) throw new Error("An upload too large to send must be stored before parsing");
  const outcome = await requestParse({
    req,
    ...source,
    mimeType: upload.mimeType,
    signal: upload.signal,
  });
  return toExtractedText(outcome, upload.signal);
}

/**
 * Store a received upload (unless it is already in Blob) and extract its text, at once when its
 * bytes can be sent to the parse function: storage and parsing then overlap instead of running one
 * after the other. Both are awaited before this settles. The cleanup intent is still recorded
 * before the object is written, so whatever fails afterwards, the object is left for the outbox.
 * Throws the storage error when storing fails, whatever the parse found; a parse failure is
 * returned in `extracted`, as parseUpload returns it.
 */
export async function storeAndParseUpload(
  req: Request,
  upload: Pick<PreparedUpload, "signal" | "mimeType" | "buffer" | "stored">,
  progress?: ReportProgress,
): Promise<{ stored: StoredUpload; extracted: ExtractedText | UploadValidationError }> {
  const parse = (stored: StoredUpload | null) =>
    progress
      ? parseUpload(req, upload, stored, progress)
      : parseUpload(req, upload, stored);
  if (upload.stored) {
    return { stored: upload.stored, extracted: await parse(upload.stored) };
  }
  const storing = storeUploadedFile({
    buffer: upload.buffer,
    mimeType: upload.mimeType,
    signal: upload.signal,
  });
  if (upload.buffer.length > MAX_PARSE_BYTES) {
    const stored = await storing;
    return { stored, extracted: await parse(stored) };
  }
  const [storedResult, extractedResult] = await Promise.allSettled([storing, parse(null)]);
  if (storedResult.status === "rejected") throw storedResult.reason;
  if (extractedResult.status === "rejected") throw extractedResult.reason;
  return { stored: storedResult.value, extracted: extractedResult.value };
}

/**
 * Receive and validate a bounded multipart upload using the caller's allowed file formats.
 * Does not persist or parse it.
 */
export async function prepareUpload(
  req: Request,
  options?: UploadFormatOptions,
): Promise<PreparedUpload | UploadValidationError> {
  const signal = uploadSignal(req);
  const declaredContentLength = Number(req.headers.get("content-length"));
  if (
    Number.isFinite(declaredContentLength) &&
    declaredContentLength > MAX_MULTIPART_UPLOAD_FILE_SIZE + MAX_MULTIPART_OVERHEAD
  ) {
    return {
      ok: false,
      status: 413,
      error: `Request too large. Maximum file size is ${MAX_MULTIPART_UPLOAD_FILE_SIZE_MB} MB.`,
    };
  }

  const body = await readBoundedBody(
    req,
    MAX_MULTIPART_UPLOAD_FILE_SIZE + MAX_MULTIPART_OVERHEAD,
    signal,
    "Invalid multipart upload",
  );
  if (!body.ok) return body;
  let formData: FormData;
  try {
    formData = await new Response(body.body, {
      headers: { "content-type": req.headers.get("content-type") ?? "" },
    }).formData();
  } catch {
    return {
      ok: false,
      status: signal.aborted ? 503 : 400,
      error: signal.aborted
        ? "Upload timed out or was canceled."
        : "Invalid multipart upload",
    };
  }

  // Content-Length is only a fast preflight and may be absent. Recount every parsed part so large
  // non-file fields or files under unexpected field names cannot bypass the semantic body limit.
  let parsedBodyBytes = 0;
  const fields: Record<string, string> = {};
  for (const [name, value] of formData.entries()) {
    parsedBodyBytes +=
      value instanceof File ? value.size : Buffer.byteLength(value, "utf8");
    if (parsedBodyBytes > MAX_MULTIPART_UPLOAD_FILE_SIZE + MAX_MULTIPART_OVERHEAD) {
      return {
        ok: false,
        status: 413,
        error: `Request too large. Maximum file size is ${MAX_MULTIPART_UPLOAD_FILE_SIZE_MB} MB.`,
      };
    }
    if (typeof value === "string" && !(name in fields)) fields[name] = value;
  }

  const files = formData.getAll("file");
  if (files.length !== 1 || !(files[0] instanceof File)) {
    return { ok: false, status: 400, error: "Upload exactly one file" };
  }
  const file = files[0];
  if (file.size > MAX_MULTIPART_UPLOAD_FILE_SIZE) {
    return {
      ok: false,
      status: 413,
      error: `File too large. Maximum size is ${MAX_MULTIPART_UPLOAD_FILE_SIZE_MB} MB.`,
    };
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const validated = validateUploadedFile({
    options,
    buffer,
    fileName: file.name,
    declaredMimeType: file.type,
    maxBytes: MAX_MULTIPART_UPLOAD_FILE_SIZE,
    maxMb: MAX_MULTIPART_UPLOAD_FILE_SIZE_MB,
  });
  if (!validated.ok) return validated;
  return {
    ok: true,
    signal,
    fields,
    fileName: file.name,
    buffer,
    mimeType: validated.mimeType,
    stored: null,
  };
}

/** A finalize request names an uploaded blob in JSON; anything else is a multipart upload. */
export function isDirectUploadRequest(req: Request): boolean {
  return (
    req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ===
    "application/json"
  );
}

const MAX_FINALIZE_BODY = 16 * 1024;
const finalizeBodySchema = z.object({
  pathname: z.string().regex(DIRECT_UPLOAD_PATHNAME),
  fileName: z.string().trim().min(1).max(1024),
  title: z.string().max(1024).optional(),
  documentType: z.string().max(100).optional(),
});

/**
 * Finalize a direct-to-Blob upload: claim the blob only through the cleanup intent its token was
 * issued under for this owner's target, read it back within the direct-upload limit, and run the
 * multipart path's validation. Failures leave the blob to the outbox, which deletes it once the
 * intent becomes due.
 */
export async function prepareDirectUpload(
  req: Request,
  input: { userId: string; target: DirectUploadTarget },
): Promise<PreparedUpload | UploadValidationError> {
  const signal = uploadSignal(req);
  const body = await readBoundedBody(
    req,
    MAX_FINALIZE_BODY,
    signal,
    "Invalid upload request",
  );
  if (!body.ok) return body;
  let parsed: z.infer<typeof finalizeBodySchema>;
  try {
    const result = finalizeBodySchema.safeParse(JSON.parse(await body.body.text()));
    if (!result.success)
      return { ok: false, status: 400, error: "Invalid upload request" };
    parsed = result.data;
  } catch {
    return { ok: false, status: 400, error: "Invalid upload request" };
  }

  const missing: UploadValidationError = {
    ok: false,
    status: 404,
    error: "The uploaded file was not found. Upload it again.",
  };
  const storageIntentId = await findDirectUploadIntent({
    userId: input.userId,
    pathname: parsed.pathname,
    target: input.target,
  });
  if (!storageIntentId) return missing;

  let blob: Awaited<ReturnType<typeof readUploadedBlob>>;
  try {
    blob = await readUploadedBlob(
      parsed.pathname,
      MAX_DIRECT_UPLOAD_FILE_SIZE,
      signal,
    );
  } catch (error: unknown) {
    if (!signal.aborted) console.error("Uploaded blob read failed:", error);
    return {
      ok: false,
      status: 503,
      error: signal.aborted
        ? "Upload timed out or was canceled."
        : "The uploaded file could not be read. Please try again.",
    };
  }
  if (!blob.ok) {
    return blob.reason === "missing"
      ? missing
      : {
          ok: false,
          status: 413,
          error: `File too large. Maximum size is ${MAX_DIRECT_UPLOAD_FILE_SIZE_MB} MB.`,
        };
  }

  const validated = validateUploadedFile({
    buffer: blob.buffer,
    fileName: parsed.fileName,
    declaredMimeType: blob.contentType,
    maxBytes: MAX_DIRECT_UPLOAD_FILE_SIZE,
    maxMb: MAX_DIRECT_UPLOAD_FILE_SIZE_MB,
  });
  if (!validated.ok) return validated;
  const fields: Record<string, string> = {};
  if (parsed.title !== undefined) fields.title = parsed.title;
  if (parsed.documentType !== undefined) fields.documentType = parsed.documentType;
  return {
    ok: true,
    signal,
    fileName: parsed.fileName,
    buffer: blob.buffer,
    mimeType: validated.mimeType,
    fields,
    stored: {
      storageKey: blob.url,
      bucket: getStorageBucketName(),
      storageIntentId,
    },
  };
}

// Persist under an opaque, collision-resistant path. The object key deliberately contains no
// owner ID, domain entity ID, or original filename because Blob URLs may be logged or shared.
export async function storeUploadedFile(input: {
  signal?: AbortSignal;
  buffer: Buffer;
  mimeType: string;
}): Promise<StoredUpload> {
  const objectKey = `uploads/${randomUUID()}`;
  const bucket = getStorageBucketName();
  const storageIntentId = await createUploadCleanupIntent(
    getUploadCleanupKey(objectKey),
  );
  const storageKey = await uploadObject(
    objectKey,
    input.buffer,
    input.mimeType,
    input.signal,
  );
  return { storageKey, bucket, storageIntentId };
}
