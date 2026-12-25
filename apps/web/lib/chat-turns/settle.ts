import { randomUUID } from "node:crypto";
import type { VercelPoolClient } from "@vercel/postgres";
import { sql } from "@vercel/postgres";
import type { ChatToolActivity } from "@/lib/chat";
import type { TurnCell } from "@/lib/chat-cells";
import type {
  LiveTurn,
  ReplyChecks,
  SettledTurn,
  TurnEventBody,
} from "@/lib/chat-turn-events";
import type { ChatQuoteChecks } from "@/lib/chat-quote-checks";
import { runTransaction } from "@/lib/chat-runs/store";
import type { EndStatus } from "@/lib/chat-runs/types";
import { isRecord } from "@/lib/utils";
import {
  parseContractEvidence,
  type ContractEvidence,
} from "@/lib/contract-evidence";
import {
  appendChatTurnInTransaction,
  type ChatMessageRecord,
} from "@/lib/server-db";
import {
  cancelOpenActions,
  effectOf,
  ownerQuestion,
  readActions,
} from "./approvals";
import { storableJson } from "./event-log";
import { settleFiles } from "@/lib/turn-files/versions";
import { readAdded } from "./inbox";
import { appendLocked, closeAttempt, lockHeldTurn } from "./lease";
import { TURN_LIMITS } from "./limits";
import { blockHead, insertQueued, queuedLevel } from "./queue-rows";
import { readLocked } from "./store";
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

const offerExpiry = () =>
  new Date(Date.now() + TURN_LIMITS.continuationMs).toISOString();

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

/** The owner added a message that no saved step has read. The turn has to read it before it ends. */
export class TurnUnreadError extends Error {
  constructor(readonly inbox: number) {
    super("The turn has unread messages");
    this.name = "TurnUnreadError";
  }
}

/** What the owner said and decided while the turn worked. Requests still open are cancelled. */
async function ownerRecord(
  db: VercelPoolClient,
  row: TurnRow,
  work: TurnWork,
): Promise<Pick<SettledTurn, "steers" | "questions" | "effects">> {
  await cancelOpenActions(db, row.id);
  // Its host is gone or about to be: nobody will learn how this request ended.
  await db.query(
    "UPDATE chat_run_actions SET state='unknown',updated_at=clock_timestamp() WHERE run_id=$1 AND state='executing'",
    [row.id],
  );
  const steers = (row.inboxSeq ? await readAdded(row.id, 0, db) : []).map(
    ({ seq, text, refs }) => ({
      id: String(seq),
      text,
      ...(refs.length ? { refs } : {}),
      ...(seq <= work.consumedInbox
        ? { state: "applied" as const, step: work.steerSteps[seq] }
        : { state: "received" as const }),
    }),
  );
  const actions = await readActions(db, row.id);
  const questions = actions.flatMap(ownerQuestion);
  const effects = actions.flatMap(
    (action) =>
      effectOf({
        ...action,
        summary: isRecord(action.result) ? action.result.summary : "",
      }) ?? [],
  );
  return {
    ...(steers.length ? { steers } : {}),
    ...(questions.length ? { questions } : {}),
    ...(effects.length ? { effects } : {}),
  };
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
    /** What was checked of its files and figures, and the files that passed. */
    checks?: { record: ReplyChecks; passed: readonly string[] };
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
  const { effort } = work;
  // The rows say what the reply made, whatever its last host still knew.
  const settled = await settleFiles(db, row, end.checks?.passed ?? []);
  // Without the switch a reply's files have no such rows, only their place on it.
  const files = work.setup?.files
    ? settled
    : [...settled, ...turn.files.filter(({ id, version }) => !version && settled.every((file) => file.id !== id))];
  // One way on at a time: a reply at its limit offers to keep working, one that broke off a retry.
  const canOffer =
    (status === "completed" || status === "partial") && !end.offer && !end.cut;
  const record: SettledTurn = {
    runId: row.id,
    status,
    workedMs: Math.round(row.activeMs),
    effortTrail: turn.effortTrail,
    commentary: turn.commentary,
    ...(await ownerRecord(db, row, work)),
    ...(work.repairs ? { revised: true as const } : {}),
    ...(end.checks ? { checks: end.checks.record } : {}),
    ...(turn.visuals?.length ? { visuals: turn.visuals } : {}),
    ...(turn.cells?.length
      ? {
          // One the end cut off may still be saved a moment later. The page asks for its row.
          cells: turn.cells.map(({ output: _live, ...cell }): TurnCell =>
            cell.status === "running" ? { ...cell, status: "interrupted" } : cell,
          ),
        }
      : {}),
    ...(turn.workspace?.state === "unavailable" ? { workspace: turn.workspace } : {}),
    ...(end.offer
      ? {
          continuation: {
            expiresAt: offerExpiry(),
          },
        }
      : {}),
    ...(effort.offer && canOffer
      ? {
          effortOffer: {
            id: randomUUID(),
            from: effort.level,
            ...effort.offer,
            expiresAt: offerExpiry(),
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
          ...(files.length ? { files } : {}),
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
  // The chat goes on at the level this reply ended with.
  await db.query("UPDATE chat_threads SET effort_level=$2 WHERE id=$1", [
    row.threadId,
    effort.level,
  ]);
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
        contracts: [...new Set([...work.contracts, ...row.work.contracts])],
        review: undefined,
        refusedFiles: undefined,
        checkpoint: null,
        setup: null,
        calls: {},
        settled: { workedMs: record.workedMs, effortTrail: record.effortTrail },
      }),
      "This reply has ended.",
    ],
  );
  if (status === "cancelled")
    // Someone who stops a reply does not expect the next message to start by itself.
    await blockHead(db, row.threadId, "stopped");
  else {
    const unread = (record.steers ?? []).filter(({ state }) => state === "received");
    // Too late for this reply, so they come next. A full queue leaves them on the reply only.
    for (const { text, refs } of unread.reverse())
      await insertQueued(
        db,
        row.threadId,
        { id: randomUUID(), text, files: [], ...(refs ? { refs } : {}), ...queuedLevel(row.input.level) },
        "first",
      );
  }
  const seq = await appendLocked(db, row.id, [
    ...(end.events ?? []),
    { type: "done", status, messageId: message!.id },
  ]);
  return { message: message!, seq };
}

const NO_ANSWER =
  "SignLoop asked for your answer and waited a day for it, so this reply ended here. What it asked for was not done.";

/** Ends a turn whose owner has not answered in time. The caller holds its lock. */
export async function endOwnerWait(db: VercelPoolClient, row: TurnRow) {
  const turn = await readLocked(db, row.id);
  return settleInTransaction(db, row, {
    status: "partial",
    offer: true,
    work: row.work,
    turn,
    reply: {
      content: [turn.answerText.trim(), NO_ANSWER].filter(Boolean).join("\n\n"),
      provider: row.work.checkpoint?.provider ?? null,
      model: row.work.checkpoint?.model ?? null,
    },
  });
}

/** The host's own settlement, under its lease. */
export async function settleTurn(
  lease: TurnLease,
  end: Parameters<typeof settleInTransaction>[2],
) {
  return runTransaction(async (db) => {
    const row = await lockHeldTurn(db, lease);
    // A message the owner added is read before an answer counts as final. A turn that cannot go on
    // leaves it to the next one.
    const canGoOn = !end.cut && !end.offer && end.status !== "failed";
    if (canGoOn && row.inboxSeq !== end.work.consumedInbox)
      throw new TurnUnreadError(row.inboxSeq);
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
