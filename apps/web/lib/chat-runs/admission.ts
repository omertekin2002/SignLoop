import type { VercelPoolClient } from "@vercel/postgres";
import { randomInt } from "node:crypto";
import {
  admissionLimits,
  type AccountQuota,
  type AdmissionLimits,
  type AdmissionReason,
  type AdmissionRejection,
} from "@/lib/inference-policy";
import { isUuid } from "@/lib/utils";

/**
 * Admission for saved tasks, split from claimChatAdmission (lib/server-db.ts), which short chat
 * and contract analysis keep using. A task is charged once when it is accepted, against the same
 * hourly and daily budgets, and each worker attempt then holds an expiring slot that charges
 * nothing. Slots are counted with interactive requests' slots, so the account's and the service's
 * concurrency limits bound both; task slots are further capped below those limits, so interactive
 * requests keep the rest. Decisions are made in the database by charge_chat_request and
 * claim_chat_slot (migration 030) under the admission lock claimChatAdmission takes.
 *
 * Every function takes the caller's client. The admission lock lasts until that client's
 * transaction ends (at once when it has none), so call these last in a transaction, commit
 * promptly, and do not take row locks after them. Transactions must be READ COMMITTED.
 */
export type TaskAdmissionClient = Pick<VercelPoolClient, "query">;

/** The longest lifetime claim_chat_slot accepts for one slot (or one renewal). */
export const TASK_SLOT_MAX_SECONDS = 900;

// A single accepted turn may claim many times. Count every attempted operation
// against separate UTC-day ceilings, including any whose response was lost.
// The pilot permits four full 180-attempt runs per owner, 40 for the service.
export const DAILY_OPERATIONS = { owner: 720, service: 7_200 } as const;

/** The most operations one claim may charge: a read group or a research wave. */
const MAX_OPERATIONS_PER_CLAIM = 16;

/** Call immediately after claimTaskSlot, while still holding its admission lock.
 * A claim of `count` operations (a read group charges one per read) fits only when both
 * buckets can take all of them. A refusal of either bucket returns false, and the caller
 * must roll back the entire transaction, including the other bucket and the tentative slot. */
export async function reserveDailyOperation(
  client: TaskAdmissionClient,
  ownerId: string,
  count = 1,
) {
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > MAX_OPERATIONS_PER_CLAIM
  )
    throw new RangeError(
      `A claim reserves 1 to ${MAX_OPERATIONS_PER_CLAIM} daily operations`,
    );
  const { principal } = principalLimits(ownerId);
  const result = await client.query(
    `WITH period AS (SELECT date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS start)
     INSERT INTO chat_request_budgets AS b (bucket,window_start,requests)
     SELECT name, period.start, $4::integer FROM period CROSS JOIN (VALUES ('tasks'),('tasks:'||$1)) AS buckets(name)
     ON CONFLICT (bucket,window_start) DO UPDATE SET requests=b.requests+EXCLUDED.requests
     WHERE b.requests+EXCLUDED.requests <= CASE WHEN b.bucket='tasks' THEN $2::integer ELSE $3::integer END`,
    [principal, DAILY_OPERATIONS.service, DAILY_OPERATIONS.owner, count],
  );
  return result.rowCount === 2;
}

// The same retry window claimChatAdmission reports (lib/server-db.ts). Change them together.
const BUSY_RETRY_SECONDS = 30;
const RETRY_JITTER_SECONDS = 15;

// Worst case for the small pilot is twelve 45-second VMs per UTC day.
export const DAILY_SANDBOXES = { owner: 10, service: 12 } as const;

/** Reserve `units` of the day's machines: one per 45 seconds of a machine's lifetime, so a long
 * job counts as several (compute/collect.ts). Both buckets must take all of them; the caller rolls
 * back its transaction on a refusal. */
