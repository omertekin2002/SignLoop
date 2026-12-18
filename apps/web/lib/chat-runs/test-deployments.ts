import { vi } from "vitest";
import { HookConflictError, HookNotFoundError } from "workflow/errors";
import { taskHookToken } from "@/workflows/chat-task";
import { dispatchTask } from "./dispatch";
import { confirmDispatch } from "./store";
import { db } from "./test-database";
import type { ClaimIdentity, Dispatch, WorkerIdentity } from "./types";
import { advanceTask, type AdvanceResult, type TaskServices } from "./worker";

/** Previous-release `RunWork` keys (65363ba / 841aed3; WP5 Appendix B). */
export const PREVIOUS_RUN_WORK_KEYS = [
  "amendments",
  "requirements",
  "checks",
  "assumptions",
  "history",
  "progress",
  "next",
  "batch",
  "pending",
  "pendingCalls",
  "exceptions",
  "provider",
  "model",
  "candidate",
  "verifiedDigest",
  "evidenceDigest",
  "effectDigest",
  "calendarDigest",
  "quoteChecks",
  "computeProof",
  "reviewBytes",
  "discardedDrafts",
  "deliveryIds",
  "reviewedDigest",
  "feedback",
  "plan",
  "question",
  "ending",
  "retries",
  "readRetries",
] as const;

/** Previous-release `Verdict` keys (65363ba / 841aed3; WP5 Appendix B). */
export const PREVIOUS_VERDICT_KEYS = [
  "requirementId",
  "goalVersion",
  "verifier",
  "candidateDigest",
  "status",
  "feedback",
  "sourceIds",
] as const;

/** The `CHECK_VERSION` every previous-release verdict was written under (841aed3). */
export const PREVIOUS_CHECK_VERSION = "files-v1+review-v1";

/** Previous-release `Requirement` keys (65363ba / 841aed3; WP5 Appendix B). */
export const PREVIOUS_REQUIREMENT_KEYS = [
  "id",
  "instruction",
  "criterion",
  "evidence",
  "dependsOn",
  "exception",
] as const;

/** Previous-release `ProgressEntry` keys (65363ba / 841aed3; WP5 Appendix B). */
export const PREVIOUS_PROGRESS_KEYS = [
  "goalVersion",
  "fingerprint",
  "progress",
] as const;

/** Previous-release `RunCandidate` keys (65363ba / 841aed3; WP5 Appendix B). */
export const PREVIOUS_CANDIDATE_KEYS = [
  "text",
  "files",
  "goalVersion",
] as const;

/** Previous-release `FileRef` keys (65363ba / 841aed3; WP5 Appendix B). */
export const PREVIOUS_FILE_REF_KEYS = [
  "id",
  "fileId",
  "revision",
  "digest",
  "name",
  "mediaType",
  "size",
] as const;

/** Previous-release `RunWork.ending` keys (65363ba / 841aed3). */
export const PREVIOUS_ENDING_KEYS = ["status", "reason"] as const;

/** `chat_runs` columns at migration 036 (030_chat_runs + 034_task_approvals; WP5 Appendix B). */
export const PREVIOUS_CHAT_RUNS_COLUMNS = [
  "id",
  "thread_id",
  "turn_id",
  "input_json",
  "input_digest",
  "budget_minutes",
  "status",
  "runtime_version",
  "goal_version",
  "state_version",
  "work_json",
  "previous_work",
  "usage_json",
  "event_seq",
  "command_seq",
  "last_message",
  "lease_generation",
  "lease_until",
  "slot_token",
  "dispatch_key",
  "delivery_until",
  "delivery_attempts",
  "workflow_id",
  "next_wake_at",
  "recover_at",
  "created_at",
  "started_at",
  "deadline_at",
  "frozen_at",
  "completed_at",
  "user_message_id",
  "assistant_message_id",
  "focus_json",
] as const;

const PREVIOUS_COLUMNS_SET = new Set<string>(PREVIOUS_CHAT_RUNS_COLUMNS);
const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

