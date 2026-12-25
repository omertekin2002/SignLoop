import { createHash, randomUUID } from "node:crypto";
import type { VercelPoolClient } from "@vercel/postgres";
import { isChatImage } from "./chat-files-constants";
import { taskFilesEnabled } from "./chat-runs/policy";

export const INLINE_CHAT_BYTES = 128 * 1024;
const MAX_BYTES = 4 * 1024 * 1024;
/** Shared files can be larger (lib/turn-files/). */
const MAX_READ_BYTES = 64 * 1024 * 1024;
export type FileBytes = {
  data: Buffer | null;
  size: number;
  digest: string;
  storageKey: string | null;
  /** Absent means Blob. */
  backend?: "blob" | "r2" | null;
};
export type StagedChatObject = {
  intent: string;
  storageKey: string;
  size: number;
  digest: string;
};
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Stage outside the owner transaction. A crash, stale lease or uncertain commit leaves
 * either the pre-write cleanup intent or the owner-bound object, never a blind delete. */
export async function stageChatObject(
  userId: string,
  mediaType: string,
  data: Buffer,
  signal?: AbortSignal,
): Promise<StagedChatObject | undefined> {
  if (
    data.length <= INLINE_CHAT_BYTES ||
    isChatImage(mediaType) ||
    !taskFilesEnabled(userId)
  )
    return;
  if (data.length > MAX_BYTES) throw new Error("Chat file too large");
  const { getBlobAccess, getUploadCleanupKey, uploadObject } =
    await import("./object-storage");
  if (getBlobAccess() !== "private")
    throw new Error("Private file storage required");
  const { createUploadCleanupIntent } = await import("./server-db");
  const key = "chat-workspace/" + randomUUID();
  const intent = await createUploadCleanupIntent(getUploadCleanupKey(key));
  const storageKey = await uploadObject(key, data, mediaType, signal);
  return { intent, storageKey, size: data.length, digest: sha(data) };
}

/** Call only while holding the owning thread lock. A competing outbox claim aborts the save. */
export async function bindChatObject(
  db: VercelPoolClient,
  threadId: string,
  versionId: string,
  data: Buffer,
  object: StagedChatObject,
) {
  if (object.size !== data.length || object.digest !== sha(data))
    throw new Error("Changed chat file");
  const { consumeUploadIntent } = await import("./server-db");
  await consumeUploadIntent(db, object.intent);
  await db.query(
    "INSERT INTO chat_file_objects(version_id,thread_id,storage_key,size_bytes,digest) VALUES($1,$2,$3,$4,$5)",
    [versionId, threadId, object.storageKey, object.size, object.digest],
  );
}

/** The caller has already joined through the owner and thread. Do not return
 * the key, or forward bytes until the entire bounded object has been verified. */
export async function loadChatBytes(
  row: FileBytes,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (!Number.isSafeInteger(row.size) || row.size < 1) return null;
  if (row.backend === "r2" && row.storageKey && !row.data) {
    const { readVerified, workspaceStore } = await import("./python-workspace/store");
    const store = workspaceStore();
    return store ? readVerified(store, row.storageKey, row, signal) : null;
  }
  if (row.size > MAX_READ_BYTES) return null;
  let data = row.data;
  if (!data) {
    if (!row.storageKey) return null;
    const { readObject, getBlobAccess } = await import("./object-storage");
    if (getBlobAccess() !== "private") return null;
    const stream = await readObject(row.storageKey, signal);
    if (!stream) return null;
    const reader = stream.getReader();
    data = Buffer.alloc(row.size);
    let offset = 0;
    try {
      while (true) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length > row.size) return null;
        data.set(value, offset);
        offset += value.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (offset !== row.size) return null;
  }
  return data.length === row.size && sha(data) === row.digest ? data : null;
}
