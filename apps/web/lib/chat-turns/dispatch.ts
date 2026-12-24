import { sql } from "@vercel/postgres";
import { start } from "workflow/api";
import {
  turnHandoffEnabled,
  turnHandoffOwners,
} from "@/lib/chat-runs/policy";
import type { RecoveryBudget } from "@/lib/chat-runs/dispatch";
import { currentIdentity } from "@/lib/chat-runs/runtime-fence";
import { runTransaction } from "@/lib/chat-runs/store";
import type { Dispatch, WorkerIdentity } from "@/lib/chat-runs/types";
import { isFinished } from "@/lib/chat-runs/types";
import {
  allowanceResumeAt,
  reserveWorkflowUnit,
} from "@/lib/chat-runs/workflow-allowance";
import { confirmWorkflowStart } from "@/lib/chat-runs/workflow-start";
import type { WaitReason } from "@/lib/chat-turn-events";
import { admissionLimits } from "@/lib/inference-policy";
import { ensureSchema } from "@/lib/server-db";
import { isUuid } from "@/lib/utils";
import { chatTurn, turnHookToken } from "@/workflows/chat-turn";
import { TURN_DUE } from "./due";
import { closeAttempt, waitLocked } from "./lease";
import { promoteDueQueues, promoteNext } from "./queue";
import {
  EVENT_RETENTION_SECONDS,
  NOTICE,
  TURN_ADMISSION,
  TURN_DISPATCH,
} from "./limits";
import { sendDueNotices } from "./notices";
import { chargeLoss } from "./resume";
import { endOwnerWait } from "./settle";
import { lockTurn } from "./store";
import type { TurnOwner } from "./types";

// Starts background hosts for unified turns. A turn is due when no host holds it and its time has
// come: right after a handover, a while after its host was lost, or when its wait ends. The request
// that handed over, a page that watches, the alarm and the sweeps may all find it due at once; one
// claim wins, and a second Workflow run for the same dispatch key cannot start.

/** A turn's start token is kept this long after its Workflow run ended, so a delayed duplicate start
 * finds that run instead of becoming a second host. */
const START_RETENTION = "4h";
export const turnStartOptions = (token: string) =>
  ({
    hook: { token, minRetention: START_RETENTION },
    // PostgreSQL holds the turn. Nothing reads a run's payloads back.
    experimental_retention: 0,
  }) as const;

/** Only the stage: an error may carry SQL or Workflow details. */
const report = (stage: string) =>
  console.error(`Chat turn dispatch: ${stage} failed.`);

/** Turns only a background host can go on with, also once background work was turned off. */
const BACKGROUND_ONLY = `(r.host='background' OR r.wait_reason IN ('allowance','capacity'))`;

type Claim = Dispatch & TurnOwner;

async function claimDue(id: string | null, limit: number): Promise<Claim[]> {
  await ensureSchema();
  const identity = currentIdentity();
  const { rows } = await sql.query<Claim>(
    `WITH due AS (SELECT r.id, t.user_id FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
       WHERE ${TURN_DUE} AND ($1::uuid IS NULL OR r.id=$1)
         AND (t.user_id=ANY($5::text[]) OR ${BACKGROUND_ONLY})
         AND r.required_contract<=$3::integer AND chat_task_worker_allowed($3::integer,$4::text)
       ORDER BY r.recover_at, r.id LIMIT $2 FOR UPDATE OF r SKIP LOCKED)
     UPDATE chat_runs r SET
       dispatch_key=CASE WHEN r.workflow_id IS NOT NULL THEN gen_random_uuid() ELSE r.dispatch_key END,
       workflow_id=NULL, delivery_attempts=r.delivery_attempts+1,
       delivery_until=clock_timestamp()+${TURN_DISPATCH.deliverySeconds}*interval '1 second',
       recover_at=clock_timestamp()+least(${TURN_DISPATCH.maxBackoffSeconds},
         ${TURN_DISPATCH.deliverySeconds}*(1+r.delivery_attempts))*interval '1 second'
     FROM due WHERE r.id=due.id
     RETURNING r.id, r.dispatch_key AS "dispatchKey", r.thread_id AS "threadId", due.user_id AS "userId"`,
    [id, limit, identity.contract, identity.deployment, turnHandoffOwners()],
  );
  return rows;
}

