import { createHmac, randomUUID } from "node:crypto";
import type { VercelPoolClient } from "@vercel/postgres";
import {
  verifyChatDecisionApproval,
  type ChatDecisionProposal,
} from "@repo/chat-engine/chat-decision";
import { chatToolApprovalSecret } from "@/lib/chat-engine-config";
import {
  describeTaskEffect,
  isContractWriteToolName,
  type TaskApproval,
} from "@/lib/chat-approval";
import { isRecord } from "@/lib/utils";
import { currentCalendar, allowsInvitations } from "./calendar/access";
import { sameAccount } from "./calendar/types";
import { availableDraft, readCalendarActions } from "./calendar/evidence";
import { sendRequested, validInvitation } from "./calendar/intent";
import { canonicalDigest, RunError } from "./store";
import { taskApprovalsEnabled, taskContractsEnabled } from "./policy";
import type { RunRow, RunAction } from "./types";

type Request = Extract<ChatDecisionProposal, { type: "approval-request" }>;
export type StoredApproval = {
  approvalId: string;
  signature: string;
  preview: TaskApproval;
  binding: string;
};

export const approvalSecret = (run: RunRow) =>
  taskApprovalsEnabled(run.userId) && run.runtimeVersion >= 2
    ? chatToolApprovalSecret()
    : null;

// The SDK signs call identity and normalized arguments. Bind that signature to
// the operation's owner, authority, destination, expiry and exact visible card.
function binding(
  secret: string,
  run: RunRow,
  callId: string,
  approval: Omit<StoredApproval, "binding">,
) {
  return createHmac("sha256", secret)
    .update(
      canonicalDigest({
        kind: "signloop-task-approval-v1",
        owner: run.userId,
        thread: run.threadId,
        run: run.id,
        goalVersion: run.goalVersion,
        amendments: run.work.amendments,
        request: run.inputDigest,
        target: run.focus,
        callId,
        approval,
      }),
    )
    .digest("hex");
}

export async function requestApproval(
  run: RunRow,
  p: Request,
  actions:RunAction[] = [],
): Promise<StoredApproval | null> {
  const secret = approvalSecret(run);
  if (
    !secret ||
    !p.signature ||
    !isRecord(p.input) ||
    !(await verifyChatDecisionApproval(secret, p))
  )
    return null;
  const base = {
    operationId: randomUUID(),
    goalVersion: run.goalVersion,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    cost: 0 as const,
  };
  let preview: TaskApproval;
  if (
    isContractWriteToolName(p.toolName) &&
    run.focus &&
    taskContractsEnabled(run.userId) &&
    p.input.contractId === run.focus.contractId
  ) {
    preview = {
      ...base,
      kind: "contract",
      tool: p.toolName,
      contractTitle: run.focus.title,
      input: p.input,
    };
  } else if (
    p.toolName==="send_invitation" && run.runtimeVersion===3 && run.input.calendar?.account.send &&
    allowsInvitations(run.userId) && typeof p.input.draftId==="string" &&
    !actions.some((a)=>a.effect==="external" && a.state!=="obsolete")
  ) {
    const input = availableDraft(run,actions,p.input.draftId);
    if(!input) return null;
    preview = {...base, kind:"calendar", tool:p.toolName, account:run.input.calendar.account, draftId:p.input.draftId,
      expiresAt: new Date(Math.min(Date.parse(input.start),Date.parse(base.expiresAt))).toISOString(), input};
  } else return null;
  const approval = {
    approvalId: p.approvalId,
    signature: p.signature,
    preview,
  };
  return { ...approval, binding: binding(secret, run, p.toolCallId, approval) };
}

export async function checkApproval(run: RunRow, a: RunAction) {
  const secret = approvalSecret(run);
  if (
    !secret ||
    !a.approval ||
    run.goalVersion !== a.goalVersion ||
    a.batch !== run.work.batch ||
    a.digest !== canonicalDigest([a.tool, a.input])
  )
    return false;
  const { binding: mac, ...stored } = a.approval;
  const { preview } = stored;
  const call = run.work.pendingCalls?.find((p) => p.toolCallId === a.callId);
  if (
    !preview ||
    preview.operationId !== a.id ||
    preview.goalVersion !== run.goalVersion ||
    preview.cost !== 0 ||
    preview.tool !== a.tool ||
    !(Date.parse(preview.expiresAt) > run.asOf.getTime()) ||
    !call ||
    call.type !== "approval-request" ||
    call.approvalId !== stored.approvalId ||
    call.signature !== stored.signature ||
    call.toolName !== a.tool ||
    canonicalDigest(call.input) !== canonicalDigest(a.input) ||
    binding(secret, run, a.callId, stored) !== mac
  )
    return false;
  if (preview.kind === "contract") {
    if (
      !taskContractsEnabled(run.userId) ||
      !isContractWriteToolName(a.tool) ||
      a.effect !== "local" ||
      !run.focus ||
      preview.contractTitle !== run.focus.title ||
      preview.input.contractId !== run.focus.contractId ||
      canonicalDigest(preview.input) !== canonicalDigest(a.input)
    )
      return false;
  } else if (preview.kind==="calendar") {
    if (a.effect!=="external" || a.tool!=="send_invitation" || !isRecord(a.input) ||
      a.input.draftId!==preview.draftId || !run.input.calendar?.account.send ||
      run.runtimeVersion!==3 || !sameAccount(run.input.calendar.account,preview.account) ||
      !allowsInvitations(run.userId) || !sendRequested(run) || !validInvitation(run,preview.input)) return false;
  } else return false;
  return verifyChatDecisionApproval(secret, call);
}

