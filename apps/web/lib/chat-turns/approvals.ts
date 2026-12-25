import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { VercelPoolClient } from "@vercel/postgres";
import {
  describeTaskEffect,
  isContractWriteToolName,
  type TurnApproval,
  type TurnEffect,
} from "@/lib/chat-approval";
import { chatToolApprovalSecret } from "@/lib/chat-engine-config";
import type { ContractMutationTarget } from "@/lib/chat-runs/contract-mutations";
import { canonicalDigest } from "@/lib/chat-runs/store";
import type { OwnerQuestion } from "@/lib/chat-turn-events";
import { revealHidden } from "@/lib/turn-tools/hidden-text";
import { isRecord } from "@/lib/utils";
import { TURN_LIMITS } from "./limits";
import type { PendingCall, TurnOwner } from "./types";

// The one way a unified turn gets its owner's permission (plan section 4.9). A protected operation is
// saved as a chat_run_actions row before anyone is asked. Its card is made on the server from that
// row, and a signature binds both to the owner, the chat, the turn and what the owner had said by
// then. An answer names only the operation. execute.ts carries it out, after checking everything again.

export type ActionState =
  | "pending"
  | "executing"
  | "proposed"
  | "denied"
  | "succeeded"
  | "failed"
  | "obsolete"
  | "unknown";

/** chat_run_actions.approval_json. The input stays in its own column, where it may be larger. */
export type StoredGrant = {
  approvalId: string;
  binding: string;
  /** The card, without the input of a contract change. */
  preview: Omit<TurnApproval, "decision" | "input">;
  target: ContractMutationTarget | null;
};

export type TurnAction = {
  id: string;
  authority: number;
  batch: number;
  ordinal: number;
  callId: string;
  tool: string;
  input: Record<string, unknown>;
  digest: string;
  effect: "read" | "draft" | "local" | "external";
  state: ActionState;
  result: unknown;
  grant: StoredGrant | null;
  approved: boolean | null;
};

export const TURN_ACTION_COLUMNS = `a.id, a.goal_version AS authority, a.batch, a.ordinal, a.call_id AS "callId",
  a.tool, a.input_json AS input, a.digest, a.effect, a.state, a.result_json AS result,
  a.approval_json AS grant, a.approved`;

export const actionDigest = (tool: string, input: unknown) =>
  canonicalDigest([tool, input]);

export type BoundRun = TurnOwner & { id: string; turnId: string };

function bind(
  secret: string,
  run: BoundRun,
  action: Pick<
    TurnAction,
    "id" | "authority" | "batch" | "callId" | "tool" | "digest" | "effect"
  >,
  grant: Omit<StoredGrant, "binding">,
): string {
  const { id, authority, batch, callId, tool, digest, effect } = action;
  return createHmac("sha256", secret)
    .update(
      canonicalDigest({
        kind: "signloop-turn-approval-v1",
        owner: run.userId,
        thread: run.threadId,
        run: run.id,
        turn: run.turnId,
        operation: { id, authority, batch, callId, tool, digest, effect },
        grant,
      }),
    )
    .digest("hex");
}

/** Whether the row is exactly what was saved when its owner was asked, for this owner and turn. */
export function isAuthentic(run: BoundRun, action: TurnAction): boolean {
  const secret = chatToolApprovalSecret();
  if (
    !secret ||
    !action.grant ||
    action.digest !== actionDigest(action.tool, action.input)
  )
    return false;
  const { binding, ...grant } = action.grant;
  const expected = Buffer.from(bind(secret, run, action, grant));
  const given = Buffer.from(String(binding));
  return (
    grant.preview.operationId === action.id &&
    grant.preview.goalVersion === action.authority &&
    grant.preview.tool === action.tool &&
    expected.length === given.length &&
    timingSafeEqual(expected, given)
  );
}

/** A row to insert with the checkpoint of the step that asked for it. */
export type NewAction = Omit<TurnAction, "approved" | "result"> & {
  result?: unknown;
};

