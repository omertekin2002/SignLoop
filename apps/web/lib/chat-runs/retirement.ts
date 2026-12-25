import { sql } from "@vercel/postgres";
import { z } from "zod";
import { ensureSchema } from "@/lib/server-db";
import { recoverTurns, releaseFencedTurns } from "@/lib/chat-turns/dispatch";
import { recoverTasks } from "./dispatch";
import {
  currentIdentity,
  DEPLOYMENT_ID,
  type ClaimIdentity,
} from "./runtime-fence";

// Retiring a deployment (docs/agent-loop-runbook.md): the operator's controls in
// chat_task_controls (migration 040), the release of what they refuse, and the drain report
// (migrations 041 and 044). Operators reach these only through /api/internal/chat-task-controls or psql.

const deployment = z.string().regex(DEPLOYMENT_ID);

/** One operator change. Every field is optional; {} changes nothing, then releases and sweeps. */
export const TaskControlsChangeSchema = z.strictObject({
  startsOpen: z.boolean().optional(),
  minWorkerContract: z.number().int().min(0).max(1_000_000).optional(),
  drain: deployment.optional(),
  fence: deployment.optional(),
  restore: deployment.optional(),
  note: z
    .string()
    .max(500)
    .refine((text) => !text.includes("\u0000"))
    .optional(),
});
export type TaskControlsChange = z.infer<typeof TaskControlsChangeSchema>;

export type TaskControls = {
  /** Kinds 1-3. */
  startsOpen: boolean;
  /** Unified turns (kind 4), from set_chat_turn_controls (migration 044). */
  turnStartsOpen: boolean;
  minWorkerContract: number;
  drainingDeployments: string[];
  fencedDeployments: string[];
  note: string | null;
  updatedAt: string;
};

/** Counts, worker identities and opaque run IDs only (chat_task_drain_report). */
export type TaskDrainReport = {
  controls: TaskControls;
  runs: {
    active: number;
    byStatus: Record<string, number>;
    queued: number;
    stopping: number;
    waitingOnOwner: number;
    byRequiredContract: Record<string, number>;
    byRuntimeVersion: Record<string, number>;
    parked: number;
  };
  effects: {
    executing: number;
    unknown: number;
    approvedPending: number;
    proposed: number;
  };
  jobs: { synchronous: number; submitted: number };
  readGroupsUnfolded: number;
  delegationsOpen: number;
  sandboxCleanup: { pending: number; overdue: number };
  dispatch: {
    starting: number;
    /** Kinds 1-3: what the recovery sweep would claim now. */
    due: number;
    dueByRuntimeVersion: Record<string, number>;
  };
  workers: {
    contract: number;
    /** null: claimed by code from before migration 040. */
    deployment: string | null;
    lastClaimAt: string;
    allowed: boolean;
    hardFenced: boolean;
    openAttempts: number;
    liveLeases: number;
    boundRunsLastAdvanced: number;
    executingEffects: number;
    readyToRetire: boolean;
  }[];
  outstandingRunIds: string[];
};

export type ReleasedWorkers = {
  leasesEnded: number;
  schedulersReleased: number;
};

/** The worker identity of the deployment serving this request. */
export function selfIdentity(): ClaimIdentity {
  return currentIdentity();
}

/** The one bounded sweep an operator change runs, so released runs restart within seconds on
 * the serving deployment instead of at the next hourly sweep. */
export const RETIREMENT_SWEEP = {
  maxRuns: 16,
  claimMs: 8_000,
  returnMs: 15_000,
};
/** A release can deadlock with a settlement that promotes a queued run. */
const RELEASE_RETRIES = 3;

export async function taskDrainReport(
  selfContract: number,
): Promise<TaskDrainReport> {
  await ensureSchema();
  const { rows } = await sql.query<{ report: TaskDrainReport }>(
    "SELECT chat_task_drain_report($1::integer) AS report",
    [selfContract],
  );
  return rows[0]!.report;
}

const isDeadlock = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === "40P01";

/** Ends the leases of hard-fenced workers and frees the schedulers of refused ones, in its own
 * statement, so it never holds the controls row while it waits for run rows. Idempotent. */
async function releaseTaskWorkers(): Promise<ReleasedWorkers> {
  for (let retry = 0; ; retry++) {
    try {
      const { rows } = await sql.query<ReleasedWorkers>(
        `SELECT leases_ended AS "leasesEnded", schedulers_released AS "schedulersReleased"
          FROM release_chat_task_workers()`,
      );
      return rows[0]!;
    } catch (error) {
      if (retry >= RELEASE_RETRIES || !isDeadlock(error)) throw error;
    }
  }
}

/** Applies one operator change, then the release, then the bounded sweep after a release that
 * freed schedulers or after a drain, fence or contract change (and always for {}), and returns
 * the drain report as the serving deployment sees it. */
export async function changeTaskControls(
  change: TaskControlsChange,
  self: ClaimIdentity = selfIdentity(),
) {
  await ensureSchema();
  const { startsOpen, minWorkerContract, drain, fence, restore, note } = change;
  const changing = Object.values(change).some((value) => value !== undefined);
  if (changing)
    await sql.query(
      `SELECT 1 FROM set_chat_task_controls($1::boolean,$2::integer,$3::text,$4::text,$5::text,$6::text)`,
      [
        startsOpen ?? null,
        minWorkerContract ?? null,
        drain ?? null,
        fence ?? null,
        restore ?? null,
        note ?? null,
      ],
    );
  const released = await releaseTaskWorkers();
  await releaseFencedTurns();
  const sweep =
    !changing ||
    released.schedulersReleased > 0 ||
    drain !== undefined ||
    fence !== undefined ||
    minWorkerContract !== undefined;
  const [swept] = sweep
    ? await Promise.all([
        recoverTasks(RETIREMENT_SWEEP),
        recoverTurns(RETIREMENT_SWEEP),
      ])
    : [null];
  const report = await taskDrainReport(self.contract);
  return { controls: report.controls, released, swept, report };
}

/** Production's fence on development machines, which claim as "local". Writes, and releases,
 * only when the fence is missing. Returns whether it wrote. */
export async function keepLocalFenced(): Promise<boolean> {
  await ensureSchema();
  const { rows } = await sql.query<{ changed: boolean }>(
    "SELECT fence_local_workers() AS changed",
  );
  if (rows[0]?.changed !== true) return false;
  await releaseTaskWorkers();
  return true;
}
