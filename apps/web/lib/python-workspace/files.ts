import { randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { runTransaction } from "@/lib/chat-runs/store";
import { CONTRACT_TEXT_REVISION, consumeUploadIntent } from "@/lib/server-db";
import { lockWorkspaceAdmission } from "./ledger";
import { FILES } from "./limits";
import { contractPath, uploadPath } from "./paths";
import { digestOf, KEY_BYTES, objectKey, readVerified, workspaceStore } from "./store";

// The files of a chat's workspace (chat_workspace_files). Each version is a row that never changes.
// The newest one of a path is the file, unless it is a tombstone. An upload's bytes stay with the
// chat's own file, and a contract's text stays with the contract: a row here only names them, so
// neither can outlive its source.

type Db = Pick<VercelPoolClient, "query">;

export type WorkspaceFile = {
  id: string;
  path: string;
  name: string;
  revision: number;
  origin: "upload" | "download" | "source" | "contract" | "sandbox" | "display" | "log";
  mediaType: string;
  size: number;
  digest: string;
  private: boolean;
  displayOk: boolean;
  deleted: boolean;
  /** Its bytes can be read again after the machine is gone. */
  stored: boolean;
  createdAt: Date;
};
const COLUMNS = `f.id, f.path, f.display_name AS name, f.revision, f.origin, f.media_type AS "mediaType",
  f.size_bytes::float8 AS size, f.digest, f.private, f.display_ok AS "displayOk", f.deleted,
  f.sync_state='stored' AS stored, f.created_at AS "createdAt"`;

/** The newest version of every path, tombstones left out. */
export async function currentFiles(threadId: string, db: Db = sql): Promise<WorkspaceFile[]> {
  const { rows } = await db.query<WorkspaceFile>(
    `SELECT * FROM (SELECT DISTINCT ON (f.path) ${COLUMNS} FROM chat_workspace_files f WHERE f.thread_id=$1
       ORDER BY f.path, f.revision DESC) AS newest WHERE NOT deleted ORDER BY path`,
    [threadId],
  );
  return rows;
}

/** One version, only through its owner's own chat. */
export async function fileForOwner(
  owner: { userId: string; threadId: string },
  id: string,
): Promise<WorkspaceFile | null> {
  const { rows } = await sql.query<WorkspaceFile>(
    `SELECT ${COLUMNS} FROM chat_workspace_files f JOIN chat_threads t ON t.id=f.thread_id
     WHERE t.id=$1 AND t.user_id=$2 AND f.id=$3 AND NOT f.deleted`,
    [owner.threadId, owner.userId, id],
  );
  return rows[0] ?? null;
}

/**
 * A version's bytes, checked against the digest it was saved with. Null when they are gone: the
 * contract changed or was deleted, the object is missing, or the file was never kept.
 */
export async function readWorkspaceFile(id: string, signal?: AbortSignal): Promise<Buffer | null> {
  const { rows } = await sql.query<{
    size: number;
    digest: string;
    inline: Buffer | null;
    key: string | null;
    backend: string | null;
    contract: string | null;
    chatFile: { userId: string; threadId: string; id: string } | null;
  }>(
    `SELECT f.size_bytes::float8 AS size, f.digest, f.inline_data AS inline, o.storage_key AS key, o.backend,
       CASE WHEN f.origin='contract' THEN (SELECT c.text_content FROM contracts c
         WHERE c.id=f.source_contract_id AND c.user_id=t.user_id AND ${CONTRACT_TEXT_REVISION}=f.source_revision) END AS contract,
       CASE WHEN f.chat_file_id IS NOT NULL THEN jsonb_build_object('userId',t.user_id,'threadId',t.id,'id',f.chat_file_id) END AS "chatFile"
     FROM chat_workspace_files f JOIN chat_threads t ON t.id=f.thread_id
     LEFT JOIN chat_file_objects o ON o.version_id=f.object_id WHERE f.id=$1 AND NOT f.deleted`,
    [id],
  );
  const row = rows[0];
  if (!row) return null;
  let data: Buffer | null = row.inline;
  if (row.contract !== null) data = Buffer.from(row.contract);
  else if (row.chatFile) {
    const { getChatFileForUser } = await import("@/lib/server-db");
    const { userId, threadId, id: fileId } = row.chatFile;
    data = (await getChatFileForUser(userId, threadId, fileId))?.data ?? null;
  } else if (row.key && row.backend === "r2") {
    const store = workspaceStore();
    return store ? readVerified(store, row.key, row, signal) : null;
  }
  return data && data.length === row.size && digestOf(data) === row.digest ? data : null;
}

/** Names every file of the chat in the workspace. The caller holds the thread's lock. */
export async function linkUploads(db: Db, threadId: string) {
  const { rows } = await db.query<{ id: string; name: string }>(
    `SELECT f.id, f.filename AS name FROM chat_files f WHERE f.thread_id=$1
       AND NOT EXISTS (SELECT 1 FROM chat_workspace_files w WHERE w.chat_file_id=f.id)`,
    [threadId],
  );
  for (const { id, name } of rows)
    await db.query(
      `INSERT INTO chat_workspace_files(thread_id,path,display_name,revision,origin,chat_file_id,media_type,size_bytes,digest,private)
       SELECT thread_id,$2,filename,1,'upload',id,media_type,size_bytes,digest,true FROM chat_files WHERE id=$1
       ON CONFLICT (thread_id,path,revision) DO NOTHING`,
      [id, uploadPath(id, name)],
    );
}

export type AttachedContract = { id: string; revision: string; title: string; phrases: string[] };

/**
 * Names the owner's contracts in the workspace at the text they have now. Null when one is not
 * theirs. The caller holds the owner's and the thread's locks, which contract deletion needs too.
 */
export async function linkContracts(
  db: Db,
  owner: { userId: string; threadId: string },
  ids: readonly string[],
): Promise<AttachedContract[] | null> {
  const found: AttachedContract[] = [];
  for (const id of new Set(ids)) {
    const { rows } = await db.query<{ revision: string; title: string; size: number; digest: string; party: string | null; place: string | null }>(
      `SELECT ${CONTRACT_TEXT_REVISION} AS revision, title, octet_length(coalesce(text_content,''))::integer AS size,
         encode(digest(convert_to(coalesce(text_content,''),'UTF8'),'sha256'),'hex') AS digest,
         confirmed_party AS party, confirmed_jurisdiction AS place
       FROM contracts WHERE id=$1 AND user_id=$2 FOR SHARE`,
      [id, owner.userId],
    );
    const contract = rows[0];
    if (!contract || !contract.size || contract.size > FILES.fileBytes) return null;
    const { revision, title, size, digest, party, place } = contract;
    await db.query(
      `INSERT INTO chat_workspace_files(thread_id,path,display_name,revision,origin,source_contract_id,source_revision,media_type,size_bytes,digest,private)
       SELECT $1,$2,left($3,180),coalesce(max(revision),0)+1,'contract',$4,$5,'text/plain',$6,$7,true
       FROM chat_workspace_files WHERE thread_id=$1 AND path=$2
       HAVING coalesce((array_agg(source_revision ORDER BY revision DESC))[1],'')<>$5`,
      [owner.threadId, contractPath(id), title || "Contract", id, revision, size, digest],
    );
    found.push({ id, revision, title, phrases: [title, party ?? "", place ?? ""].filter(Boolean) });
  }
  return found;
}

/** A file read from a machine, ready to become a version. */
export type NewFile = {
  id: string;
  path: string;
  name: string;
  origin: "sandbox" | "display" | "log" | "download" | "source";
  mediaType: string;
  size: number;
  digest: string;
  displayOk: boolean;
  /** Null: it is only listed, because this deployment has no store. */
  content: { inline: Buffer } | { key: string; intent: string } | null;
};

export type SpaceLeft = { thread: number; total: number; files: number };

async function spaceLeft(db: Db, threadId: string): Promise<SpaceLeft> {
  const { rows } = await db.query<{ own: number; files: number; total: number }>(
    `SELECT (SELECT coalesce(sum(size_bytes),0) FROM chat_workspace_files WHERE thread_id=$1
         AND num_nonnulls(inline_data,object_id)=1)::float8 AS own,
       (SELECT count(DISTINCT path) FROM chat_workspace_files WHERE thread_id=$1)::integer AS files,
       ((SELECT coalesce(sum(size_bytes),0) FROM chat_file_objects WHERE backend='r2')
         + (SELECT coalesce(sum(${KEY_BYTES("storage_key")}),0) FROM storage_deletions WHERE backend='r2'))::float8 AS total`,
    [threadId],
  );
  const { own, files, total } = rows[0]!;
  return {
    thread: FILES.threadBytes - own,
    total: FILES.totalBytes - total,
    files: FILES.perThread - files,
  };
}

export type Candidate = { path: string; size: number };
export const NO_SPACE = "no_space";

/**
 * Decides which files there is room for, and reserves an object key for each large one with a
 * clean-up intent. The intent counts against the total from this moment, so two chats cannot both
 * take the last of it. Whatever is not saved afterwards is deleted by that intent. `staged`: the
 * file is stored a second time until it is whole, so there must be room for both.
 */
export async function reserveSpace<T extends Candidate>(
  threadId: string,
  files: readonly T[],
  staged?: (object: { key: string; intent: string }, size: number) => string[],
): Promise<{ taken: (T & { object: { key: string; intent: string } | null })[]; refused: T[] }> {
  return runTransaction(async (db) => {
    await lockWorkspaceAdmission(db);
    const left = await spaceLeft(db, threadId);
    const { rows } = await db.query<{ path: string }>(
      "SELECT DISTINCT path FROM chat_workspace_files WHERE thread_id=$1 AND path=ANY($2::text[])",
      [threadId, files.map(({ path }) => path)],
    );
    const known = new Set(rows.map(({ path }) => path));
    const taken: (T & { object: { key: string; intent: string } | null })[] = [];
    const refused: T[] = [];
    for (const file of files) {
      const large = file.size > FILES.inlineBytes;
      if (
        file.size > left.thread ||
        (large && file.size * (staged ? 2 : 1) > left.total) ||
        (!known.has(file.path) && left.files < 1)
      ) {
        refused.push(file);
        continue;
      }
      left.thread -= file.size;
      if (!known.has(file.path)) left.files -= 1;
      if (large) left.total -= file.size * (staged ? 2 : 1);
      const object = large ? await reserveObject(db, file.size) : null;
      if (object && staged)
        await db.query(
          "INSERT INTO storage_deletions(storage_key,backend,available_at) SELECT key,'r2',now()+interval '1 hour' FROM unnest($1::text[]) AS key",
          [staged(object, file.size)],
        );
      taken.push({ ...file, object });
    }
    return { taken, refused };
  });
}

async function reserveObject(db: Db, size: number) {
  const key = objectKey(size);
  const { rows } = await db.query<{ id: string }>(
    "INSERT INTO storage_deletions(storage_key,backend,available_at) VALUES ($1,'r2',now()+interval '1 hour') RETURNING id",
    [key],
  );
  return { key, intent: rows[0]!.id };
}

/** Adds versions in the caller's transaction, which holds the thread's lock. */
export async function insertFiles(
  db: VercelPoolClient,
  threadId: string,
  files: readonly NewFile[],
  about: { cellId?: string; private: boolean },
) {
  for (const file of files) {
    const { content } = file;
    const object = content && "key" in content ? content : null;
    if (object) {
      await consumeUploadIntent(db, object.intent);
      await db.query(
        "INSERT INTO chat_file_objects(version_id,thread_id,storage_key,size_bytes,digest,backend) VALUES ($1,$2,$3,$4,$5,'r2')",
        [file.id, threadId, object.key, file.size, file.digest],
      );
    }
    await db.query(
      `INSERT INTO chat_workspace_files(id,thread_id,path,display_name,revision,origin,object_id,inline_data,cell_id,media_type,size_bytes,digest,private,display_ok,sync_state)
       SELECT $1,$2,$3,$4,coalesce(max(revision),0)+1,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14
       FROM chat_workspace_files WHERE thread_id=$2 AND path=$3`,
      [
        file.id,
        threadId,
        file.path,
        file.name,
        file.origin,
        object ? file.id : null,
        content && "inline" in content ? content.inline : null,
        about.cellId ?? null,
        file.mediaType,
        file.size,
        file.digest,
        about.private,
        file.displayOk,
        content ? "stored" : "unsynced",
      ],
    );
  }
}

const EMPTY_DIGEST = digestOf(Buffer.alloc(0));
/** Marks paths as deleted. Earlier versions stay. */
export async function removeFiles(
  db: Db,
  threadId: string,
  paths: readonly string[],
  about: { cellId?: string },
) {
  await db.query(
    `INSERT INTO chat_workspace_files(id,thread_id,path,display_name,revision,origin,cell_id,media_type,size_bytes,digest,private,deleted)
     SELECT gen_random_uuid(),thread_id,path,display_name,revision+1,origin,$3,media_type,0,$4,private,true
     FROM (SELECT DISTINCT ON (path) * FROM chat_workspace_files WHERE thread_id=$1 AND path=ANY($2::text[])
       ORDER BY path, revision DESC) AS newest WHERE NOT deleted AND origin='sandbox'`,
    [threadId, paths, about.cellId ?? null, EMPTY_DIGEST],
  );
}

/** What a new segment's check of outside requests starts with, because results replay without it: the
 * text of recent private files, and the names of the contracts that were attached. */
export async function workspaceSeeds(threadId: string): Promise<{ texts: string[]; phrases: string[] }> {
  const { rows } = await sql.query<{ text: Buffer | null; name: string | null }>(
    `(SELECT inline_data AS text, NULL AS name FROM chat_workspace_files WHERE thread_id=$1 AND private AND NOT deleted
        AND origin='sandbox' AND inline_data IS NOT NULL
        AND (media_type LIKE 'text/%' OR media_type IN ('application/json','application/xml')) ORDER BY created_at DESC LIMIT 40)
     UNION ALL (SELECT DISTINCT NULL::bytea, display_name FROM chat_workspace_files WHERE thread_id=$1 AND origin='contract' AND NOT deleted)`,
    [threadId],
  );
  return {
    texts: rows.flatMap(({ text }) => (text ? [text.toString("utf8")] : [])),
    phrases: rows.flatMap(({ name }) => (name ? [name] : [])),
  };
}

/** Files that existed only on a machine that has ended. */
export const forgetUnsynced = (db: Db, threadId: string) =>
  db.query(
    "UPDATE chat_workspace_files SET sync_state='missing' WHERE thread_id=$1 AND sync_state='unsynced'",
    [threadId],
  );

export const newFileId = () => randomUUID();
