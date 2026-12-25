// Zod-free chat file constants, types, and helpers for client bundles.
// `chat-files-shared.ts` re-exports these next to its validation schemas.

export const CHAT_FILE_ACCEPT =
  ".pdf,.txt,.md,.markdown,.docx,.png,.jpg,.jpeg,.webp";
export const MAX_CHAT_FILES_PER_MESSAGE = 4;
// Four inline images leave room for text/documents under the 3 MiB temporary request limit.
export const MAX_CHAT_IMAGE_BYTES = 384 * 1024;
export const MAX_CHAT_IMAGE_CONTEXT = 4;
export const CHAT_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;
export function isChatImage(mediaType: string): boolean {
  return (CHAT_IMAGE_TYPES as readonly string[]).includes(mediaType);
}
export const MAX_CHAT_FILE_TEXT = 200_000;
export const MAX_CHAT_DOCUMENT_CONTEXT = 400_000;
// Two base64 downloads plus reply text must fit beneath Vercel's 4.5 MB response limit.
export const MAX_CHAT_GENERATED_FILE_BYTES = 1024 * 1024;
export const COMPUTE_FILE_TYPES = {
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  py: "text/x-python",
  js: "text/javascript",
} as const;
export type ComputeFormat = keyof typeof COMPUTE_FILE_TYPES;
export function computeFormat(mediaType: string) {
  return (Object.keys(COMPUTE_FILE_TYPES) as ComputeFormat[]).find(
    (format) => COMPUTE_FILE_TYPES[format] === mediaType,
  );
}
export const CHAT_DOCUMENT_TYPES = {
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
} as const;
export const CHAT_FILE_TYPES = {
  ...CHAT_DOCUMENT_TYPES,
  ...COMPUTE_FILE_TYPES,
} as const;
/** Read or made by the Python workspace only. A page or SVG is only ever made there. */
export const WORKSPACE_FILE_TYPES = {
  json: "application/json",
  xml: "application/xml",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
  html: "text/html",
  svg: "image/svg+xml",
} as const;
/** Files of one reply: ten shared from the workspace and two the server wrote (create_file). */
export const MAX_REPLY_FILES = 12;
export type ChatFileFormat = keyof typeof CHAT_FILE_TYPES;

/** How a file a reply made stands: open while the reply works, then what its check said. A page or
 * picture that could hold code is `untrusted` whatever it said. */
export const FILE_CHECKS = ["draft", "checked", "unchecked", "untrusted"] as const;
export type FileCheck = (typeof FILE_CHECKS)[number];

/** A saved or uploaded chat file's descriptor (validated by `chat-files-shared.ts`). */
export interface ChatFileInfo {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  url?: string;
  warning?: string;
  /** Only files that a unified turn made: their place among the versions of one file. */
  version?: number;
  /** The version it was changed from. */
  basedOn?: number;
  check?: FileCheck;
}
export type ChatDownloadFile = ChatFileInfo & { data?: string };
/** A temporary chat's document with its extracted text. */
export interface ChatDocument {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  warning?: string;
  text: string;
}
/** A temporary chat's inline image as base64. */
export interface ChatImage {
  id: string;
  name: string;
  mediaType: (typeof CHAT_IMAGE_TYPES)[number];
  size: number;
  warning?: string;
  data: string;
}
export type ChatUpload = ChatDocument | ChatImage;

// Zod-free equivalents of the schemas in `chat-files-shared.ts` for browser code.
// `chat-files-constants.test.ts` checks they accept and return exactly what zod does.
const MAX_CHAT_DOCUMENT_BYTES = 4 * 1024 * 1024;
/** A saved file's descriptor. Larger ones than a document's are the workspace's. */
export const MAX_CHAT_FILE_INFO_BYTES = 64 * 1024 * 1024;
export const MAX_FILE_VERSION = 1_000_000;
const UUID =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const SAVED_FILE_URL =
  /^\/api\/chat\/threads\/([\da-f-]{36})\/files\/([\da-f-]{36})$/i;

export function validDownloadAddress({
  id,
  url,
}: {
  id: string;
  url?: string;
}) {
  if (url === undefined) return true;
  const match = SAVED_FILE_URL.exec(url);
  return (
    !!match &&
    UUID.test(match[1]!) &&
    match[2]!.toLowerCase() === id.toLowerCase()
  );
}
const IMAGE_BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const DOWNLOAD_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DOCUMENT_MEDIA_TYPES: readonly string[] =
  Object.values(CHAT_DOCUMENT_TYPES);
const ALL_MEDIA_TYPES: readonly string[] = [
  ...CHAT_IMAGE_TYPES,
  ...Object.values(CHAT_FILE_TYPES),
  ...Object.values(WORKSPACE_FILE_TYPES),
];

type FileBase = Omit<ChatFileInfo, "url">;
type UnknownRecord = Record<string, unknown>;

function isObject(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedString(
  value: unknown,
  min: number,
  max: number,
): value is string {
  return (
    typeof value === "string" && value.length >= min && value.length <= max
  );
}

function isPositiveSize(value: unknown, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= max
  );
}