const EXPIRE_LEASE_SQL =
  "UPDATE chat_runs SET recover_at=now(),lease_until=CASE WHEN slot_token IS NULL THEN NULL ELSE now()-interval '1 second' END WHERE id=$1";

const FOOTPRINT_SQL = `SELECT r.state_version AS version, r.event_seq AS events, r.lease_generation AS generation,
    r.status, r.work_json AS work, r.usage_json AS usage,
    (SELECT count(*)::integer FROM chat_run_sources s WHERE s.run_id=r.id) AS captures,
    (SELECT count(*)::integer FROM chat_run_files f WHERE f.run_id=r.id) AS drafts,
    (SELECT coalesce(jsonb_agg(jsonb_build_array(a.id,a.state,a.result_json,a.receipt_json) ORDER BY a.id),'[]')
       FROM chat_run_actions a WHERE a.run_id=r.id) AS actions,
    (SELECT coalesce(jsonb_agg(jsonb_build_array(t.generation,t.outcome,t.charged) ORDER BY t.generation),'[]')
       FROM chat_run_attempts t WHERE t.run_id=r.id) AS attempts
  FROM chat_runs r WHERE r.id=$1`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (key in value && value[key] !== undefined) out[key] = value[key];
  }
  return out;
}

function stripWorkToPreviousFormat(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const work = pickKeys(value, PREVIOUS_RUN_WORK_KEYS);
  if (Array.isArray(work.checks)) {
    work.checks = work.checks.map((item) =>
      isRecord(item)
        ? {
            ...pickKeys(item, PREVIOUS_VERDICT_KEYS),
            verifier: PREVIOUS_CHECK_VERSION,
          }
        : item,
    );
  }
  if (Array.isArray(work.requirements)) {
    work.requirements = work.requirements.map((item) =>
      isRecord(item) ? pickKeys(item, PREVIOUS_REQUIREMENT_KEYS) : item,
    );
  }
  if (Array.isArray(work.progress)) {
    work.progress = work.progress.map((item) =>
      isRecord(item) ? pickKeys(item, PREVIOUS_PROGRESS_KEYS) : item,
    );
  }
  if (isRecord(work.candidate)) {
    const candidate = pickKeys(work.candidate, PREVIOUS_CANDIDATE_KEYS);
    if (Array.isArray(candidate.files)) {
      candidate.files = candidate.files.map((file) =>
        isRecord(file) ? pickKeys(file, PREVIOUS_FILE_REF_KEYS) : file,
      );
    }
    work.candidate = candidate;
  }
  if (isRecord(work.ending)) {
    work.ending = pickKeys(work.ending, PREVIOUS_ENDING_KEYS);
  }
  return work;
}

/**
 * Rewrites a run's checkpoint and post-036 `chat_runs` columns to the previous release's format
 * (WP5 §2.2.2 D4, Appendix B), with its verdicts under the previous `CHECK_VERSION`. Fails if any
 * column added after migration 036 is NOT NULL without a default.
 */
