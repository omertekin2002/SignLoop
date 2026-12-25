import { randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import type { GeneratedChatFile } from "@/lib/chat-file-generation";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import type { TurnEventBody, WaitReason } from "@/lib/chat-turn-events";
import {
  currentIdentity,
  enterWorkerScope,
  isWorkerFenced,
  EFFORT_CONTRACT,
  DOWNLOAD_CONTRACT,
  VISUALS_CONTRACT,
  FILES_CONTRACT,
  OWNER_CONTRACT,
  WORKSPACE_CONTRACT,
} from "@/lib/chat-runs/runtime-fence";
import { runTransaction } from "@/lib/chat-runs/store";
import { isFinished } from "@/lib/chat-runs/types";
import {
  admissionLimits,
  type AdmissionRejection,
} from "@/lib/inference-policy";
import { ensureSchema } from "@/lib/server-db";
import { insertHostFile, VersionError } from "@/lib/turn-files/versions";
import type { NewVisual } from "@/lib/visuals/tool";
import {
  cancelOpenActions,
  finishOutbound,
  insertActions,
  type NewAction,
} from "./approvals";
import type { StoredBody } from "./bodies";
import { rewindTo } from "./fold";
import {
  BACKGROUND_HOST,
  INLINE_HOST,
  TURN_ADMISSION,
  TURN_DISPATCH,
  TURN_LEASE,
  TURN_LIMITS,
} from "./limits";
import { lockTurn } from "./store";
import {
  TurnError,
  TurnFencedError,
  type TurnHost,
  type TurnLease,
  type TurnRow,
  type TurnWork,
} from "./types";

// Who may advance a turn. A host writes only under its own generation, while its lease has not run
// out and the turn has not ended, so a host that was stopped, replaced or cut off changes nothing.

/** `$1` is the run and `$2` the generation, which every takeover raises. */
const HELD = `r.id=$1 AND r.lease_generation=$2 AND r.lease_until>clock_timestamp()
  AND r.completed_at IS NULL AND r.runtime_version>=4`;
const RENEW = `lease_until=clock_timestamp()+${TURN_LEASE.seconds}*interval '1 second',
  recover_at=clock_timestamp()+${TURN_LEASE.seconds + TURN_LEASE.graceSeconds}*interval '1 second'`;
/** Saves events numbered after the run's counter, which the same statement has just raised. */
const INSERT_EVENTS = (count: string, events: string) => `INSERT INTO chat_turn_events(run_id,seq,generation,kind,body)
  SELECT saved.id, saved.event_seq-${count}::integer+x.ord, saved.lease_generation, x.body->>'type', x.body
  FROM saved, jsonb_array_elements(${events}::jsonb) WITH ORDINALITY AS x(body,ord)`;

export async function appendTurnEvents(
  lease: TurnLease,
  events: readonly TurnEventBody[],
): Promise<number> {
  const { rows } = await sql.query<{ seq: number }>(
    `WITH saved AS (UPDATE chat_runs r SET event_seq=event_seq+$3::integer WHERE ${HELD}
       RETURNING r.id, r.event_seq, r.lease_generation),
     events AS (${INSERT_EVENTS("$3", "$4")})
     SELECT event_seq AS seq FROM saved`,
    [lease.id, lease.generation, events.length, JSON.stringify(events)],
  );
  if (!rows[0]) throw new TurnFencedError();
  return rows[0].seq;
}

/** Save events in the caller's transaction, which holds the run's lock. */
export async function appendLocked(
  db: VercelPoolClient,
  runId: string,
  events: readonly TurnEventBody[],
): Promise<number> {
  const { rows } = await db.query<{ seq: number }>(
    `WITH saved AS (UPDATE chat_runs SET event_seq=event_seq+$2::integer WHERE id=$1
       RETURNING id, event_seq, lease_generation),
     events AS (${INSERT_EVENTS("$2", "$3")})
     SELECT event_seq AS seq FROM saved`,
    [runId, events.length, JSON.stringify(events)],
  );
  return rows[0]!.seq;
}

export type CheckpointWrite = {
  work: TurnWork;
  events: readonly TurnEventBody[];
  bodies: readonly StoredBody[];
  files: readonly GeneratedChatFile[];
  images: readonly { id: string; base64: string }[];
  visuals?: readonly NewVisual[];
  /** What the step asked its owner, saved with it. */
  actions?: readonly NewAction[];
  /** Approved requests whose results are in this step. */
  sent?: readonly { id: string; ok: boolean }[];
  /** The approved plan that starts with this checkpoint, whose work already says so. */
  startPlan?: string;
};
/** What the turn's log and inbox had reached when the checkpoint was saved. */
export type Saved = {
  seq: number;
  inbox: number;
  /** False when a message withdrew the plan after its approval was read: it did not start. */
  planStarted?: boolean;
  /** The step's own files with their versions, in a turn that has them. */
  files?: ChatFileInfo[];
};

/** A contract this turn read was deleted while it worked. */
export class TurnContractError extends Error {
  constructor() {
    super("A contract this turn read no longer exists");
    this.name = "TurnContractError";
  }
}

/**
 * Save a finished step: its events, results, files and the checkpoint that names them, all or
 * nothing, and renew the lease. The checkpoint records the sequence number its events reached.
 */
export async function checkpointTurn(
  lease: TurnLease,
  write: CheckpointWrite,
): Promise<Saved> {
  const { events, bodies, files, images, visuals = [], actions = [], sent = [], startPlan } = write;
  let { work } = write;
  const save = async (db: Pick<VercelPoolClient, "query">): Promise<Saved> => {
    // A contract recorded since by someone else, such as a message that names a file, stays recorded.
    const { rows } = await db.query<Saved>(
      `WITH saved AS (UPDATE chat_runs r SET previous_work=work_json, event_seq=event_seq+$3::integer,
           work_json=jsonb_set(jsonb_set($5::jsonb,'{checkpoint,throughSeq}',to_jsonb(event_seq+$3::integer)),'{contracts}',
             (SELECT coalesce(jsonb_agg(DISTINCT id),'[]') FROM (SELECT jsonb_array_elements_text(coalesce(r.work_json->'contracts','[]')) AS id
               UNION SELECT jsonb_array_elements_text(coalesce($5::jsonb->'contracts','[]'))) AS ids)),
           required_contract=greatest(required_contract,$7::integer), ${RENEW}
         WHERE ${HELD} RETURNING r.id, r.event_seq, r.lease_generation, r.inbox_seq),
       bodies AS (INSERT INTO chat_turn_bodies(run_id,body,digest)
         SELECT saved.id, b.body, b.digest FROM saved, jsonb_to_recordset($6::jsonb) AS b(body text,digest text)
         ON CONFLICT (run_id,digest) DO NOTHING),
       events AS (${INSERT_EVENTS("$3", "$4")})
       SELECT event_seq AS seq, inbox_seq AS inbox FROM saved`,
      [
        lease.id,
        lease.generation,
        events.length,
        JSON.stringify(events),
        JSON.stringify(work),
        JSON.stringify(bodies),
        work.setup?.visuals
          ? VISUALS_CONTRACT
          : work.setup?.downloads
          ? DOWNLOAD_CONTRACT
          : work.setup?.files
          ? FILES_CONTRACT
          : work.setup?.python
          ? WORKSPACE_CONTRACT
          : work.effort.changed.length || work.effort.offer
          ? EFFORT_CONTRACT
          : work.checkpoint?.pending || work.checkpoint?.deferred
            ? OWNER_CONTRACT
            : 0,
      ],
    );
    if (!rows[0]) throw new TurnFencedError();
    return rows[0];
  };
  if (
    !work.contracts.length &&
    !files.length &&
    !images.length &&
    !visuals.length &&
    !actions.length &&
    !sent.length &&
    !startPlan
  )
    return save(sql);
  return runTransaction(async (db) => {
    // Contract deletion holds this row for update, so it either sees these contract ids on the run,
    // or has already removed the contract the next statement looks for.
    await db.query("SELECT id FROM application_users WHERE id=$1 FOR SHARE", [
      lease.userId,
    ]);
    if (work.contracts.length) {
      const { rows } = await db.query<{ n: number }>(
        "SELECT count(*)::integer AS n FROM contracts WHERE user_id=$1 AND id=ANY($2::uuid[])",
        [lease.userId, work.contracts],
      );
      if (rows[0]!.n !== work.contracts.length) throw new TurnContractError();
    }
    let planStarted: boolean | undefined;
    if (startPlan) {
      // Together with the checkpoint: until a host has saved that it started, a message can still
      // withdraw it.
      await lockHeldTurn(db, lease);
      const { rowCount } = await db.query(
        `UPDATE chat_run_actions SET state='succeeded',updated_at=clock_timestamp()
         WHERE run_id=$1 AND id=$2 AND state='pending' AND approved`,
        [lease.id, startPlan],
      );
      planStarted = Boolean(rowCount);
      if (!planStarted) work = { ...work, longWork: { ...work.longWork, started: false } };
    }
    const saved = await save(db);
    await insertActions(db, lease.id, actions);
    await finishOutbound(db, lease.id, sent);
    for (const image of images)
      await db.query(
        "INSERT INTO chat_attachments(id,thread_id,image_data) VALUES ($1,$2,decode($3,'base64'))",
        [image.id, lease.threadId, image.base64],
      );
    for (const { id, title, description, html, chart } of visuals)
      await db.query(
        "INSERT INTO chat_visuals(id,thread_id,run_id,title,description,html,chart) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [id, lease.threadId, lease.id, title, description, html, chart],
      );
    if (work.setup?.files) {
      const { privateThread } = work.setup;
      const isPrivate = privateThread || Boolean(work.checkpoint?.state.hasPrivate || work.contracts.length);
      const versions: ChatFileInfo[] = [];
      for (const file of files)
        try {
          versions.push(await insertHostFile(db, lease, file, isPrivate));
        } catch (error) {
          // The model was told of the limit before it made one (segment.ts). The step is not lost for it.
          if (!(error instanceof VersionError)) throw error;
        }
      return { ...saved, planStarted, files: versions };
    }
    for (const file of files)
      await db.query(
        "INSERT INTO chat_files(id,thread_id,filename,media_type,file_data,text_content) VALUES ($1,$2,$3,$4,decode($5,'base64'),$6)",
        [file.id, lease.threadId, file.name, file.mediaType, file.data, file.text],
      );
    return { ...saved, planStarted };
  });
}

/** The same for a write that holds the run's lock and replaces its work. */
const withRecorded = (row: TurnRow, work: TurnWork): TurnWork => ({
  ...work,
  contracts: [...new Set([...work.contracts, ...row.work.contracts])],
});

/** What a second reader was asked or said (verify.ts), and what the turn has spent, saved at once. */
export async function saveReview(lease: TurnLease, work: TurnWork): Promise<void> {
  const { rowCount } = await sql.query(
    `UPDATE chat_runs r SET work_json=r.work_json || $3::jsonb WHERE ${HELD}`,
    [lease.id, lease.generation, JSON.stringify({ usage: work.usage, review: work.review })],
  );
  if (!rowCount) throw new TurnFencedError();
}

/** How many messages the owner has added, or null once the lease is lost. */
export async function checkLease(lease: TurnLease): Promise<number | null> {
  await ensureSchema();
  const { rows } = await sql.query<{ inbox: number }>(
    `SELECT r.inbox_seq AS inbox FROM chat_runs r WHERE ${HELD}`,
    [lease.id, lease.generation],
  );
  return rows[0]?.inbox ?? null;
}

export const isLeaseCurrent = async (lease: TurnLease): Promise<boolean> =>
  (await checkLease(lease)) !== null;

/** As checkLease, and holds the turn for longer. A lease that ran out is never revived. */
export async function renewTurn(lease: TurnLease): Promise<number | null> {
  const { rows } = await sql.query<{ inbox: number }>(
    `UPDATE chat_runs r SET ${RENEW} WHERE ${HELD} RETURNING r.inbox_seq AS inbox`,
    [lease.id, lease.generation],
  );
  return rows[0]?.inbox ?? null;
}

export async function closeAttempt(
  db: VercelPoolClient,
  run: Pick<TurnRow, "id" | "generation" | "slot">,
  outcome: "saved" | "failed" | "uncertain" | "cancelled",
  charged: object = {},
) {
  await db.query(
    `UPDATE chat_run_attempts SET outcome=$3,charged=$4,finished_at=clock_timestamp()
     WHERE run_id=$1 AND generation=$2 AND outcome IS NULL`,
    [run.id, run.generation, outcome, JSON.stringify(charged)],
  );
  if (run.slot)
    await db.query(
      "DELETE FROM chat_admissions WHERE token=$1 AND slot_kind='turn'",
      [run.slot],
    );
}

const holds = (row: TurnRow, lease: TurnLease) =>
  row.leaseLive && row.generation === lease.generation && !isFinished(row.status);

/** Lock a turn for its host's last write. */
export async function lockHeldTurn(db: VercelPoolClient, lease: TurnLease) {
  const row = await lockTurn(db, lease).catch((error: unknown) => {
    // Deleted, with its chat or a contract it had read.
    throw error instanceof TurnError && error.code === "gone" ? new TurnFencedError() : error;
  });
  if (!holds(row, lease)) throw new TurnFencedError();
  return row;
}

/**
 * Make a turn wait, under its lock. Its clock stops, or stays stopped from when its last host did.
 * Without a time to wake at it stays until its owner continues or stops it.
 */
export async function waitLocked(
  db: VercelPoolClient,
  row: TurnRow,
  work: TurnWork,
  wait: { reason: WaitReason; wakeAt?: Date },
  events: readonly TurnEventBody[] = [],
): Promise<number> {
  const { reason, wakeAt } = wait;
  await db.query(
    `UPDATE chat_runs SET status='waiting',wait_reason=$3,
       frozen_at=coalesce(frozen_at,least(lease_until,clock_timestamp()),clock_timestamp()),
       next_wake_at=$4::timestamptz,recover_at=$4::timestamptz,delivery_until=NULL,delivery_attempts=0,
       lease_until=NULL,slot_token=NULL,work_json=$2,state_version=state_version+1,
       last_message='Waiting to continue' WHERE id=$1`,
    [row.id, JSON.stringify(work), reason, wakeAt?.toISOString() ?? "infinity"],
  );
  return appendLocked(db, row.id, [
    ...events,
    {
      type: "status",
      status: "waiting",
      label: "Waiting to continue",
      reason,
      ...(reason === "allowance" && wakeAt
        ? { resumeAt: wakeAt.toISOString() }
        : {}),
    },
  ]);
}

/** The host stops working on its turn without ending it; its owner continues or stops it. */
export async function parkTurn(
  lease: TurnLease,
  work: TurnWork,
  events: readonly TurnEventBody[],
): Promise<number> {
  return runTransaction(async (db) => {
    const row = await lockHeldTurn(db, lease);
    await closeAttempt(db, row, "saved", work.usage);
    return waitLocked(db, row, withRecorded(row, work), { reason: "handoff_off" }, events);
  });
}

/**
 * The host stops until its owner has answered what the last step asked. The clock stops, and the
 * lease and the slot are free. Not parked when a message arrived meanwhile: it cancels the requests,
 * so the host goes on and reads it.
 */
export async function parkForOwner(
  lease: TurnLease,
  work: TurnWork,
  events: readonly TurnEventBody[],
): Promise<{ parked: boolean; seq: number; inbox: number }> {
  return runTransaction(async (db) => {
    const row = await lockHeldTurn(db, lease);
    if (row.inboxSeq !== work.consumedInbox) {
      // The message came before these requests were saved, so it did not cancel them itself.
      await cancelOpenActions(db, row.id);
      return {
        parked: false,
        inbox: row.inboxSeq,
        seq: events.length ? await appendLocked(db, row.id, events) : row.lastSeq,
      };
    }
    await closeAttempt(db, row, "saved", work.usage);
    await db.query(
      `UPDATE chat_runs SET status='needs_input',frozen_at=clock_timestamp(),
         next_wake_at=clock_timestamp()+$3::bigint*interval '1 millisecond',
         recover_at=clock_timestamp()+$3::bigint*interval '1 millisecond',
         delivery_until=NULL,delivery_attempts=0,lease_until=NULL,slot_token=NULL,work_json=$2,
         state_version=state_version+1,last_message='Waiting for you' WHERE id=$1`,
      [row.id, JSON.stringify(withRecorded(row, work)), TURN_LIMITS.ownerWaitMs],
    );
    return {
      parked: true,
      inbox: row.inboxSeq,
      seq: await appendLocked(db, row.id, [
        ...events,
        { type: "status", status: "needs_input", label: "Waiting for you" },
      ]),
    };
  });
}

/**
 * The owner has answered, or added a message: the turn is due now, for this request or for a
 * background host. Its clock goes on when one of them takes it.
 */
export async function wakeForOwner(
  db: VercelPoolClient,
  row: TurnRow,
  background: boolean,
) {
  // A lease that ended just now, as after a handover, because the clock stops where a lease does.
  await db.query(
    `UPDATE chat_runs SET status='working',wait_reason=NULL,
       deadline_at=deadline_at+(clock_timestamp()-frozen_at),frozen_at=NULL,
       host=CASE WHEN $2 THEN 'background' ELSE 'request' END,lease_until=clock_timestamp(),
       slot_token=gen_random_uuid(),next_wake_at=clock_timestamp(),recover_at=clock_timestamp(),
       delivery_until=NULL,delivery_attempts=0,state_version=state_version+1,last_message='Working'
     WHERE id=$1 AND status='needs_input'`,
    [row.id, background],
  );
}

/**
 * The host stops here and a background host goes on: the next step of the same Workflow run
 * (`sameRun`), or whichever run dispatchTurn starts. The lease ends now instead of being cleared,
 * because the turn's clock stops where it does.
 */
export async function releaseTurn(
  lease: TurnLease,
  work: TurnWork,
  events: readonly TurnEventBody[],
  sameRun: boolean,
): Promise<number> {
  return runTransaction(async (db) => {
    const row = await lockHeldTurn(db, lease);
    // The next step takes over this one's slot, so another waiting turn cannot push it out halfway.
    await closeAttempt(db, sameRun ? { ...row, slot: null } : row, "saved", work.usage);
    await db.query(
      `UPDATE chat_runs SET host='background',lease_until=clock_timestamp(),
         recover_at=clock_timestamp()+$3::integer*interval '1 second',work_json=$2,
         state_version=state_version+1 WHERE id=$1`,
      [row.id, JSON.stringify(withRecorded(row, work)), sameRun ? TURN_DISPATCH.claimSeconds : 0],
    );
    return events.length ? appendLocked(db, row.id, events) : row.lastSeq;
  });
}

/** Hold one of the shared slots for a host. Call last but one in a transaction (the admission lock). */
export async function claimTurnSlot(
  db: VercelPoolClient,
  userId: string,
  token: string,
  host: TurnHost = "request",
): Promise<AdmissionRejection | null> {
  const limits = admissionLimits(userId);
  const { rows } = await db.query<{
    admitted: boolean;
    now: number;
    ownFreesAt: number | null;
    anyFreesAt: number | null;
    own: number;
  }>(
    `SELECT admitted, own, db_now AS now, own_slot_frees_at AS "ownFreesAt", any_slot_frees_at AS "anyFreesAt"
     FROM claim_chat_turn_slot($1::text,$2::uuid,$3::integer,$7::boolean,$4::integer,$5::integer,$6::integer)`,
    [
      limits.principal,
      token,
      (host === "background" ? BACKGROUND_HOST : INLINE_HOST).slotSeconds,
      TURN_ADMISSION.accountSlots,
      limits.globalConcurrency,
      TURN_ADMISSION.backgroundSlots,
      host === "background",
    ],
  );
  const slot = rows[0]!;
  if (slot.admitted) return null;
  // Slots are usually freed long before they expire, so ask the client to try again soon.
  const freesAt =
    (slot.own >= TURN_ADMISSION.accountSlots
      ? slot.ownFreesAt
      : slot.anyFreesAt) ?? slot.now;
  const retryAfter = Math.min(30, Math.max(5, Math.ceil(freesAt - slot.now)));
  return {
    reason: "busy",
    retryAfter,
    resetAt: new Date((slot.now + retryAfter) * 1000).toISOString(),
  };
}

/** Insert the attempt that owns a new generation; the fence refuses a worker the controls stop. */
export async function openAttempt(
  db: VercelPoolClient,
  runId: string,
  generation: number,
) {
  await db
    .query(
      `INSERT INTO chat_run_attempts(run_id,generation,operation,reservation) VALUES ($1,$2,'segment','{}')`,
      [runId, generation],
    )
    .catch((error: unknown) => {
      throw isWorkerFenced(error) ? new TurnError("closed") : error;
    });
}

/** Events claimTurn writes, all after the row it was given. */
export const CLAIM_EVENTS = 3;

/**
 * Take over a turn that waits, was handed over, or whose host was lost. The caller holds its lock
 * and has checked that it may run. Work done after the last checkpoint is dropped: its events stay,
 * followed by a rewind, and its tool calls stay counted, because they may have been made. A request
 * takes the turn away from any Workflow run that was started for it.
 */
export async function claimTurn(
  db: VercelPoolClient,
  row: TurnRow,
  work: TurnWork,
  host: TurnHost,
): Promise<TurnLease> {
  const identity = currentIdentity();
  await enterWorkerScope(db, identity);
  await closeAttempt(db, row, "uncertain");
  const generation = row.generation + 1;
  const segment = row.segment + 1;
  const slot = randomUUID();
  await db.query(
    `UPDATE chat_runs SET status='working',wait_reason=NULL,
       deadline_at=deadline_at+(clock_timestamp()-coalesce(frozen_at,least(lease_until,clock_timestamp()),clock_timestamp())),
       frozen_at=NULL,host=$6,delivery_until=NULL,delivery_attempts=0,
       dispatch_key=CASE WHEN $6='request' THEN gen_random_uuid() ELSE dispatch_key END,
       workflow_id=CASE WHEN $6='request' THEN NULL ELSE workflow_id END,segment=$2,lease_generation=$3,slot_token=$4,next_wake_at=clock_timestamp(),${RENEW},
       work_json=$5,state_version=state_version+1,last_message='Working' WHERE id=$1`,
    [row.id, segment, generation, slot, JSON.stringify(work), host],
  );
  await openAttempt(db, row.id, generation);
  await appendLocked(db, row.id, [
    rewindTo(work.checkpoint),
    { type: "host", host, segment },
    { type: "status", status: "working", label: "Working" },
  ]);
  const refused = await claimTurnSlot(db, row.userId, slot, host);
  if (refused) throw new TurnError("busy", refused);
  return {
    id: row.id,
    turnId: row.turnId,
    userId: row.userId,
    threadId: row.threadId,
    generation,
    segment,
    slot,
    host,
    identity,
  };
}

/** Calls the last host made after its last checkpoint: they may have reached their service, so they
 * are spent. Those of earlier hosts were counted when this one took over. */
export async function uncertainCalls(
  db: VercelPoolClient,
  row: TurnRow,
): Promise<Record<string, number>> {
  const { rows } = await db.query<{ tool: string; n: number }>(
    `SELECT body#>>'{activity,tool}' AS tool, count(DISTINCT body#>>'{activity,id}')::integer AS n
     FROM chat_turn_events WHERE run_id=$1 AND kind='tool' AND seq>greatest($2::integer,
       (SELECT max(seq) FROM chat_turn_events WHERE run_id=$1 AND kind='host')) GROUP BY 1`,
    [row.id, row.work.checkpoint?.throughSeq ?? 0],
  );
  return Object.fromEntries(rows.map(({ tool, n }) => [tool, n]));
}
