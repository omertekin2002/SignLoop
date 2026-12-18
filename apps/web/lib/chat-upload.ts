import { requestParse } from "@/lib/parse-client";
import {
  prepareUpload,
  toExtractedText,
  type ExtractedText,
  type PreparedUpload,
  type UploadValidationError,
} from "@/lib/upload-pipeline";
import { isChatImage } from "@/lib/chat-files-shared";
import {
  COMPUTE_FILE_TYPES,
  computeFormat,
  type ComputeFormat,
} from "./chat-files-constants";
import {
  checkSize,
  requireTable,
  TableError,
  tableText,
  utf8,
} from "./chat-runs/compute/table";
import { validateChatImage } from "@/lib/chat-images";

const aliases: Record<ComputeFormat, string[]> = {
  py: ["text/plain", "application/x-python-code", "text/x-python-script"],
  js: ["text/plain", "application/javascript", "application/x-javascript"],
  csv: ["text/plain", "application/csv", "application/vnd.ms-excel"],
  xlsx: ["application/zip", "application/x-zip-compressed"],
};

export function validateComputeFile(
  name: string,
  declared: string,
  data: Buffer,
) {
  const ext = name.split(".").at(-1)?.toLowerCase();
  if (!ext || !Object.hasOwn(COMPUTE_FILE_TYPES, ext)) return;
  const format = ext as ComputeFormat;
  const mime = COMPUTE_FILE_TYPES[format];
  const type = declared.toLowerCase().split(";")[0]!.trim();
  checkSize(data);
  requireTable(
    [
      mime,
      ...aliases[format],
      "application/octet-stream",
      "binary/octet-stream",
    ].includes(type),
    "The declared type does not match the filename.",
  );
  const zip = data.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4]));
  requireTable(
    zip === (format === "xlsx") &&
      !data.subarray(0, 5).equals(Buffer.from("%PDF-")),
    "The bytes do not match this file type.",
  );
  return mime;
}

/**
 * Receive and validate a chat attachment, then have the parse-only function extract it. Chat
 * attachments are never stored first (temporary chats keep nothing, saved chats persist only after
 * validation), so the validated bytes go to the parse function as the request body.
 */
export async function prepareExtractedUpload(
  req: Request,
  options: Parameters<typeof prepareUpload>[1],
): Promise<(PreparedUpload & ExtractedText) | UploadValidationError> {
  const prepared = await prepareUpload(req, options);
  if (!prepared.ok) return prepared;
  const format = computeFormat(prepared.mimeType);
  if (format) {
    try {
      const text =
        format === "csv" || format === "xlsx"
          ? tableText(
              (await import("./chat-runs/compute/workbook")).readTable(
                prepared.buffer,
                format,
              ),
            )
          : utf8(prepared.buffer);
      requireTable(
        text.trim() && !/\p{Cc}/u.test(text.replace(/[\t\r\n]/g, "")),
        "Use a readable UTF-8 file.",
      );
      return {
        ...prepared,
        text,
        method: null,
        confidence: null,
        extractionError: null,
        extractionWarning: null,
      };
    } catch (error) {
      return {
        ok: false,
        status: 422,
        error:
          error instanceof TableError
            ? error.message
            : "Use a supported spreadsheet or UTF-8 script.",
      };
    }
  }
  if (isChatImage(prepared.mimeType)) {
    try {
      validateChatImage(prepared.buffer, prepared.mimeType);
      return {
        ...prepared,
        text: "",
        method: null,
        confidence: null,
        extractionError: null,
        extractionWarning: null,
      };
    } catch (error) {
      return {
        ok: false,
        status: 422,
        error: error instanceof Error ? error.message : "Invalid image.",
      };
    }
  }
  const extracted = toExtractedText(
    await requestParse({
      req,
      buffer: prepared.buffer,
      mimeType: prepared.mimeType,
      signal: prepared.signal,
    }),
    prepared.signal,
  );
  return extracted.ok ? { ...prepared, ...extracted } : extracted;
}
