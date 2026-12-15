import { randomUUID } from "node:crypto";
import { sql } from "@vercel/postgres";
import { ensureSchema } from "@/lib/server-db";
import { reserveDailySandbox } from "../admission";
import { lockedAttempt } from "../operations";
import { taskComputeEnabled } from "../policy";
import { milestone, runTransaction, RunError } from "../store";
import type { Lease } from "../types";
import { removeSandbox } from "./sandbox";
import type { JobReceipt } from "./jobs";

export class DailySandboxLimit extends Error {}

/** Commit the sole launch claim and an opaque cleanup name before creating a VM.
 * The action remains the idempotency key across replacement workers. */
export function beginJob(
  lease: Lease,
  receipt: JobReceipt,
  signal: AbortSignal,
) {
  return runTransaction(async (db) => {
    const run = await lockedAttempt(db, lease);
    if (
      !run.input.compute ||
      !taskComputeEnabled(run.userId) ||
      !lease.actionId ||
      run.status === "stopping" ||
      run.expiresAt ||
      run.remainingMs <= 0
    )
      throw new RunError("stale");
    const name = "sl-c-" + randomUUID();
    const result = await db.query(
      `UPDATE chat_run_actions SET receipt_json=$4, updated_at=clock_timestamp()
       WHERE run_id=$1 AND id=$2 AND goal_version=$3 AND state='executing'
       AND effect='draft' AND tool IN ('run_code','run_tests') AND receipt_json IS NULL`,
      [run.id, lease.actionId, run.goalVersion, JSON.stringify(receipt)],
    );
    if (!result.rowCount) throw new RunError("stale");
    await db.query(
      "INSERT INTO chat_sandbox_cleanup(name,run_id) VALUES($1,$2)",
      [name, run.id],
    );
    await db.query("UPDATE chat_runs SET last_message=$2 WHERE id=$1", [
      run.id,
      receipt.summary,
    ]);
    await milestone(db, run.id);
    if (!(await reserveDailySandbox(db, run.userId)))
      throw new DailySandboxLimit();
    return name;
  }, signal);
}

export async function acknowledgeRemoval(name: string) {
  await sql.query("DELETE FROM chat_sandbox_cleanup WHERE name=$1", [name]);
}

/** Called even while new starts are disabled. A lost sweep claim expires.
 * A very early 404 may race a still-pending create, so keep the intent. */
export async function reclaimSandboxes() {
  await ensureSchema();
  const { rows } = await sql.query<{ name: string; aged: boolean }>(
    `WITH due AS (
      SELECT name FROM chat_sandbox_cleanup WHERE due_at<=clock_timestamp()
      ORDER BY due_at,name FOR UPDATE SKIP LOCKED LIMIT 4
    ) UPDATE chat_sandbox_cleanup c SET attempts=c.attempts+1,
      due_at=clock_timestamp()+make_interval(secs=>least(3600,60*(1+c.attempts)))
      FROM due WHERE c.name=due.name RETURNING c.name, c.created_at < clock_timestamp()-interval '3 minutes' AS aged`,
  );
  await Promise.all(
    rows.map(async ({ name, aged }) => {
      if (await removeSandbox(name, undefined, aged))
        await acknowledgeRemoval(name);
    }),
  );
}