export async function reserveDailySandbox(
  client: TaskAdmissionClient,
  ownerId: string,
  units = 1,
) {
  if (
    !Number.isSafeInteger(units) ||
    units < 1 ||
    units > DAILY_SANDBOXES.owner
  )
    throw new RangeError(
      `A job reserves 1 to ${DAILY_SANDBOXES.owner} daily machines`,
    );
  const { principal } = principalLimits(ownerId);
  const result = await client.query(
    `WITH period AS (SELECT date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS start)
     INSERT INTO chat_request_budgets AS b (bucket,window_start,requests)
     SELECT name, period.start, $4::integer FROM period CROSS JOIN (VALUES ('sandbox'),('sandbox:'||$1)) AS buckets(name)
     ON CONFLICT (bucket,window_start) DO UPDATE SET requests=b.requests+EXCLUDED.requests
     WHERE b.requests+EXCLUDED.requests <= CASE WHEN b.bucket='sandbox' THEN $2::integer ELSE $3::integer END`,
    [principal, DAILY_SANDBOXES.service, DAILY_SANDBOXES.owner, units],
  );
  return result.rowCount === 2;
}

export type TaskSlotLimits = {
  /** Task slots one principal may hold at once. */
  taskConcurrency: number;
  /** Task slots the service may hold at once. */
  globalTaskConcurrency: number;
};

/**
 * Task slots may take at most half of each shared limit, rounded down, so an account keeps one of
 * its two slots and the service half of its slots for interactive requests. The cap is never
 * below one slot: with a limit of one, a task runs whenever that slot is free, rather than never.
 */
export function taskSlotLimits(
  limits: Pick<AdmissionLimits, "concurrency" | "globalConcurrency">,
): TaskSlotLimits {
  const half = (limit: number) => Math.max(1, Math.floor(limit / 2));
  return {
    taskConcurrency: half(limits.concurrency),
    globalTaskConcurrency: half(limits.globalConcurrency),
  };
}

/** The state charge_chat_request reads, before its charge. Epochs are in seconds. */
export type TaskChargeState = {
  own: number;
  daily: number;
  hourly: number;
  dbNow: number;
  hourResetsAt: number;
  dayResetsAt: number;
};

/**
 * Why charging `state` is refused, or null when it is admitted: admissionRejection's day and hour
 * checks, in its order. charge_chat_request applies exactly these comparisons.
 */
export function chargeRejection(
  state: Pick<
    TaskChargeState,
    "daily" | "hourly" | "hourResetsAt" | "dayResetsAt"
  >,
  limits: Pick<AdmissionLimits, "hourlyLimit" | "globalDailyLimit">,
): { reason: AdmissionReason; resetsAt: number } | null {
  if (state.daily >= limits.globalDailyLimit)
    return { reason: "daily", resetsAt: state.dayResetsAt };
  if (state.hourly >= limits.hourlyLimit)
    return { reason: "hourly", resetsAt: state.hourResetsAt };
  return null;
}

function principalLimits(ownerId: string): AdmissionLimits {
  // admissionLimits treats a missing owner as the shared anonymous bucket; tasks have an owner.
  if (typeof ownerId !== "string" || ownerId === "")
    throw new TypeError("A task needs its owner's ID");
  return admissionLimits(ownerId);
}

function accountQuota(
  state: TaskChargeState,
  limits: AdmissionLimits,
  charged: 0 | 1,
): AccountQuota {
  const used = state.hourly + charged;
  return {
    limit: limits.hourlyLimit,
    used,
    remaining: Math.max(0, limits.hourlyLimit - used),
    resetAt: new Date(state.hourResetsAt * 1000).toISOString(),
    concurrency: { limit: limits.concurrency, inUse: state.own },
  };
}

