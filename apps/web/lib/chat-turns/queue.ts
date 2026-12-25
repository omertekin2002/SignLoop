import { sql, type VercelPoolClient } from "@vercel/postgres";
import { z } from "zod";
import {
  EFFORT_LEVELS,
  type QueueBlock,
  type QueuedMessage,
} from "@/lib/chat-turn-events";
import {
  MAX_CHAT_FILES_PER_MESSAGE,
  type ChatFileInfo,
} from "@/lib/chat-files-constants";
import { turnHandoffEnabled, turnHandoffOwners } from "@/lib/chat-runs/policy";
import { lockThread, RunError, runTransaction } from "@/lib/chat-runs/store";
import { storableText } from "@/lib/chat-runs/text";
import { ensureSchema } from "@/lib/server-db";
import {
  acceptInTransaction,
  readFiles,
  type AcceptedTurn,
  type TurnSubmission,
} from "./accept";
import { armRecovery } from "./alarm";
import { resolveRefs } from "@/lib/turn-files/versions";
import { artifactRefsSchema, wakeIfAnswered } from "./commands";
import { addMessage, MAX_ADDED_CHARACTERS } from "./inbox";
import { appendLocked } from "./lease";
import { QUEUE_RETRY_SECONDS } from "./limits";
import {
  blockHead,
  insertQueued,
  isRecorded,
  queuedLevel,
  readQueue,
  recordInQueue,
  removeQueued,
} from "./queue-rows";
import { endOwnerWait } from "./settle";
import { lockTurn } from "./store";
import { TurnError, type TurnOwner } from "./types";

// Messages lined up behind a reply (plan section 4.9). When a reply has ended, and only after that is
// saved, the first one becomes a turn of its own, under its own id, so however many hosts, pages and
// sweeps try, it is sent and charged once. One that cannot be sent keeps its place and says why.

const text = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ADDED_CHARACTERS)
  .refine(storableText);
const id = z.uuid().toLowerCase();
export const queueCommandSchema = z.strictObject({
  commandId: id,
  command: z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("queue"),
      text,
      files: z.array(id).max(MAX_CHAT_FILES_PER_MESSAGE).default([]),
      /** Absent from pages that offer no choice. */
      level: z.enum(["auto", ...EFFORT_LEVELS]).default("auto"),
      artifactRefs: artifactRefsSchema.optional(),
    }),
    z.strictObject({ type: z.literal("queue_update"), itemId: id, text }),
    z.strictObject({ type: z.literal("queue_delete"), itemId: id }),
    z.strictObject({ type: z.literal("queue_send_now"), itemId: id }),
  ]),
});
export type QueueCommand = z.output<typeof queueCommandSchema>["command"];

const submissionOf = (item: QueuedMessage): TurnSubmission => ({
  text: item.text,
  fileIds: item.files.map((file) => file.id),
  level: item.level ?? "auto",
  ...(item.refs?.length ? { refs: item.refs } : {}),
});

async function lockQueue(db: VercelPoolClient, owner: TurnOwner) {
  await lockThread(db, owner).catch((error: unknown) => {
    throw error instanceof RunError ? new TurnError("gone") : error;
  });
  const { rows } = await db.query<{ id: string; turn: boolean }>(
    `SELECT id, runtime_version>=4 AS turn FROM chat_runs
     WHERE thread_id=$1 AND completed_at IS NULL AND status<>'queued'`,
    [owner.threadId],
  );
  return rows[0] ?? null;
}

/** Tells every page that follows the chat's live turn to read the queue again. */
const announce = (db: VercelPoolClient, live: { id: string; turn: boolean } | null) =>
  live?.turn ? appendLocked(db, live.id, [{ type: "queue" }]) : undefined;

export type QueueResult =
  /** `idle`: nothing is worked on, so the first message may be sent now. */
  | { kind: "saved"; queue: QueuedMessage[]; idle: boolean }
  /** The message now belongs to the reply being worked on. */
  | {
      kind: "added";
      queue: QueuedMessage[];
      runId: string;
      /** The reply waited for its owner. It goes on now, in the request that says so. */
      resume: boolean;
    };

