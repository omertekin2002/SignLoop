import type { VercelPoolClient } from "@vercel/postgres";
import { admissionLimits } from "@/lib/inference-policy";
import { CELLS, MONTHLY, MONTHLY_STOP, MONTHLY_WARN, WORKSPACE, WORKSPACES } from "./limits";

// What the workspace may use of the platform's monthly allowances, and of its own daily ones. An
// amount is reserved before the machine can use it, and given back only once it certainly did not.
// Every function takes the caller's transaction and must come last in it: the lock below is held
// until the transaction ends.

type Db = Pick<VercelPoolClient, "query">;
export type Metric = keyof typeof MONTHLY;
export type Usage = Record<Metric, number>;

/** One admission decision at a time for the whole service. */
export const lockWorkspaceAdmission = (db: Db) =>
  db.query("SELECT pg_advisory_xact_lock(hashtext('signloop-workspace-admission'))");

const MONTH = "date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')";

/** Machines of saved tasks use the same allowances. The day's budget counts them in units of 45
 * seconds of one vCPU with 2 GB. */
const TASK_UNIT: Usage = { vm_mb_seconds: 45 * 2_048, vm_cpu_ms: 45_000, vm_creations: 1 };

export async function monthlyUsage(db: Db): Promise<Usage> {
  const { rows } = await db.query<{ metric: string; used: string }>(
    `SELECT metric, used FROM chat_monthly_usage WHERE month=${MONTH}::date
     UNION ALL SELECT 'units', coalesce(sum(requests),0) FROM chat_request_budgets
       WHERE bucket='sandbox' AND window_start>=${MONTH} AT TIME ZONE 'UTC'`,
  );
  const used = new Map(rows.map((row) => [row.metric, Number(row.used)]));
  const units = used.get("units") ?? 0;
  const of = (metric: Metric) => (used.get(metric) ?? 0) + units * TASK_UNIT[metric];
  return {
    vm_mb_seconds: of("vm_mb_seconds"),
    vm_cpu_ms: of("vm_cpu_ms"),
    vm_creations: of("vm_creations"),
  };
}

export type MonthlyLevel = "ok" | "low" | "spent";
/** The fullest of the three decides. */
export function monthlyLevel(usage: Usage): MonthlyLevel {
  const share = Math.max(
    ...(Object.keys(MONTHLY) as Metric[]).map((metric) => usage[metric] / MONTHLY[metric]),
  );
  return share >= MONTHLY_STOP ? "spent" : share >= MONTHLY_WARN ? "low" : "ok";
}

/** The first day of the next month, when the counters begin again. */
export const nextMonth = (now = new Date()) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

export const restingText = (until = nextMonth()) =>
  `Python is resting until ${until.toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })}.`;

/** Adds to the month's counters, or gives back. They never fall below zero. */
export async function addUsage(db: Db, change: Partial<Usage>) {
  for (const [metric, amount] of Object.entries(change)) {
    const whole = Math.round(amount);
    if (!whole) continue;
    await db.query(
      `INSERT INTO chat_monthly_usage(month,metric,used) VALUES (${MONTH}::date,$1,greatest(0,$2::bigint))
       ON CONFLICT (month,metric) DO UPDATE SET used=greatest(0,chat_monthly_usage.used+$2::bigint),updated_at=clock_timestamp()`,
      [metric, whole],
    );
  }
}

export const machineTime = (ms: number): Partial<Usage> => ({
  vm_mb_seconds: (ms / 1000) * WORKSPACE.memoryMb,
});

async function takeDaily(db: Db, bucket: string, limit: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO chat_request_budgets AS b (bucket,window_start,requests)
     VALUES ($1, date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 1)
     ON CONFLICT (bucket,window_start) DO UPDATE SET requests=b.requests+1 WHERE b.requests<$2::integer`,
    [bucket, limit],
  );
  return rowCount === 1;
}
const principal = (userId: string) => admissionLimits(userId).principal;

/** Counts one cell of the owner's day. */
export const takeDailyCell = (db: Db, userId: string) =>
  takeDaily(db, `cells:${principal(userId)}`, CELLS.perOwnerDay);

export type WorkspaceRefusal = "resting" | "too_many" | "busy" | "daily";

/**
 * Room for one new machine, whose session row the caller has just inserted: under the owner's and the
 * service's limits, the owner's day, and the month. A refusal must roll the transaction back.
 */
export async function admitWorkspace(
  db: Db,
  userId: string,
): Promise<{ refused: WorkspaceRefusal } | { level: MonthlyLevel }> {
  await lockWorkspaceAdmission(db);
  const usage = await monthlyUsage(db);
  if (monthlyLevel(usage) === "spent") return { refused: "resting" };
  const { rows } = await db.query<{ own: number; all: number }>(
    `SELECT count(*) FILTER (WHERE t.user_id=$1)::integer AS own, count(*)::integer AS all
     FROM chat_sandbox_sessions s JOIN chat_threads t ON t.id=s.thread_id WHERE s.state NOT IN ('gone','lost')
       -- One that has been idle past its time has ended, though no sweep has said so yet.
       AND NOT (s.state='ready' AND s.last_used_at<clock_timestamp()-$2::integer*interval '1 millisecond')`,
    [userId, WORKSPACE.idleMs],
  );
  if (rows[0]!.own > WORKSPACES.livePerOwner) return { refused: "too_many" };
  if (rows[0]!.all > WORKSPACES.liveService) return { refused: "busy" };
  if (!(await takeDaily(db, `workspaces:${principal(userId)}`, WORKSPACES.createdPerOwnerDay)))
    return { refused: "daily" };
  const change = { ...machineTime(WORKSPACE.idleMs), vm_creations: 1 };
  await addUsage(db, change);
  const level = monthlyLevel({
    vm_cpu_ms: usage.vm_cpu_ms,
    vm_creations: usage.vm_creations + 1,
    vm_mb_seconds: usage.vm_mb_seconds + change.vm_mb_seconds!,
  });
  return { level };
}
