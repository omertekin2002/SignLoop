import type { VercelPoolClient } from "@vercel/postgres";
import { z } from "zod";
import {
  canWork,
  turnFilesEnabled,
  turnHandoffEnabled,
  turnsEnabled,
} from "@/lib/chat-runs/policy";
import { canonicalDigest, runTransaction } from "@/lib/chat-runs/store";
import { storableText } from "@/lib/chat-runs/text";
import { isFinished, type RunStatus } from "@/lib/chat-runs/types";
import { isRecord } from "@/lib/utils";
import { EFFORT_LEVELS } from "@/lib/chat-turn-events";
import { SHARING } from "@/lib/turn-files/limits";
import { resolveRefs } from "@/lib/turn-files/versions";
import {
  acceptInTransaction,
  type AcceptedTurn,
  type TurnSubmission,
} from "./accept";
import {
  isAuthentic,
  TURN_ACTION_COLUMNS,
  type TurnAction,
} from "./approvals";
import { addMessage, MAX_ADDED_CHARACTERS } from "./inbox";
import { appendLocked, claimTurn, waitLocked, wakeForOwner } from "./lease";
import { KEEP_WORKING_TEXT, THINK_LONGER_TEXT } from "./note";
import { insertQueued, queuedLevel, readQueue, wasTaken } from "./queue-rows";
import { workToResume } from "./resume";
import { endOwnerWait, settleInTransaction } from "./settle";
import { findRun, lockTurn, readLocked } from "./store";
import {
  TurnError,
  type TurnLease,
  type TurnRow,
  type TurnWork,
} from "./types";

// What an owner can do to a turn. Each command takes effect in one transaction under the run's
// lock and is recorded with it, so a repeated request changes nothing.

const words = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ADDED_CHARACTERS)
  .refine(storableText);

/** Exact versions of files a message is about: the id of each, and its number as its owner saw it. */
export const artifactRefsSchema = z
  .array(z.strictObject({ id: z.uuid().toLowerCase(), version: z.number().int().positive() }))
  .max(SHARING.refs);

export const turnCommandSchema = z.strictObject({
  commandId: z.uuid().toLowerCase(),
  command: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("stop") }),
    z.strictObject({ type: z.literal("continue_inline") }),
    z.strictObject({ type: z.literal("keep_working") }),
    /** "Think longer" and "Keep …" on a reply that offered a higher level. */
    z.strictObject({
      type: z.enum(["accept_effort", "decline_effort"]),
      offerId: z.uuid().toLowerCase(),
    }),
    /** Stops one Python cell. The reply goes on. */
    z.strictObject({ type: z.literal("interrupt_cell"), callId: z.string().min(1).max(200) }),
    z.strictObject({ type: z.literal("steer"), text: words, artifactRefs: artifactRefsSchema.optional() }),
    z.strictObject({
      type: z.literal("approval"),
      operationId: z.uuid().toLowerCase(),
      approved: z.boolean(),
    }),
    z.strictObject({
      type: z.literal("answer"),
      questionId: z.uuid().toLowerCase(),
      text: words,
    }),
    z.strictObject({
      type: z.literal("start_plan"),
      operationId: z.uuid().toLowerCase(),
    }),
    /** Declines the plan and says what to change. */
    z.strictObject({
      type: z.literal("change_plan"),
      operationId: z.uuid().toLowerCase(),
      text: words,
    }),
  ]),
});
export type TurnCommand = z.output<typeof turnCommandSchema>["command"];

export async function ref(userId: string, id: string) {
  const run = await findRun(userId, id);
  if (!run || run.runtimeVersion < 4) throw new TurnError("gone");
  return { userId, id, threadId: run.threadId };
}

/** True when this command was recorded before. The same id for another command is refused. */
async function wasApplied(
  db: VercelPoolClient,
  row: TurnRow,
  commandId: string,
  command: TurnCommand,
) {
  const { rows } = await db.query<{ digest: string }>(
    "SELECT digest FROM chat_run_commands WHERE run_id=$1 AND command_id=$2",
    [row.id, commandId],
  );
  if (!rows[0]) return false;
  if (rows[0].digest !== canonicalDigest(command)) throw new TurnError("conflict");
  return true;
}

