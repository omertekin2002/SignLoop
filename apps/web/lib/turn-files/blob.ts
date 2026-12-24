import { createHash, randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { runTransaction } from "@/lib/chat-runs/store";
import { findObject, getBlobAccess, getUploadCleanupKey, readObject, uploadObject } from "@/lib/object-storage";
import { isLeaseCurrent, lockHeldTurn } from "@/lib/chat-turns/lease";
import { TurnFencedError, type TurnLease } from "@/lib/chat-turns/types";
import { consumeUploadIntent } from "@/lib/server-db";
import { SHARING } from "./limits";

// Where a shared file over 64 KiB goes when this deployment has no R2: Vercel Blob, once per file.
// Nothing else of the workspace ever does (lib/python-workspace/ may not even name it).

export type BlobObject = { intent: string; key: string };
/** The version the object is for. Its id never changes, nor do its bytes. */
type Version = { id: string; size: number; digest: string };
type Claim = { intent: string; storageKey: string; objectKey: string | null };

/** How long an object waits for its version. An upload gives up after twenty seconds (object-storage.ts). */
const KEPT = "interval '1 hour'";
const MONTH = "date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date";

/** Uploads of this version whose objects nobody has bound or begun to delete, for a while longer. */
async function earlierUploads(db: VercelPoolClient, file: Version): Promise<Claim[]> {
  const { rows } = await db.query<Claim>(
    `WITH free AS (SELECT d.id FROM storage_deletions d JOIN chat_file_uploads u ON u.storage_deletion_id=d.id
         WHERE u.version_id=$1 AND d.lease_token IS NULL AND d.attempts=0 FOR UPDATE OF d),
       kept AS (UPDATE storage_deletions d SET available_at=now()+${KEPT} FROM free WHERE d.id=free.id RETURNING d.id)
     SELECT u.storage_deletion_id AS intent, u.storage_key AS "storageKey", u.object_key AS "objectKey"
     FROM kept JOIN chat_file_uploads u ON u.storage_deletion_id=kept.id ORDER BY u.object_key NULLS LAST, u.created_at`,
    [file.id],
  );
  return rows;
}

/**
 * Takes room for one upload before it starts: it counts from now on, as an upload of the month and with
 * its bytes, until it is bound or its object has been deleted. Its key is new, so its intent, which is
 * due long after any write has ended, covers this write and no other. Null when the month or the store
 * is full.
 */
async function claimUpload(db: VercelPoolClient, file: Version): Promise<Claim | null> {
  // One at a time for the whole service, so no two see the same last space.
  await db.query("SELECT pg_advisory_xact_lock(hashtext('signloop-blob-admission'))");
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
    `WITH intent AS (INSERT INTO storage_deletions(storage_key,available_at) VALUES ($1,now()+${KEPT}) RETURNING id)
     INSERT INTO chat_file_uploads(version_id,storage_deletion_id,storage_key,size_bytes,digest)
     SELECT $2,id,$3,$4,$5 FROM intent RETURNING storage_deletion_id AS intent`,
    [getUploadCleanupKey(storageKey), file.id, storageKey, file.size, file.digest],
  );
  return { intent: made[0]!.intent, storageKey, objectKey: null };
}

/** The object at a key, if it is there, whole and the same. Then its write has ended, and no other can
 * follow, because nothing is ever overwritten. */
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

/**
 * Saves the bytes of one shared file for the host that holds the turn. An object that an earlier host
 * finished is used; one whose write may still be under way is left to its intent. Null when there is no
 * room. Throws when the turn has another host.
 */
export async function storeInBlob(lease: TurnLease, file: Version, data: Buffer, mediaType: string, signal: AbortSignal): Promise<BlobObject | null> {
  if (getBlobAccess() !== "private") throw new Error("Private file storage required");
  const earlier = await runTransaction(async (db) => {
    await lockHeldTurn(db, lease);
    return earlierUploads(db, file);
  });
  for (const { intent, storageKey, objectKey } of earlier) {
    const key = objectKey ?? (await stagedObject(storageKey, file, signal));
    if (key) return { intent, key };
  }
  const claim = await runTransaction(async (db) => {
    await lockHeldTurn(db, lease);
    return claimUpload(db, file);
  });
  if (!claim) return null;
  const key = await uploadObject(claim.storageKey, data, mediaType, signal);
  const { rowCount } = await sql.query("UPDATE chat_file_uploads SET object_key=$2 WHERE storage_deletion_id=$1", [claim.intent, key]);
  if (!rowCount) {
    // Another host found it and bound it, or its clean-up has run already: then nothing would delete it.
    await sql.query(
      `INSERT INTO storage_deletions(storage_key,available_at) SELECT $1,now()
       WHERE NOT EXISTS (SELECT 1 FROM chat_file_objects WHERE backend='blob' AND storage_key=$2)`,
      [getUploadCleanupKey(claim.storageKey), key],
    );
    if (!(await isLeaseCurrent(lease))) throw new TurnFencedError();
    throw new Error("The upload arrived after its clean-up");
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
