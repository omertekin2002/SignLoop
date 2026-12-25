import { z } from "zod";

import {
  CHAT_FILE_TYPES,
  FILE_CHECKS,
  MAX_FILE_VERSION,
  MAX_REPLY_FILES,
  WORKSPACE_FILE_TYPES,
  MAX_CHAT_FILE_INFO_BYTES,
  CHAT_DOCUMENT_TYPES,
  computeFormat,
  validDownloadAddress,
  CHAT_IMAGE_TYPES,
  MAX_CHAT_FILE_TEXT,
  MAX_CHAT_FILES_PER_MESSAGE,
  MAX_CHAT_GENERATED_FILE_BYTES,
  MAX_CHAT_IMAGE_BYTES,
  type ChatDocument,
  type ChatDownloadFile,
  type ChatFileInfo,
  type ChatImage,
  type ChatUpload,
} from "@/lib/chat-files-constants";

// Client code imports these from `chat-files-constants.ts` so zod stays out of its bundle.
export {
  CHAT_FILE_ACCEPT,
  CHAT_FILE_TYPES,
  CHAT_IMAGE_TYPES,
  MAX_CHAT_DOCUMENT_CONTEXT,
  MAX_CHAT_FILE_TEXT,
  MAX_CHAT_FILES_PER_MESSAGE,
  MAX_CHAT_GENERATED_FILE_BYTES,
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGE_CONTEXT,
  isChatImage,
  savedChatFile,
  type ChatDownloadFile,
  type ChatDocument,
  type ChatFileFormat,
  type ChatFileInfo,
  type ChatImage,
  type ChatUpload,
} from "@/lib/chat-files-constants";

const fileInfoSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1).max(180),
  mediaType: z.enum([
    CHAT_IMAGE_TYPES[0],
    ...CHAT_IMAGE_TYPES.slice(1),
    ...Object.values(CHAT_FILE_TYPES),
    ...Object.values(WORKSPACE_FILE_TYPES),
  ] as [string, ...string[]]),
  size: z.number().int().positive().max(MAX_CHAT_FILE_INFO_BYTES),
  url: z
    .string()
    .regex(/^\/api\/chat\/threads\/[\da-f-]{36}\/files\/[\da-f-]{36}$/i)
    .optional(),
  warning: z.string().max(2000).optional(),
  version: z.number().int().positive().max(MAX_FILE_VERSION).optional(),
  basedOn: z.number().int().positive().max(MAX_FILE_VERSION).optional(),
  check: z.enum(FILE_CHECKS).optional(),
});
const uploadedSchema = fileInfoSchema.omit({ url: true, version: true, basedOn: true, check: true });
// Only the server can resolve computation files from immutable saved versions.
export const savedDocumentSchema = uploadedSchema.extend({
  mediaType: z.enum(Object.values(CHAT_FILE_TYPES) as [string, ...string[]]),
  size: z
    .number()
    .int()
    .positive()
    .max(4 * 1024 * 1024),
  text: z.string().min(1).max(MAX_CHAT_FILE_TEXT),
});
export const chatDocumentSchema = savedDocumentSchema.extend({
  mediaType: z.enum(
    Object.values(CHAT_DOCUMENT_TYPES) as [string, ...string[]],
  ),
});
export const chatImageSchema = uploadedSchema.extend({
  mediaType: z.enum(CHAT_IMAGE_TYPES),
  size: z.number().int().positive().max(MAX_CHAT_IMAGE_BYTES),
  data: z
    .string()
    .min(4)
    .max(Math.ceil(MAX_CHAT_IMAGE_BYTES / 3) * 4)
    .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
});
export const chatUploadSchema = z.union([chatDocumentSchema, chatImageSchema]);

// The zod-free types in `chat-files-constants.ts` must describe what these schemas return.
type Assignable<T extends U, U> = T;
export type ChatSchemaOutputs = [
  Assignable<z.output<typeof fileInfoSchema>, ChatFileInfo>,
  Assignable<z.output<typeof chatDocumentSchema>, ChatDocument>,
  Assignable<z.output<typeof chatImageSchema>, ChatImage>,
  Assignable<z.output<typeof chatUploadSchema>, ChatUpload>,
];

/** Accept a bounded document batch; reject the entire batch if any item is malformed. */
export function parseChatDocuments(value: unknown): ChatDocument[] {
  const parsed = z
    .array(chatDocumentSchema)
    .max(MAX_CHAT_FILES_PER_MESSAGE)
    .safeParse(value);
  return parsed.success ? parsed.data : [];
}

/** Descriptors only; saved API responses never expose extracted document text. */
export function parseChatFileInfos(value: unknown): ChatFileInfo[] {
  const parsed = z
    .array(fileInfoSchema.refine(validDownloadAddress))
    .max(MAX_REPLY_FILES)
    .safeParse(value);
  return parsed.success ? parsed.data : [];
}

/** Validate download descriptors and cap inline base64 before the browser decodes it. */
export function parseChatDownloads(value: unknown): ChatDownloadFile[] {
  const parsed = z
    .array(
      fileInfoSchema
        .extend({
          data: z
            .string()
            .max(Math.ceil(MAX_CHAT_GENERATED_FILE_BYTES / 3) * 4)
            .regex(/^[A-Za-z0-9+/]+={0,2}$/)
            .optional(),
        })
        .refine(validDownloadAddress)
        .refine(
          (file) =>
            !computeFormat(file.mediaType) ||
            (!!file.url && file.data === undefined),
        ),
    )
    .max(MAX_REPLY_FILES)
    .safeParse(value);
  return parsed.success ? parsed.data : [];
}

/** Bound filenames and remove path/control characters before storage or HTTP headers. */
export function chatFileName(name: string): string {
  const bounded = name.replace(/[\p{Cc}/\\]/gu, "_").slice(-180);
  // UTF-8 round-trip repairs lone surrogates so Content-Disposition encoding cannot throw.
  return (
    new TextDecoder().decode(new TextEncoder().encode(bounded)).trim() ||
    "document"
  );
}
