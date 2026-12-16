import { randomInt } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { ensureSchema } from "@/lib/server-db";

// The daily Workflow allowance (docs/agent-loop-capacity.md). Vercel bills every Workflow event,
// and a Hobby team that goes past its 50,000 events a month waits 30 days, every deployment
// included. One unit is reserved before each action that creates events: a scheduler step
// (advanceOnce), a start (launch) and a hook wake (wakeTask). Each covers at most
// EVENTS_PER_UNIT events, so a database's day stays within DAILY_WORKFLOW_UNITS × 5 events.
// Only Vercel bills Workflow events: local runs, CI and tests reserve nothing.

/** Units per UTC day per database (bucket `workflow` in chat_request_budgets). */
export const DAILY_WORKFLOW_UNITS = 250;
/** The most a preview may set through CHAT_TASK_WORKFLOW_UNITS. */
export const MAX_PREVIEW_WORKFLOW_UNITS = 2_000;
/** New starts are refused once fewer units than this are left today, so tasks already running
 * keep room to finish. */
export const START_RESERVE_UNITS = 20;
/** The most Workflow events one unit pays for: a start (run created, started and ended, its start
 * Hook created and disposed), or a step (created, started, completed) and the sleep after it. */
export const EVENTS_PER_UNIT = 5;
/** Parked runs restart up to this long after 00:00 UTC, so they do not all start at once. */
export const ALLOWANCE_JITTER_MS = 15 * 60_000;
/** A parked run's status message. */
export const ALLOWANCE_MESSAGE =
  "Paused until 00:00 UTC. Background tasks reached today's allowance.";

const UTC_DAY =
  "date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";

/** Whether this process runs on Vercel, the only place Workflow events are billed. */
export function workflowAllowanceApplies(): boolean {
  return process.env.VERCEL === "1";
}

/** Today's units for this database: CHAT_TASK_WORKFLOW_UNITS on a preview, when it is an integer
 * from 1 to MAX_PREVIEW_WORKFLOW_UNITS, else DAILY_WORKFLOW_UNITS. Production never changes it. */
export function dailyWorkflowUnits(): number {
  const raw = process.env.CHAT_TASK_WORKFLOW_UNITS?.trim();
  if (process.env.VERCEL_ENV !== "preview" || !raw || !/^\d+$/.test(raw))
    return DAILY_WORKFLOW_UNITS;
  const units = Number(raw);
  return Number.isSafeInteger(units) &&
    units >= 1 &&
    units <= MAX_PREVIEW_WORKFLOW_UNITS
    ? units
    : DAILY_WORKFLOW_UNITS;
}

/** Reserves one unit of today's allowance, with one atomic upsert. False when none is left. */
export async function reserveWorkflowUnit(): Promise<boolean> {
  if (!workflowAllowanceApplies()) return true;
  await ensureSchema();
  const { rowCount } = await sql.query(
    `INSERT INTO chat_request_budgets AS b (bucket,window_start,requests)
     VALUES ('workflow',${UTC_DAY},1)
     ON CONFLICT (bucket,window_start) DO UPDATE SET requests=b.requests+1
     WHERE b.requests<$1::integer`,
    [dailyWorkflowUnits()],
  );
  return rowCount === 1;
}

/** Units left today; unlimited off Vercel. Reads inside `db`'s transaction when given one. */
export async function workflowUnitsLeft(
  db?: Pick<VercelPoolClient, "query">,
): Promise<number> {
  if (!workflowAllowanceApplies()) return Number.POSITIVE_INFINITY;
  const query = `SELECT coalesce((SELECT requests FROM chat_request_budgets
      WHERE bucket='workflow' AND window_start=${UTC_DAY}),0)::integer AS used`;
  let used: number | undefined;
  if (db) {
    used = (await db.query<{ used: number }>(query)).rows[0]?.used;
  } else {
    await ensureSchema();
    used = (await sql.query<{ used: number }>(query)).rows[0]?.used;
  }
  return Math.max(0, dailyWorkflowUnits() - (used ?? 0));
}

/** Whether a new background task may start: always off Vercel, else while at least
 * START_RESERVE_UNITS units are left today. */
export async function workflowStartsAllowed(
  db?: Pick<VercelPoolClient, "query">,
): Promise<boolean> {
  if (!workflowAllowanceApplies()) return true;
  return (await workflowUnitsLeft(db)) >= START_RESERVE_UNITS;
}

/** The first instant of the UTC day after `now`. */
export function nextUtcMidnight(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
}

/** When a parked run restarts: the next 00:00 UTC plus `draw(ALLOWANCE_JITTER_MS + 1)`
 * milliseconds, a whole number from 0 to ALLOWANCE_JITTER_MS. */
export function allowanceResumeAt(
  now: Date,
  draw: (max: number) => number = randomInt,
): Date {
  const jitter = Math.min(
    ALLOWANCE_JITTER_MS,
    Math.max(0, Math.floor(draw(ALLOWANCE_JITTER_MS + 1))),
  );
  return new Date(nextUtcMidnight(now).getTime() + (jitter || 0));
}
