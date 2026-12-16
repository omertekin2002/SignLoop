import { ACTION_COLUMNS } from "./approvals";
import { randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import {
  bindChatObject,
  loadChatBytes,
  type FileBytes,
  type StagedChatObject,
} from "@/lib/chat-file-storage";
import { ensureSchema } from "@/lib/server-db";
import { chatFileName } from "@/lib/chat-files-shared";
import type { GeneratedChatFile } from "@/lib/chat-file-generation";
import { canonicalDigest, digest, RunError, ELIGIBLE_TASK_FILE } from "./store";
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
/** The owner scope every run-rooted read uses: append it after `FROM <table> a`, pass
 * `ownedRunArgs(run)` as $1-$3, and number further parameters from $4. */
export const OWNED_RUN = selector;
export const ownedRunArgs = args;

export async function getActions(run: Scope, batch?: number) {
  await ensureSchema();
  const result = await sql.query<RunAction>(
    `SELECT ${ACTION_COLUMNS}
     FROM chat_run_actions a ${selector} AND ($4::integer IS NULL OR a.batch=$4)
     ORDER BY a.batch,a.ordinal`,
    [...args(run), batch ?? null],
  );
  return result.rows;
}

export async function readSources(run: Scope): Promise<SourceCapture[]> {
  await ensureSchema();
  const result = await sql.query<SourceCapture>(
    `SELECT a.id, a.action_id AS "actionId",a.source_url AS url,a.title,a.status,a.passage,a.digest,
      a.browser_state AS "browserState",a.screenshot_digest AS "screenshotDigest",
      a.browser_session AS "browserSession",a.browser_location AS "browserLocation",
      a.browser_steps AS "browserSteps"
      FROM chat_run_sources a ${selector} ORDER BY a.captured_at,a.id`,
    args(run),
  );
  // Keys are added only when set, so a capture without a browser session reads exactly as it did
  // before migration 043 (evidence digests and prompts stay byte-identical).
  return result.rows.map(
    ({
      browserState,
      screenshotDigest,
      browserSession,
      browserLocation,
      browserSteps,
      ...source
    }) => ({
      ...source,
      ...(browserState && screenshotDigest
        ? { browserState, screenshotDigest }
        : {}),
      ...(browserSession
        ? { browserSession, browserLocation, browserSteps }
        : {}),
    }),
  );
}

const FILE_COLUMNS = `a.id,a.file_id AS "fileId",a.revision,a.digest,a.filename AS name,
  a.media_type AS "mediaType",a.size_bytes AS size`;
export type SavedVersion = FileRef & {
  latest: boolean;
  external: boolean;
  generated: boolean;
};
/** An owner can reopen any selected immutable download. Only the current head
 * can receive a follow-up edit. The picker defaults to the heads. */
export async function savedVersions(
  userId: string,
  threadId: string,
  ids?: readonly string[],
) {
  if (ids && !ids.length) return [];
  await ensureSchema();
  const result = await sql.query<SavedVersion>(
    `SELECT ${FILE_COLUMNS}, a.object_digest IS NOT NULL AS external,
     EXISTS (SELECT 1 FROM chat_messages m WHERE m.thread_id=t.id AND m.role='assistant'
       AND m.metadata_json->'files' @> jsonb_build_array(jsonb_build_object('id',a.id))) AS generated, NOT EXISTS (
       SELECT 1 FROM chat_files b WHERE b.thread_id=t.id AND b.file_id=a.file_id AND b.revision>a.revision
     ) AS latest FROM chat_files a JOIN chat_threads t ON t.id=a.thread_id
     WHERE t.user_id=$1 AND t.id=$2 AND ${ELIGIBLE_TASK_FILE}
       AND ($3::uuid[] IS NULL OR a.id=ANY($3))
     ORDER BY a.created_at DESC,a.id LIMIT 100`,
    [userId, threadId, ids ? [...ids] : null],
  );
  return result.rows;
}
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
  const { rows } = await sql.query<FileRef & FileBytes & { text: string }>(
    `SELECT ${FILE_COLUMNS},a.file_data AS data,a.text_content AS text,
     (SELECT o.storage_key FROM chat_file_objects o WHERE o.version_id=a.id AND o.thread_id=t.id) AS "storageKey"
     FROM chat_run_files a ${selector}
      AND a.id=$4`,
    [...args(run), id],
  );
  const file = rows[0];
  if (!file) return null;
  const { storageKey: _key, ...draft } = file;
  const data = await loadChatBytes(file);
  if (!data) throw new RunError("unverified");
  return { ...draft, data };
}

