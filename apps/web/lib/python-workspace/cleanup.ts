import { randomUUID } from "node:crypto";
import { sql } from "@vercel/postgres";
import { runTransaction } from "@/lib/chat-runs/store";
import { completeStorageDeletion, deferStorageDeletion, ensureSchema } from "@/lib/server-db";
import { removeWorkspaceMachine } from "./machine";
import { sessionRemoved } from "./session";
import { workspaceStore } from "./store";

// Removes workspace machines and stored objects nobody needs any more. Each claims only its own rows
// of the shared outboxes: machines named sl-w-, and objects in R2. Runs with every sweep, also while
// Python is switched off.

/** A machine that is due: idle past its time, left by a lost host, or without its chat. */
async function claimMachine(name: string): Promise<{ aged: boolean } | null> {
  return runTransaction(async (db) => {
    // The session first, as takeSession locks them, so a cell that starts now is either seen here or
    // finds its session gone.
    const { rows } = await db.query<{ id: string; busy: boolean }>(
      `SELECT id, (state='busy' AND lease_until>clock_timestamp()) AS busy FROM chat_sandbox_sessions
       WHERE name=$1 FOR UPDATE`,
      [name],
    );
    const session = rows[0];
    if (session?.busy) return null;
    const claimed = await db.query<{ aged: boolean }>(
      `UPDATE chat_sandbox_cleanup SET attempts=attempts+1,
         due_at=clock_timestamp()+make_interval(secs=>least(3600,60*(1+attempts)))
       WHERE name=$1 AND due_at<=clock_timestamp() RETURNING created_at<clock_timestamp()-interval '3 minutes' AS aged`,
      [name],
    );
    if (!claimed.rows[0]) return null;
    if (session) {
      await db.query(
        `UPDATE chat_sandbox_sessions SET state='stopping',lease_until=NULL,lease_generation=lease_generation+1,
           stop_reason=coalesce(stop_reason,'idle') WHERE id=$1 AND state NOT IN ('gone','lost','stopping')`,
        [session.id],
      );
      await db.query(
        "UPDATE chat_python_cells SET status='unknown',finished_at=clock_timestamp() WHERE session_id=$1 AND status='running'",
        [session.id],
      );
    }
    return claimed.rows[0];
  });
}

const MACHINES_PER_SWEEP = 8;
const SESSION_DAYS = 7;

/** Claims and removes nothing more once `mayGoOn` says no. */
export async function reclaimWorkspaces(mayGoOn = () => true): Promise<void> {
  await ensureSchema();
  const { rows } = await sql.query<{ name: string }>(
    `SELECT name FROM chat_sandbox_cleanup WHERE due_at<=clock_timestamp() AND name LIKE 'sl-w-%'
     ORDER BY due_at, name LIMIT $1`,
    [MACHINES_PER_SWEEP],
  );
  const removed = await Promise.allSettled(
    rows.map(async ({ name }) => {
      if (!mayGoOn()) return;
      const claimed = await claimMachine(name);
      // A very early "not found" may race a creation that is still under way, so keep the intent.
      if (claimed && mayGoOn() && (await removeWorkspaceMachine(name, claimed.aged))) await sessionRemoved(name);
    }),
  );
  if (removed.some(({ status }) => status === "rejected")) throw new Error("A workspace could not be removed");
  if (!mayGoOn()) return;
  await sql.query(
    `DELETE FROM chat_sandbox_sessions s WHERE s.state IN ('gone','lost')
       AND coalesce(s.stopped_at,s.created_at)<clock_timestamp()-$1::integer*interval '1 day'
       AND NOT EXISTS (SELECT 1 FROM chat_sandbox_cleanup c WHERE c.name=s.name)`,
    [SESSION_DAYS],
  );
}

const OBJECTS_AT_ONCE = 8;

/** Deletes objects of deleted chats and of saves that never finished, a few at a time. */
export async function flushWorkspaceObjects(limit = 50, mayGoOn = () => true) {
  const done = { claimed: 0, completed: 0 };
  const store = workspaceStore();
  if (!store) return done;
  await ensureSchema();
  while (done.claimed < limit && mayGoOn()) {
    const token = randomUUID();
    const size = Math.min(OBJECTS_AT_ONCE, limit - done.claimed);
    const { rows } = await sql.query<{ id: string; key: string }>(
      `WITH pending AS (SELECT id FROM storage_deletions WHERE backend='r2' AND available_at<=now()
           AND (lease_until IS NULL OR lease_until<=now()) ORDER BY available_at, created_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
       UPDATE storage_deletions d SET lease_token=$1,lease_until=now()+interval '15 minutes' FROM pending
       WHERE d.id=pending.id RETURNING d.id, d.storage_key AS key`,
      [token, size],
    );
    done.claimed += rows.length;
    // Claimed too late: they are due again when the claim ends.
    if (!mayGoOn()) break;
    await Promise.all(
      rows.map(async ({ id, key }) => {
        try {
          await store.delete(key);
          await completeStorageDeletion(id, token);
          done.completed += 1;
        } catch {
          await deferStorageDeletion(id, token);
          console.error("Workspace object clean-up deferred", { id });
        }
      }),
    );
    if (rows.length < size) break;
  }
  return done;
}

/** Both, for a sweep: a failure of one does not stop the other, and is thrown once both are done. */
export async function cleanWorkspaces(mayGoOn = () => true): Promise<void> {
  const done = await Promise.allSettled([reclaimWorkspaces(mayGoOn), flushWorkspaceObjects(undefined, mayGoOn)]);
  if (done.some(({ status }) => status === "rejected")) throw new Error("Workspace clean-up failed");
}