type CardOf<K extends TurnApproval["kind"]> = Omit<
  Extract<TurnApproval, { kind: K }>,
  "operationId" | "goalVersion" | "expiresAt" | "cost" | "decision" | "input"
>;
export type Proposal = {
  call: Omit<PendingCall, "id">;
  input: Record<string, unknown>;
  effect: "local" | "external";
  card: CardOf<"contract"> | CardOf<"outbound"> | CardOf<"plan"> | CardOf<"python">;
  target: ContractMutationTarget | null;
};

/** The operation as it is saved and shown. Null without a signing secret: nothing may be asked. */
export function newProposal(
  run: BoundRun,
  proposal: Proposal,
  at: { authority: number; batch: number; ordinal: number },
): { action: NewAction; pending: PendingCall } | null {
  const secret = chatToolApprovalSecret();
  if (!secret) return null;
  const id = randomUUID();
  const { call, input, effect, card, target } = proposal;
  const action = {
    id,
    ...at,
    callId: call.callId ?? `plan_${id}`,
    tool: call.tool,
    input,
    digest: actionDigest(call.tool, input),
    effect,
    state: "proposed" as const,
  };
  const grant = {
    approvalId: call.approvalId ?? id,
    preview: {
      ...card,
      operationId: id,
      goalVersion: at.authority,
      expiresAt: new Date(Date.now() + TURN_LIMITS.ownerWaitMs).toISOString(),
      cost: 0,
    } as StoredGrant["preview"],
    target,
  };
  return {
    action: {
      ...action,
      grant: { ...grant, binding: bind(secret, run, action, grant) },
    },
    pending: { id, ...call },
  };
}