function fileBase(
  value: UnknownRecord,
  mediaTypes: readonly string[],
  maxSize: number,
): FileBase | null {
  const { id, name, mediaType, size, warning } = value;
  if (
    typeof id !== "string" ||
    !UUID.test(id) ||
    !isBoundedString(name, 1, 180) ||
    typeof mediaType !== "string" ||
    !mediaTypes.includes(mediaType) ||
    !isPositiveSize(size, maxSize) ||
    (warning !== undefined && !isBoundedString(warning, 0, 2000))
  )
    return null;
  return {
    id,
    name,
    mediaType,
    size,
    // Like zod, keep an optional key the input has even when it is undefined.
    ...("warning" in value ? { warning: warning as string | undefined } : {}),
  };
}

function parseFileInfo(value: unknown): ChatFileInfo | null {
  if (!isObject(value)) return null;
  const base = fileBase(value, ALL_MEDIA_TYPES, MAX_CHAT_FILE_INFO_BYTES);
  const { url, version, basedOn, check } = value;
  const isVersion = (item: unknown) =>
    item === undefined || isPositiveSize(item, MAX_FILE_VERSION);
  if (
    !base ||
    (url !== undefined &&
      (typeof url !== "string" || !validDownloadAddress({ id: base.id, url }))) ||
    !isVersion(version) ||
    !isVersion(basedOn) ||
    (check !== undefined && !(FILE_CHECKS as readonly unknown[]).includes(check))
  )
    return null;
  const { warning, ...rest } = base;
  return {
    ...rest,
    ...("url" in value ? { url: url as string | undefined } : {}),
    ...("warning" in base ? { warning } : {}),
    ...("version" in value ? { version: version as number | undefined } : {}),
    ...("basedOn" in value ? { basedOn: basedOn as number | undefined } : {}),
    ...("check" in value ? { check: check as FileCheck | undefined } : {}),
  };
}

function parseDocument(value: unknown): ChatDocument | null {
  if (!isObject(value)) return null;
  const base = fileBase(value, DOCUMENT_MEDIA_TYPES, MAX_CHAT_DOCUMENT_BYTES);
  const { text } = value;
  if (!base || !isBoundedString(text, 1, MAX_CHAT_FILE_TEXT)) return null;
  return { ...base, text };
}

function parseImage(value: unknown): ChatImage | null {
  if (!isObject(value)) return null;
  const base = fileBase(value, CHAT_IMAGE_TYPES, MAX_CHAT_IMAGE_BYTES);
  const { data } = value;
  if (
    !base ||
    !isBoundedString(data, 4, Math.ceil(MAX_CHAT_IMAGE_BYTES / 3) * 4) ||
    !IMAGE_BASE64.test(data)
  )
    return null;
  return { ...base, mediaType: base.mediaType as ChatImage["mediaType"], data };
}

function parseDownload(value: unknown): ChatDownloadFile | null {
  const info = parseFileInfo(value);
  if (!info || !isObject(value)) return null;
  const { data } = value;
  if (computeFormat(info.mediaType) && (!info.url || data !== undefined))
    return null;
  if (data === undefined) return "data" in value ? { ...info, data } : info;
  if (
    !isBoundedString(
      data,
      0,
      Math.ceil(MAX_CHAT_GENERATED_FILE_BYTES / 3) * 4,
    ) ||
    !DOWNLOAD_BASE64.test(data)
  )
    return null;
  return { ...info, data };
}

/** Parse every item or none, like a bounded zod array. */
function parseAll<T>(
  value: unknown,
  max: number,
  parse: (item: unknown) => T | null,
): T[] {
  if (!Array.isArray(value) || value.length > max) return [];
  const parsed: T[] = [];
  for (const item of value) {
    const result = parse(item);
    if (result === null) return [];
    parsed.push(result);
  }
  return parsed;
}

/** Accept a bounded document batch; reject the entire batch if any item is malformed. */
export function parseChatDocuments(value: unknown): ChatDocument[] {
  return parseAll(value, MAX_CHAT_FILES_PER_MESSAGE, parseDocument);
}

/** Descriptors only; saved API responses never expose extracted document text. */
export function parseChatFileInfos(value: unknown): ChatFileInfo[] {
  return parseAll(value, MAX_REPLY_FILES, parseFileInfo);
}

/** Validate download descriptors and cap inline base64 before the browser decodes it. */
export function parseChatDownloads(value: unknown): ChatDownloadFile[] {
  return parseAll(value, MAX_REPLY_FILES, parseDownload);
}

/** A temporary upload: a document with text or an inline image, or null. */
export function parseChatUpload(value: unknown): ChatUpload | null {
  return parseDocument(value) ?? parseImage(value);
}

/** Publish a saved file's owner-checked download URL without its bytes or extracted text. */
export function savedChatFile(
  file: ChatFileInfo,
  threadId: string,
): ChatFileInfo {
  return {
    id: file.id,
    name: file.name,
    mediaType: file.mediaType,
    size: file.size,
    ...(file.warning ? { warning: file.warning } : {}),
    ...(file.version ? { version: file.version } : {}),
    ...(file.basedOn ? { basedOn: file.basedOn } : {}),
    ...(file.check ? { check: file.check } : {}),
    url: `/api/chat/threads/${threadId}/files/${file.id}`,
  };
}