async function record(
  db: VercelPoolClient,
  row: TurnRow,
  commandId: string,
  command: TurnCommand,
) {
  await db.query(
    `WITH counted AS (UPDATE chat_runs SET command_seq=command_seq+1 WHERE id=$1 RETURNING command_seq, state_version)
     INSERT INTO chat_run_commands(run_id,command_id,seq,digest,body,applied_version)
     SELECT $1,$2,command_seq,$3,$4,state_version FROM counted`,
    // What the owner wrote is kept once, where the turn reads it.
    [
      row.id,
      commandId,
      canonicalDigest(command),
      JSON.stringify({ ...command, ...("text" in command ? { text: undefined } : {}) }),
    ],
  );
}

/** What an owner's answer or added message did. */
export type OwnerReceipt = {
  seq: number;
  status: RunStatus;
  /** Nothing is left to ask, so the turn goes on now, in the request that says so. */
  resume: boolean;
  /** The turn had ended first. An added message becomes the next one; nothing else can count. */
  ended: boolean;
  /** The id of the added message. */
  added?: string;
};

type OwnerCommand = Extract<
  TurnCommand,
  { type: "steer" | "approval" | "answer" | "start_plan" | "change_plan" }
>;

/** The one open request with this id in the step that waits. An id never names anything else. */
async function lockRequest(
  db: VercelPoolClient,
  row: TurnRow,
  id: string,
): Promise<TurnAction> {
  const { rows } = await db.query<TurnAction & { live: boolean }>(
    `SELECT ${TURN_ACTION_COLUMNS} FROM chat_run_actions a WHERE a.run_id=$1 AND a.id=$2 FOR UPDATE`,
    [row.id, id],
  );
  const action = rows[0];
  if (!action) throw new TurnError("stale");
  if (action.state !== "proposed") throw new TurnError("answered");
  if (
    row.status !== "needs_input" ||
    action.batch !== row.work.checkpoint?.pending?.batch ||
    action.authority !== row.authorityVersion
  )
    throw new TurnError("stale");
  return action;
}

async function decide(
  db: VercelPoolClient,
  row: TurnRow,
  id: string,
  approved: boolean,
  kind: "plan" | "call",
) {
  const action = await lockRequest(db, row, id);
  if (
    !action.grant ||
    (action.grant.preview.kind === "plan") !== (kind === "plan") ||
    // Declining is always safe. An approval must be of exactly what was shown.
    (approved && !isAuthentic(row, action))
  )
    throw new TurnError("stale");
  const { rowCount } = await db.query(
    `UPDATE chat_run_actions SET approved=$3,decided_at=clock_timestamp(),updated_at=clock_timestamp(),
       state=CASE WHEN $3 THEN 'pending' ELSE 'denied' END
     WHERE run_id=$1 AND id=$2
       AND (NOT $3 OR (approval_json#>>'{preview,expiresAt}')::timestamptz>clock_timestamp())`,
    [row.id, id, approved],
  );
  if (!rowCount) throw new TurnError("stale");
}

/**
 * After the owner said something to a turn that waited for them: true when nothing is left to ask, and
 * the turn is due at once. Every way to answer or add to a turn ends with this, under the turn's lock.
 */
export async function wakeIfAnswered(
  db: VercelPoolClient,
  row: TurnRow,
): Promise<{ seq: number; resume: boolean }> {
  const { rows } = await db.query<{ open: number }>(
    "SELECT count(*)::integer AS open FROM chat_run_actions WHERE run_id=$1 AND state='proposed'",
    [row.id],
  );
  const { open } = rows[0]!;
  const seq = await appendLocked(db, row.id, [{ type: "approval", pending: open }]);
  if (!open) await wakeForOwner(db, row, turnHandoffEnabled(row.userId));
  return { seq, resume: !open };
}

