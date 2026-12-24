import type { VercelPoolClient } from "@vercel/postgres";
import {
  isContractWriteToolName,
  type ContractWriteToolName,
} from "@/lib/chat-approval";
import { executeContractMutation } from "@/lib/chat-runs/contract-mutations";
import { canWork } from "@/lib/chat-runs/policy";
import { runTransaction } from "@/lib/chat-runs/store";
import {
  actionDigest,
  isAuthentic,
  settledOutcome,
  TURN_ACTION_COLUMNS,
  UNVERIFIED,
  type Outcome,
  type TurnAction,
} from "./approvals";
import { lockHeldTurn } from "./lease";
import type { TurnLease, TurnRow } from "./types";

// Carries out what an owner approved, once. Everything is checked again under the turn's lock: that
// this host holds it, that the row is the one the owner saw and names the same operation as the saved
// call, that they approved it, that it has not expired, and that they have said nothing since.

/** An approved call, with its input as the saved step has it. */
export type ApprovedCall = {
  id: string;
  callId?: string;
  tool: string;
  input: unknown;
};

/** The approved row under the turn's lock, if it may be carried out now. */
async function lockApproved(
  db: VercelPoolClient,
  row: TurnRow,
  call: ApprovedCall,
): Promise<TurnAction | null> {
  const { rows } = await db.query<TurnAction & { live: boolean }>(
    `SELECT ${TURN_ACTION_COLUMNS}, (a.approval_json#>>'{preview,expiresAt}')::timestamptz>clock_timestamp() AS live
     FROM chat_run_actions a WHERE a.run_id=$1 AND a.id=$2 FOR UPDATE`,
    [row.id, call.id],
  );
  const action = rows[0];
  if (
    !action ||
    // The same operation, not another one under its id.
    action.tool !== call.tool ||
    action.callId !== call.callId ||
    action.digest !== actionDigest(call.tool, call.input) ||
    !isAuthentic(row, action)
  )
    return null;
  // Carried out, declined or cancelled before: its caller reads the saved outcome.
  if (action.state !== "pending") return action;
  return action.approved === true &&
    action.live &&
    action.authority === row.authorityVersion &&
    row.inboxSeq === row.work.consumedInbox &&
    canWork(row.userId)
    ? action
    : null;
}

/**
 * Make one approved contract change, or return what it did before. The change and its receipt commit
 * together under the operation's id, so a host lost right after leaves the next one the receipt.
 */
export async function executeWrite(
  lease: TurnLease,
  call: ApprovedCall,
): Promise<Outcome> {
  return runTransaction(async (db) => {
    const row = await lockHeldTurn(db, lease);
    const action = await lockApproved(db, row, call);
    if (!action) return { result: UNVERIFIED, effect: null };
    const before = settledOutcome(action);
    if (before) return before;
    const { target } = action.grant!;
    if (
      action.state !== "pending" ||
      action.effect !== "local" ||
      !isContractWriteToolName(action.tool) ||
      !target
    )
      return { result: UNVERIFIED, effect: null };
    const done = await executeContractMutation(
      db,
      row.userId,
      target,
      action.tool as ContractWriteToolName,
      action.input,
      canWork(row.userId),
    );
    const result = done.ok
      ? {
          status: "saved",
          summary: done.summary,
          contractId: target.contractId,
          updatedAt: done.revision,
        }
      : { error: done.summary, summary: done.summary };
    const state = done.ok ? "succeeded" : "failed";
    await db.query(
      `UPDATE chat_run_actions SET state=$3,result_json=$4,receipt_json=$5,updated_at=clock_timestamp()
       WHERE run_id=$1 AND id=$2`,
      [
        row.id,
        action.id,
        state,
        JSON.stringify(result),
        JSON.stringify({ kind: "turn-write-v1", summary: done.summary }),
      ],
    );
    return settledOutcome({ ...action, state, result })!;
  });
}

/**
 * The owner allowed Python for this reply. Null means that its cells may run now: each has its own
 * journal (python-workspace/cell.ts), so this may be asked again after a loss.
 */
export async function allowPython(
  lease: TurnLease,
  call: ApprovedCall,
): Promise<Outcome | null> {
  return runTransaction(async (db) => {
    const row = await lockHeldTurn(db, lease);
    const action = await lockApproved(db, row, call);
    if (!action || action.tool !== "python") return { result: UNVERIFIED, effect: null };
    if (action.state === "succeeded" && action.approved === true) return null;
    if (action.state !== "pending") return settledOutcome(action) ?? { result: UNVERIFIED, effect: null };
    await db.query(
      `UPDATE chat_run_actions SET state='succeeded',receipt_json='{"kind":"turn-python-v1"}',updated_at=clock_timestamp()
       WHERE run_id=$1 AND id=$2`,
      [row.id, action.id],
    );
    return null;
  });
}

/**
 * Take the right to send one approved outside request, saved before it leaves: a request whose host
 * is lost afterwards is never sent again. Null means that it may be sent now, once.
 */
export async function claimOutbound(
  lease: TurnLease,
  call: ApprovedCall,
): Promise<Outcome | null> {
  return runTransaction(async (db) => {
    const row = await lockHeldTurn(db, lease);
    const action = await lockApproved(db, row, call);
    if (!action || action.effect !== "external")
      return { result: UNVERIFIED, effect: null };
    const lost = action.state === "executing";
    if (action.state !== "pending" && !lost) return settledOutcome(action)!;
    const state = lost ? "unknown" : "executing";
    await db.query(
      "UPDATE chat_run_actions SET state=$3,updated_at=clock_timestamp() WHERE run_id=$1 AND id=$2",
      [row.id, action.id, state],
    );
    return lost ? settledOutcome({ ...action, state: "unknown" })! : null;
  });
}
