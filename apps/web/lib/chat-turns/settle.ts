import type { VercelPoolClient } from "@vercel/postgres";
import { sql } from "@vercel/postgres";
import type { ChatToolActivity } from "@/lib/chat";
import type {
  LiveTurn,
  SettledTurn,
  TurnEventBody,
} from "@/lib/chat-turn-events";
import type { ChatQuoteChecks } from "@/lib/chat-quote-checks";
import { runTransaction } from "@/lib/chat-runs/store";
import type { EndStatus } from "@/lib/chat-runs/types";
import {
  parseContractEvidence,
  type ContractEvidence,
} from "@/lib/contract-evidence";
import {
  appendChatTurnInTransaction,
  type ChatMessageRecord,
} from "@/lib/server-db";
import { storableJson } from "./event-log";
import { appendLocked, closeAttempt, lockHeldTurn } from "./lease";
import { TURN_LIMITS } from "./limits";
import type { TurnLease, TurnRow, TurnWork } from "./types";

// The end of a turn: its reply joins the chat, its slot is freed and its private working state is
// deleted, in one transaction. Either its host does this while it holds the lease, or a command does
// it under the run's lock; whichever commits first wins, and the other finds the turn finished.

/** Everything the saved reply holds besides the turn's own record. */
export type TurnReply = {
  content: string;
  provider: string | null;
  model: string | null;
  agentMessages?: unknown;
  contractEvidence?: ContractEvidence[];
  webSources?: unknown;
  quoteChecks?: ChatQuoteChecks | null;
};

const EMPTY_REPLY: Record<EndStatus, string> = {
  completed: "Done.",
  partial: "This reply reached its limit before it could write an answer.",
  blocked: "This reply could not continue.",
  cancelled: "Stopped before an answer was written.",
  failed: "SignLoop couldn't finish this reply. Please try again.",
};

/** What earlier replies in the chat read, which a reply without its own checkpoint may repeat. */
async function inheritedEvidence(db: VercelPoolClient, threadId: string) {
  const { rows } = await db.query<{ evidence: unknown }>(
    `SELECT metadata_json->'contractEvidence' AS evidence FROM chat_messages
     WHERE thread_id=$1 AND jsonb_typeof(metadata_json->'contractEvidence')='array'
     ORDER BY position DESC LIMIT 30`,
    [threadId],
  );
  const refs = new Map<string, ContractEvidence>();
  for (const { evidence } of rows)
    for (const ref of parseContractEvidence(evidence) ?? [])
      refs.set(`${ref.id}:${ref.revision}`, ref);
  return [...refs.values()];
}

/** The caller holds the run's lock and has checked that it may end the turn. */
export async function settleInTransaction(
  db: VercelPoolClient,
  row: TurnRow,
  end: {
    status: EndStatus;
    work: TurnWork;
    turn: LiveTurn;
    reply?: TurnReply;
    /** Offer "Keep working" on the saved reply. */
    offer?: boolean;
    /** The model was cut off, so later turns must not take the reply as finished. */
    cut?: boolean;
    /** Events to save before the last one. */
    events?: readonly TurnEventBody[];
  },
): Promise<{ message: ChatMessageRecord; seq: number }> {
  const { status, work, turn } = end;
  const state = work.checkpoint?.state;
  const interrupted =
    status === "cancelled"
      ? "stopped"
      : status === "failed" || end.cut
        ? "error"
        : null;
  const record: SettledTurn = {
    runId: row.id,
    status,
    workedMs: Math.round(row.activeMs),
    effortTrail: turn.effortTrail,
    commentary: turn.commentary,
    ...(end.offer
      ? {
          continuation: {
            expiresAt: new Date(
              Date.now() + TURN_LIMITS.continuationMs,
            ).toISOString(),
          },
        }
      : {}),
  };
  const content =
    (end.reply?.content ?? turn.answerText).trim() || EMPTY_REPLY[status];
  const [message] = await appendChatTurnInTransaction(db, {
    userId: row.userId,
    threadId: row.threadId,
    messages: [
      {
        role: "assistant",
        content: storableJson(content),
        metadata: storableJson({
          turn: record,
          restricted: true,
          model: end.reply?.model ?? work.checkpoint?.model ?? null,
          provider: end.reply?.provider ?? work.checkpoint?.provider ?? null,
          agentMessages: end.reply?.agentMessages ?? [],
          contractEvidence:
            end.reply?.contractEvidence ??
            state?.contractEvidence ??
            (await inheritedEvidence(db, row.threadId)),
          webSources: end.reply?.webSources ?? state?.webSearch?.sources ?? [],
          // A call the end cut off has no result.
          toolActivity: turn.toolActivity.map(
            (item): ChatToolActivity =>
              item.status === "running" ? { ...item, status: "error" } : item,
          ),
          ...(turn.files.length ? { files: turn.files } : {}),
          ...(end.reply?.quoteChecks
            ? { quoteChecks: end.reply.quoteChecks }
            : {}),
          ...(interrupted
            ? { interrupted: true, interruptedReason: interrupted }
            : {}),
        }),
      },
    ],
  });
  await closeAttempt(
    db,
    row,
    status === "cancelled"
      ? "cancelled"
      : status === "failed"
        ? "failed"
        : "saved",
    work.usage,
  );
  // The reply now holds what the chat needs. The working copy can quote private documents, so only
  // the counters and the ids of the contracts it read stay.
  await db.query("DELETE FROM chat_turn_bodies WHERE run_id=$1", [row.id]);
  await db.query(
    `UPDATE chat_runs SET status=$2,completed_at=clock_timestamp(),assistant_message_id=$3,frozen_at=NULL,
       wait_reason=NULL,lease_until=NULL,slot_token=NULL,delivery_until=NULL,work_json=$4,previous_work=NULL,
       state_version=state_version+1,last_message=$5 WHERE id=$1`,
    [
      row.id,
      status,
      message!.id,
      JSON.stringify({
        ...work,
        checkpoint: null,
        setup: null,
        calls: {},
        settled: { workedMs: record.workedMs, effortTrail: record.effortTrail },
      }),
      "This reply has ended.",
    ],
  );
  const seq = await appendLocked(db, row.id, [
    ...(end.events ?? []),
    { type: "done", status, messageId: message!.id },
  ]);
  return { message: message!, seq };
}

/** The host's own settlement, under its lease. */
export async function settleTurn(
  lease: TurnLease,
  end: Parameters<typeof settleInTransaction>[2],
) {
  return runTransaction(async (db) => {
    const row = await lockHeldTurn(db, lease);
    // A message the owner added must be read before the turn can end (plan section 4.8).
    if (row.inboxSeq !== end.work.consumedInbox)
      throw new Error("The turn has unread messages");
    return settleInTransaction(db, row, end);
  });
}

/**
 * Delete the event logs of this owner's turns that ended over an hour ago. Until the recovery alarm
 * exists (plan phase 5) the next turn to end does this, so only an owner's latest logs remain.
 */
export async function pruneTurnEvents(userId: string) {
  await sql.query(
    `DELETE FROM chat_turn_events WHERE run_id IN (SELECT r.id FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
       WHERE t.user_id=$1 AND r.runtime_version>=4 AND r.completed_at<clock_timestamp()-interval '1 hour')`,
    [userId],
  );
}
