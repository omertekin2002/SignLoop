import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { taskAccess } from "@/lib/chat-runs/policy";
import { COMPUTE_FILE_TYPES } from "@/lib/chat-files-constants";
import { prepareExtractedUpload, validateComputeFile } from "@/lib/chat-upload";
import {
  CHAT_FILE_TYPES,
  CHAT_IMAGE_TYPES,
  isChatImage,
  chatFileName,
  MAX_CHAT_FILE_TEXT,
  type ChatUpload,
  chatImageSchema,
} from "@/lib/chat-files-shared";
import { isChatThreadOwnedByUser, saveChatFileForUser } from "@/lib/server-db";
import { isUuid } from "@/lib/utils";

export const maxDuration = 180;

const UNSUPPORTED_CHAT_FILE =
  "Attach a PDF, TXT, Markdown, DOCX, PNG, JPEG, or WebP file.";

/** Extract an authenticated upload; persist bytes only when the caller owns a saved thread. */
export async function POST(req: Request) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const threadId = new URL(req.url).searchParams.get("threadId");
  if (
    threadId &&
    (!isUuid(threadId) ||
      !(await isChatThreadOwnedByUser(authed.userId, threadId)))
  )
    return NextResponse.json(
      { error: "Chat thread not found." },
      { status: 404 },
    );
  try {
    const compute = threadId && taskAccess(authed.userId)?.compute;
    const upload = await prepareExtractedUpload(req, {
      allowedExtensions: ["pdf", "txt", "md", "markdown", "docx", "png", "jpg", "jpeg", "webp", ...(compute ? Object.keys(COMPUTE_FILE_TYPES) : [])],
      ...(compute ? { validateExtra: validateComputeFile } : {}),
      allowedMimeTypes: [
        ...Object.values(CHAT_FILE_TYPES),
        ...CHAT_IMAGE_TYPES,
      ],
      unsupportedTypeError: UNSUPPORTED_CHAT_FILE,
    });
    if (!upload.ok)
      return NextResponse.json(
        { error: upload.error },
        { status: upload.status },
      );
    if (
      !isChatImage(upload.mimeType) &&
      !Object.values(CHAT_FILE_TYPES).includes(
        upload.mimeType as (typeof CHAT_FILE_TYPES)[keyof typeof CHAT_FILE_TYPES],
      )
    )
      return NextResponse.json(
        { error: UNSUPPORTED_CHAT_FILE },
        { status: 400 },
      );
    if (
      !isChatImage(upload.mimeType) &&
      (upload.extractionError || !upload.text.trim())
    )
      return NextResponse.json(
        {
          error:
            "No readable text was found. For scanned PDFs, attach a version with a text layer.",
        },
        { status: 422 },
      );
    if (upload.text.length > MAX_CHAT_FILE_TEXT)
      return NextResponse.json(
        {
          error:
            "This document exceeds the 200,000 character chat limit. Split it into smaller files.",
        },
        { status: 413 },
      );
    upload.signal.throwIfAborted();
    const info = {
      id: randomUUID(),
      name: chatFileName(upload.fileName),
      mediaType: upload.mimeType,
      size: upload.buffer.length,
      ...(upload.extractionWarning
        ? { warning: upload.extractionWarning }
        : {}),
    };
    const document: ChatUpload = isChatImage(upload.mimeType)
      ? chatImageSchema.parse({
          ...info,
          data: upload.buffer.toString("base64"),
        })
      : { ...info, text: upload.text };
    if (!threadId)
      return NextResponse.json(
        { file: document },
        { headers: { "Cache-Control": "no-store" } },
      );
    const file = await saveChatFileForUser({
      userId: authed.userId,
      threadId,
      file: document,
      data: upload.buffer,
      signal: upload.signal,
    });
    if (!file)
      return NextResponse.json(
        { error: "Chat thread not found." },
        { status: 404 },
      );
    return NextResponse.json(
      { file },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    console.error("Chat file upload failed");
    return NextResponse.json(
      {
        error:
          "File upload failed. Please try again or start a new chat if its file limit was reached.",
      },
      { status: 503 },
    );
  }
}
