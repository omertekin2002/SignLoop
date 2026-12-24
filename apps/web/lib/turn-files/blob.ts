import { createHash, randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { runTransaction } from "@/lib/chat-runs/store";
import { findObject, getBlobAccess, getUploadCleanupKey, readObject, uploadObject } from "@/lib/object-storage";
import { consumeUploadIntent } from "@/lib/server-db";
import { SHARING } from "./limits";

// Where a shared file over 64 KiB goes when this deployment has no R2: Vercel Blob, once per file.
// Nothing else of the workspace ever does (lib/python-workspace/ may not even name it).

export type BlobObject = { intent: string; key: string };
/** The version the object is for. Its id never changes, nor do its bytes. */
type Version = { id: string; size: number; digest: string };
type Claim = { intent: string; storageKey: string; objectKey: string | null };

const MONTH = "date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date";

/**
 * Takes room for one version before its upload: it counts from now on, as an upload of the month and
 * with its bytes, until it is bound or its object has been deleted. A host that takes over gets the room
 * its predecessor took. Null when the month or the store is full.
 */
async function claimUpload(file: Version): Promise<Claim | null> {
  return runTransaction(async (db) => {
    // One at a time for the whole service, so no two see the same last space.
    await db.query("SELECT pg_advisory_xact_lock(hashtext('signloop-blob-admission'))");
    const { rows: known } = await db.query<Claim & { free: boolean }>(
      `SELECT u.storage_deletion_id AS intent, u.storage_key AS "storageKey", u.object_key AS "objectKey",
         d.lease_token IS NULL AND d.attempts=0 AS free
       FROM chat_file_uploads u JOIN storage_deletions d ON d.id=u.storage_deletion_id WHERE u.version_id=$1 FOR UPDATE OF d`,
      [file.id],
    );
    if (known[0]) {
      const { free, ...claim } = known[0];
      // Its object is being deleted. Once that is done there is room for a new one.
      if (!free) throw new Error("The upload is being cleaned up");
      await db.query("UPDATE storage_deletions SET available_at=now()+interval '1 hour' WHERE id=$1", [claim.intent]);
      return claim;
    }
    const { rows } = await db.query<{ uploads: number; bytes: number }>(
      `SELECT coalesce((SELECT used FROM chat_monthly_usage WHERE month=${MONTH} AND metric='blob_uploads'),0)::integer AS uploads,
        ((SELECT coalesce(sum(size_bytes),0) FROM chat_file_objects WHERE backend='blob')
        + (SELECT coalesce(sum(size_bytes),0) FROM chat_file_uploads)
        + (SELECT coalesce(sum(size_bytes),0) FROM contract_files)
        + (SELECT coalesce(sum(size_bytes),0) FROM context_documents WHERE storage_key IS NOT NULL))::float8 AS bytes`,
    );
    if (rows[0]!.uploads >= SHARING.blobUploadsPerMonth || rows[0]!.bytes + file.size > SHARING.blobBytes) return null;
    await db.query(
      `INSERT INTO chat_monthly_usage(month,metric,used) VALUES (${MONTH},'blob_uploads',1)
       ON CONFLICT (month,metric) DO UPDATE SET used=chat_monthly_usage.used+1,updated_at=clock_timestamp()`,
    );
    const storageKey = `chat-shared/${randomUUID()}`;
    // Saved before the bytes, so whatever is not bound to a version afterwards is deleted.
    const { rows: made } = await db.query<{ intent: string }>(
      `WITH intent AS (INSERT INTO storage_deletions(storage_key,available_at) VALUES ($1,now()+interval '1 hour') RETURNING id)
       INSERT INTO chat_file_uploads(version_id,storage_deletion_id,storage_key,size_bytes,digest)
       SELECT $2,id,$3,$4,$5 FROM intent RETURNING storage_deletion_id AS intent`,
      [getUploadCleanupKey(storageKey), file.id, storageKey, file.size, file.digest],
    );
    return { intent: made[0]!.intent, storageKey, objectKey: null };
  });
}

/** The object at a key that is taken, if it is whole and the same. */
async function stagedObject(storageKey: string, file: Version, signal: AbortSignal): Promise<string | null> {
  const key = await findObject(storageKey, signal);
  const stream = key && (await readObject(key, signal));
  if (!stream) return null;
  const hash = createHash("sha256");
  let size = 0;
  for await (const part of stream as unknown as AsyncIterable<Uint8Array>) {
    size += part.byteLength;
    if (size > file.size) return null;
    hash.update(part);
  }
  return size === file.size && hash.digest("hex") === file.digest ? key : null;
}

/** Uploads the bytes of one shared file, once, whichever host does it. Null when there is no room. */
export async function storeInBlob(file: Version, data: Buffer, mediaType: string, signal: AbortSignal): Promise<BlobObject | null> {
  if (getBlobAccess() !== "private") throw new Error("Private file storage required");
  const claim = await claimUpload(file);
  if (!claim) return null;
  let key = claim.objectKey;
  if (!key) {
    try {
      key = await uploadObject(claim.storageKey, data, mediaType, signal);
    } catch (error) {
      signal.throwIfAborted();
      // Another host may have put it there before it was lost.
      key = await stagedObject(claim.storageKey, file, signal);
      if (!key) throw error;
    }
    await sql.query("UPDATE chat_file_uploads SET object_key=$2 WHERE storage_deletion_id=$1", [claim.intent, key]);
  }
  return { intent: claim.intent, key };
}

/** Binds the uploaded object to its version, in the caller's transaction. The room it took goes with its
 * intent: from here on the object itself counts. */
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
