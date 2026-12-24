import { randomUUID } from "node:crypto";
import type { VercelPoolClient } from "@vercel/postgres";
import { chargeTaskRequest } from "@/lib/chat-runs/admission";
import {
  currentIdentity,
  enterWorkerScope,
  FILES_CONTRACT,
  isTurnStartsClosed,
  TURN_CONTRACT,
  turnStartsOpen,
} from "@/lib/chat-runs/runtime-fence";
import { turnsEnabled } from "@/lib/chat-runs/policy";
import {
  canonicalDigest,
  digest,
  lockThread,
  RunError,
  runTransaction,
} from "@/lib/chat-runs/store";
import { clip, storableText } from "@/lib/chat-runs/text";
import {
  MAX_CHAT_DOCUMENT_CONTEXT,
  MAX_CHAT_FILES_PER_MESSAGE,
  savedChatFile,
  type ChatFileInfo,
} from "@/lib/chat-files-constants";
import {
  EFFORT_LEVELS,
  type EffortChoice,
  type EffortLevel,
} from "@/lib/chat-turn-events";
import type { AccountQuota } from "@/lib/inference-policy";
import {
  appendChatTurnInTransaction,
  type ChatMessageRecord,
} from "@/lib/server-db";
import { anyShared, recordContracts } from "@/lib/python-workspace/contracts";
import { resolveRefs } from "@/lib/turn-files/versions";
import { appendLocked, claimTurnSlot, openAttempt } from "./lease";
import { currentChoices, refusedBefore } from "./line";
import { TURN_ADMISSION, TURN_LEASE, TURN_LIMITS } from "./limits";
import {
  newTurnWork,
  TurnError,
  type TurnHost,
  type TurnInput,
  type TurnLease,
  type TurnOwner,
  type TurnWork,
} from "./types";

// Accepting a message as a turn: the question, the run, its charge and its slot are saved together
// or not at all, and the caller contacts a provider only once this has returned.

export type TurnSubmission = {
  text: string;
  fileIds: string[];
  focusContractId?: string;
  level: EffortChoice;
  /** Exact versions of files from this chat that the message is about. */
  refs?: { id: string; version?: number }[];
  continues?: string;
  start?: EffortLevel;
};

export type AcceptedTurn =
  | {
      kind: "accepted";
      lease: TurnLease;
      input: TurnInput;
      startedAt: Date;
      level: EffortLevel;
      userMessage: ChatMessageRecord;
      /** The run's work as it was saved. */
      work: TurnWork;
      /** Absent for a turn that is not charged. */
      quota?: AccountQuota;
      /** The title this first message gave the chat until a better one is written. */
      provisionalTitle: string | null;
    }
  /** The same request was accepted before; the turn may have ended since. */
  | { kind: "duplicate"; id: string }
  /** Nothing was saved. Answer in this request, as chats without turns do. */
  | { kind: "degraded" };

export function turnDigest(submission: TurnSubmission): string {
  return digest(
    "v4:" +
      canonicalDigest({
        text: submission.text,
        files: submission.fileIds.map((id) => id.toLowerCase()).sort(),
        focusContractId: submission.focusContractId?.toLowerCase() ?? null,
        level: submission.level,
        continues: submission.continues ?? null,
        ...(submission.start ? { start: submission.start } : {}),
        ...(submission.refs?.length ? { refs: submission.refs.map(({ id }) => id.toLowerCase()).sort() } : {}),
      }),
  );
}

/** Auto goes on at the level this chat last used. A new chat starts at Instant, or at Thinking when
 * it is about a contract. */
export function resolveLevel(
  choice: EffortChoice,
  remembered: unknown,
  focused: boolean,
): EffortLevel {
  if (choice !== "auto") return choice;
  return (
    EFFORT_LEVELS.find((level) => level === remembered) ??
    (focused ? "thinking" : "instant")
  );
}

type ThreadFacts = {
  runs: { id: string; turnId: string; digest: string }[];
  leased: boolean;
  empty: boolean;
  /** A message waits in line and may be sent now. */
  queued: boolean;
  title: string;
  effort: string | null;
  contract: boolean;
};