export async function toPreviousFormat(runId: string): Promise<void> {
  const [runResult, columnsResult] = await Promise.all([
    db().query<{ work: unknown; previousWork: unknown }>(
      `SELECT work_json AS work, previous_work AS "previousWork"
       FROM chat_runs WHERE id=$1`,
      [runId],
    ),
    db().query<{
      columnName: string;
      isNullable: "YES" | "NO";
      columnDefault: string | null;
    }>(
      `SELECT column_name AS "columnName",
         is_nullable AS "isNullable",
         column_default AS "columnDefault"
       FROM information_schema.columns
       WHERE table_schema='public' AND table_name='chat_runs'
       ORDER BY ordinal_position`,
    ),
  ]);
  const row = runResult.rows[0];
  if (!row) throw new Error(`Run ${runId} not found for toPreviousFormat.`);

  const resetClauses: string[] = [];
  for (const column of columnsResult.rows) {
    if (PREVIOUS_COLUMNS_SET.has(column.columnName)) continue;
    if (column.isNullable === "NO" && column.columnDefault === null) {
      throw new Error(
        `a run written by the previous deployment cannot exist without ${column.columnName}; give it a default`,
      );
    }
    if (!SAFE_IDENTIFIER.test(column.columnName)) {
      throw new Error(`Unexpected column identifier: ${column.columnName}`);
    }
    resetClauses.push(`"${column.columnName}"=DEFAULT`);
  }

  const nextWork = stripWorkToPreviousFormat(row.work);
  const nextPreviousWork =
    row.previousWork === null
      ? null
      : stripWorkToPreviousFormat(row.previousWork);
  const assignments = [
    "work_json=$2::jsonb",
    "previous_work=$3::jsonb",
    ...resetClauses,
  ];
  await db().query(
    `UPDATE chat_runs SET ${assignments.join(", ")} WHERE id=$1`,
    [
      runId,
      JSON.stringify(nextWork),
      nextPreviousWork === null ? null : JSON.stringify(nextPreviousWork),
    ],
  );
}

/** Expires the run's active lease and makes it due for recovery immediately. */
export async function expireLease(runId: string): Promise<void> {
  await db().query(EXPIRE_LEASE_SQL, [runId]);
}

/** Captures the run's ledger footprint so tests can assert a fenced worker wrote nothing. */
export async function runFootprint(
  runId: string,
): Promise<Record<string, unknown>> {
  const row = (
    await db().query<Record<string, unknown>>(FOOTPRINT_SQL, [runId])
  ).rows[0];
  if (!row) throw new Error(`Run ${runId} not found for footprint.`);
  return row;
}

/** Returns the footprint keys whose serialized values changed between `before` and `after`. */
export function diffFootprints(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): string[] {
  return Object.keys(before).filter(
    (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]),
  );
}

export type DeploymentId = "A" | "B" | "C";
export type DeploymentEnv = Readonly<Record<string, string | undefined>>;
export type DeploymentConfig = {
  env?: DeploymentEnv;
  identity?: ClaimIdentity;
};
export type Deployment = DeploymentConfig & { id: DeploymentId };

export type StartLogEntry = {
  wrun: string;
  deployment: DeploymentId;
  runId: string;
  dispatchKey: string;
  token: string;
  handoffs: number;
};

export type ResumeLogEntry = {
  token: string;
  deployment: DeploymentId | null;
  payload: unknown;
};

export type WorkflowApiMock = {
  start: ReturnType<typeof vi.fn>;
  resumeHook: ReturnType<typeof vi.fn>;
  getHookByToken: ReturnType<typeof vi.fn>;
};

export type DeploymentWorldOptions = {
  follow?: (identity: WorkerIdentity) => void;
  deployments?: Partial<Record<DeploymentId, DeploymentConfig>>;
  api?: WorkflowApiMock;
};

type PinnedRun = {
  wrun: string;
  deployment: DeploymentId;
  identity: WorkerIdentity;
  token: string;
  handoffs: number;
  bound: boolean;
  live: boolean;
  killed: boolean;
  woken: boolean;
};

type StartOptions = {
  hook?: { token?: string; minRetention?: string };
  experimental_retention?: number;
};

/**
 * In-process fake Workflow world that pins every Workflow run to the deployment that started it,
 * running over the real dispatch, worker and PostgreSQL (WP5 §2.2.1).
 */
