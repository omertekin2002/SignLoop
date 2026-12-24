import { extname } from "node:path";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { savedChatFile, type ChatFileInfo, type FileCheck } from "@/lib/chat-files-constants";
import type { GeneratedChatFile } from "@/lib/chat-file-generation";
import { FILES_CONTRACT } from "@/lib/chat-runs/runtime-fence";
import { uploadPath } from "@/lib/python-workspace/paths";
import { TurnError, type TurnLease } from "@/lib/chat-turns/types";
import { SHARING } from "./limits";

// The versions of the files a chat's replies made. Each is a row of chat_files, which never changes,
// with what else is known about it in chat_shared_files. The versions of one file share a file_id. A
// file from the workspace keeps the id of its workspace version, so both name one stored object, and
// sharing the same version twice finds the first.

type Db = Pick<VercelPoolClient, "query">;

export type FileVersion = ChatFileInfo & { fileId: string; version: number; createdAt: string };

const COLUMNS = `f.id, f.file_id AS "fileId", f.filename AS name, f.media_type AS "mediaType", f.size_bytes AS size,
  f.warning, f.revision AS version, s.base_revision AS "basedOn", s.state AS check, f.created_at AS "createdAt"`;
type Row = Omit<FileVersion, "warning" | "basedOn" | "check" | "createdAt"> & {
  warning: string | null;
  basedOn: number | null;
  check: FileCheck | null;
  createdAt: Date;
};
const described = (row: Row, threadId: string): ChatFileInfo =>
  savedChatFile(
    {
      ...row,
      warning: row.warning ?? undefined,
      basedOn: row.basedOn ?? undefined,
      check: row.check ?? undefined,
    },
    threadId,
  );

/** What one reply made, in order. */
export async function filesOfRun(threadId: string, runId: string, db: Db = sql): Promise<ChatFileInfo[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM chat_shared_files s JOIN chat_files f ON f.id=s.id
     WHERE s.thread_id=$1 AND s.run_id=$2 ORDER BY f.created_at, f.id`,
    [threadId, runId],
  );
  return rows.map((row) => described(row, threadId));
}

/** Every version of every file a reply made or changed, the owner's own first version included. */
export async function versionsForOwner(userId: string, threadId: string): Promise<FileVersion[]> {
  const { rows } = await sql.query<Row>(
    `SELECT ${COLUMNS} FROM chat_files f JOIN chat_threads t ON t.id=f.thread_id
     LEFT JOIN chat_shared_files s ON s.id=f.id
     WHERE t.id=$1 AND t.user_id=$2 AND f.file_id IN (SELECT c.file_id FROM chat_files c
       JOIN chat_shared_files o ON o.id=c.id WHERE c.thread_id=$1)
     ORDER BY f.file_id, f.revision DESC`,
    [threadId, userId],
  );
  return rows.map((row) => ({
    ...described(row, threadId),
    fileId: row.fileId,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
  }));
}

/**
 * The exact versions a message names, in its order, and a place for each in the workspace, so code can
 * read an older one too. The caller holds the thread's lock. `lenient` leaves out one that has gone since
 * the message was written.
 */
export async function resolveRefs(
  db: Db,
  threadId: string,
  refs: readonly { id: string; version?: number }[],
  { lenient = false } = {},
): Promise<ChatFileInfo[]> {
  if (!refs.length) return [];
  if (refs.length > SHARING.refs) throw new TurnError("invalid");
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM chat_files f JOIN chat_shared_files s ON s.id=f.id
     WHERE f.thread_id=$1 AND f.id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],f.id)`,
    [threadId, refs.map(({ id }) => id)],
  );
  const wrong = refs.some(({ id, version }) => {
    const row = rows.find((item) => item.id === id.toLowerCase());
    return !row || (version !== undefined && row.version !== version);
  });
  if (wrong && !lenient) throw new TurnError("invalid");
  for (const { id, name } of rows)
    await db.query(
      `INSERT INTO chat_workspace_files(thread_id,path,display_name,revision,origin,chat_file_id,media_type,size_bytes,digest,private)
       SELECT f.thread_id,$2,f.filename,1,'upload',f.id,f.media_type,f.size_bytes,f.digest,s.private
       FROM chat_files f JOIN chat_shared_files s ON s.id=f.id WHERE f.id=$1
       ON CONFLICT (thread_id,path,revision) DO NOTHING`,
      [id, uploadPath(id, name)],
    );
  return rows.map((row) => described(row, threadId));
}

/** Whether any of these files was made by a reply: its text may quote what that reply had read. */
export async function includesShared(threadId: string, ids: readonly string[]): Promise<boolean> {
  if (!ids.length) return false;
  const { rowCount } = await sql.query("SELECT 1 FROM chat_shared_files WHERE thread_id=$1 AND id=ANY($2::uuid[]) LIMIT 1", [threadId, ids]);
  return Boolean(rowCount);
}