/**
 * Something the owner says to a live turn: a message to take into account, a decision, or an answer.
 * It is saved under the turn's lock. When nothing is left to ask, the turn is due at once.
 */
export async function answerTurn(
  userId: string,
  id: string,
  commandId: string,
  command: OwnerCommand,
): Promise<OwnerReceipt> {
  const target = await ref(userId, id);
  const receipt = await runTransaction<OwnerReceipt>(async (db) => {
    let row = await lockTurn(db, target);
    if (await wasApplied(db, row, commandId, command))
      return { seq: row.lastSeq, status: row.status, resume: false, ended: false };
    if (row.expired) {
      await endOwnerWait(db, row);
      row = await lockTurn(db, target);
    }
    if (isFinished(row.status))
      return { seq: row.lastSeq, status: row.status, resume: false, ended: true };
    let added: string | undefined;
    switch (command.type) {
      case "steer":
        await addMessage(db, row, command.text, command.artifactRefs);
        added = String(row.inboxSeq + 1);
        break;
      case "approval":
        await decide(db, row, command.operationId, command.approved, "call");
        break;
      case "start_plan":
        await decide(db, row, command.operationId, true, "plan");
        break;
      case "change_plan":
        await decide(db, row, command.operationId, false, "plan");
        await addMessage(db, row, command.text);
        break;
      case "answer": {
        const action = await lockRequest(db, row, command.questionId);
        if (action.tool !== "ask_owner") throw new TurnError("stale");
        await db.query(
          `UPDATE chat_run_actions SET state='succeeded',result_json=$3,updated_at=clock_timestamp()
           WHERE run_id=$1 AND id=$2`,
          [row.id, action.id, JSON.stringify({ answer: command.text })],
        );
        await appendLocked(db, row.id, [
          {
            type: "question",
            question: {
              id: action.id,
              text: String(action.input.question),
              options: [],
              blocking: true,
              answer: command.text,
            },
          },
        ]);
        break;
      }
    }
    await record(db, row, commandId, command);
    if (row.status !== "needs_input")
      return { seq: row.lastSeq + 1, status: row.status, resume: false, ended: false, added };
    const { seq, resume } = await wakeIfAnswered(db, row);
    return { seq, status: resume ? "working" : row.status, resume, ended: false };
  });
  // Said after the commit, so that a wait that ran out stays ended.
  if (receipt.ended && command.type !== "steer") throw new TurnError("stale");
  return receipt;
}

/**
 * Take a turn its owner has just answered into this request. `running` when a background host was
 * faster, or no slot is free: then the turn goes on by itself, or waits for Continue.
 */
export async function resumeAnswered(
  userId: string,
  id: string,
): Promise<Continued> {
  const target = await ref(userId, id);
  try {
    return await runTransaction(async (db) => {
      const row = await lockTurn(db, target);
      if (isFinished(row.status) || row.leaseLive || row.status !== "working")
        return { kind: "running", id };
      if (!canWork(userId)) throw new TurnError("closed");
      const work = await workToResume(db, row);
      return { kind: "claimed", lease: await claimTurn(db, row, work, "request"), row, work };
    });
  } catch (error) {
    if (!(error instanceof TurnError)) throw error;
    if (!turnHandoffEnabled(userId))
      await runTransaction(async (db) => {
        const row = await lockTurn(db, target);
        if (row.status === "working" && !row.leaseLive)
          await waitLocked(db, row, row.work, { reason: "handoff_off" });
      });
    return { kind: "running", id };
  }
}

/**
 * A message for a reply that had just ended is not lost: it is sent as the next one, under the
 * command's id, so a repeat finds the same turn. Behind other waiting messages it takes its place in line.
 */