export const ACTION_COLUMNS = `a.id,a.goal_version AS "goalVersion",a.batch,a.ordinal,a.call_id AS "callId",a.tool,
  a.input_json AS input,a.digest,a.effect,a.state,a.result_json AS result,a.receipt_json AS receipt,
  a.approval_json AS approval,a.approved`;

/** Caller holds the owner, thread and run locks. An operation id never names a new proposal. */
export async function answerApproval(
  db: VercelPoolClient,
  run: RunRow,
  id: string,
  approved: boolean,
) {
  if (run.status !== "needs_input" || !run.work.batch || run.leaseLive)
    throw new RunError("stale");
  const { rows } = await db.query<RunAction>(
    `SELECT ${ACTION_COLUMNS} FROM chat_run_actions a WHERE a.run_id=$1 AND a.id=$2 AND a.state='proposed'
      AND a.approved IS NULL AND a.goal_version=$3 AND a.batch=$4 FOR UPDATE`,
    [run.id, id, run.goalVersion, run.work.batch],
  );
  const action = rows[0];
  if (
    !action ||
    !action.approval ||
    (approved && !(await checkApproval(run, action)))
  )
    throw new RunError("stale");
  const preview = action.approval.preview;
  if(approved && preview.kind==="calendar"){
    await currentCalendar(run,db);
    const invitation = availableDraft(run,await readCalendarActions(db,run),preview.draftId);
    if (!invitation || canonicalDigest(invitation)!==canonicalDigest(preview.input)) throw new RunError("stale");
  }
  const result = await db.query(
    `UPDATE chat_run_actions SET approved=$3, decided_at=clock_timestamp(),updated_at=clock_timestamp(),
       state=CASE WHEN $3 THEN 'pending' ELSE 'denied' END,
       result_json=CASE WHEN $3 THEN NULL ELSE '{"denied":true}'::jsonb END
     WHERE run_id=$1 AND id=$2 AND (NOT $3 OR (approval_json#>>'{preview,expiresAt}')::timestamptz>clock_timestamp())`,
    [run.id, id, approved],
  );
  if (!result.rowCount) throw new RunError("stale");
  const outstanding = await db.query(
    "SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND batch=$2 AND state='proposed' LIMIT 1",
    [run.id, run.work.batch],
  );
  return !!outstanding.rowCount;
}

/** No earlier command or expired lease is itself authority to dispatch.
 * A local claim is rolled back together with the mutation and receipt.
 * An external claim is durable before leaving the process. */
export async function claimApproved(
  db: VercelPoolClient,
  run: RunRow,
  id: string,
  effect: "local" | "external",
) {
  const { rows } = await db.query<RunAction>(
    `SELECT ${ACTION_COLUMNS} FROM chat_run_actions a WHERE a.run_id=$1 AND a.id=$2 AND a.state='pending'
      AND a.effect=$3 AND a.approved=true AND a.goal_version=$4
      AND EXISTS (SELECT 1 FROM chat_run_commands c WHERE c.run_id=a.run_id AND
        c.body->>'type'='approval' AND c.body->>'operationId'=a.id::text AND c.body->'approved'='true'::jsonb)
      AND NOT EXISTS (SELECT 1 FROM chat_run_actions p WHERE p.run_id=a.run_id AND p.batch=a.batch AND p.state='proposed')
      FOR UPDATE`,
    [run.id, id, effect, run.goalVersion],
  );
  const action = rows[0];
  if (!action || !(await checkApproval(run, action)))
    throw new RunError("unverified");
  const claimed = await db.query(
    `UPDATE chat_run_actions a SET state='executing',updated_at=clock_timestamp()
     FROM chat_runs r WHERE a.run_id=$1 AND a.id=$2 AND r.id=a.run_id AND a.state='pending'
       AND r.lease_until>clock_timestamp() AND r.deadline_at>clock_timestamp()
       AND r.status NOT IN ('stopping','paused','needs_input') AND r.completed_at IS NULL
       AND (a.approval_json#>>'{preview,expiresAt}')::timestamptz>clock_timestamp()`,
    [run.id, id],
  );
  if (!claimed.rowCount) throw new RunError("unverified");
  return action;
}

export const isEffect = (a: Pick<RunAction, "effect">) =>
  a.effect === "local" || a.effect === "external";

export function effectDigest(actions: RunAction[]) {
  const effects = actions.filter(isEffect);
  return effects.length ? canonicalDigest(effects) : undefined;
}

export async function readEffects(db: VercelPoolClient, run: RunRow) {
  // The caller holds the owner, thread and task locks.
  const { rows } = await db.query<RunAction>(
    `SELECT ${ACTION_COLUMNS} FROM chat_run_actions a WHERE a.run_id=$1
      AND a.effect IN ('local','external') ORDER BY a.batch,a.ordinal FOR SHARE`,
    [run.id],
  );
  return rows;
}

export function effectSummary(a: RunAction) {
  if (a.state === "obsolete" && !a.approved) return "";
  // At a non-completed settlement pending approvals become obsolete in the
  // same transaction, after we build the owner's message.
  return describeTaskEffect(
    a.tool,
    a.state === "pending" && a.approved ? "obsolete" : a.state,
    isRecord(a.receipt) && typeof a.receipt.summary === "string"
      ? a.receipt.summary
      : "",
  );
}
