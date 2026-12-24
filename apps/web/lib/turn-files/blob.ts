import { randomUUID } from "node:crypto";
import type { VercelPoolClient } from "@vercel/postgres";
import { runTransaction } from "@/lib/chat-runs/store";
import { getBlobAccess, getUploadCleanupKey, uploadObject } from "@/lib/object-storage";
import { consumeUploadIntent, createUploadCleanupIntent } from "@/lib/server-db";
import { SHARING } from "./limits";

// Where a shared file over 64 KiB goes when this deployment has no R2: Vercel Blob, once per file.
// Nothing else of the workspace ever does (lib/python-workspace/ may not even name it).

export type BlobObject = { intent: string; key: string };

const MONTH = "date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date";

/** Counts one upload of the month before it is made. False when the month or the store is full. */
async function reserveUpload(size: number): Promise<boolean> {
  return runTransaction(async (db) => {
    const counted = await db.query(
      `INSERT INTO chat_monthly_usage(month,metric,used) VALUES (${MONTH},'blob_uploads',1)
       ON CONFLICT (month,metric) DO UPDATE SET used=chat_monthly_usage.used+1,updated_at=clock_timestamp()
       WHERE chat_monthly_usage.used<$1`,
      [SHARING.blobUploadsPerMonth],
    );
    if (!counted.rowCount) return false;
    // The row above is locked until the commit, so no two uploads see the same last space.
    const { rows } = await db.query<{ used: number }>(
      `SELECT ((SELECT coalesce(sum(size_bytes),0) FROM chat_file_objects WHERE backend='blob')
        + (SELECT coalesce(sum(size_bytes),0) FROM contract_files)
        + (SELECT coalesce(sum(size_bytes),0) FROM context_documents WHERE storage_key IS NOT NULL))::float8 AS used`,
    );
    if (rows[0]!.used + size <= SHARING.blobBytes) return true;
    await db.query(`UPDATE chat_monthly_usage SET used=used-1 WHERE month=${MONTH} AND metric='blob_uploads'`);
    return false;
  });
}

/** Uploads the bytes of one shared file, once. Null when there is no room for it. */
export async function storeInBlob(data: Buffer, mediaType: string, signal: AbortSignal): Promise<BlobObject | null> {
  if (getBlobAccess() !== "private") throw new Error("Private file storage required");
  if (!(await reserveUpload(data.length))) return null;
  const key = `chat-shared/${randomUUID()}`;
  // Saved before the bytes, so whatever is not bound to a version afterwards is deleted.
  const intent = await createUploadCleanupIntent(getUploadCleanupKey(key));
  return { intent, key: await uploadObject(key, data, mediaType, signal) };
}

/** Binds the uploaded object to its version, in the caller's transaction. */
export async function bindBlob(
  db: VercelPoolClient,
  file: { id: string; threadId: string; size: number; digest: string },
  object: BlobObject,
) {
  await consumeUploadIntent(db, object.intent);
  await db.query(
    "INSERT INTO chat_file_objects(version_id,thread_id,storage_key,size_bytes,digest) VALUES ($1,$2,$3,$4,$5)",
    [file.id, file.threadId, object.key, file.size, file.digest],
  );
}