/** Binds a Workflow run to the dispatch it was started for. Its first step does this too, whichever
 * comes first. False when the turn has moved on or this deployment may no longer work. */
export async function confirmTurnDispatch(
  ref: WorkerIdentity,
): Promise<boolean> {
  await ensureSchema();
  const identity = currentIdentity();
  const { rowCount } = await sql.query(
    `UPDATE chat_runs SET workflow_id=$3, delivery_until=NULL,
       recover_at=CASE WHEN status='waiting' OR lease_until>clock_timestamp() THEN recover_at
         ELSE clock_timestamp()+${TURN_DISPATCH.claimSeconds}*interval '1 second' END
     WHERE id=$1 AND dispatch_key=$2 AND completed_at IS NULL AND runtime_version>=4
       AND (workflow_id IS NULL OR workflow_id=$3)
       AND required_contract<=$4::integer AND chat_task_worker_allowed($4::integer,$5::text)`,
    [ref.id, ref.dispatchKey, ref.workflowId, identity.contract, identity.deployment],
  );
  return Boolean(rowCount);
}

/** Whether a background host could get a slot now. The claim itself decides; this saves starting a
 * Workflow run only to find none. */
async function slotFree({ id, userId }: Claim): Promise<boolean> {
  const limits = admissionLimits(userId);
  const { rows } = await sql.query<{ free: boolean }>(
    `SELECT count(*)<$2::integer AND count(*) FILTER (WHERE principal=$1)<$3::integer
       AND count(*) FILTER (WHERE principal=$1 AND background)<$4::integer AS free
     FROM chat_admissions WHERE expires_at>clock_timestamp()
       AND token IS DISTINCT FROM (SELECT slot_token FROM chat_runs WHERE id=$5)`,
    [
      limits.principal,
      limits.globalConcurrency,
      TURN_ADMISSION.accountSlots,
      TURN_ADMISSION.backgroundSlots,
      id,
    ],
  );
  return rows[0]!.free;
}

/** Make a dispatched turn wait, unless it has moved on since. Nothing more is charged for it. */
export async function parkDispatch(
  ref: Dispatch & TurnOwner,
  reason: WaitReason,
): Promise<void> {
  const wakeAt =
    reason === "allowance"
      ? allowanceResumeAt(new Date())
      : reason === "capacity"
        ? new Date(Date.now() + TURN_DISPATCH.capacitySeconds * 1000)
        : undefined;
  await runTransaction(async (db) => {
    const row = await lockTurn(db, ref);
    if (
      row.leaseLive ||
      isFinished(row.status) ||
      row.dispatchKey !== ref.dispatchKey
    )
      return;
    if (row.status === "waiting" && row.waitReason === reason && wakeAt) {
      // Still waiting for the same thing, which is no news for whoever watches.
      await db.query(
        `UPDATE chat_runs SET next_wake_at=$2::timestamptz,recover_at=$2::timestamptz,delivery_until=NULL WHERE id=$1`,
        [row.id, wakeAt.toISOString()],
      );
      return;
    }
    const work = await chargeLoss(db, row);
    await closeAttempt(db, row, "uncertain");
    await waitLocked(db, row, work, { reason, ...(wakeAt ? { wakeAt } : {}) });
  });
}

/** Start the Workflow run of a claimed turn, or make the turn wait for what it lacks. */
async function launch(claim: Claim): Promise<boolean> {
  let stage = "parking";
  try {
    if (!turnHandoffEnabled(claim.userId)) {
      // Background work was turned off, so only the owner's Continue goes on with it.
      await parkDispatch(claim, "handoff_off");
      return false;
    }
    if (!(await slotFree(claim))) {
      await parkDispatch(claim, "capacity");
      return false;
    }
    stage = "allowance";
    if (!(await reserveWorkflowUnit())) {
      await parkDispatch(claim, "allowance");
      return false;
    }
    // On failure the claim keeps its key until delivery_until passes, so the next one finds a run
    // that was admitted after all.
    stage = "start";
    const token = turnHookToken(claim);
    const { id, dispatchKey } = claim;
    const { runId } = await confirmWorkflowStart(token, () =>
      start(chatTurn, [{ id, dispatchKey }], turnStartOptions(token)),
    );
    await confirmTurnDispatch({ id, dispatchKey, workflowId: runId });
    return true;
  } catch {
    report(stage);
    return false;
  }
}

