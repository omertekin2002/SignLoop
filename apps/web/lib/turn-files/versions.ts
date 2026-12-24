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
 * read an older one too. The caller holds the thread's lock. One that has gone since the message was
 * written is never left out: its owner chose it, and nothing else may take its place.
 */
export async function resolveRefs(
  db: Db,
  threadId: string,
  refs: readonly { id: string; version?: number }[],
): Promise<ChatFileInfo[]> {
  if (!refs.length) return [];
  if (refs.length > SHARING.refs) throw new TurnError("invalid");
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM chat_files f JOIN chat_shared_files s ON s.id=f.id
     WHERE f.thread_id=$1 AND f.id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],f.id)`,
    [threadId, refs.map(({ id }) => id)],
  );
  for (const { id, version } of refs) {
    const row = rows.find((item) => item.id === id.toLowerCase());
    if (!row) throw new TurnError("version_gone");
    if (version !== undefined && row.version !== version) throw new TurnError("invalid");
  }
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

/** The newest content of every path of the workspace, also of one that code has deleted since. */
export async function newestContents(threadId: string): Promise<{ id: string; path: string }[]> {
  const { rows } = await sql.query<{ id: string; path: string }>(
    "SELECT DISTINCT ON (path) id, path FROM chat_workspace_files WHERE thread_id=$1 AND NOT deleted ORDER BY path, revision DESC",
    [threadId],
  );
  return rows;
}

/** How many versions a chat's replies have made. */
export async function countShared(threadId: string, db: Db = sql): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::integer AS n FROM chat_shared_files WHERE thread_id=$1", [threadId]);
  return rows[0]!.n;
}

/** Every version its owner's messages named in this turn, and in those it goes on from ("Keep working",
 * "Think longer"), which are still about the same thing. */
async function chosenIn(db: Db, runId: string): Promise<{ runs: string[]; named: string[] }> {
  const { rows } = await db.query<{ runs: string[]; named: string[] | null }>(
    `WITH RECURSIVE line AS (
       SELECT id, thread_id, input_json FROM chat_runs WHERE id=$1
       UNION SELECT r.id, r.thread_id, r.input_json FROM line JOIN chat_runs r ON r.id::text=line.input_json->>'continues' AND r.thread_id=line.thread_id)
     SELECT (SELECT array_agg(id::text) FROM line) AS runs, (SELECT array_agg(DISTINCT id) FROM (
       SELECT v->>'id' AS id FROM line, jsonb_array_elements(coalesce(line.input_json->'refs','[]')) AS v
       UNION SELECT v->>'id' FROM chat_turn_inbox i JOIN line ON line.id=i.run_id, jsonb_array_elements(i.artifact_refs) AS v) AS ids) AS named`,
    [runId],
  );
  return { runs: rows[0]?.runs ?? [runId], named: rows[0]?.named ?? [] };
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

export const FULL = `This chat has reached its limit of ${SHARING.perThread} shared files. The user can start a new chat.`;

/** Why a file cannot become a version, in words the model can act on. */
export class VersionError extends Error {}

const endingOf = (name: string) => extname(name).toLowerCase();
const sameName = (a: string, b: string) =>
  a.normalize("NFKC").toLowerCase() === b.normalize("NFKC").toLowerCase();

type Known = {
  id: string;
  fileId: string;
  revision: number;
  /** The version it was changed from. */
  base: number | null;
  name: string;
  path: string | null;
  runId: string | null;
};

/**
 * Which file a new version belongs to and what it was changed from. Where its owner chose a version of
 * that file, only that one counts, or one this reply made from it. Without a choice a maker who names a
 * version is believed, as long as it is the newest or one of this reply; otherwise a file with the same
 * path or name goes on from the newest.
 */
export function placeVersion(
  known: readonly Known[],
  file: { name: string; path: string | null; basedOn?: string },
  /** This reply, with those it goes on from, and what their owner chose. */
  about: { runs: readonly string[]; named: readonly string[] },
): { fileId: string; base: number; revision: number } | null {
  const ending = endingOf(file.name);
  const alike = known.filter(({ name }) => endingOf(name) === ending);
  const newest = (fileId: string) =>
    known.filter((item) => item.fileId === fileId).reduce((a, b) => (b.revision > a.revision ? b : a));
  const own = (item: Known) => item.runId !== null && about.runs.includes(item.runId);
  const chosen = (fileId: string) => known.filter((item) => item.fileId === fileId && about.named.includes(item.id));
  /** What its owner chose, or what this reply made from that, step by step. */
  const follows = (item: Known): boolean => {
    let at: Known | undefined = item;
    while (at && !about.named.includes(at.id)) {
      const { base, revision }: Known = at;
      if (!own(at) || base === null || base >= revision) return false;
      at = known.find((other) => other.fileId === item.fileId && other.revision === base);
    }
    return Boolean(at);
  };
  const from = (base: Known) => ({ fileId: base.fileId, base: base.revision, revision: newest(base.fileId).revision + 1 });
  if (file.basedOn) {
    const base = known.find(({ id }) => id === file.basedOn);
    if (!base)
      throw new VersionError("basedOn names no file of this chat. Use the id a file was shared or attached with, or leave it out.");
    // A file of another type is a new file, whatever it was made from.
    if (!alike.includes(base)) return null;
    const wanted = chosen(base.fileId);
    if (wanted.length && !follows(base))
      throw new VersionError(
        `The user chose ${wanted.map(({ name, revision, id }) => `${name} version ${revision} (id ${id})`).join(" or ")} for this. Work from that version, not from version ${base.revision}, and share the result with its id as basedOn.`,
      );
    const head = newest(base.fileId);
    if (!wanted.length && base.id !== head.id && !own(base))
      throw new VersionError(
        `${base.name} has a newer version ${head.revision} (id ${head.id}), and the user did not ask to go back. Start from that one and share again.`,
      );
    return from(base);
  }
  const atPath = alike.filter(({ path }) => path !== null && path === file.path);
  const byName = alike.filter(({ name }) => sameName(name, file.name));
  // Two files can share a name. The one its owner chose is meant.
  const same = [...atPath, ...byName].find(({ fileId }) => chosen(fileId).length) ?? atPath[0] ?? byName[0];
  if (!same) return null;
  const head = newest(same.fileId);
  const wanted = chosen(same.fileId);
  return from(!wanted.length || (own(head) && follows(head)) ? head : wanted.reduce((a, b) => (b.revision > a.revision ? b : a)));
}

/** Adds a version. The caller holds the turn's lock and has saved the object, if there is one. */
export async function insertVersion(
  db: Db,
  run: Pick<TurnLease, "id" | "threadId">,
  file: NewVersion,
): Promise<ChatFileInfo> {
  const { rows: known } = await db.query<Known & { shared: boolean }>(
    `SELECT s.id IS NOT NULL AS shared, f.id, f.file_id AS "fileId", f.revision, s.base_revision AS base, f.filename AS name, s.path, s.run_id AS "runId"
     FROM chat_files f LEFT JOIN chat_shared_files s ON s.id=f.id WHERE f.thread_id=$1 ORDER BY f.created_at DESC, f.revision DESC`,
    [run.threadId],
  );
  if (known.filter(({ shared }) => shared).length >= SHARING.perThread) throw new VersionError(FULL);
  const place = placeVersion(known, file, await chosenIn(db, run.id));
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
