import { sql } from "@vercel/postgres";
import { ensureSchema } from "@/lib/server-db";
import { RunError } from "./store";
import type { WorkerIdentity } from "./types";

/**
 * Consecutive unexpected worker failures within one dispatch generation (WP2 §2.10).
 * Transient infrastructure failures, RunErrors (fenced included), and aborts/timeouts
 * are excluded; the fourth consecutive countable error ends the task as Failed.
 * Below FAULT_LIMIT the error is rethrown so the Workflow's step-failure delays apply.
 */

export const FAULT_LIMIT = 4;

const TRANSIENT_SQLSTATE = /^(?:08|40|53|57)[0-9A-Z]{3}$/;
const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

function isExcludedNode(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (error instanceof RunError) return true;
  const record = error as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
  };
  if (record.name === "AbortError" || record.name === "TimeoutError")
    return true;
  if (typeof record.code === "string") {
    const code = record.code;
    if (
      code === "ABORT_ERR" ||
      code === "55P03" ||
      TRANSIENT_SQLSTATE.test(code) ||
      NETWORK_CODES.has(code) ||
      code.startsWith("UND_ERR_")
    )
      return true;
  }
  if (
    (error instanceof TypeError || record.name === "TypeError") &&
    typeof record.message === "string" &&
    /^fetch failed\b/i.test(record.message)
  )
    return true;
  return false;
}

/**
 * Whether an unexpected error raised in runStep's operation path counts toward
 * FAULT_LIMIT. False for every RunError (fenced included), aborts/timeouts,
 * transient PostgreSQL SQLSTATEs (classes 08, 40, 53, 57 and 55P03), Node/undici
 * network codes, TypeError: fetch failed, and any error whose cause matches these.
 */
export function countableFault(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (isExcludedNode(current)) return false;
    if (
      current instanceof AggregateError &&
      current.errors.length > 0 &&
      current.errors.every((inner) => !countableFault(inner))
    )
      return false;
    current = (current as { cause?: unknown }).cause;
  }
  return true;
}

/**
 * Increment the consecutive-fault counter for this dispatch generation. Returns
 * the new fault_count, or null when the worker no longer owns the run or a lease
 * is still live. Keyed to dispatch_key so any rotation resets the count.
 */
export async function recordFault(
  worker: WorkerIdentity,
): Promise<number | null> {
  await ensureSchema();
  const { rows } = await sql.query<{ fault_count: number }>(
    `UPDATE chat_runs SET
      fault_count = CASE WHEN fault_key = dispatch_key THEN least(fault_count + 1, 1000) ELSE 1 END,
      fault_key = dispatch_key
     WHERE id = $1 AND dispatch_key = $2 AND workflow_id = $3 AND completed_at IS NULL
       AND (lease_until IS NULL OR lease_until <= clock_timestamp())
     RETURNING fault_count`,
    [worker.id, worker.dispatchKey, worker.workflowId],
  );
  return rows[0] ? Number(rows[0].fault_count) : null;
}