/** Start a background host for a turn if it is due. Never throws. The caller has checked whose turn
 * it is, or is trusted. */
export async function dispatchTurn(id: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  try {
    const [claim] = await claimDue(id, 1);
    return claim ? await launch(claim) : false;
  } catch {
    report("claim");
    return false;
  }
}

/** A slot is free: the turn that has waited longest for one may go on, this account's first. */
export async function wakeWaitingTurn(userId: string): Promise<void> {
  try {
    await ensureSchema();
    const { rows } = await sql.query<{ id: string }>(
      `UPDATE chat_runs SET next_wake_at=clock_timestamp(),recover_at=clock_timestamp() WHERE id=(
         SELECT r.id FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
         WHERE r.runtime_version>=4 AND r.completed_at IS NULL AND r.status='waiting' AND r.wait_reason='capacity'
         ORDER BY (t.user_id=$1) DESC, r.frozen_at, r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED) RETURNING id`,
      [userId],
    );
    if (rows[0]) await dispatchTurn(rows[0].id);
  } catch {
    report("wake");
  }
}

/** Ends the turns whose owner has not answered for a day, with what they have. */
async function endOwnerWaits(limit: number, mayGoOn: () => boolean): Promise<void> {
  const { rows } = await sql.query<TurnOwner & { id: string }>(
    `SELECT r.id, t.id AS "threadId", t.user_id AS "userId" FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
     WHERE r.runtime_version>=4 AND r.status='needs_input' AND r.next_wake_at<=clock_timestamp()
     ORDER BY r.next_wake_at LIMIT $1`,
    [limit],
  );
  for (const ref of rows) {
    if (!mayGoOn()) return;
    const ended = await runTransaction(async (db) => {
      const row = await lockTurn(db, ref);
      return row.expired ? endOwnerWait(db, row) : null;
    });
    if (ended && mayGoOn()) await promoteNext(ref, mayGoOn);
  }
}

/** After an operator fenced a deployment: the turns its requests were working on are due now, as
 * release_chat_task_workers makes those of its Workflow runs. */
export async function releaseFencedTurns(): Promise<void> {
  await sql.query(
    `UPDATE chat_runs r SET recover_at=least(r.recover_at,clock_timestamp()) FROM chat_run_attempts a
     WHERE a.run_id=r.id AND a.generation=r.lease_generation AND a.outcome IS NULL AND r.runtime_version>=4
       AND r.completed_at IS NULL AND r.workflow_id IS NULL AND r.delivery_until IS NULL
       AND r.lease_until<=clock_timestamp()
       AND NOT chat_task_worker_allowed(a.worker_contract,a.worker_deployment)`,
  );
}

/** Deletes the event logs of turns that ended over an hour ago, and says how many logs are left. */
async function pruneSettledTurns(limit: number) {
  const { rows } = await sql.query<{ pruned: number; backlog: number }>(
    `WITH old AS (SELECT DISTINCT e.run_id FROM chat_turn_events e JOIN chat_runs r ON r.id=e.run_id
       WHERE r.runtime_version>=4 AND r.completed_at<clock_timestamp()-${EVENT_RETENTION_SECONDS}*interval '1 second'),
     batch AS (SELECT run_id FROM old LIMIT $1),
     gone AS (DELETE FROM chat_turn_events WHERE run_id IN (SELECT run_id FROM batch))
     SELECT (SELECT count(*) FROM batch)::integer AS pruned,
       ((SELECT count(*) FROM old)-(SELECT count(*) FROM batch))::integer AS backlog`,
    [limit],
  );
  return rows[0]!;
}

export type TurnRecovery = {
  claimed: number;
  started: number;
  /** Finished turns whose event log was deleted, and how many still wait for that. */
  pruned: number;
  backlog: number;
  failed: boolean;
};

