import type { VercelPoolClient } from "@vercel/postgres";
import { z } from "zod";
import { parseContractEvidence } from "@/lib/contract-evidence";
import { canWork, turnsEnabled } from "@/lib/chat-runs/policy";
import { canonicalDigest, runTransaction } from "@/lib/chat-runs/store";
import { isFinished, type RunStatus } from "@/lib/chat-runs/types";
import { isRecord } from "@/lib/utils";
import { CONTRACT_TEXT_REVISION } from "@/lib/server-db";
import { acceptInTransaction, type AcceptedTurn } from "./accept";
import { claimTurn, uncertainCalls } from "./lease";
import { LIVE_TURN_SQL, parseLiveTurn } from "./live";
import { KEEP_WORKING_TEXT } from "./note";
import { settleInTransaction } from "./settle";
import { findRun, lockTurn } from "./store";
import {
  TurnError,
  type TurnLease,
  type TurnRow,
  type TurnWork,
} from "./types";

// What an owner can do to a turn. Each command takes effect in one transaction under the run's
// lock and is recorded with it, so a repeated request changes nothing.

export const turnCommandSchema = z.strictObject({
  commandId: z.uuid().toLowerCase(),
  command: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("stop") }),
    z.strictObject({ type: z.literal("continue_inline") }),
    z.strictObject({ type: z.literal("keep_working") }),
  ]),
});
export type TurnCommand = z.output<typeof turnCommandSchema>["command"];

async function ref(userId: string, id: string) {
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
    [row.id, commandId, canonicalDigest(command), JSON.stringify(command)],
  );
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
    const { rows } = await db.query<{ turn: unknown }>(
      `SELECT ${LIVE_TURN_SQL} AS turn FROM chat_runs r WHERE r.id=$1`,
      [row.id],
    );
    await record(db, row, commandId, command);
    const { seq } = await settleInTransaction(db, row, {
      status: "cancelled",
      work: row.work,
      turn: parseLiveTurn(rows[0]!.turn),
    });
    return { seq, status: "cancelled" };
  });
}

/** Whether every contract the saved work quotes still has the text it was read from. */
async function evidenceIsCurrent(db: VercelPoolClient, row: TurnRow) {
  const refs = parseContractEvidence(
    row.work.checkpoint?.state.contractEvidence ?? [],
  );
  if (!refs) return false;
  if (!refs.length) return true;
  const { rows } = await db.query<{ id: string; revision: string }>(
    `SELECT id, ${CONTRACT_TEXT_REVISION} AS revision FROM contracts
     WHERE user_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE`,
    [row.userId, refs.map(({ id }) => id)],
  );
  const current = new Map(rows.map((item) => [item.id, item.revision]));
  return refs.every(({ id, revision }) => current.get(id) === revision);
}

export type Continued =
  | { kind: "claimed"; lease: TurnLease; row: TurnRow; work: TurnWork }
  /** Something already runs it: this command, an earlier one, or the first request. */
  | { kind: "running"; id: string };

/** Work on a waiting turn again, or on one whose host was lost, from its last saved step. */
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
    if (row.leaseLive) return { kind: "running", id };
    if (!canWork(userId)) throw new TurnError("closed");
    await record(db, row, commandId, command);
    const lostHost = row.status === "working";
    const spent = await uncertainCalls(db, row);
    const call = (tool: string) => spent[tool] ?? 0;
    const { usage } = row.work;
    let work: TurnWork = {
      ...row.work,
      faults: row.work.faults + (lostHost ? 1 : 0),
      usage: {
        ...usage,
        modelCalls:
          usage.modelCalls + (lostHost && row.work.next === "segment" ? 1 : 0),
        searches: usage.searches + call("search_web"),
        pageReads: usage.pageReads + call("read_url"),
        httpFetches: usage.httpFetches + call("http_get"),
        images: usage.images + call("generate_image"),
      },
    };
    // Saved work that quotes a contract's old text cannot be used. Answer again from the question.
    if (!(await evidenceIsCurrent(db, row)))
      work = { ...work, next: "segment", checkpoint: null, setup: null };
    return { kind: "claimed", lease: await claimTurn(db, row, work), row, work };
  });
}

/**
 * Accept "Keep working" on a reply that stopped at a limit: a new turn, with its own limits and
 * charge, that follows from the reply. The offer works once, until it expires, and only while the
 * reply is the chat's last message. The command's id is the new turn's id, so a repeated request
 * finds the same turn.
 */
export async function keepWorking(
  userId: string,
  id: string,
  commandId: string,
): Promise<AcceptedTurn & { turnId: string }> {
  const target = await ref(userId, id);
  return runTransaction(async (db) => {
    const row = await lockTurn(db, target);
    const { rows } = await db.query<{ messageId: string; offer: unknown; last: boolean }>(
      `SELECT m.id AS "messageId", m.metadata_json#>'{turn,continuation}' AS offer,
        m.position=(SELECT max(position) FROM chat_messages WHERE thread_id=m.thread_id) AS last
       FROM chat_messages m JOIN chat_runs r ON r.assistant_message_id=m.id
       WHERE r.id=$1 AND m.thread_id=$2`,
      [row.id, row.threadId],
    );
    const reply = rows[0];
    const offer = reply && isRecord(reply.offer) ? reply.offer : null;
    const repeated = offer?.usedBy === commandId;
    if (
      !offer ||
      (offer.usedBy && !repeated) ||
      (!repeated &&
        (!reply!.last || !(Date.parse(String(offer.expiresAt)) > Date.now())))
    )
      throw new TurnError("stale");
    if (!repeated && !turnsEnabled(userId)) throw new TurnError("closed");
    await db.query(
      `UPDATE chat_messages SET metadata_json=jsonb_set(metadata_json,'{turn,continuation,usedBy}',to_jsonb($2::text)) WHERE id=$1`,
      [reply!.messageId, commandId],
    );
    const accepted = await acceptInTransaction(db, target, commandId, {
      text: KEEP_WORKING_TEXT,
      fileIds: [],
      level: row.input.level,
      continues: row.id,
    });
    // Without a turn there is nothing to answer in this request, so the offer stays unused.
    if (accepted.kind === "degraded") throw new TurnError("closed");
    return { ...accepted, turnId: commandId };
  });
}