export type NewDraft = {
  file: GeneratedChatFile;
  fileId?: string;
  expectedRevision?: number;
  expectedVersion?: string;
  object?: StagedChatObject;
};
/** A capture to save. A browser session's capture also sets `browserSession` (the
 * `browser_open` action's ID), `browserLocation` and `browserSteps` (1-9 entries), all three or
 * none (043's `chat_browser_session` check). */
export type NewCapture = Omit<
  SourceCapture,
  "actionId" | "digest" | "screenshotDigest"
> & { screenshot?: Buffer };

export async function saveProposals(
  db: VercelPoolClient,
  run: RunRow,
  proposals: Proposal[],
) {
  if (
    !proposals.length ||
    proposals.length > 16 ||
    proposals.some(
      (a) => (a.effect === "local" || a.effect === "external") !== !!a.approval,
    ) ||
    new Set(proposals.map((a) => a.callId)).size !== proposals.length
  )
    throw new RunError("invalid");
  const values = proposals.map((action, i) => ({
    id: action.approval?.preview.operationId ?? randomUUID(),
    approval_json: action.approval,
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
    `INSERT INTO chat_run_actions(run_id,goal_version,batch,id,approval_json,ordinal,call_id,tool,input_json,digest,effect,state)
    SELECT $1,$2,$3,p.* FROM jsonb_to_recordset($4) AS p(id uuid,approval_json jsonb,ordinal integer,call_id text,tool text,input_json jsonb,digest text,effect text,state text)`,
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
    `INSERT INTO chat_run_sources(run_id,action_id,id,source_url,title,passage,status,digest,browser_state,screenshot,
       browser_session,browser_location,browser_steps)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,decode($10,'base64'),$11,$12,$13::jsonb)`,
    [
      run.id,
      actionId,
      source.id,
      source.url,
      source.title,
      source.passage,
      source.status,
      digest(source.passage),
      source.browserState ?? null,
      source.screenshot?.toString("base64") ?? null,
      source.browserSession ?? null,
      source.browserLocation ?? null,
      source.browserSteps ? JSON.stringify(source.browserSteps) : null,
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
  const { rows } = await db.query<{
    id: string;
    revision: number;
    base: string | null;
  }>(
    `SELECT id,revision,base_version AS base FROM chat_run_files WHERE run_id=$1 AND file_id=$2 ORDER BY revision DESC LIMIT 1`,
    [run.id, fileId],
  );
  let prior = rows[0];
  if (!prior) {
    const saved = await db.query<{
      id: string;
      revision: number;
      base: string;
    }>(
      "SELECT id,revision,id AS base FROM chat_files WHERE thread_id=$1 AND file_id=$2 ORDER BY revision DESC LIMIT 1",
      [run.threadId, fileId],
    );
    prior = saved.rows[0];
    if (prior && !run.input.files.some((f) => f.id === prior!.id))
      throw new RunError("invalid");
  }
  if (
    prior?.revision !== expectedRevision ||
    prior?.id !== draft.expectedVersion
  )
    throw new RunError("stale");
  const revision = (expectedRevision ?? 0) + 1;
  if (draft.object)
    await bindChatObject(db, run.threadId, file.id, data, draft.object);
  await db.query(
    `INSERT INTO chat_run_files(id,run_id,file_id,revision,filename,media_type,file_data,text_content,base_version,object_size,object_digest)
      VALUES($1,$2,$3,$4,$5,$6,decode($7,'base64'),$8,$9,$10,$11)`,
    [
      file.id,
      run.id,
      fileId,
      revision,
      file.name,
      file.mediaType,
      draft.object ? null : file.data,
      file.text,
      prior?.base,
      draft.object?.size,
      draft.object?.digest,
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
      `INSERT INTO chat_files(id,thread_id,filename,media_type,file_data,text_content,file_id,revision,object_size,object_digest)
     SELECT a.id,$2,a.filename,a.media_type,a.file_data,a.text_content,a.file_id,a.revision,a.object_size,a.object_digest FROM chat_run_files a ${selector}
      AND a.id=$4 AND a.digest=$5 AND a.file_id=$6 AND a.revision=$7 AND a.filename=$8 AND a.media_type=$9
      AND a.size_bytes=$10
      AND a.base_version IS NOT DISTINCT FROM (SELECT cf.id FROM chat_files cf WHERE cf.thread_id=t.id AND cf.file_id=a.file_id ORDER BY cf.revision DESC LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM chat_run_files b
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
