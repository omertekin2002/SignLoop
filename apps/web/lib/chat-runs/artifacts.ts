import { randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { ensureSchema } from "@/lib/server-db";
import { chatFileName } from "@/lib/chat-files-shared";
import type { GeneratedChatFile } from "@/lib/chat-file-generation";
import { canonicalDigest, digest, RunError } from "./store";
import type {
  FileRef,
  Proposal,
  RunAction,
  RunRow,
  SourceCapture,
} from "./types";

type Scope = Pick<RunRow, "userId" | "threadId" | "id">;
const selector = `JOIN chat_runs r ON r.id=a.run_id JOIN chat_threads t ON t.id=r.thread_id
  WHERE t.user_id=$1 AND t.id=$2 AND r.id=$3`;
const args = (run: Scope) => [run.userId, run.threadId, run.id];

export async function getActions(run: Scope, batch?: number) {
  await ensureSchema();
  const result = await sql.query<RunAction>(
    `SELECT a.id,a.goal_version AS "goalVersion",a.batch,a.ordinal,a.call_id AS "callId",a.tool,
      a.input_json AS input,a.digest,a.effect,a.state,a.result_json AS result,a.receipt_json AS receipt
     FROM chat_run_actions a ${selector} AND ($4::integer IS NULL OR a.batch=$4)
     ORDER BY a.batch,a.ordinal`,
    [...args(run), batch ?? null],
  );
  return result.rows;
}

export async function readSources(run: Scope) {
  await ensureSchema();
  const result = await sql.query<SourceCapture>(
    `SELECT a.id, a.action_id AS "actionId",a.source_url AS url,a.title,a.status,a.passage,a.digest
      FROM chat_run_sources a ${selector} ORDER BY a.captured_at,a.id`,
    args(run),
  );
  return result.rows;
}

const FILE_COLUMNS = `a.id,a.file_id AS "fileId",a.revision,a.digest,a.filename AS name,
  a.media_type AS "mediaType",octet_length(a.file_data) AS size`;
export async function latestDrafts(run: Scope) {
  await ensureSchema();
  const result = await sql.query<FileRef>(
    `SELECT DISTINCT ON (a.file_id) ${FILE_COLUMNS} FROM chat_run_files a ${selector}
     ORDER BY a.file_id,a.revision DESC`,
    args(run),
  );
  return result.rows;
}
export type Draft = FileRef & { data: Buffer; text: string };
export async function openDraft(run: Scope, id: string): Promise<Draft | null> {
  await ensureSchema();
  const { rows } = await sql.query<Draft>(
    `SELECT ${FILE_COLUMNS},a.file_data AS data,a.text_content AS text FROM chat_run_files a ${selector}
      AND a.id=$4`,
    [...args(run), id],
  );
  const file = rows[0];
  if (!file) return null;
  if (digest(file.data) !== file.digest) throw new RunError("unverified");
  return file;
}

export type NewDraft = {
  file: GeneratedChatFile;
  fileId?: string;
  expectedRevision?: number;
};
export type NewCapture = Omit<SourceCapture, "actionId" | "digest">;

export async function saveProposals(
  db: VercelPoolClient,
  run: RunRow,
  proposals: Proposal[],
) {
  if (
    !proposals.length ||
    proposals.length > 16 ||
    new Set(proposals.map((a) => a.callId)).size !== proposals.length
  )
    throw new RunError("invalid");
  const values = proposals.map((action, i) => ({
    ordinal: i,
    call_id: action.callId,
    tool: action.tool,
    input_json: action.input,
    digest: canonicalDigest([action.tool, action.input]),
    effect: action.effect,
    state:
      action.effect === "local" || action.effect === "external"
        ? "proposed"
        : "pending",
  }));
  await db.query(
    `INSERT INTO chat_run_actions(run_id,goal_version,batch,ordinal,call_id,tool,input_json,digest,effect,state)
    SELECT $1,$2,$3,p.* FROM jsonb_to_recordset($4) AS p(ordinal integer,call_id text,tool text,input_json jsonb,digest text,effect text,state text)`,
    [run.id, run.goalVersion, run.generation, JSON.stringify(values)],
  );
}

export async function saveCapture(
  db: VercelPoolClient,
  run: RunRow,
  actionId: string,
  source: NewCapture,
) {
  await db.query(
    `INSERT INTO chat_run_sources(run_id,action_id,id,source_url,title,passage,status,digest)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      run.id,
      actionId,
      source.id,
      source.url,
      source.title,
      source.passage,
      source.status,
      digest(source.passage),
    ],
  );
}

/** Called only inside the operation transaction, after locking the run. A revision
 * can only be appended to the precise file the worker opened. */
export async function saveDraft(
  db: VercelPoolClient,
  run: RunRow,
  draft: NewDraft,
) {
  const { file, expectedRevision } = draft;
  const data = Buffer.from(file.data, "base64");
  const fileId = draft.fileId ?? randomUUID();
  if (file.name !== chatFileName(file.name) || file.size !== data.byteLength)
    throw new RunError("invalid");
  const { rows } = await db.query<{ revision: number }>(
    "SELECT revision FROM chat_run_files WHERE run_id=$1 AND file_id=$2 ORDER BY revision DESC LIMIT 1",
    [run.id, fileId],
  );
  if (rows[0]?.revision !== expectedRevision) throw new RunError("stale");
  const revision = (expectedRevision ?? 0) + 1;
  await db.query(
    `INSERT INTO chat_run_files(id,run_id,file_id,revision,filename,media_type,file_data,text_content)
      VALUES($1,$2,$3,$4,$5,$6,decode($7,'base64'),$8)`,
    [
      file.id,
      run.id,
      fileId,
      revision,
      file.name,
      file.mediaType,
      file.data,
      file.text,
    ],
  );
  return {
    id: file.id,
    fileId,
    revision,
    digest: digest(data),
    name: file.name,
    mediaType: file.mediaType,
    size: data.byteLength,
  };
}

/** The inspected bytes and their names are copied directly under the same locks as
 * the final messages. A verification of revision N cannot publish revision N+1. */
export async function promoteFiles(
  db: VercelPoolClient,
  run: RunRow,
  refs: FileRef[],
) {
  if (
    refs.length > 2 ||
    new Set(refs.map((f) => f.fileId)).size !== refs.length
  )
    throw new RunError("unverified");
  if (!refs.length) return;
  const count = await db.query<{ n: number }>(
    "SELECT count(*)::integer AS n FROM chat_files WHERE thread_id=$1",
    [run.threadId],
  );
  if (count.rows[0]!.n + refs.length > 100) throw new RunError("capacity");
  for (const f of refs) {
    const { rowCount } = await db.query(
      `INSERT INTO chat_files(id,thread_id,filename,media_type,file_data,text_content)
     SELECT a.id,$2,a.filename,a.media_type,a.file_data,a.text_content FROM chat_run_files a ${selector}
      AND a.id=$4 AND a.digest=$5 AND a.file_id=$6 AND a.revision=$7 AND a.filename=$8 AND a.media_type=$9
      AND octet_length(a.file_data)=$10 AND NOT EXISTS (SELECT 1 FROM chat_run_files b
        WHERE b.run_id=r.id AND b.file_id=a.file_id AND b.revision>a.revision)`,
      [
        ...args(run),
        f.id,
        f.digest,
        f.fileId,
        f.revision,
        f.name,
        f.mediaType,
        f.size,
      ],
    );
    if (!rowCount) throw new RunError("unverified");
  }
}
