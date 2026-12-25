import { randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { lockHeldTurn } from "@/lib/chat-turns/lease";
import type { TurnLease, TurnRow } from "@/lib/chat-turns/types";
import { WORKSPACE_CONTRACT } from "@/lib/chat-runs/runtime-fence";
import { runTransaction } from "@/lib/chat-runs/store";
import type { WorkspaceImage } from "./image";
import { forgetUnsynced } from "./files";
import { addUsage, admitWorkspace, machineTime, type MonthlyLevel, type WorkspaceRefusal } from "./ledger";
import { WORKSPACE } from "./limits";
import { removeWorkspaceMachine } from "./machine";

// The one machine a chat may have (chat_sandbox_sessions). Its row and the intent that will remove the
// machine are saved before the machine is asked for. While a cell runs, the session is `busy` under a
// lease of its own: whoever raises lease_generation next has taken it over, and nothing the last
// holder still does can be saved.

type Db = Pick<VercelPoolClient, "query">;

export type SessionRow = {
  id: string;
  name: string;
  image: string;
  generation: number;
  state: "creating" | "attesting" | "ready" | "busy" | "stopping" | "gone" | "lost";
  epoch: number;
  leaseGeneration: number;
  leaseLive: boolean;
  private: boolean;
  /** Path to digest prefix of every file the machine has. */
  synced: Record<string, string>;
  ageMs: number;
  /** The run whose cell it works on. */
  runId: string | null;
};
const COLUMNS = `s.id, s.name, s.image, s.generation, s.state, s.kernel_epoch AS epoch,
  s.lease_generation::float8 AS "leaseGeneration", coalesce(s.lease_until>clock_timestamp(),false) AS "leaseLive",
  s.private, s.synced_json AS synced, (extract(epoch FROM clock_timestamp()-s.created_at)*1000)::float8 AS "ageMs",
  (SELECT c.run_id FROM chat_python_cells c WHERE c.session_id=s.id AND c.status='running' LIMIT 1) AS "runId"`;

/** The right to one machine. `generation` is that of its lease. */
export type SessionLease = { id: string; name: string; generation: number };

const DUE = (ms: string) => `clock_timestamp()+${ms}::bigint*interval '1 millisecond'`;

export async function liveSession(db: Db, threadId: string): Promise<SessionRow | null> {
  const { rows } = await db.query<SessionRow>(
    `SELECT ${COLUMNS} FROM chat_sandbox_sessions s WHERE s.thread_id=$1 AND s.state NOT IN ('gone','lost') FOR UPDATE OF s`,
    [threadId],
  );
  return rows[0] ?? null;
}

/** An older worker would call the workspace's calls unknown, so it must not take this turn. */
export const requireWorkspaceWorker = (db: Db, run: Pick<TurnRow, "id">) =>
  db.query("UPDATE chat_runs SET required_contract=greatest(required_contract,$2::integer) WHERE id=$1", [
    run.id,
    WORKSPACE_CONTRACT,
  ]);

export type Launch =
  | { kind: "launch"; session: SessionLease; level: MonthlyLevel; fresh: boolean }
  | { kind: "refused"; reason: WorkspaceRefusal };

class Refused extends Error {
  constructor(readonly reason: WorkspaceRefusal) {
    super("Workspace refused");
  }
}

/** Saves a new session and its clean-up intent. The caller creates the machine after the commit. */
export async function launchSession(lease: TurnLease, image: WorkspaceImage): Promise<Launch> {
  try {
    return await runTransaction(async (db) => {
      const run = await lockHeldTurn(db, lease);
      const name = "sl-w-" + randomUUID();
      const { rows } = await db.query<{ id: string; generation: number }>(
        `INSERT INTO chat_sandbox_sessions(thread_id,generation,name,image,manifest_sha256,state)
         SELECT $1,coalesce(max(generation),0)+1,$2,$3,$4,'creating' FROM chat_sandbox_sessions WHERE thread_id=$1
         RETURNING id, generation`,
        [run.threadId, name, image.ref, image.manifestSha256],
      );
      const { id, generation } = rows[0]!;
      await db.query(
        `INSERT INTO chat_sandbox_cleanup(name,thread_id,session_generation,due_at) VALUES ($1,$2,$3,${DUE("$4")})`,
        [name, run.threadId, generation, WORKSPACE.launchGraceMs],
      );
      await requireWorkspaceWorker(db, run);
      await forgetUnsynced(db, run.threadId);
      // Last, because its lock is the whole service's.
      const admitted = await admitWorkspace(db, run.userId);
      if ("refused" in admitted) throw new Refused(admitted.refused);
      return {
        kind: "launch",
        session: { id, name, generation: 0 },
        level: admitted.level,
        fresh: generation === 1,
      };
    });
  } catch (error) {
    if (error instanceof Refused) return { kind: "refused", reason: error.reason };
    throw error;
  }
}

/** Moves a session that is being prepared on. False once it was taken away. */
export async function advanceSession(
  { id, generation }: SessionLease,
  from: "creating" | "attesting",
  to: "attesting" | "ready",
): Promise<boolean> {
  const { rowCount } = await sql.query(
    `WITH moved AS (UPDATE chat_sandbox_sessions SET state=$4,kernel_epoch=greatest(kernel_epoch,1),last_used_at=clock_timestamp()
       WHERE id=$1 AND lease_generation=$2 AND state=$3 RETURNING name)
     UPDATE chat_sandbox_cleanup c SET due_at=${DUE("$5")} FROM moved WHERE c.name=moved.name`,
    [id, generation, from, to, WORKSPACE.idleMs + WORKSPACE.cleanupSlackMs],
  );
  return rowCount === 1;
}

/**
 * Takes a session for one cell or its recovery, for `leaseMs`. The caller holds the turn's lock and
 * the session's, and has decided that it may. `extendMs` is what the machine's time grows by, and
 * `cpuMs` the most processor time it can use: that stays with the session until the cell is saved.
 */
export async function takeSession(
  db: Db,
  row: Pick<SessionRow, "id" | "name">,
  take: { leaseMs: number; private: boolean; extendMs: number; cpuMs: number },
): Promise<SessionLease> {
  const { rows } = await db.query<{ generation: number }>(
    `UPDATE chat_sandbox_sessions SET state='busy',lease_generation=lease_generation+1,
       lease_until=${DUE("$2")},private=private OR $3,cpu_reserved_ms=cpu_reserved_ms+$4::bigint,last_used_at=clock_timestamp()
     WHERE id=$1 RETURNING lease_generation::float8 AS generation`,
    [row.id, take.leaseMs, take.private, take.cpuMs],
  );
  await db.query(`UPDATE chat_sandbox_cleanup SET due_at=greatest(due_at,${DUE("$2")}) WHERE name=$1`, [
    row.name,
    take.leaseMs + WORKSPACE.idleMs + WORKSPACE.cleanupSlackMs,
  ]);
  await addUsage(db, { ...machineTime(take.extendMs), vm_cpu_ms: take.cpuMs });
  return { id: row.id, name: row.name, generation: rows[0]!.generation };
}

/** The session, if this lease still holds it. The caller holds the thread's lock. */
export async function lockSession(db: Db, lease: SessionLease): Promise<SessionRow | null> {
  const { rows } = await db.query<SessionRow>(
    `SELECT ${COLUMNS} FROM chat_sandbox_sessions s WHERE s.id=$1 AND s.lease_generation=$2 AND s.state='busy'
       AND s.lease_until>clock_timestamp() FOR UPDATE OF s`,
    [lease.id, lease.generation],
  );
  return rows[0] ?? null;
}

const MAX_SYNCED_CHARACTERS = 200_000;

/** After a cell: the machine is free again, with these files and this interpreter. What was charged
 * for the cell before it ran, by whichever host, is settled against what it used: once, because the
 * reservation goes with this statement. */
export async function releaseSession(
  db: Db,
  lease: SessionLease,
  now: { epoch: number; synced: Record<string, string>; cpuMs: number },
) {
  const synced = JSON.stringify(now.synced);
  const { rows } = await db.query<{ reserved: number }>(
    `WITH held AS (SELECT id, cpu_reserved_ms AS reserved FROM chat_sandbox_sessions WHERE id=$1 AND lease_generation=$2 FOR UPDATE),
       freed AS (UPDATE chat_sandbox_sessions s SET state='ready',lease_until=NULL,kernel_epoch=$3,synced_json=$4,
         cpu_ms=cpu_ms+$5::bigint,cpu_reserved_ms=0,last_used_at=clock_timestamp() FROM held WHERE s.id=held.id RETURNING s.name, held.reserved),
       due AS (UPDATE chat_sandbox_cleanup c SET due_at=${DUE("$6")} FROM freed WHERE c.name=freed.name)
     SELECT reserved::float8 AS reserved FROM freed`,
    [
      lease.id,
      lease.generation,
      now.epoch,
      // Too many files to remember: the next cell brings them all again.
      synced.length > MAX_SYNCED_CHARACTERS ? "{}" : synced,
      Math.round(now.cpuMs),
      WORKSPACE.idleMs + WORKSPACE.cleanupSlackMs,
    ],
  );
  if (rows[0]) await addUsage(db, { vm_cpu_ms: now.cpuMs - rows[0].reserved });
}

/**
 * Ends a session, unless somebody has taken it since the caller read `generation`. From this commit
 * on nothing can be saved from its machine. The machine itself is removed now if the service answers,
 * and by the sweep otherwise. Cells it was running are uncertain, and what was charged for them stays.
 */
export async function retireSession(
  session: Pick<SessionRow, "id" | "name">,
  reason: string,
  generation: number,
  acceptAbsent = false,
): Promise<void> {
  const { rowCount } = await sql.query(
    `WITH ended AS (UPDATE chat_sandbox_sessions SET state='stopping',lease_until=NULL,lease_generation=lease_generation+1,stop_reason=$2
         WHERE id=$1 AND state NOT IN ('gone','lost') AND lease_generation=$3 RETURNING id, name),
       cells AS (UPDATE chat_python_cells c SET status='unknown',finished_at=clock_timestamp() FROM ended
         WHERE c.session_id=ended.id AND c.status='running')
     UPDATE chat_sandbox_cleanup c SET due_at=clock_timestamp() FROM ended WHERE c.name=ended.name`,
    [session.id, reason, generation],
  );
  if (!rowCount) return;
  if (await removeWorkspaceMachine(session.name, acceptAbsent))
    await sessionRemoved(session.name);
  else
    // The chat may have another machine at once. The intent still removes this one.
    await sql.query(
      "UPDATE chat_sandbox_sessions SET state='lost',lease_until=NULL,stopped_at=clock_timestamp() WHERE id=$1 AND state='stopping'",
      [session.id],
    );
}

/** A machine certainly no longer exists: its intent goes, and time it cannot use any more is given
 * back. Its files that were never kept are lost. */
export async function sessionRemoved(name: string) {
  await runTransaction(async (db) => {
    const { rows } = await db.query<{ threadId: string; leftMs: number }>(
      `UPDATE chat_sandbox_sessions SET state='gone',lease_until=NULL,stopped_at=clock_timestamp()
       WHERE name=$1 AND state<>'gone' RETURNING thread_id AS "threadId",
         greatest(0,extract(epoch FROM coalesce(last_used_at,created_at)+$2::integer*interval '1 millisecond'-clock_timestamp())*1000)::float8 AS "leftMs"`,
      [name, WORKSPACE.idleMs],
    );
    await db.query("DELETE FROM chat_sandbox_cleanup WHERE name=$1", [name]);
    if (!rows[0]) return;
    await forgetUnsynced(db, rows[0].threadId);
    await addUsage(db, { vm_mb_seconds: -machineTime(rows[0].leftMs).vm_mb_seconds! });
  });
}