export async function sendAfterEnd(
  userId: string,
  id: string,
  commandId: string,
  { text, artifactRefs = [] }: Pick<Extract<TurnCommand, { type: "steer" }>, "text" | "artifactRefs">,
): Promise<AcceptedTurn | { kind: "queued" }> {
  const target = await ref(userId, id);
  return runTransaction(async (db) => {
    const row = await lockTurn(db, target);
    const queue = await readQueue(db, row.threadId);
    if (
      queue.some((item) => item.id === commandId) ||
      (await wasTaken(db, row.threadId, commandId))
    )
      return { kind: "queued" };
    if (queue.length) {
      const refs = turnFilesEnabled(userId) ? await resolveRefs(db, row.threadId, artifactRefs, { lenient: true }) : [];
      if (!(await insertQueued(db, row.threadId, { id: commandId, text, files: [], refs, ...queuedLevel(row.input.level) })))
        throw new TurnError("queue_full");
      return { kind: "queued" };
    }
    const accepted = await acceptInTransaction(db, target, commandId, {
      text,
      fileIds: [],
      level: row.input.level,
      ...(artifactRefs.length ? { refs: artifactRefs } : {}),
    });
    if (accepted.kind === "degraded") throw new TurnError("closed");
    return accepted;
  });
}

export type StopReceipt = { seq: number; status: RunStatus };

/**
 * End a turn now, whether or not a host is working on it, with what it had saved and streamed. The
 * host finds its turn finished, writes nothing more and aborts its model call. An owner can always
 * stop, whatever the switches say.
 */
export async function stopTurn(
  userId: string,
  id: string,
  commandId: string,
): Promise<StopReceipt> {
  const target = await ref(userId, id);
  return runTransaction(async (db) => {
    const row = await lockTurn(db, target);
    const command = { type: "stop" } as const;
    // Finished first, perhaps by the answer itself: that end stands.
    if ((await wasApplied(db, row, commandId, command)) || isFinished(row.status))
      return { seq: row.lastSeq, status: row.status };
    const turn = await readLocked(db, row.id);
    await record(db, row, commandId, command);
    const { seq } = await settleInTransaction(db, row, {
      status: "cancelled",
      work: row.work,
      turn,
    });
    return { seq, status: "cancelled" };
  });
}

export type Continued =
  | { kind: "claimed"; lease: TurnLease; row: TurnRow; work: TurnWork }
  /** Something already runs it: this command, an earlier one, or the first request. */
  | { kind: "running"; id: string };

/**
 * Work on a waiting turn again, or on one whose host was lost, from its last saved step. A turn that
 * goes on by itself in the background needs no Continue, so an old page's changes nothing.
 */
export async function continueTurn(
  userId: string,
  id: string,
  commandId: string,
): Promise<Continued> {
  const target = await ref(userId, id);
  return runTransaction(async (db) => {
    const row = await lockTurn(db, target);
    const command = { type: "continue_inline" } as const;
    if (await wasApplied(db, row, commandId, command))
      return { kind: "running", id };
    if (isFinished(row.status)) throw new TurnError("stale");
    if (row.status === "needs_input") {
      // Only an answer goes on with it, or the end of its wait.
      if (row.expired) await endOwnerWait(db, row);
      return { kind: "running", id };
    }
    if (
      row.leaseLive ||
      (turnHandoffEnabled(userId) &&
        !(row.status === "waiting" && row.waitReason === "handoff_off"))
    )
      return { kind: "running", id };
    if (!canWork(userId)) throw new TurnError("closed");
    await record(db, row, commandId, command);
    const work = await workToResume(db, row);
    return { kind: "claimed", lease: await claimTurn(db, row, work, "request"), row, work };
  });
}

/** The offer a saved reply makes under `metadata.turn.<name>`, and whether it can be taken up. The
 * caller holds the chat's lock, so one of two devices is first. */
