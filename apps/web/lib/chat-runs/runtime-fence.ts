import { sql, type VercelPoolClient } from "@vercel/postgres";
import { ensureSchema } from "@/lib/server-db";
import type { ClaimIdentity } from "./types";

export type { ClaimIdentity } from "./types";

/**
 * This build's task worker contract. Migration 040 refuses an operation's claim by a worker whose
 * contract is below the operator's minimum or below the run's required_contract; code built
 * before 040 sets no identity and counts as contract 0.
 *
 * The rule for later changes: one that stores run state an older worker would mishandle adds one
 * to this number, names the new value (as LONG_JOB_CONTRACT), and raises required_contract on the
 * runs that use that state, in the same transaction as the write. A trigger keeps the larger value,
 * so a run's required contract never falls.
 */
export const TASK_WORKER_CONTRACT = 10;

/** Workers that probe and collect submitted long jobs (compute/collect.ts). beginJob raises a run's
 * required contract to this when it stores a long job's receipt; an older worker would deny the
 * job as interrupted. */
export const LONG_JOB_CONTRACT = 2;

/** Workers that settle a run continued from a paused reply into that reply's own turn
 * (escalation.ts, settlement.ts). escalateTurn stores this as the run's required contract; an
 * older worker would append a second turn with the same turn ID, which stores nothing. */
export const ESCALATION_CONTRACT = 3;

/** Workers that know unified turns (runtime version 4, "kind 4"). Migration 044 refuses a kind-4 run
 * that requires less, so an older worker can never claim one. Only lib/chat-turns/ claims and changes
 * them: the saved-task code of this build leaves their rows alone (store.ts, parkedSnapshot). The
 * first build of this contract is the oldest a deployment that wrote them may roll back to. */
export const TURN_CONTRACT = 4;

/** Workers that go on with a turn after its owner was asked something or added a message
 * (chat-turns/resolve.ts, inbox.ts). The statement that saves an open request, a deferred call or an
 * added message raises the run's required contract to this: an older worker would go on without the
 * answer, or never read the message. */
export const OWNER_CONTRACT = 5;

/** Workers that go on at the thinking level the model changed a turn to, and keep the higher one it
 * offers (chat-turns/effort.ts). The checkpoint that saves either raises the run's required contract
 * to this: an older worker would go on at the level the turn began with, and lose the offer. */
export const EFFORT_CONTRACT = 6;

/** Workers that know the Python workspace (python-workspace/). The transaction that saves a turn's
 * first cell, or its owner's answer about Python, raises the run's required contract to this: an
 * older worker would refuse a deferred cell as an unknown tool, or run past a denial. */
export const WORKSPACE_CONTRACT = 7;

/** Workers that share files and check them before a reply ends (lib/turn-files/). The transaction that
 * saves a shared file, a message that names a version of one, or a turn with sharing on its menu raises
 * the run's required contract to this: an older worker would end the reply unchecked, and lose the named
 * version. */
export const FILES_CONTRACT = 8;

/** Workers that fetch files into the workspace (python-workspace/downloads.ts). The transaction that
 * begins a download, and every checkpoint of a turn with the tool on its menu, raises the run's required
 * contract to this: an older worker would refuse a deferred or approved download as an unknown tool, and
 * change the menu in the middle of the reply. */
export const DOWNLOAD_CONTRACT = 9;

/** Workers that show visuals inside an answer (lib/visuals/). Every checkpoint of a turn with the tool on
 * its menu raises the run's required contract to this: an older worker would change the menu in the middle
 * of the reply, and end it without what it shows. */
export const VISUALS_CONTRACT = 10;

/** A deployment identifier as migration 040 accepts it. */
export const DEPLOYMENT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Vercel's deployment ID when it is exposed and well formed, else "local", which production
 * fences, so a development machine connected to the production database claims nothing. */
export function taskDeployment(): string {
  const id = process.env.VERCEL_DEPLOYMENT_ID;
  return id && DEPLOYMENT_ID.test(id) ? id : "local";
}

/** The identity this build claims operations with. A worker reads it once per step and passes it
 * to every claim of that step, so nothing re-reads the environment in the middle of an operation. */