async function readThread(
  db: VercelPoolClient,
  owner: TurnOwner,
  turnId: string,
  focusId: string | null,
): Promise<ThreadFacts> {
  const { rows } = await db.query<ThreadFacts>(
    `SELECT t.title, t.effort_level AS effort,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('id',r.id,'turnId',r.turn_id,'digest',r.input_digest)),'[]')
        FROM chat_runs r WHERE r.thread_id=t.id AND (r.turn_id=$3 OR r.completed_at IS NULL)) AS runs,
      EXISTS (SELECT 1 FROM generation_operations WHERE entity_key='chat:'||$2::text||':'||$1::uuid::text
        AND expires_at>clock_timestamp()) AS leased,
      NOT EXISTS (SELECT 1 FROM chat_messages WHERE thread_id=t.id) AS empty,
      EXISTS (SELECT 1 FROM chat_thread_queue WHERE thread_id=t.id AND position=0
        AND (next_wake_at IS NULL OR next_wake_at<=clock_timestamp())) AS queued,
      EXISTS (SELECT 1 FROM contracts WHERE id=$4::uuid AND user_id=$2) AS contract
     FROM chat_threads t WHERE t.id=$1`,
    [owner.threadId, owner.userId, turnId, focusId],
  );
  return rows[0]!;
}

export async function readFiles(
  db: VercelPoolClient,
  threadId: string,
  ids: readonly string[],
): Promise<ChatFileInfo[]> {
  if (!ids.length) return [];
  const { rows } = await db.query<ChatFileInfo & { characters: number }>(
    `SELECT id, filename AS name, media_type AS "mediaType", size_bytes AS size, warning, length(text_content) AS characters
     FROM chat_files WHERE thread_id=$1 AND id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],id)`,
    [threadId, ids],
  );
  if (
    rows.length !== new Set(ids).size ||
    rows.reduce((total, file) => total + file.characters, 0) >
      MAX_CHAT_DOCUMENT_CONTEXT
  )
    throw new TurnError("invalid");
  return rows.map(({ characters: _characters, ...file }) =>
    savedChatFile(file, threadId),
  );
}

/** Accept in the caller's transaction. It must commit at once: the admission lock is held. A message
 * from the queue can be accepted for a background host, which takes its slot when it starts. */