/**
 * Charge one accepted task against its owner's hourly allowance and the service's daily one. Call
 * it once per task, in the transaction that records the task and after that transaction has found
 * no earlier submission of the same turn, so a retried or rolled-back acceptance is never charged
 * twice. It takes no slot, so a busy account or service does not refuse it.
 *
 * The quota is the account's as claimChatAdmission would report it: including this charge when
 * admitted, and with the account's live slots (interactive and task) as `inUse`. A refusal names
 * the day or the hour and carries the same Retry-After window and jitter.
 */
export async function chargeTaskRequest(
  client: TaskAdmissionClient,
  ownerId: string,
): Promise<{ quota: AccountQuota } | AdmissionRejection> {
  const limits = principalLimits(ownerId);
  const { rows } = await client.query<TaskChargeState & { admitted: boolean }>(
    `select admitted, own, daily, hourly, db_now as "dbNow",
       hour_resets_at as "hourResetsAt", day_resets_at as "dayResetsAt"
     from charge_chat_request($1::text, $2::integer, $3::integer)`,
    [limits.principal, limits.hourlyLimit, limits.globalDailyLimit],
  );
  const { admitted, ...state } = rows[0]!;
  if (admitted) return { quota: accountQuota(state, limits, 1) };
  // The database applies chargeRejection's comparisons. Should the two ever disagree, the charge
  // was still refused: report the short wait claimChatAdmission falls back to.
  const rejection = chargeRejection(state, limits) ?? {
    reason: "busy" as const,
    resetsAt: state.dbNow + BUSY_RETRY_SECONDS,
  };
  return {
    retryAfter:
      Math.max(1, Math.ceil(rejection.resetsAt - state.dbNow)) +
      randomInt(RETRY_JITTER_SECONDS + 1),
    reason: rejection.reason,
    resetAt: new Date(rejection.resetsAt * 1000).toISOString(),
    quota: accountQuota(state, limits, 0),
  };
}

/**
 * Hold a slot for one worker attempt of `ownerId`'s task until `ttlSeconds` from now. `token` is
 * a UUID the caller chooses and records (for example with the attempt's lease), so a later
 * release or renewal names this slot only. Charges no budget.
 *
 * True when the slot is held: newly, if the account and the service each have a free slot and
 * task slots are under their caps, or by renewing the same owner's live task slot under `token`
 * (which moves its expiry to `ttlSeconds` from now and never counts it twice). False when there is
 * no room, or `token` is already held by another slot; the caller waits and tries again. An
 * expired slot is gone, so claiming its token again needs room like any new slot.
 */
export async function claimTaskSlot(
  client: TaskAdmissionClient,
  ownerId: string,
  token: string,
  ttlSeconds: number,
): Promise<boolean> {
  const limits = principalLimits(ownerId);
  if (!isUuid(token)) throw new TypeError("A task slot token must be a UUID");
  if (
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds < 1 ||
    ttlSeconds > TASK_SLOT_MAX_SECONDS
  )
    throw new RangeError(
      `A task slot lasts 1 to ${TASK_SLOT_MAX_SECONDS} whole seconds`,
    );
  const caps = taskSlotLimits(limits);
  const { rows } = await client.query<{ admitted: boolean | null }>(
    `select admitted from claim_chat_slot(
       $1::text, $2::uuid, $3::integer, $4::integer, $5::integer, $6::integer, $7::integer)`,
    [
      limits.principal,
      token,
      ttlSeconds,
      limits.concurrency,
      limits.globalConcurrency,
      caps.taskConcurrency,
      caps.globalTaskConcurrency,
    ],
  );
  return rows[0]?.admitted === true;
}

/**
 * Free the task slot held under `token`. Releasing a slot that has expired, was released already
 * or was never held does nothing, and never frees another slot, interactive or task.
 */
export async function releaseTaskSlot(
  client: TaskAdmissionClient,
  token: string,
): Promise<void> {
  if (!isUuid(token)) throw new TypeError("A task slot token must be a UUID");
  await client.query(
    "DELETE FROM chat_admissions WHERE token = $1::uuid AND slot_kind = 'task'",
    [token],
  );
}