async function replyOffer(
  db: VercelPoolClient,
  row: TurnRow,
  name: "continuation" | "effortOffer",
  commandId: string,
) {
  const { rows } = await db.query<{ messageId: string; offer: unknown; last: boolean }>(
    `SELECT m.id AS "messageId", m.metadata_json#>ARRAY['turn',$3] AS offer,
      m.position=(SELECT max(position) FROM chat_messages WHERE thread_id=m.thread_id) AS last
     FROM chat_messages m JOIN chat_runs r ON r.assistant_message_id=m.id
     WHERE r.id=$1 AND m.thread_id=$2`,
    [row.id, row.threadId, name],
  );
  const reply = rows[0];
  const offer = reply && isRecord(reply.offer) ? reply.offer : null;
  if (!offer) throw new TurnError("stale");
  const repeated = offer.usedBy === commandId;
  const open =
    !offer.usedBy &&
    !offer.declined &&
    reply!.last &&
    Date.parse(String(offer.expiresAt)) > Date.now();
  if (!repeated && !open) throw new TurnError("stale");
  return { offer, repeated, messageId: reply!.messageId };
}

/**
 * Take up a reply's offer: a new turn that follows from the reply, which stays as it is. An offer
 * works once, until it expires, and only while the reply is the chat's last message. The command's id
 * is the new turn's id, so a repeated request finds the same turn.
 */
async function takeUpOffer(
  userId: string,
  id: string,
  commandId: string,
  name: "continuation" | "effortOffer",
  next: (
    row: TurnRow,
    offer: Record<string, unknown>,
  ) => { submission: TurnSubmission; paid?: boolean },
): Promise<AcceptedTurn & { turnId: string }> {
  const target = await ref(userId, id);
  return runTransaction(async (db) => {
    const row = await lockTurn(db, target);
    const { offer, repeated, messageId } = await replyOffer(db, row, name, commandId);
    if (!repeated && !turnsEnabled(userId)) throw new TurnError("closed");
    await db.query(
      `UPDATE chat_messages SET metadata_json=jsonb_set(metadata_json,ARRAY['turn',$3,'usedBy'],to_jsonb($2::text)) WHERE id=$1`,
      [messageId, commandId, name],
    );
    const { submission, paid } = next(row, offer);
    const accepted = await acceptInTransaction(db, target, commandId, submission, {
      paid,
    });
    // Without a turn there is nothing to answer in this request, so the offer stays unused.
    if (accepted.kind === "degraded") throw new TurnError("closed");
    return { ...accepted, turnId: commandId };
  });
}

/** "Keep working" on a reply that stopped at a limit: new limits, and a charge of its own. */
export const keepWorking = (userId: string, id: string, commandId: string) =>
  takeUpOffer(userId, id, commandId, "continuation", (row) => ({
    submission: {
      text: KEEP_WORKING_TEXT,
      fileIds: [],
      level: row.input.level,
      continues: row.id,
    },
  }));

/** "Think longer" on a reply that offered a higher level. The reply's own charge covers it. */
export const acceptEffort = (
  userId: string,
  id: string,
  commandId: string,
  offerId: string,
) =>
  takeUpOffer(userId, id, commandId, "effortOffer", (row, offer) => {
    const start = EFFORT_LEVELS.find((level) => level === offer.to);
    if (offer.id !== offerId || !start) throw new TurnError("stale");
    return {
      paid: true,
      submission: {
        text: THINK_LONGER_TEXT,
        fileIds: [],
        // The chat stays on Auto; only this reply was asked to begin higher.
        level: row.input.level,
        continues: row.id,
        start,
      },
    };
  });

/** "Keep Instant": the offer is gone on every device. Repeating it changes nothing. */
export async function declineEffort(
  userId: string,
  id: string,
  offerId: string,
): Promise<StopReceipt> {
  const target = await ref(userId, id);
  return runTransaction(async (db) => {
    const row = await lockTurn(db, target);
    await db.query(
      `UPDATE chat_messages m SET metadata_json=jsonb_set(m.metadata_json,'{turn,effortOffer,declined}','true')
       FROM chat_runs r WHERE r.id=$1 AND m.id=r.assistant_message_id AND m.thread_id=$2
         AND m.metadata_json#>>'{turn,effortOffer,id}'=$3 AND m.metadata_json#>'{turn,effortOffer,usedBy}' IS NULL`,
      [row.id, row.threadId, offerId],
    );
    return { seq: row.lastSeq, status: row.status };
  });
}