export async function acceptInTransaction(
  db: VercelPoolClient,
  owner: TurnOwner,
  rawTurnId: string,
  submission: TurnSubmission,
  origin: {
    queued?: boolean;
    host?: TurnHost;
    /** The reply whose offer this accepts was charged for both (plan section 7.3). */
    paid?: boolean;
  } = {},
): Promise<AcceptedTurn> {
  const { queued = false, host = "request", paid = false } = origin;
  const inline = host === "request";
  const turnId = rawTurnId.toLowerCase();
  const thread = await lockThread(db, owner).catch((error: unknown) => {
    throw error instanceof RunError ? new TurnError("gone") : error;
  });
  const requestedFocus = submission.focusContractId?.toLowerCase();
  const focusId = thread.focus ?? requestedFocus ?? null;
  const facts = await readThread(db, owner, turnId, focusId);

  // A repeat of an accepted request answers from what was saved, whatever has changed since.
  const inputDigest = turnDigest(submission);
  const repeated = facts.runs.find((run) => run.turnId === turnId);
  if (repeated) {
    if (repeated.digest !== inputDigest) throw new TurnError("conflict");
    return { kind: "duplicate", id: repeated.id };
  }
  // Another turn, a task or a request-bound reply is using the chat.
  if (facts.runs.length || facts.leased) throw new TurnError("conflict");
  // Messages are answered in the order they were written.
  if (facts.queued && !queued) throw new TurnError("queued");
  if (requestedFocus) {
    if (thread.focus ? thread.focus !== requestedFocus : !facts.empty)
      throw new TurnError("focus");
    if (!thread.focus && !facts.contract) throw new TurnError("contract");
  }
  if (
    !submission.text.trim() ||
    !storableText(submission.text) ||
    submission.fileIds.length > MAX_CHAT_FILES_PER_MESSAGE
  )
    throw new TurnError("invalid");
  const identity = currentIdentity();
  // Read here too: a queued message is accepted long after the request that wrote it.
  if (!turnsEnabled(owner.userId) || !(await turnStartsOpen(db, identity)))
    return { kind: "degraded" };

  const files = await readFiles(db, owner.threadId, submission.fileIds);
  // A turn that goes on from another is about the versions its owner had chosen there.
  const { continues } = submission;
  const refs = await resolveRefs(
    db,
    owner,
    submission.refs ?? (continues ? (await currentChoices(db, continues)).map((chosen) => ({ id: chosen })) : []),
  );
  // A deleted contract no longer shapes the chat, but a first message keeps naming it.
  const focus = focusId && facts.contract ? focusId : null;
  const level =
    submission.start ??
    resolveLevel(submission.level, facts.effort, Boolean(focus));
  const input: TurnInput = {
    text: submission.text.trim(),
    files,
    ...(focus ? { focusContractId: focus } : {}),
    level: submission.level,
    ...(refs.length ? { refs } : {}),
    ...(continues ? { continues } : {}),
    ...(submission.start ? { start: submission.start } : {}),
  };
  const provisionalTitle =
    facts.empty && facts.title === "New chat"
      ? clip(input.text.split(/\r?\n/)[0]!, 80)
      : null;
  const stored = await appendChatTurnInTransaction(db, {
    ...owner,
    turnId,
    generatedTitle: provisionalTitle,
    messages: [
      {
        role: "user",
        content: input.text,
        metadata: {
          ...(files.length ? { files } : {}),
          ...(refs.length ? { refs } : {}),
          ...(focusId ? { focusContractId: focusId } : {}),
          restricted: true,
        },
      },
    ],
  });
  const userMessage = stored[0]!;
  // A request-bound reply already answered this turn id; that path gives the saved answer again.
  if (stored.some((message) => message.role === "assistant")) {
    if (userMessage.content !== input.text) throw new TurnError("conflict");
    return { kind: "degraded" };
  }
  await db.query("UPDATE chat_threads SET effort_level=$2 WHERE id=$1", [
    owner.threadId,
    level,
  ]);

  const work: TurnWork = {
    ...newTurnWork(level),
    contracts: focus ? [focus] : [],
    ...(continues ? await refusedBefore(db, continues) : {}),
  };
  const id = randomUUID();
  const slot = randomUUID();
  // The attempt trigger overwrites the worker's identity from this session setting.
  await enterWorkerScope(db, identity);
  const { rows: started } = await db
    .query<{ at: Date }>(
      `INSERT INTO chat_runs(id,thread_id,turn_id,input_json,input_digest,budget_minutes,runtime_version,required_contract,
         status,host,segment,started_at,deadline_at,user_message_id,effort_level,focus_json,work_json,last_message,
         lease_generation,slot_token,lease_until,recover_at)
       VALUES ($1,$2,$3,$4,$5,NULL,4,$6,'working',$15,$16,clock_timestamp(),
         clock_timestamp()+$7::integer*interval '1 millisecond',$8,$9,$10,$11,'Working',$16,$12,
         clock_timestamp()+$13::integer*interval '1 second',clock_timestamp()+$14::integer*interval '1 second')
       RETURNING started_at AS at`,
      [
        id,
        owner.threadId,
        turnId,
        JSON.stringify(input),
        inputDigest,
        refs.length ? FILES_CONTRACT : TURN_CONTRACT,
        TURN_LIMITS.activeMs,
        userMessage.id,
        level,
        focus ? JSON.stringify({ contractId: focus }) : null,
        JSON.stringify(work),
        slot,
        // For a background host the lease is over at once, as after a handover.
        inline ? TURN_LEASE.seconds : 0,
        inline ? TURN_LEASE.seconds + TURN_LEASE.graceSeconds : 0,
        host,
        inline ? 1 : 0,
      ],
    )
    .catch((error: unknown) => {
      // Closed between the check above and this insert.
      throw isTurnStartsClosed(error) ? new TurnError("closed") : error;
    });
  // The files it is about may quote contracts. From here on their deletion ends this turn too.
  const named = [...refs, ...files].map((file) => file.id);
  const recorded = (await anyShared(db, owner.threadId, named)) ? await recordContracts(db, { ...owner, id }) : [];
  if (inline) await openAttempt(db, id, 1);
  await appendLocked(db, id, [
    { type: "status", status: "working", label: "Working" },
  ]);

  // Everything below holds the shared admission lock until the commit, so it comes last.
  const { rows: active } = await db.query<{ admitted: boolean }>(
    "SELECT admitted FROM admit_chat_turn($1::uuid,$2::integer,$3::integer)",
    [id, TURN_ADMISSION.accountTurns, TURN_ADMISSION.serviceTurns],
  );
  if (!active[0]!.admitted) throw new TurnError("too_many");
  const busy = inline ? await claimTurnSlot(db, owner.userId, slot) : null;
  if (busy) throw new TurnError("busy", busy);
  const charged = paid ? null : await chargeTaskRequest(db, owner.userId);
  if (charged && "reason" in charged) throw new TurnError("quota", charged);
  return {
    kind: "accepted",
    lease: { ...owner, id, turnId, generation: 1, segment: 1, slot, host, identity },
    input,
    level,
    startedAt: started[0]!.at,
    userMessage,
    work: { ...work, contracts: [...new Set([...work.contracts, ...recorded.map((contract) => contract.id)])] },
    ...(charged ? { quota: charged.quota } : {}),
    provisionalTitle,
  };
}

export const acceptTurn = (
  owner: TurnOwner,
  turnId: string,
  submission: TurnSubmission,
): Promise<AcceptedTurn> =>
  runTransaction((db) => acceptInTransaction(db, owner, turnId, submission));
