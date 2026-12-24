import { createHash, randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import {
  ensureSchema,
  prepareChatTurnInTransaction,
  type ChatMessageRecord,
} from "@/lib/server-db";
import {
  savedChatFile,
  MAX_CHAT_FILES_PER_MESSAGE,
  MAX_CHAT_DOCUMENT_CONTEXT,
  parseChatFileInfos,
  type ChatFileInfo,
} from "@/lib/chat-files-constants";
import { MAX_CHAT_MESSAGE_LENGTH } from "@/lib/chat-history-bounds";
import type { AccountQuota, AdmissionRejection } from "@/lib/inference-policy";
import { describeTaskEffect } from "@/lib/chat-approval";
import { chargeTaskRequest } from "./admission";
import {
  canStartTask,
  taskComputeEnabled,
  taskContractsEnabled,
} from "./policy";
import { selectCalendar } from "./calendar/access";
import { selectionWindow, slotOf } from "./calendar/intent";
import type { CalendarSelection, CalendarTask } from "./calendar/types";
import { contractTarget, type ContractTarget } from "./focus";
import { storableText } from "./text";
import { EMPTY_USAGE } from "./budget";
import { requirementStates } from "./records";
import {
  currentIdentity,
  isStartsClosed,
  taskStartsOpen,
  TURN_CONTRACT,
} from "./runtime-fence";
import { workflowStartsAllowed } from "./workflow-allowance";
import {
  initialWork,
  isFinished,
  type ClaimIdentity,
  type RunInput,
  type RunRow,
  type RunSnapshot,
  type RunEvent,
  type Dispatch,
  type WorkerIdentity,
} from "./types";

export class RunError extends Error {
  constructor(
    readonly code:
      | "calendar"
      | "gone"
      | "conflict"
      | "stale"
      | "budget"
      | "invalid"
      | "quota"
      | "capacity"
      | "unverified"
      /** A calendar send is in flight or its outcome is unknown. */
      | "unsettled"
      /** This calendar task's one invitation was already sent, declined or refused. */
      | "decided"
      /** A multi-unit claim was refused by the daily cap; retry at width one. */
      | "narrow"
      /** The operator's controls refuse this worker: it claims, binds and defers nothing. */
      | "fenced"
      /** The operator closed new task starts. */
      | "closed"
      /** This request cannot start a background task. */
      | "ineligible"
      /** Background tasks are not available for this chat. */
      | "unavailable"
      /** A unified turn, which this build's task commands cannot change. */
      | "parked"
      /** Today's Workflow allowance has no room for a new background task. */
      | "exhausted",
    readonly rejection?: AdmissionRejection,
  ) {
    super("Task " + code);
  }
}

export const digest = (input: string | Uint8Array) =>
  createHash("sha256").update(input).digest("hex");

// Stable across key order changes and PostgreSQL JSONB round trips.
export function canonicalDigest(value: unknown): string {
  return digest(
    JSON.stringify(value, (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    ),
  );
}

export async function runTransaction<T>(
  operation: (db: VercelPoolClient) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  await ensureSchema();
  const db = await sql.connect();
  try {
    signal?.throwIfAborted();
    await db.query("BEGIN");
    const result = await operation(db);
    signal?.throwIfAborted();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

// A unified turn with no time to resume at stores next_wake_at 'infinity' (migration 044), which can
// neither be subtracted from nor fit an integer, so the wake is capped at 24 days.
export const RUN_COLUMNS = `r.id, r.thread_id AS "threadId", t.user_id AS "userId", r.turn_id AS "turnId",
  r.input_json AS input, r.input_digest AS "inputDigest", r.state_version AS version, r.goal_version AS "goalVersion",
  r.status, r.event_seq AS "lastSeq", r.command_seq AS "commandSeq", r.last_message AS message, r.work_json AS work,
  r.usage_json AS usage, r.lease_generation AS generation, r.slot_token AS slot,
  coalesce(r.lease_until > clock_timestamp(),false) AS "leaseLive", r.dispatch_key AS "dispatchKey",
  r.workflow_id AS "workflowId", r.runtime_version AS "runtimeVersion",r.focus_json AS focus,
  greatest(0,extract(epoch FROM (r.deadline_at - coalesce(r.frozen_at, r.completed_at, clock_timestamp()))) * 1000)::integer AS "remainingMs",
  greatest(0,extract(epoch FROM (least(r.next_wake_at, clock_timestamp() + interval '24 days') - clock_timestamp())) * 1000)::integer AS "wakeInMs",
  clock_timestamp() AS "asOf", r.frozen_at + interval '24 hours' AS "expiresAt"`;

export type Owner = { userId: string; threadId: string };
export async function lockThread(
  db: VercelPoolClient,
  { userId, threadId }: Owner,
) {
  if (
    !(
      await db.query("SELECT id FROM application_users WHERE id=$1 FOR SHARE", [
        userId,
      ])
    ).rowCount
  )
    throw new RunError("gone");
  const thread = await db.query<{ focus: string | null }>(
    "SELECT focus_contract_id AS focus FROM chat_threads WHERE id=$1 AND user_id=$2 FOR UPDATE",
    [threadId, userId],
  );
  if (!thread.rows[0]) throw new RunError("gone");
  return thread.rows[0];
}

export async function lockRun(
  db: VercelPoolClient,
  ref: Owner & { id: string },
) {
  await lockThread(db, ref);
  const { rows } = await db.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
      WHERE t.user_id=$1 AND r.id=$2 AND t.id=$3 FOR UPDATE OF r`,
    [ref.userId, ref.id, ref.threadId],
  );
  if (!rows[0]) throw new RunError("gone");
  return rows[0];
}

export async function milestone(db: VercelPoolClient, id: string) {
  await db.query(
    `WITH bumped AS (
    UPDATE chat_runs SET event_seq=event_seq+1 WHERE id=$1
    RETURNING id, event_seq, state_version, status, last_message
  ) INSERT INTO chat_run_events(run_id,seq,state_version,status,message)
    SELECT * FROM bumped`,
    [id],
  );
  await db.query(
    `DELETE FROM chat_run_events WHERE run_id=$1 AND seq <=
    (SELECT event_seq-128 FROM chat_runs WHERE id=$1)`,
    [id],
  );
}

// Files produced with contract access retain an owner download, but general
// background tasks cannot replay their contents without contract revalidation.
// Use the same predicate for the picker, admission and every worker wake.
export const ELIGIBLE_TASK_FILE = `a.media_type NOT LIKE 'image/%' AND NOT EXISTS (
    SELECT 1 FROM chat_messages m WHERE m.thread_id=a.thread_id AND m.role='assistant'
      AND (m.metadata_json->>'contractEvidenceInvalid'='true'
        OR coalesce(m.metadata_json->'contractEvidence','[]'::jsonb) NOT IN ('[]'::jsonb,'null'::jsonb))
      AND m.metadata_json->'files' @> jsonb_build_array(jsonb_build_object('id',a.id))
  )`;

/** At the HTTP boundary the client may select IDs only. Derive descriptors
 * from the locked thread, including the retry path. */
export type RunSubmission = Omit<RunInput, "files" | "calendar"> & {
  calendar?: CalendarSelection;
  files: Pick<ChatFileInfo, "id">[];
};

/** The composer fields a stored task was resolved from: its window's local
 * date, start and end times and zone, and its guests. */
function taskSelection(task: CalendarTask): CalendarSelection {
  const { start, end, timeZone } = task.window;
  return {
    accountId: task.account.id,
    mode: task.mode,
    slot: { date: start.slice(0, 10), start: start.slice(11, 16), end: end.slice(11, 16), timeZone },
    guests: [...task.guests],
  };
}

/** What a calendar task is bound to: the connection, the permission, the
 * exact window and the sorted guests. Composer fields count as the window and
 * guests they bind at any time, so the same fields replay, any others
 * conflict, and fields that bind nothing match no task. */
function calendarKey(calendar: CalendarSelection | CalendarTask) {
  if ("account" in calendar)
    return { accountId: calendar.account.id, mode: calendar.mode, window: slotOf(calendar.window), guests: [...calendar.guests] };
  const bound = selectionWindow(calendar);
  return {
    accountId: calendar.accountId.toLowerCase(),
    mode: calendar.mode,
    ...(bound ?? { unbound: { slot: calendar.slot, guests: calendar.guests } }),
  };
}

export function inputDigest(input: RunSubmission | RunInput) {
  return canonicalDigest({
    text: input.text,
    files: input.files.map((f) => f.id.toLowerCase()).sort(),
    budgetMinutes: input.budgetMinutes,
    focusContractId: input.focusContractId?.toLowerCase(),
    ...(input.compute ? { compute: true } : {}),
    ...(input.calendar ? { calendar: calendarKey(input.calendar) } : {}),
    ...(input.escalation
      ? { escalation: input.escalation.messageId.toLowerCase() }
      : {}),
  });
}

export async function insertRun(
  db: VercelPoolClient,
  threadId: string,
  turnId: string,
  input: RunSubmission,
  queued = false,
  focus?: ContractTarget,
  calendar?: CalendarTask,
) {
  // The run trigger refuses the INSERT too, for code that skips this check.
  if (!(await taskStartsOpen(db))) throw new RunError("closed");
  // Every new run, accepted or queued, needs Workflow units to start (on Vercel only).
  if (!(await workflowStartsAllowed(db))) throw new RunError("exhausted");
  // Derive every descriptor from the locked thread, including after a long upload.
  if (
    !input.text.trim() ||
    !storableText(input.text) ||
    input.text.length > MAX_CHAT_MESSAGE_LENGTH ||
    input.files.length > MAX_CHAT_FILES_PER_MESSAGE ||
    ![30, 60].includes(input.budgetMinutes)
  )
    throw new RunError("invalid");
  // A calendar task stores exactly the window and guests its selection binds.
  if (input.focusContractId !== focus?.contractId || (focus && input.compute) ||
      !!input.calendar !== !!calendar || (calendar && input.calendar && (focus || input.compute || input.files.length ||
      canonicalDigest(calendarKey(calendar)) !== canonicalDigest(calendarKey(input.calendar)))))
    throw new RunError("invalid");
  const ids = input.files.map((f) => f.id.toLowerCase());
  const docs = await db.query<ChatFileInfo & { characters: number }>(
    `SELECT id, filename AS name, media_type AS "mediaType", size_bytes AS size, warning, length(text_content) AS characters
     FROM chat_files a WHERE thread_id=$1 AND id=ANY($2::uuid[]) AND ${ELIGIBLE_TASK_FILE}
     ORDER BY array_position($2::uuid[],id)`,
    [threadId, ids],
  );
  if (
    docs.rows.length !== ids.length ||
    docs.rows.reduce((count, file) => count + file.characters, 0) >
      MAX_CHAT_DOCUMENT_CONTEXT
  )
    throw new RunError("invalid");
  const canonical:RunInput = {
    ...input,
    calendar,
    files: docs.rows.map(({ characters: _characters, ...f }) =>
      savedChatFile(f, threadId),
    ),
  };
  const occupied = await db.query<{ n: number }>(
    `SELECT
    (SELECT count(*) FROM chat_files WHERE thread_id=$1)::integer +
    (SELECT count(*) FROM chat_runs WHERE thread_id=$1 AND completed_at IS NULL)::integer*2 AS n`,
    [threadId],
  );
  if (occupied.rows[0]!.n > 98) throw new RunError("capacity");
  const id = randomUUID();
  await db.query(
    `INSERT INTO chat_runs
    (id,thread_id,turn_id,input_json,input_digest,budget_minutes,status,work_json,usage_json,started_at,deadline_at,last_message,runtime_version,focus_json)
    VALUES ($1,$2,$3,$4::jsonb,$5,$6::smallint,$7,$8,$9,
      CASE WHEN $10 THEN NULL ELSE clock_timestamp() END,
      CASE WHEN $10 THEN NULL ELSE clock_timestamp()+$6::smallint*interval '1 minute' END,$11,$12,$13)`,
    [
      id,
      threadId,
      turnId,
      JSON.stringify(canonical),
      inputDigest(canonical),
      input.budgetMinutes,
      queued ? "queued" : "starting",
      JSON.stringify(initialWork()),
      JSON.stringify(EMPTY_USAGE),
      queued,
      queued ? "Queued for the next turn" : "Starting your task",
      calendar ? 3 : focus ? 2 : 1,
      focus ? JSON.stringify(focus) : null,
    ],
  ).catch((error: unknown) => {
    // Starts closed after the check above.
    throw isStartsClosed(error) ? new RunError("closed") : error;
  });
  // The owner must be able to find a first task from another device before
  // it has an assistant message or a generated title.
  await db.query(
    // A first focused turn is visible on another device before it has
    // messages. The message trigger takes over when the turn is published.
    `UPDATE chat_threads SET updated_at=now(),
      focus_contract_id=coalesce(focus_contract_id,$4::text),
      title=CASE WHEN title='New chat' AND NOT EXISTS (
        SELECT 1 FROM chat_messages WHERE thread_id=$1
      ) AND NOT $3 THEN left($2,80) ELSE title END WHERE id=$1`,
    [
      threadId,
      input.text.trim().split(/\r?\n/)[0],
      queued,
      focus?.contractId ?? null,
    ],
  );
  await milestone(db, id);
  return id;
}

export async function charge(db: VercelPoolClient, userId: string) {
  const result = await chargeTaskRequest(db, userId);
  if ("reason" in result) throw new RunError("quota", result);
  return result.quota;
}

export type AcceptedTask =
  | { id: string; duplicate: boolean; quota?: AccountQuota }
  | { replay: ChatMessageRecord[] };
export async function acceptRun(
  owner: Owner,
  turnId: string,
  submission: RunSubmission | RunInput,
  signal?: AbortSignal,
): Promise<AcceptedTask> {
  // A worker retry may carry the stored task. It counts as the composer fields
  // it was resolved from; a new task resolves them again for the owner's
  // current connection, permission and clock.
  const { calendar: selected, ...rest } = submission;
  const input: RunSubmission = {
    ...rest,
    calendar: selected && "account" in selected ? taskSelection(selected) : selected,
  };
  return runTransaction(async (db) => {
    const thread = await lockThread(db, owner);
    const { rows } = await db.query<{
      id: string;
      turnId: string;
      digest: string;
    }>(
      `SELECT id,turn_id AS "turnId",input_digest AS digest FROM chat_runs WHERE thread_id=$1
       AND (turn_id=$2 OR completed_at IS NULL)`,
      [owner.threadId, turnId],
    );
    const match = rows.find((row) => row.turnId === turnId.toLowerCase());
    if (match) {
      if (match.digest !== inputDigest(input)) throw new RunError("conflict");
      return { id: match.id, duplicate: true };
    }
    const focusId = input.focusContractId?.toLowerCase();
    if (rows.length || (thread.focus && thread.focus !== focusId))
      throw new RunError("conflict");
    if (focusId && (!taskContractsEnabled(owner.userId) || input.compute))
      throw new RunError("invalid");
    const focus = focusId
      ? (await contractTarget(owner.userId, focusId, db))?.target
      : undefined;
    if (focusId && !focus) throw new RunError("gone");
    // Do not introduce contract scope to an existing general thread.
    if (
      focusId &&
      !thread.focus &&
      (
        await db.query(
          "SELECT 1 FROM chat_messages WHERE thread_id=$1 LIMIT 1",
          [owner.threadId],
        )
      ).rowCount
    )
      throw new RunError("conflict");
    const replay = await prepareChatTurnInTransaction(
      db,
      owner.userId,
      owner.threadId,
      turnId.toLowerCase(),
    );
    if (replay) {
      if (
        input.compute || input.calendar ||
        replay[0]?.content !== input.text.trim() ||
        canonicalDigest(
          (replay[0]?.files ?? []).map((f) => f.id.toLowerCase()).sort(),
        ) !== canonicalDigest(input.files.map((f) => f.id.toLowerCase()).sort())
      )
        throw new RunError("conflict");
      return { replay };
    }
    // Only the latest assistant turn can resume a legacy signed batch.
    // A new timed task must not displace it before its owner has answered.
    const waiting = await db.query(
      `SELECT 1 FROM (SELECT metadata_json AS m FROM chat_messages WHERE thread_id=$1
        ORDER BY position DESC LIMIT 1) last_turn WHERE m ? 'pendingApprovals'
        AND m->'pendingApprovals' NOT IN ('[]'::jsonb,'null'::jsonb)
        AND coalesce(m->>'contractEvidenceInvalid','false')<>'true'`,
      [owner.threadId],
    );
    if (waiting.rowCount) throw new RunError("conflict");
    // A live short-reply lease (claimGenerationOperation, lib/server-db.ts) owns the thread's next
    // turn, and a task accepted beside it would interleave with that reply and charge twice. The
    // claim commits its lease before it waits for this lock and looks again for a run, so this
    // read, a fresh statement under the lock, sees every lease that could still miss the run below.
    // An expired lease fences nothing. A refusal rolls back prepareChatTurnInTransaction's cleanup.
    const lease = await db.query(
      `SELECT 1 FROM generation_operations
       WHERE entity_key = 'chat:' || $1::text || ':' || $2::uuid::text AND expires_at > clock_timestamp()`,
      [owner.userId, owner.threadId],
    );
    if (lease.rowCount) throw new RunError("conflict");
    if (
      !canStartTask(owner.userId) ||
      (input.compute !== undefined &&
        (input.compute !== true || !taskComputeEnabled(owner.userId)))
    )
      throw new RunError("gone");
    const calendar = input.calendar ? await selectCalendar(db,owner.userId,input.calendar) : undefined;
    const id = await insertRun(
      db,
      owner.threadId,
      turnId,
      focus ? { ...input, focusContractId: focus.contractId } : input,
      false,
      focus,
      calendar,
    );
    // The global quota lock is held only until COMMIT. A refusal rolls back the outbox too.
    return { id, duplicate: false, quota: await charge(db, owner.userId) };
  }, signal);
}

/** This lookup is intentionally unavailable to the HTTP client. Only a worker holding
 * the registered workflow id and the current generation key may enter the loop. */
export async function loadWorkerRun(
  worker: WorkerIdentity,
): Promise<RunRow | null> {
  await ensureSchema();
  const { rows } = await sql.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
      JOIN application_users u ON u.id=t.user_id
      WHERE r.id=$1 AND r.dispatch_key=$2 AND r.workflow_id=$3 AND r.completed_at IS NULL
        AND r.status<>'queued' AND r.runtime_version IN (1,2,3)`,
    [worker.id, worker.dispatchKey, worker.workflowId],
  );
  return rows[0] ?? null;
}

/** Whether the row is a unified turn, whose checkpoint, input and events have their own shapes. */
export const isTurn = (run: Pick<RunRow, "runtimeVersion">) =>
  run.runtimeVersion >= TURN_CONTRACT;

export async function getActiveRunId({ userId, threadId }: Owner) {
  await ensureSchema();
  const { rows } = await sql.query<{ id: string; turnId: string }>(
    `SELECT r.id,r.turn_id AS "turnId" FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
     WHERE t.user_id=$1 AND t.id=$2 AND r.completed_at IS NULL AND r.status<>'queued'`,
    [userId, threadId],
  );
  return rows[0] ?? null;
}

type Researchers = NonNullable<RunSnapshot["researchers"]>;
const RESEARCHER_LABELS: readonly unknown[] = ["Researcher 1", "Researcher 2"];
const isResearcherLabel = (value: unknown): value is Researchers[number]["label"] =>
  RESEARCHER_LABELS.includes(value);
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
// A bare host as URL parsing yields it (RFC 3986 name characters, "_" included, or a bracketed
// IPv6 literal), never a scheme, user, port, path, query or fragment.
const isHost = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 80 &&
  /^(?:[a-z0-9._~!$&'()*+,;=-]+|\[[0-9a-f:]+\])$/i.test(value);

const DELEGATION_STATES: readonly unknown[] = [
  "pending",
  "executing",
  "succeeded",
  "failed",
  "denied",
  "obsolete",
];

/** The owner sees only the delegation's app-written projection: two labels, counts and
 * owner-listed hosts. Its status follows the action and the run's goal, so a stopped or
 * superseded delegation never reads as working: a delegation from before the owner's latest
 * update is superseded whatever its state; a pending or executing one is working; one that
 * ended reads reported only for a researcher whose own entry says its report was built, since
 * a delegation denied at dispatch after a stage keeps a receipt that never reported; anything
 * else, stopped or ended without a report, reads stopped. Anything malformed is dropped rather
 * than shown; a value that is not a bare host is left out without hiding its researcher. */
function researchersOf(research: unknown, goalVersion: number): Researchers | undefined {
  if (!research || typeof research !== "object") return undefined;
  const { state, goalVersion: delegated, owner } = research as Record<string, unknown>;
  if (!DELEGATION_STATES.includes(state) || !Array.isArray(owner))
    return undefined;
  const superseded = typeof delegated === "number" && delegated < goalVersion;
  const statusOf = (
    entry: Record<string, unknown>,
  ): Researchers[number]["status"] =>
    superseded
      ? "superseded"
      : state === "pending" || state === "executing"
        ? "working"
        : (state === "succeeded" || state === "failed") &&
            entry.status === "reported"
          ? "reported"
          : "stopped";
  const researchers: Researchers = [];
  for (const entry of owner as unknown[]) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { label, products, pagesRead, unreadable } = entry as Record<string, unknown>;
    if (
      !isResearcherLabel(label) ||
      researchers.some((researcher) => researcher.label === label) ||
      !isCount(products) ||
      !isCount(pagesRead) ||
      !Array.isArray(unreadable) ||
      unreadable.length > 5
    )
      continue;
    researchers.push({
      label,
      status: statusOf(entry as Record<string, unknown>),
      products,
      pagesRead,
      unreadable: unreadable.filter(isHost),
    });
  }
  return researchers.length ? researchers : undefined;
}

/** What a unified turn looks like to this build's task card: the saved question and one line, with
 * nothing read from its checkpoint. A live one reads as waiting, whatever its status, because this
 * build never advances it. */
function parkedSnapshot(run: RunRow): RunSnapshot {
  const input: Partial<Record<keyof RunInput, unknown>> = run.input;
  const finished = isFinished(run.status);
  return {
    id: run.id,
    threadId: run.threadId,
    turnId: run.turnId,
    version: run.version,
    goalVersion: run.goalVersion,
    status: finished ? run.status : "waiting",
    lastSeq: run.lastSeq,
    message: finished
      ? "This reply has ended."
      : "This reply is parked. Your question is saved, and the reply continues after SignLoop's next update.",
    // A turn has no time budget. The wire type needs one; the card shows no clock when parked.
    input: {
      text: typeof input.text === "string" ? input.text : "",
      files: parseChatFileInfos(input.files),
      budgetMinutes: 30,
    },
    amendments: [],
    requirements: [],
    assumptions: [],
    files: [],
    sources: [],
    queued: null,
    remainingMs: run.remainingMs,
    asOf: new Date(run.asOf).toISOString(),
    expiresAt: null,
    parked: true,
  };
}

/** Immutable public projection at a single cursor. Never spread private work into a response. */
export async function getRunSnapshot(
  userId: string,
  id: string,
): Promise<RunSnapshot | null> {
  await ensureSchema();
  const { rows } = await sql.query<
    RunRow &
      Pick<
        RunSnapshot,
        "sources" | "files" | "queued" | "approvals" | "effects"
      > & {
        research: unknown;
        /** `submitted`: a long job's receipt with a handle; `open`: its action is pending or
         * executing. Neither is sent to the client. */
        jobs?: (NonNullable<RunSnapshot["jobs"]>[number] & {
          submitted: boolean;
          open: boolean;
        })[];
      }
  >(
    `SELECT ${RUN_COLUMNS},
     coalesce((SELECT jsonb_agg(jsonb_strip_nulls(to_jsonb(s))) FROM (
       SELECT id,title,source_url AS url,status,browser_state AS "browserState",
         browser_location AS "browserLocation",browser_steps AS "browserSteps" FROM chat_run_sources WHERE run_id=r.id
       ORDER BY captured_at DESC,id LIMIT 40) s),'[]') AS sources,
     coalesce((SELECT jsonb_agg(f) FROM (
       SELECT DISTINCT ON(file_id) id, filename AS name, revision, size_bytes AS size
       FROM chat_run_files WHERE run_id=r.id ORDER BY file_id,revision DESC) f),'[]') AS files,
     coalesce((SELECT jsonb_agg(j) FROM (
       SELECT id,tool,receipt_json#>>'{script,name}' AS name,receipt_json->>'status' AS status,
         receipt_json#>'{script,revision}' AS revision,goal_version AS "goalVersion",
         receipt_json->>'summary' AS summary,receipt_json->'exitCode' AS "exitCode",
         left(coalesce(receipt_json->>'stdout',''),1024) AS stdout,
         left(coalesce(receipt_json->>'stderr',''),1024) AS stderr,
         receipt_json ? 'handle' AS submitted, state IN ('pending','executing') AS open
       FROM chat_run_actions WHERE run_id=r.id AND tool IN ('run_code','run_tests')
         AND receipt_json->>'kind'='compute-v1' ORDER BY batch DESC, ordinal DESC LIMIT 4) j),'[]') AS jobs,
     (SELECT jsonb_agg((a.approval_json->'preview') ||
        CASE WHEN a.approved IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('decision',jsonb_build_object('approved',a.approved)) END
        ORDER BY a.ordinal)
      FROM chat_run_actions a WHERE a.run_id=r.id AND r.status='needs_input' AND a.goal_version=r.goal_version
        AND a.batch=(r.work_json->>'batch')::integer AND a.approval_json IS NOT NULL
        AND a.state IN ('proposed','denied','pending')) AS approvals,
     (SELECT jsonb_agg(jsonb_build_object('operationId',a.id,'tool',a.tool,'state',a.state,
        'summary',left(coalesce(a.receipt_json->>'summary',''),500)) ORDER BY a.batch,a.ordinal)
      FROM chat_run_actions a WHERE a.run_id=r.id AND a.effect IN ('local','external') AND a.approval_json IS NOT NULL
        AND (a.state IN ('denied','succeeded','failed','unknown') OR (a.state='obsolete' AND a.approved)
          OR (a.state='executing' AND a.tool='send_invitation'))) AS effects,
     (SELECT jsonb_build_object('state',a.state,'goalVersion',a.goal_version,'owner',a.receipt_json->'owner')
      FROM chat_run_actions a WHERE a.run_id=r.id AND a.tool='delegate_research'
        AND a.receipt_json->>'kind'='research-v1' ORDER BY a.batch DESC, a.ordinal DESC LIMIT 1) AS research,
     (SELECT input_json->>'text' FROM chat_runs q WHERE q.thread_id=t.id AND q.status='queued') AS queued
     FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id WHERE t.user_id=$1 AND r.id=$2`,
    [userId, id],
  );
  const run = rows[0];
  if (!run) return null;
  if (isTurn(run)) return parkedSnapshot(run);
  // The next lease holder will reconcile the receipt. Until then a dead
  // worker cannot produce an accepted result or handle a job cancellation.
  // A submitted long job runs between probes with no lease, and reads as running until the run
  // settles without collecting it (its action then is no longer open).
  const lost = (job: { status: string; submitted: boolean }) =>
    job.status === "running" && !job.submitted;
  const interrupted = !run.leaseLive && run.jobs?.some(lost);
  const researchers = researchersOf(run.research, run.goalVersion);
  return {
    id: run.id,
    threadId: run.threadId,
    turnId: run.turnId,
    version: run.version,
    goalVersion: run.goalVersion,
    status: run.status,
    lastSeq: run.lastSeq,
    message: interrupted
      ? "The job was interrupted. Waiting for the task to recover."
      : run.message,
    input: run.input,
    amendments: run.work.amendments,
    // `checked` is the current reviewer verdict, as before; `state` adds blockers, failing and
    // passing checks and results kept from before an update. Notes and interpretation lines are
    // catalogue text, never checker or reviewer feedback.
    requirements: requirementStates(run.work, run.goalVersion).map(
      ({
        id,
        criterion,
        checked,
        state,
        note,
        unblock,
        interpretation,
        progress,
      }) => ({
        id,
        criterion,
        checked,
        state,
        ...(note ? { note } : {}),
        ...(unblock ? { unblock } : {}),
        ...(interpretation?.length ? { interpretation } : {}),
        ...(progress ? { progress } : {}),
      }),
    ),
    assumptions: run.work.assumptions,
    ...(run.work.improvements?.length
      ? { improvements: run.work.improvements }
      : {}),
    files: run.files.filter((f) => !run.work.discardedDrafts?.includes(f.id)),
    sources: run.sources,
    queued: run.queued,
    ...(run.approvals?.length ? { approvals: run.approvals } : {}),
    ...(run.effects?.length
      ? {
          effects: run.effects.map((item) => ({
            ...item,
            summary: describeTaskEffect(item.tool, item.state, item.summary),
          })),
        }
      : {}),
    ...(run.input.compute
      ? {
          jobs: run.jobs?.map(({ submitted, open, ...job }) =>
            interrupted && lost({ ...job, submitted })
              ? {
                  ...job,
                  status: "interrupted" as const,
                  summary: "The worker stopped before verifying this result.",
                }
              : submitted && !open && job.status === "running"
                ? {
                    ...job,
                    status: "interrupted" as const,
                    summary: "Job interrupted. Its result was discarded.",
                  }
                : job,
          ),
        }
      : {}),
    ...(researchers ? { researchers } : {}),
    remainingMs: run.remainingMs,
    asOf: new Date(run.asOf).toISOString(),
    expiresAt: run.expiresAt ? new Date(run.expiresAt).toISOString() : null,
  };
}

export async function getRunEvents(userId: string, id: string, after: number) {
  await ensureSchema();
  const { rows } = await sql.query<{
    lastSeq: number;
    finished: boolean;
    runtimeVersion: number;
    events: RunEvent[];
  }>(
    `SELECT r.event_seq AS "lastSeq", r.completed_at IS NOT NULL AS finished,
      r.runtime_version AS "runtimeVersion",
      coalesce((SELECT jsonb_agg(e ORDER BY e.seq) FROM (
        SELECT seq,state_version AS version,status,message,created_at AS "createdAt"
        FROM chat_run_events WHERE run_id=r.id AND seq>$3 ORDER BY seq LIMIT 128) e),'[]') AS events
     FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id WHERE t.user_id=$1 AND r.id=$2`,
    [userId, id, after],
  );
  const data = rows[0];
  if (!data) return null;
  // A unified turn numbers its own event log and writes no milestones. Keep the reader's cursor, so
  // it waits here for the end instead of finding a gap and reloading the snapshot in a loop.
  if (isTurn(data)) return { ...data, lastSeq: after, events: [] };
  if (
    after > data.lastSeq ||
    data.events.length !== data.lastSeq - after ||
    data.events.some((event, index) => event.seq !== after + index + 1)
  )
    throw new RunError("stale");
  return data;
}

// The outbox lives on the run. Ambiguous starts keep their key. A scheduler that
// disappeared after confirmation loses its generation before a replacement starts.
// A worker the operator's controls refuse claims nothing, so it never delays recovery
// by an allowed deployment.
export type DispatchClaim = Dispatch & { terminal?: true };
export async function claimDispatches(
  id?: string,
  limit = 8,
  identity: ClaimIdentity = currentIdentity(),
): Promise<DispatchClaim[]> {
  await ensureSchema();
  const { rows } = await sql.query<Dispatch & { terminal: boolean }>(
    `WITH due AS (SELECT id FROM chat_runs WHERE completed_at IS NULL AND status<>'queued'
       AND runtime_version IN (1,2,3) AND ($1::uuid IS NULL OR id=$1)
       AND (frozen_at IS NULL OR frozen_at <= clock_timestamp() - interval '24 hours')
       AND recover_at<=clock_timestamp() AND (delivery_until IS NULL OR delivery_until<=clock_timestamp())
       AND (lease_until IS NULL OR lease_until<=clock_timestamp())
       AND required_contract<=$3::integer AND chat_task_worker_allowed($3::integer,$4::text)
       ORDER BY recover_at,id LIMIT $2 FOR UPDATE SKIP LOCKED)
     UPDATE chat_runs r SET
       dispatch_key=CASE WHEN workflow_id IS NOT NULL OR status='stopping' THEN gen_random_uuid() ELSE dispatch_key END,
       workflow_id=NULL, delivery_attempts=delivery_attempts+1,
       delivery_until=clock_timestamp()+interval '30 seconds',
       recover_at=clock_timestamp()+least(300,30*(1+delivery_attempts))*interval '1 second'
     FROM due WHERE r.id=due.id RETURNING r.id, r.dispatch_key AS "dispatchKey",
       (r.status='stopping' OR r.frozen_at IS NOT NULL OR r.deadline_at<=clock_timestamp()) AS terminal`,
    [
      id ?? null,
      Math.max(1, Math.min(16, limit)),
      identity.contract,
      identity.deployment,
    ],
  );
  return rows.map(({ id, dispatchKey, terminal }) => ({
    id,
    dispatchKey,
    ...(terminal ? { terminal: true as const } : {}),
  }));
}

export async function confirmDispatch(
  ref: WorkerIdentity,
  identity: ClaimIdentity = currentIdentity(),
): Promise<boolean> {
  await ensureSchema();
  const { rowCount } = await sql.query(
    `UPDATE chat_runs SET workflow_id=$3, delivery_until=NULL,recover_at=clock_timestamp()+interval '3 minutes'
     WHERE id=$1 AND dispatch_key=$2 AND completed_at IS NULL AND (workflow_id IS NULL OR workflow_id=$3)
       AND required_contract<=$4::integer AND chat_task_worker_allowed($4::integer,$5::text)`,
    [ref.id, ref.dispatchKey, ref.workflowId, identity.contract, identity.deployment],
  );
  return Boolean(rowCount);
}