export function createDeploymentWorld(options: DeploymentWorldOptions = {}) {
  const deployments: Record<DeploymentId, Deployment> = {
    A: { id: "A", ...options.deployments?.A },
    B: { id: "B", ...options.deployments?.B },
    C: { id: "C", ...options.deployments?.C },
  };
  const counters: Record<DeploymentId, number> = { A: 0, B: 0, C: 0 };
  const runs = new Map<string, PinnedRun>();
  const hooks = new Map<string, PinnedRun>();
  const starts: StartLogEntry[] = [];
  const resumes: ResumeLogEntry[] = [];

  let currentDeployment: DeploymentId | null = null;
  let followFn = options.follow;
  let failNextResumeFlag = false;

  const endRun = (run: PinnedRun) => {
    run.live = false;
    run.woken = false;
    if (hooks.get(run.token)?.wrun === run.wrun) {
      hooks.delete(run.token);
    }
  };

  const start = async (
    _fn: unknown,
    args: readonly [Dispatch, number?],
    startOptions?: StartOptions,
  ): Promise<{ runId: string }> => {
    if (!currentDeployment) {
      throw new Error("workflow/api start() called outside world.as(id, fn).");
    }
    const [claim, handoffs = 0] = args;
    const token = startOptions?.hook?.token ?? taskHookToken(claim);
    const existing = hooks.get(token);
    if (existing && existing.live) {
      throw new HookConflictError(token, existing.wrun);
    }
    const deployment = currentDeployment;
    counters[deployment] += 1;
    const wrun = `wrun_${deployment}_${counters[deployment]}`;
    const identity: WorkerIdentity = {
      id: claim.id,
      dispatchKey: claim.dispatchKey,
      workflowId: wrun,
    };
    const pinned: PinnedRun = {
      wrun,
      deployment,
      identity,
      token,
      handoffs,
      bound: false,
      live: true,
      killed: false,
      woken: false,
    };
    runs.set(wrun, pinned);
    hooks.set(token, pinned);
    starts.push({
      wrun,
      deployment,
      runId: claim.id,
      dispatchKey: claim.dispatchKey,
      token,
      handoffs,
    });
    followFn?.(identity);
    return { runId: wrun };
  };

  const resumeHook = async (
    token: string,
    payload?: unknown,
  ): Promise<{ runId: string }> => {
    resumes.push({ token, deployment: currentDeployment, payload });
    if (failNextResumeFlag) {
      failNextResumeFlag = false;
      throw new Error("Synthetic lost wake");
    }
    const owner = hooks.get(token);
    if (!owner || !owner.live) {
      throw new HookNotFoundError(token);
    }
    owner.woken = true;
    return { runId: owner.wrun };
  };

  const getHookByToken = async (
    token: string,
  ): Promise<{ runId: string; token: string }> => {
    const owner = hooks.get(token);
    if (!owner || !owner.live) {
      throw new HookNotFoundError(token);
    }
    return { runId: owner.wrun, token };
  };

  /** Runs route-level calls under the chosen deployment's environment. */
  async function as<T>(id: DeploymentId, fn: () => T | Promise<T>): Promise<T> {
    const deployment = deployments[id];
    const prevDeployment = currentDeployment;
    const savedEnv: Array<[string, string | undefined]> = [];
    if (deployment.env) {
      for (const [key, value] of Object.entries(deployment.env)) {
        savedEnv.push([key, process.env[key]]);
        vi.stubEnv(key, value);
      }
    }
    currentDeployment = id;
    try {
      return await fn();
    } finally {
      currentDeployment = prevDeployment;
      for (let i = savedEnv.length - 1; i >= 0; i--) {
        const [key, previous] = savedEnv[i]!;
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
    }
  }

  /** The first step's bind, as `advanceOnce` does it, with the identity of the deployment that
   * started the run (this build's own when the deployment has none). A refused bind ends the run. */
  async function bindRun(run: PinnedRun): Promise<boolean> {
    if (run.bound) return true;
    const confirmed = await confirmDispatch(
      run.identity,
      deployments[run.deployment].identity,
    );
    if (!confirmed) {
      endRun(run);
      return false;
    }
    run.bound = true;
    return true;
  }

  /**
   * Runs one scheduler iteration for `wrun` under the deployment that started it:
   * binds on the first step with `confirmDispatch`, runs `advanceTask` with `services`,
   * and dispatches `nextId` under the same deployment when `done` carries one. A deployment
   * with an identity binds and claims with it.
   */
  async function step(
    wrun: string,
    services: TaskServices = {},
  ): Promise<AdvanceResult> {
    const run = runs.get(wrun);
    if (!run) throw new Error(`Unknown Workflow run ${wrun}.`);
    if (!run.live) return { state: "done" };
    run.woken = false;
    if (!(await bindRun(run))) return { state: "done" };
    const deployment = deployments[run.deployment];
    const stepServices: TaskServices = deployment.identity
      ? { ...services, identity: deployment.identity }
      : services;
    const next = await advanceTask(run.identity, stepServices);
    if (next.state === "done") {
      if (next.nextId && !run.killed) {
        await as(run.deployment, () => dispatchTask(next.nextId!));
      }
      endRun(run);
      return { state: "done" };
    }
    return next;
  }

  /** Runs only the bind of `wrun`'s first step, so a test can change the controls between the
   * bind and the claim of that step. Returns whether the run is bound. */
  async function bind(wrun: string): Promise<boolean> {
    const run = runs.get(wrun);
    if (!run) throw new Error(`Unknown Workflow run ${wrun}.`);
    return run.live && (await bindRun(run));
  }

  /** The worker identity of the deployment serving the current `as()` call, if it has one.
   * Route-level code takes its identity from `currentIdentity()`; a test that gives deployments
   * identities mocks that function to return this, so each deployment's sweeps, starts and
   * settlements claim and bind as that deployment. */
  function servingIdentity(): ClaimIdentity | undefined {
    return currentDeployment
      ? deployments[currentDeployment].identity
      : undefined;
  }

  /** Models the platform stopping `wrun`: releases its hook and prevents further steps. */
  function kill(wrun: string): void {
    const run = runs.get(wrun);
    if (!run) throw new Error(`Unknown Workflow run ${wrun}.`);
    run.killed = true;
    endRun(run);
  }

  /** Models `wrun`'s timer firing (one scheduler step). */
  function wake(
    wrun: string,
    services: TaskServices = {},
  ): Promise<AdvanceResult> {
    return step(wrun, services);
  }

  /** Returns the `WorkerIdentity` recorded in the start log for `wrun`. */
  function identity(wrun: string): WorkerIdentity {
    const run = runs.get(wrun);
    if (!run) throw new Error(`Unknown Workflow run ${wrun}.`);
    return { ...run.identity };
  }

  /** Makes the next `resumeHook` call throw a plain error (a lost wake). */
  function failNextResume(): void {
    failNextResumeFlag = true;
  }

  /** Updates a deployment's env or worker identity. */
  function configure(id: DeploymentId, config: DeploymentConfig): void {
    deployments[id] = { id, ...config };
  }

  /** Replaces the `follow` callback invoked when a new Workflow run starts. */
  function setFollow(
    fn: ((identity: WorkerIdentity) => void) | undefined,
  ): void {
    followFn = fn;
  }

  /** Binds this world's `workflow/api` handlers to a hoisted Vitest mock object. */
  function install(mockApi: WorkflowApiMock): void {
    mockApi.start.mockImplementation(start);
    mockApi.resumeHook.mockImplementation(resumeHook);
    mockApi.getHookByToken.mockImplementation(getHookByToken);
  }

  if (options.api) {
    install(options.api);
  }

  return {
    api: { start, resumeHook, getHookByToken },
    starts,
    resumes,
    as,
    step,
    bind,
    servingIdentity,
    kill,
    wake,
    identity,
    failNextResume,
    toPreviousFormat,
    configure,
    setFollow,
    install,
    isLive: (wrun: string) => runs.get(wrun)?.live ?? false,
    isWoken: (wrun: string) => runs.get(wrun)?.woken ?? false,
    deploymentOf: (wrun: string) => {
      const run = runs.get(wrun);
      if (!run) throw new Error(`Unknown Workflow run ${wrun}.`);
      return run.deployment;
    },
  };
}

export type DeploymentWorld = ReturnType<typeof createDeploymentWorld>;
