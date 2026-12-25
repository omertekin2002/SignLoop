"use client";

import type { AttachmentAdapter } from "@assistant-ui/react";
import { toast } from "sonner";
import {
  CHAT_FILE_ACCEPT,
  isChatImage,
  parseChatFileInfos,
  parseChatUpload,
  type ChatUpload,
  type ChatFileInfo,
} from "@/lib/chat-files-constants";
import { MAX_MULTIPART_UPLOAD_FILE_SIZE } from "@/lib/upload-constants";

const IMAGE_CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/** Stage up to four supported files in the composer; uploading waits for message submission. */
export function chatAttachmentAdapter(
  compute = false,
  /** This chat's replies have a Python workspace. */
  workspace = false,
): AttachmentAdapter {
  const pending = new Set<string>();
  return {
    accept: workspace
      ? CHAT_FILE_ACCEPT + ",.csv,.xlsx,.pptx,.json,.xml,.zip,.py"
      : compute
        ? CHAT_FILE_ACCEPT + ",.csv,.xlsx,.py,.js"
        : CHAT_FILE_ACCEPT,
    /** Validate a selected file and reserve one composer attachment slot. */
    async add({ file }) {
      if (pending.size >= 4) {
        toast.error("Attach at most four files per message.");
        throw new Error("Attach at most four files per message.");
      }
      if (workspace && !isImageName(file.name)) {
        if (!WORKSPACE_FILE.test(file.name) || !file.size || file.size > MAX_WORKSPACE_FILE) {
          const message = "Attach a non-empty document, table, presentation, ZIP, JSON, XML or Python file up to 32 MB.";
          toast.error(message);
          throw new Error(message);
        }
      } else if (
        (!/\.(pdf|txt|md|markdown|docx|png|jpe?g|webp)$/i.test(file.name) &&
          !(
            compute &&
            /\.(csv|xlsx|py|js)$/i.test(file.name) &&
            file.size <= 1024 * 1024
          )) ||
        !file.size ||
        file.size > MAX_MULTIPART_UPLOAD_FILE_SIZE
      ) {
        const message =
          compute && /\.(csv|xlsx|py|js)$/i.test(file.name)
            ? "Attach a non-empty CSV, XLSX, Python or JavaScript file up to 1 MB."
            : "Attach a non-empty PDF, TXT, Markdown, DOCX, PNG, JPEG, or WebP up to 4 MB.";
        toast.error(message);
        throw new Error(message);
      }
      const id = crypto.randomUUID();
      const imageType =
        IMAGE_CONTENT_TYPES[file.name.split(".").at(-1)?.toLowerCase() ?? ""];
      pending.add(id);
      return {
        id,
        name: file.name,
        type: imageType ? "image" : "document",
        contentType: file.type || imageType || "application/octet-stream",
        file,
        status: { type: "requires-action", reason: "composer-send" },
      };
    },
    /** Release the draft slot when the runtime moves this attachment into a sent message. */
    async send(attachment) {
      pending.delete(attachment.id);
      return { ...attachment, content: [], status: { type: "complete" } };
    },
    /** Free a draft slot when the user removes an attachment from the composer. */
    async remove(attachment) {
      pending.delete(attachment.id);
    },
  };
}

const WORKSPACE_FILE = /\.(pdf|txt|md|docx|csv|xlsx|pptx|json|xml|zip|py)$/i;
const MAX_WORKSPACE_FILE = 32 * 1024 * 1024;
const isImageName = (name: string) => /\.(png|jpe?g|webp)$/i.test(name);
/** What the ordinary upload takes. It also reads scanned pages, which the workspace's does not. */
const ORDINARY_FILE = /\.(pdf|txt|md|markdown|docx)$/i;

/** Whether a file has to go the workspace's way. */
export const needsWorkspaceUpload = (file: Pick<File, "name" | "size">) =>
  !isImageName(file.name) &&
  (!ORDINARY_FILE.test(file.name) || file.size > MAX_MULTIPART_UPLOAD_FILE_SIZE);

/** Send a file for the chat's Python workspace in parts, one after another. */
export async function uploadWorkspaceFile(
  file: File,
  threadId: string,
  signal: AbortSignal,
): Promise<ChatFileInfo> {
  const url = `/api/chat/threads/${encodeURIComponent(threadId)}/uploads`;
  const ask = async (address: string, init: RequestInit) => {
    const response = await fetch(address, { ...init, signal });
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok)
      throw new Error(typeof payload.error === "string" ? payload.error : "File upload failed.");
    return payload;
  };
  const post = (body: object) =>
    ask(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const about = { name: file.name, size: file.size };
  const { uploadId, partBytes } = await post(about);
  if (typeof uploadId !== "string" || typeof partBytes !== "number" || partBytes < 1)
    throw new Error("File upload failed.");
  for (let part = 0; part * partBytes < file.size; part += 1)
    await ask(`${url}?upload=${uploadId}&part=${part}`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: file.slice(part * partBytes, (part + 1) * partBytes),
    });
  const [saved] = parseChatFileInfos([(await post({ ...about, uploadId })).file]);
  if (!saved) throw new Error("The upload response did not include a valid file.");
  if (saved.warning) toast.warning(saved.warning);
  return saved;
}

/** Upload one file, returning extracted text for temporary chats or a saved descriptor. */
export async function uploadChatFile(
  file: File,
  threadId: string | null,
  signal: AbortSignal,
): Promise<ChatUpload | ChatFileInfo> {
  if (isChatImage(file.type) || /\.(png|jpe?g|webp)$/i.test(file.name)) {
    const { prepareChatImage } = await import("@/lib/chat-image-client");
    file = await prepareChatImage(file);
    signal.throwIfAborted();
  }
  const form = new FormData();
  form.append("file", file);
  const response = await fetch(
    `/api/chat/files${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`,
    { method: "POST", body: form, signal },
  );
  const payload = await response.json();
  if (!response.ok)
    throw new Error(
      typeof payload.error === "string" ? payload.error : "File upload failed.",
    );
  const parsed = threadId
    ? parseChatFileInfos([payload.file])[0]
    : parseChatUpload(payload.file);
  if (!parsed)
    throw new Error("The upload response did not include a valid file.");
  if (parsed.warning) toast.warning(parsed.warning);
  return parsed;
}
