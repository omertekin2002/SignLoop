import { sql, type VercelPoolClient } from "@vercel/postgres";
import { lockHeldTurn } from "@/lib/chat-turns/lease";
import type { TurnLease, TurnRow } from "@/lib/chat-turns/types";
import { runTransaction } from "@/lib/chat-runs/store";
import type { ContractEvidence } from "@/lib/contract-evidence";
import { CONTRACT_TEXT_REVISION } from "@/lib/server-db";
import { FILES } from "./limits";
import { contractPath } from "./paths";

// Which contracts a chat's workspace may hold text of. Variables, files and output can quote every
// contract that has reached the chat, whichever cell or reply brought it, so a turn that uses the
// workspace depends on all of them. It records them on its run before it sees anything: deleting one
// of them then ends the turn, and removes what it had saved. PURGE_CONTRACT_WORKSPACE (server-db.ts)
// goes by the same rule.

type Db = Pick<VercelPoolClient, "query">;
type Owner = { userId: string; threadId: string };

export type WorkspaceContract = ContractEvidence & {
  /** Names no outside request may repeat. */
  phrases: string[];
};
type FoundContract = { id: string; revision: string; title: string; size: number; digest: string };

/** The owner's contracts at the text they have now, or null when one is not theirs or has no text.
 * Changes nothing. The caller holds the owner's lock, which contract deletion needs too. */
export async function findContracts(
  db: Db,
  { userId }: Owner,
  ids: readonly string[],
): Promise<FoundContract[] | null> {
  const wanted = [...new Set(ids)];
  if (!wanted.length) return [];
  const { rows } = await db.query<FoundContract>(
    `SELECT id::text AS id, ${CONTRACT_TEXT_REVISION} AS revision, title, octet_length(coalesce(text_content,''))::integer AS size,
       encode(digest(convert_to(coalesce(text_content,''),'UTF8'),'sha256'),'hex') AS digest
     FROM contracts WHERE id=ANY($1::uuid[]) AND user_id=$2 FOR SHARE`,
    [wanted, userId],
  );
  return rows.length === wanted.length && rows.every(({ size }) => size > 0 && size <= FILES.fileBytes) ? rows : null;
}

/** Names them in the workspace. The caller holds the thread's lock. */
export async function linkContracts(db: Db, threadId: string, contracts: readonly FoundContract[]) {
  for (const { id, revision, title, size, digest } of contracts)
    await db.query(
      `INSERT INTO chat_workspace_files(thread_id,path,display_name,revision,origin,source_contract_id,source_revision,media_type,size_bytes,digest,private)
       SELECT $1,$2,left($3,180),coalesce(max(revision),0)+1,'contract',$4,$5,'text/plain',$6,$7,true
       FROM chat_workspace_files WHERE thread_id=$1 AND path=$2
       HAVING coalesce((array_agg(source_revision ORDER BY revision DESC))[1],'')<>$5`,
      [threadId, contractPath(id), title || "Contract", id, revision, size, digest],
    );
}

/** Every contract that has reached the chat, and still exists. */
async function reachedContracts(db: Db, { userId, threadId }: Owner) {
  const { rows } = await db.query<{ id: string; revision: string; title: string; party: string | null; place: string | null }>(
    `SELECT id::text AS id, ${CONTRACT_TEXT_REVISION} AS revision, title, confirmed_party AS party, confirmed_jurisdiction AS place
     FROM contracts WHERE user_id=$2 AND id::text IN (
       SELECT f.source_contract_id::text FROM chat_workspace_files f WHERE f.thread_id=$1 AND f.source_contract_id IS NOT NULL
       UNION SELECT lower(r.focus_json->>'contractId') FROM chat_runs r WHERE r.thread_id=$1
       UNION SELECT lower(c.id) FROM chat_runs r, jsonb_array_elements_text(coalesce(r.work_json->'contracts','[]')) AS c(id)
         WHERE r.thread_id=$1 AND r.runtime_version>=4
       UNION SELECT lower(ref.v #>> '{}') FROM chat_messages m, jsonb_path_query(m.metadata_json,'$.contractEvidence[*].id') AS ref(v)
         WHERE m.thread_id=$1) ORDER BY id`,
    [threadId, userId],
  );
  return rows;
}

/** Records every contract the workspace may hold on the turn's run, and returns them. The caller
 * holds the turn. */
export async function recordContracts(db: Db, run: Pick<TurnRow, "id" | "userId" | "threadId">): Promise<WorkspaceContract[]> {
  const rows = await reachedContracts(db, run);
  if (rows.length)
    await db.query(
      `UPDATE chat_runs SET work_json=jsonb_set(work_json,'{contracts}',(SELECT jsonb_agg(DISTINCT id) FROM (
         SELECT jsonb_array_elements_text(coalesce(work_json->'contracts','[]')) AS id UNION SELECT unnest($2::text[])) AS ids)) WHERE id=$1`,
      [run.id, rows.map(({ id }) => id)],
    );
  return rows.map(({ id, revision, title, party, place }) => ({
    id,
    revision,
    phrases: [title, party ?? "", place ?? ""].filter(Boolean),
  }));
}

/** Whether a reply made any of these files. Its text may quote whatever that reply had read. */
export async function anyShared(db: Db, threadId: string, ids: readonly string[]): Promise<boolean> {
  if (!ids.length) return false;
  const { rowCount } = await db.query("SELECT 1 FROM chat_shared_files WHERE thread_id=$1 AND id=ANY($2::uuid[]) LIMIT 1", [threadId, ids]);
  return Boolean(rowCount);
}

/**
 * Before the text of any of these files is loaded: when a reply made one of them, the turn depends on
 * every contract that has reached the chat. It is recorded under the locks that contract deletion takes,
 * so that deletion either finds the turn and ends it, or has already removed the file.
 */
export async function recordForFiles(lease: TurnLease, ids: readonly string[]): Promise<WorkspaceContract[]> {
  // A file is marked as a reply's when it is made and never later, so this needs no lock.
  return (await anyShared(sql, lease.threadId, ids)) ? recordForTurn(lease) : [];
}

/** For a reply without a turn, before it loads the text of these files: what its saved copy has to name,
 * so that deleting a contract also takes back what the reply had read of a file made from it. */
export async function contractsBehind(owner: Owner, ids: readonly string[]): Promise<ContractEvidence[]> {
  if (!(await anyShared(sql, owner.threadId, ids))) return [];
  return (await reachedContracts(sql, owner)).map(({ id, revision }) => ({ id, revision }));
}

/** The same, for a tool that only looks at saved files. */
export const recordForTurn = (lease: TurnLease): Promise<WorkspaceContract[]> =>
  runTransaction(async (db) => recordContracts(db, await lockHeldTurn(db, lease)));