export async function insertActions(
  db: Pick<VercelPoolClient, "query">,
  runId: string,
  actions: readonly NewAction[],
) {
  for (const action of actions)
    await db.query(
      `INSERT INTO chat_run_actions(run_id,id,goal_version,batch,ordinal,call_id,tool,input_json,digest,effect,state,result_json,approval_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        runId,
        action.id,
        action.authority,
        action.batch,
        action.ordinal,
        action.callId,
        action.tool,
        JSON.stringify(action.input),
        action.digest,
        action.effect,
        action.state,
        action.result === undefined ? null : JSON.stringify(action.result),
        action.grant ? JSON.stringify(action.grant) : null,
      ],
    );
}

export async function readActions(
  db: Pick<VercelPoolClient, "query">,
  runId: string,
  batch?: number,
): Promise<TurnAction[]> {
  const { rows } = await db.query<TurnAction>(
    `SELECT ${TURN_ACTION_COLUMNS} FROM chat_run_actions a
     WHERE a.run_id=$1 AND ($2::integer IS NULL OR a.batch=$2) ORDER BY a.batch, a.ordinal`,
    [runId, batch ?? null],
  );
  return rows;
}

/** Proposals and approvals that were not carried out no longer count. What was done stays done. */
export async function cancelOpenActions(
  db: Pick<VercelPoolClient, "query">,
  runId: string,
) {
  await db.query(
    `UPDATE chat_run_actions SET state='obsolete',updated_at=clock_timestamp()
     WHERE run_id=$1 AND state IN ('proposed','pending')`,
    [runId],
  );
}

/** The card as its owner sees it, or null for a row that is not a request. */
export function cardOf(
  action: Pick<TurnAction, "input" | "approved"> & {
    preview: StoredGrant["preview"] | null;
  },
): TurnApproval | null {
  if (!action.preview) return null;
  return {
    ...action.preview,
    ...(action.preview.kind === "contract"
      ? { input: revealHidden(action.input) }
      : {}),
    ...(action.approved === null
      ? {}
      : { decision: { approved: action.approved } }),
  } as TurnApproval;
}

/** A question row as its owner sees it. */
export function ownerQuestion(
  action: Pick<TurnAction, "id" | "tool" | "input" | "result" | "state">,
): OwnerQuestion[] {
  if (action.tool !== "ask_owner") return [];
  const { question, options, blocking } = action.input;
  return [
    {
      id: action.id,
      text: String(question),
      options: Array.isArray(options) ? options.map(String) : [],
      blocking: blocking === true,
      ...(isRecord(action.result) ? { answer: String(action.result.answer) } : {}),
      ...(action.state === "obsolete" ? { withdrawn: true as const } : {}),
    },
  ];
}

const OUTBOUND_EFFECTS: Record<string, string> = {
  search_web: "Web search",
  read_url: "Opening a page",
  http_get: "Opening an address",
  generate_image: "Image request",
  download_to_workspace: "Downloading a file",
};
const OUTBOUND_OUTCOMES: Partial<Record<ActionState, string>> = {
  succeeded: "sent as you approved it.",
  failed: "you approved it, but it did not work.",
  denied: "you declined it. Nothing was sent.",
  obsolete: "you approved it, but it was not sent.",
  unknown:
    "you approved it. It may have been sent, but SignLoop did not get the result.",
};

/** What became of a request, or null while it is open or when there is nothing to tell. */
export function effectOf(action: {
  id: string;
  tool: string;
  state: ActionState;
  approved: boolean | null;
  summary: unknown;
}): TurnEffect | null {
  const { id, tool, state, approved } = action;
  if (state === "proposed" || state === "pending" || state === "executing")
    return null;
  if (approved === null) return null;
  const base = { operationId: id, tool, state };
  if (isContractWriteToolName(tool))
    return {
      ...base,
      summary: describeTaskEffect(
        tool,
        state,
        typeof action.summary === "string" ? action.summary : "",
      ),
    };
  const label = OUTBOUND_EFFECTS[tool];
  return label
    ? { ...base, summary: `${label} — ${OUTBOUND_OUTCOMES[state]}` }
    : null;
}

export type Outcome = {
  /** What the call returns to the model. */
  result: Record<string, unknown>;
  effect: TurnEffect | null;
};
export const DECLINED = {
  declined: true,
  error:
    "The user declined this. It was not done. Do not ask for the same thing again; go on without it.",
};
export const REPLACED = {
  error:
    "This was not done: the user added a message before it could be. Read that message, and ask again only if it is still wanted.",
};
export const UNVERIFIED = {
  error: "This request could not be verified, so nothing was done.",
};
export const LOST = {
  error:
    "This request may have been sent, but its result was lost. Do not assume it worked.",
};

/** The stored outcome of an operation that needs nothing more, or null while it is approved and open. */
export function settledOutcome(action: TurnAction): Outcome | null {
  const effect = effectOf({
    ...action,
    summary: isRecord(action.result) ? action.result.summary : "",
  });
  switch (action.state) {
    case "succeeded":
    case "failed":
      return { result: isRecord(action.result) ? action.result : {}, effect };
    case "denied":
      return { result: DECLINED, effect };
    case "unknown":
      return { result: LOST, effect };
    case "obsolete":
      return { result: REPLACED, effect };
    default:
      return null;
  }
}

/** Record an approved request as done, in the transaction that saves what it brought. The next host reads
 * the result from here. Changes nothing for a call that needed no approval. */
export const completeOutbound = (
  db: Pick<VercelPoolClient, "query">,
  runId: string,
  callId: string,
  result: Record<string, unknown>,
) =>
  db.query(
    `UPDATE chat_run_actions SET state='succeeded',result_json=$3,receipt_json='{"kind":"turn-request-v1"}',updated_at=clock_timestamp()
     WHERE run_id=$1 AND call_id=$2 AND state='executing' AND effect='external'`,
    [runId, callId, JSON.stringify(result)],
  );

/** Record how sent requests ended, with the checkpoint that holds their results. */
export async function finishOutbound(
  db: Pick<VercelPoolClient, "query">,
  runId: string,
  sent: readonly { id: string; ok: boolean }[],
) {
  for (const { id, ok } of sent)
    await db.query(
      `UPDATE chat_run_actions SET state=$3,receipt_json='{"kind":"turn-request-v1"}',updated_at=clock_timestamp()
       WHERE run_id=$1 AND id=$2 AND state='executing'`,
      [runId, id, ok ? "succeeded" : "failed"],
    );
}