/**
 * The sweep: starts a host for every due turn, prunes old event logs and removes workspaces nobody
 * needs, until none is left or its time is up. It answers by `returnMs` even while a start is still in flight, and starts nothing
 * after that. A turn claimed but not started is due again soon. Never throws.
 */
export async function recoverTurns(
  budget: RecoveryBudget = { maxRuns: 32, claimMs: 20_000, returnMs: 40_000 },
): Promise<TurnRecovery> {
  const begun = Date.now();
  const counts: TurnRecovery = {
    claimed: 0,
    started: 0,
    pruned: 0,
    backlog: 0,
    failed: false,
  };
  let open = true;
  const mayGoOn = () => open;
  // Beside the turns, and neither stops the other. What cannot be removed now is tried again later.
  const clean = async () => {
    try {
      const { cleanWorkspaces } = await import("@/lib/python-workspace/cleanup");
      await cleanWorkspaces(mayGoOn);
      if (!mayGoOn()) return;
      const { prunePreviews } = await import("@/lib/turn-files/previews");
      await prunePreviews();
    } catch {
      report("workspace clean-up");
      counts.failed = true;
    }
  };
  const sweep = async () => {
    while (
      counts.claimed < budget.maxRuns &&
      Date.now() - begun < budget.claimMs
    ) {
      const limit = Math.min(
        TURN_DISPATCH.batch,
        budget.maxRuns - counts.claimed,
      );
      const claims = await claimDue(null, limit);
      if (!open) return;
      counts.claimed += claims.length;
      await Promise.all(
        claims.map(async (claim) => {
          if (await launch(claim)) counts.started += 1;
        }),
      );
      if (!open) return;
      if (claims.length < limit) break;
    }
    await endOwnerWaits(TURN_DISPATCH.batch, mayGoOn);
    if (!open) return;
    await promoteDueQueues(TURN_DISPATCH.batch, mayGoOn);
    if (!open) return;
    await sendDueNotices(NOTICE.batch, mayGoOn);
    if (!open) return;
    Object.assign(counts, await pruneSettledTurns(500));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const failure = await Promise.race([
    Promise.allSettled([sweep(), clean()]).then(([swept]) =>
      swept.status === "rejected" ? "recovery" : null,
    ),
    new Promise<string>((resolve) => {
      timer = setTimeout(
        () => resolve("recovery deadline"),
        Math.max(0, budget.returnMs),
      );
    }),
  ]);
  clearTimeout(timer);
  open = false;
  if (failure) {
    report(failure);
    counts.failed = true;
  }
  // A copy, which a start that is still in flight cannot change.
  return { ...counts };
}

/**
 * When the alarm should look at a turn again: when it is due, when its owner has had long enough to
 * answer, when the next message in its chat may be sent, or when its event log can go. Null when none
 * of them will come by itself.
 */
export async function nextTurnWake(id: string): Promise<Date | null> {
  await ensureSchema();
  const { rows } = await sql.query<{ at: Date | null }>(
    `SELECT CASE WHEN r.completed_at IS NULL THEN CASE
         WHEN r.status='needs_input' THEN r.next_wake_at
         WHEN r.status='waiting' AND NOT isfinite(r.next_wake_at) THEN NULL
         ELSE greatest(r.recover_at, r.delivery_until, CASE WHEN r.status='waiting' THEN r.next_wake_at END) END
       ELSE least(CASE WHEN EXISTS (SELECT 1 FROM chat_turn_events WHERE run_id=r.id)
           THEN r.completed_at+${EVENT_RETENTION_SECONDS}*interval '1 second' END,
         -- A message that waits behind it, unless a newer turn looks after the chat.
         (SELECT greatest(q.next_wake_at, clock_timestamp()+interval '30 seconds') FROM chat_thread_queue q
          WHERE q.thread_id=r.thread_id AND q.position=0 AND isfinite(q.next_wake_at)
            AND NOT EXISTS (SELECT 1 FROM chat_runs n WHERE n.thread_id=r.thread_id AND n.completed_at IS NULL))) END AS at
     FROM chat_runs r WHERE r.id=$1 AND r.runtime_version>=4`,
    [id],
  );
  return rows[0]?.at ?? null;
}