/** Change one chat's queue. Adding uses the command's id as the message's, so a repeat adds nothing. */
export async function changeQueue(
  owner: TurnOwner,
  commandId: string,
  command: QueueCommand,
): Promise<QueueResult> {
  return runTransaction(async (db) => {
    const live = await lockQueue(db, owner);
    const { threadId } = owner;
    const before = await readQueue(db, threadId);
    switch (command.type) {
      case "queue": {
        const { rowCount: sent } = await db.query(
          "SELECT 1 FROM chat_runs WHERE thread_id=$1 AND turn_id=$2",
          [threadId, commandId],
        );
        const waits = before.some((item) => item.id === commandId);
        if (sent || waits || (await isRecorded(db, threadId, commandId)))
          // A repeat is not a new wish to send: it leaves a stopped line stopped.
          return {
            kind: "saved",
            queue: before,
            idle: !live && before[0]?.blocked !== "stopped",
          };
        const files: ChatFileInfo[] = await readFiles(db, threadId, command.files);
        const refs = await resolveRefs(db, owner, command.artifactRefs ?? []);
        if (!(await insertQueued(db, threadId, { id: commandId, text: command.text, files, refs, ...queuedLevel(command.level) })))
          throw new TurnError("queue_full");
        break;
      }
      case "queue_update": {
        // Repeated, it would clear a reason that arose since, or bring back older words.
        if (await isRecorded(db, threadId, commandId)) break;
        // Editing also clears why it was held back, so it is tried again. Without the file that is gone.
        const { rowCount } = await db.query(
          `UPDATE chat_thread_queue SET text=$3,
             blocked_reason=CASE WHEN blocked_reason IN ('invalid','file_gone') THEN NULL ELSE blocked_reason END,
             next_wake_at=CASE WHEN blocked_reason IN ('invalid','file_gone') THEN NULL ELSE next_wake_at END
           WHERE thread_id=$1 AND id=$2`,
          [threadId, command.itemId, command.text],
        );
        if (!rowCount) throw new TurnError("stale");
        await recordInQueue(db, threadId, commandId);
        break;
      }
      case "queue_delete":
        // Deleted before, or sent meanwhile: either way it no longer waits.
        if (await removeQueued(db, threadId, command.itemId)) {
          await recordInQueue(db, threadId, command.itemId);
          // The stop was meant for the whole line, not for its first message.
          if (before[0]?.id === command.itemId && before[0].blocked === "stopped")
            await blockHead(db, threadId, "stopped");
        }
        break;
      case "queue_send_now": {
        const item = before.find((queued) => queued.id === command.itemId);
        if (!item) {
          // This very command has sent it. Otherwise it was deleted, or sent, on another device.
          if (await isRecorded(db, threadId, commandId)) return { kind: "saved", queue: before, idle: false };
          throw new TurnError("stale");
        }
        // Its owner has to say first what it means without the file.
        if (item.blocked === "file_gone") throw new TurnError("version_gone");
        await recordInQueue(db, threadId, commandId);
        if (!live) {
          await removeQueued(db, threadId, item.id);
          await insertQueued(db, threadId, item, "first");
          break;
        }
        // A reply is being worked on, so "now" means that one. It cannot take new files.
        if (!live.turn || item.files.length) throw new TurnError("conflict");
        const row = await lockTurn(db, { ...owner, id: live.id });
        if (row.expired) {
          // It waited too long and ends here, so the message starts a reply of its own.
          await endOwnerWait(db, row);
          await removeQueued(db, threadId, item.id);
          await insertQueued(db, threadId, item, "first");
          return { kind: "saved", queue: await readQueue(db, threadId), idle: true };
        }
        await removeQueued(db, threadId, item.id);
        await recordInQueue(db, threadId, item.id);
        await addMessage(db, row, item.text, item.refs);
        await announce(db, live);
        const { resume } =
          row.status === "needs_input"
            ? await wakeIfAnswered(db, row)
            : { resume: false };
        return { kind: "added", queue: await readQueue(db, threadId), runId: live.id, resume };
      }
    }
    await announce(db, live);
    return { kind: "saved", queue: await readQueue(db, threadId), idle: !live };
  });
}

const inSeconds = (seconds: number) =>
  new Date(Date.now() + seconds * 1000).toISOString();

/** Why a message could not be sent, and when to try again. Null for a refusal that is not its own. */
function blockFor(error: TurnError): { reason: QueueBlock; retryAt?: string } | null {
  switch (error.code) {
    case "quota":
      return { reason: "quota", retryAt: error.rejection?.resetAt };
    case "busy":
    case "too_many":
    case "conflict":
      return { reason: "capacity", retryAt: inSeconds(QUEUE_RETRY_SECONDS) };
    case "closed":
      return { reason: "closed", retryAt: inSeconds(QUEUE_RETRY_SECONDS) };
    case "invalid":
      return { reason: "invalid" };
    case "version_gone":
      return { reason: "file_gone" };
    case "files_off":
      return { reason: "files_off", retryAt: inSeconds(QUEUE_RETRY_SECONDS) };
    default:
      return null;
  }
}