/** Every version its owner's messages named in this turn. */
async function namedIn(db: Db, runId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT v->>'id' AS id FROM chat_runs r, jsonb_array_elements(coalesce(r.input_json->'refs','[]')) AS v WHERE r.id=$1
     UNION SELECT v->>'id' FROM chat_turn_inbox i, jsonb_array_elements(i.artifact_refs) AS v WHERE i.run_id=$1`,
    [runId],
  );
  return rows.map(({ id }) => id);
}

export type NewVersion = {
  id: string;
  name: string;
  mediaType: string;
  text: string;
  warning?: string;
  /** Null for a file the server wrote. */
  path: string | null;
  private: boolean;
  active: boolean;
  /** The version it was changed from, as its maker says. */
  basedOn?: string;
  /** Inline bytes, or an object already saved under this id. */
  content: { data: Buffer } | { size: number; digest: string };
};

/** Why a file cannot become a version, in words the model can act on. */
export class VersionError extends Error {}

const endingOf = (name: string) => extname(name).toLowerCase();
const sameName = (a: string, b: string) =>
  a.normalize("NFKC").toLowerCase() === b.normalize("NFKC").toLowerCase();

type Known = { id: string; fileId: string; revision: number; name: string; path: string | null; runId: string | null };

/**
 * Which file a new version belongs to and what it was changed from. A maker who says so is believed, as
 * long as that is the newest version, one its owner named, or one of this reply. Otherwise a file with
 * the same path or name goes on, from the version its owner named, or else from the newest.
 */
export function placeVersion(
  known: readonly Known[],
  file: { name: string; path: string | null; basedOn?: string },
  about: { runId: string; named: readonly string[] },
): { fileId: string; base: number; revision: number } | null {
  const ending = endingOf(file.name);
  const alike = known.filter(({ name }) => endingOf(name) === ending);
  const newest = (fileId: string) =>
    known.filter((item) => item.fileId === fileId).reduce((a, b) => (b.revision > a.revision ? b : a));
  const from = (base: Known) => ({ fileId: base.fileId, base: base.revision, revision: newest(base.fileId).revision + 1 });
  if (file.basedOn) {
    const base = known.find(({ id }) => id === file.basedOn);
    if (!base)
      throw new VersionError("basedOn names no file of this chat. Use the id a file was shared or attached with, or leave it out.");
    // A file of another type is a new file, whatever it was made from.
    if (!alike.includes(base)) return null;
    const head = newest(base.fileId);
    if (base.id !== head.id && !about.named.includes(base.id) && base.runId !== about.runId)
      throw new VersionError(
        `${base.name} has a newer version ${head.revision} (id ${head.id}), and the user did not ask to go back. Start from that one and share again.`,
      );
    return from(base);
  }
  const same =
    alike.find(({ path }) => path !== null && path === file.path) ??
    alike.find(({ name }) => sameName(name, file.name));
  if (!same) return null;
  const head = newest(same.fileId);
  if (head.runId === about.runId) return from(head);
  return from(alike.find(({ id, fileId }) => fileId === same.fileId && about.named.includes(id)) ?? head);
}

/** Adds a version. The caller holds the turn's lock and has saved the object, if there is one. */
export async function insertVersion(
  db: Db,
  run: Pick<TurnLease, "id" | "threadId">,
  file: NewVersion,
): Promise<ChatFileInfo> {
  const { rows: known } = await db.query<Known>(
    `SELECT f.id, f.file_id AS "fileId", f.revision, f.filename AS name, s.path, s.run_id AS "runId"
     FROM chat_files f LEFT JOIN chat_shared_files s ON s.id=f.id WHERE f.thread_id=$1 ORDER BY f.created_at DESC, f.revision DESC`,
    [run.threadId],
  );
  const place = placeVersion(known, file, { runId: run.id, named: await namedIn(db, run.id) });
  const inline = "data" in file.content ? file.content.data : null;
  const object = "data" in file.content ? null : file.content;
  const picture = file.mediaType.startsWith("image/");
  await db.query(
    `INSERT INTO chat_files(id,thread_id,filename,media_type,file_data,text_content,warning,file_id,revision,object_size,object_digest)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      file.id,
      run.threadId,
      file.name,
      file.mediaType,
      inline,
      // A picture has no text, and an inline document may not have none.
      picture ? "" : file.text.trim() ? file.text : " ",
      file.warning ?? null,
      place?.fileId ?? file.id,
      place?.revision ?? 1,
      object?.size ?? null,
      object?.digest ?? null,
    ],
  );
  await db.query(
    "INSERT INTO chat_shared_files(id,thread_id,run_id,path,base_revision,private,active) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [file.id, run.threadId, run.id, file.path, place?.base ?? null, file.private, file.active],
  );
  await db.query("UPDATE chat_runs SET required_contract=greatest(required_contract,$2::integer) WHERE id=$1", [
    run.id,
    FILES_CONTRACT,
  ]);
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM chat_files f JOIN chat_shared_files s ON s.id=f.id WHERE f.id=$1`,
    [file.id],
  );
  return described(rows[0]!, run.threadId);
}

/** A file the server wrote for create_file, saved with the step that made it. */
export const insertHostFile = (
  db: Db,
  run: Pick<TurnLease, "id" | "threadId">,
  file: GeneratedChatFile,
  isPrivate: boolean,
) =>
  insertVersion(
    db,
    run,
    {
      id: file.id,
      name: file.name,
      mediaType: file.mediaType,
      text: file.text,
      path: null,
      private: isPrivate,
      active: false,
      content: { data: Buffer.from(file.data, "base64") },
    },
  );

/**
 * What becomes of a reply's files when it ends: those that passed their check are `checked`, the rest
 * are not. One that could hold code stays marked as such. Returns them as the reply keeps them.
 */
export async function settleFiles(
  db: Db,
  run: { id: string; threadId: string },
  passed: readonly string[],
): Promise<ChatFileInfo[]> {
  await db.query(
    `UPDATE chat_shared_files SET state=CASE WHEN active THEN 'untrusted' WHEN id=ANY($2::uuid[]) THEN 'checked' ELSE 'unchecked' END
     WHERE run_id=$1 AND state='draft'`,
    [run.id, passed],
  );
  return filesOfRun(run.threadId, run.id, db);
}