export function currentIdentity(): ClaimIdentity {
  return { contract: TASK_WORKER_CONTRACT, deployment: taskDeployment() };
}

function validIdentity(identity: ClaimIdentity) {
  if (
    !Number.isSafeInteger(identity.contract) ||
    identity.contract < 0 ||
    identity.contract > 1_000_000 ||
    !DEPLOYMENT_ID.test(identity.deployment)
  )
    throw new Error("Invalid task worker identity.");
}

/** Names the claiming worker for the attempt trigger, for the rest of this transaction only. */
export async function enterWorkerScope(
  db: VercelPoolClient,
  identity: ClaimIdentity,
) {
  validIdentity(identity);
  await db.query(
    `SELECT set_config('signloop.task_contract',$1,true),
      set_config('signloop.task_deployment',$2,true)`,
    [String(identity.contract), identity.deployment],
  );
}

/** Whether the controls let this worker advance the run now. A wait writes no attempt, so it
 * checks what the attempt trigger checks, with the same lock order (the run row is already locked,
 * then the controls row), and a refused worker never postpones recovery. */
export async function workerAllowed(
  db: VercelPoolClient,
  identity: ClaimIdentity,
  runId?: string,
): Promise<boolean> {
  validIdentity(identity);
  const { rows } = await db.query<{ allowed: boolean }>(
    `SELECT chat_task_worker_allowed($1::integer,$2::text)
        AND coalesce((SELECT required_contract FROM chat_runs WHERE id=$3::uuid),0)<=$1::integer AS allowed
      FROM chat_task_controls FOR SHARE`,
    [identity.contract, identity.deployment, runId ?? null],
  );
  return rows[0]?.allowed === true;
}

function refusedBy(error: unknown, constraint: string, message: string) {
  if (typeof error !== "object" || error === null) return false;
  const fault = error as {
    code?: unknown;
    constraint?: unknown;
    message?: unknown;
  };
  return (
    fault.code === "55000" &&
    (typeof fault.constraint === "string" && fault.constraint
      ? fault.constraint === constraint
      : fault.message === message)
  );
}

/** The attempt trigger refused this worker's claim. */
export const isWorkerFenced = (error: unknown) =>
  refusedBy(error, "chat_task_worker_fence", "chat task worker refused");

/** The run trigger refused a new start because the operator closed starts. */
export const isStartsClosed = (error: unknown) =>
  refusedBy(error, "chat_task_starts_closed", "chat task starts closed");

/** The run trigger refused a new unified turn because the operator closed turn starts. */
export const isTurnStartsClosed = (error: unknown) =>
  refusedBy(error, "chat_turn_starts_closed", "chat turn starts closed");

/** Whether a new unified turn may start on this deployment: turn starts are open and the controls
 * allow this worker. When not, a new message gets a request-bound reply instead. */
export async function turnStartsOpen(
  db?: VercelPoolClient,
  identity: ClaimIdentity = currentIdentity(),
): Promise<boolean> {
  const query = `SELECT turn_starts_open AND $1::integer>=$3::integer
      AND chat_task_worker_allowed($1::integer,$2::text) AS open FROM chat_task_controls`;
  const values = [identity.contract, identity.deployment, TURN_CONTRACT];
  if (!db) await ensureSchema();
  const { rows } = db
    ? await db.query<{ open: boolean }>(query, values)
    : await sql.query<{ open: boolean }>(query, values);
  return rows[0]?.open === true;
}

/** Whether new background tasks may start. False when an operator closed starts, and when the
 * controls row is missing. Reads inside `db`'s transaction when given one. */
export async function taskStartsOpen(db?: VercelPoolClient): Promise<boolean> {
  const query = "SELECT starts_open AS open FROM chat_task_controls";
  let open: boolean | undefined;
  if (db) {
    open = (await db.query<{ open: boolean }>(query)).rows[0]?.open;
  } else {
    await ensureSchema();
    open = (await sql.query<{ open: boolean }>(query)).rows[0]?.open;
  }
  return open === true;
}