export type Promoted = Extract<AcceptedTurn, { kind: "accepted" }>;

/**
 * Make the chat's first message a turn, for this request or a background host. Null when there is
 * nothing to send now. A refusal is kept with the message and thrown.
 */
export async function promoteHead(
  owner: TurnOwner,
  host: "request" | "background",
): Promise<Promoted | null> {
  let head: string | null = null;
  try {
    return await runTransaction(async (db) => {
      if (await lockQueue(db, owner)) return null;
      const item = (await readQueue(db, owner.threadId))[0];
      // Read under the lock: another promotion may have sent one, and its owner stopped that.
      if (!item || item.blocked === "file_gone" || (host === "background" && item.blocked === "stopped")) return null;
      head = item.id;
      const accepted = await acceptInTransaction(db, owner, item.id, submissionOf(item), {
        queued: true,
        host,
      });
      // Its reply is already saved, so it only has to leave the line.
      if (accepted.kind === "degraded") throw new TurnError("closed");
      await removeQueued(db, owner.threadId, item.id);
      await recordInQueue(db, owner.threadId, item.id);
      return accepted.kind === "accepted" ? accepted : null;
    });
  } catch (error) {
    const block = error instanceof TurnError ? blockFor(error) : null;
    if (head && block)
      await runTransaction(async (db) => {
        await lockQueue(db, owner);
        const first = (await readQueue(db, owner.threadId))[0];
        if (first?.id === head && (host === "request" || first.blocked !== "stopped"))
          await blockHead(db, owner.threadId, block.reason, block.retryAt);
      });
    throw error;
  }
}

/** After a reply ended: send the next message in the background, or leave it to the open page when
 * there is no background work. `mayGoOn` turns false when a sweep's time is up. Never throws. */
export async function promoteNext(
  owner: TurnOwner,
  mayGoOn: () => boolean = () => true,
): Promise<void> {
  try {
    await ensureSchema();
    const { rows } = await sql.query<{ stopped: boolean }>(
      `SELECT coalesce(blocked_reason IN ('stopped','file_gone'),false) AS stopped FROM chat_thread_queue
       WHERE thread_id=$1 AND position=0`,
      [owner.threadId],
    );
    if (!rows[0] || rows[0].stopped || !mayGoOn()) return;
    if (!turnHandoffEnabled(owner.userId)) {
      await runTransaction(async (db) => {
        if (await lockQueue(db, owner)) return;
        const [first] = await readQueue(db, owner.threadId);
        if (first && first.blocked !== "stopped")
          await blockHead(db, owner.threadId, "handoff_off");
      });
      return;
    }
    const accepted = await promoteHead(owner, "background");
    // Without a host the turn is due, so the next sweep starts one.
    if (!accepted || !mayGoOn()) return;
    const { dispatchTurn } = await import("./dispatch");
    await Promise.all([armRecovery(accepted.lease), dispatchTurn(accepted.lease.id)]);
  } catch (error) {
    if (!(error instanceof TurnError)) console.error("Chat queue: sending failed.");
  }
}

/** What a finished turn leaves to do: its chat's next message, and whoever waits for its slot. */
export async function afterTurn(owner: TurnOwner): Promise<void> {
  await promoteNext(owner);
  if (!turnHandoffEnabled(owner.userId)) return;
  const { wakeWaitingTurn } = await import("./dispatch");
  await wakeWaitingTurn(owner.userId);
}

/** Send the messages whose time has come in chats where nothing runs, with no page open. */
export async function promoteDueQueues(
  limit: number,
  mayGoOn: () => boolean,
): Promise<void> {
  const owners = turnHandoffOwners();
  if (!owners.length) return;
  const { rows } = await sql.query<TurnOwner>(
    `SELECT t.id AS "threadId", t.user_id AS "userId" FROM chat_thread_queue q JOIN chat_threads t ON t.id=q.thread_id
     WHERE q.position=0 AND (q.next_wake_at IS NULL OR q.next_wake_at<=clock_timestamp())
       AND t.user_id=ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM chat_runs r WHERE r.thread_id=t.id AND r.completed_at IS NULL)
     ORDER BY q.next_wake_at NULLS FIRST, q.created_at LIMIT $2`,
    [owners, limit],
  );
  for (const owner of rows) {
    if (!mayGoOn()) return;
    await promoteNext(owner, mayGoOn);
  }
}
