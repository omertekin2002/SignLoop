/**
 * The branch database (WP6 §3.2, §7.4). A `pg` pool on the explicit branch URL, opened only after
 * `guards.checkDbHost` proves it is not production's. Every statement is a named method: the
 * strings of `evals/hosted/sql.ts`, bound with the trial owners through `trialParams`, and a few
 * read-only driver statements below, each restricted to the trial owners' rows. Rows of other
 * owners are only ever counted (FOREIGN_ACTIVE_RUNS). The one write is TAKEOVER.
 */
import { Pool, type QueryResultRow } from "pg";
import { checkDbHost, type Refusal } from "@/evals/hosted/guards";
import * as SQL from "@/evals/hosted/sql";
import type { SecretStore } from "./secrets";

const RUN_PARAMS = "p AS (SELECT $1::uuid AS run_id, $2::integer AS generation, $3::text[] AS owners)";
const OWNED_RUN = `FROM p JOIN chat_runs r ON r.id = p.run_id
  JOIN chat_threads t ON t.id = r.thread_id AND t.user_id = ANY(p.owners)`;

/** Driver-only reads (not in sql.ts, so trial-sql.integration.test.ts does not prove them). */
export const DRIVER_SQL = {
  /** The run's scheduler state; `fault_count` (migration 037) through to_jsonb so P1 reads null. */
  RUN_ROW: `WITH ${RUN_PARAMS}
SELECT r.id, r.thread_id AS "threadId", r.status, r.usage_json AS usage, r.budget_minutes AS "budgetMinutes",
  r.created_at AS "createdAt", r.started_at AS "startedAt", r.completed_at AS "completedAt",
  r.deadline_at AS "deadlineAt", r.workflow_id AS "workflowId", r.lease_generation AS generation,
  coalesce(r.lease_until > clock_timestamp(), false) AS "leaseLive", r.slot_token IS NOT NULL AS "slotHeld",
  r.event_seq AS "eventSeq", r.dispatch_key AS "dispatchKey", r.goal_version AS "goalVersion",
  (to_jsonb(r)->>'fault_count')::integer AS "faultCount"
${OWNED_RUN}`,
  /** Saved sources with their IDs (H2: captures made before a takeover keep their IDs). */
  SOURCE_IDS: `WITH ${RUN_PARAMS}
SELECT s.id, s.source_url AS url, s.captured_at AS "capturedAt"
${OWNED_RUN} JOIN chat_run_sources s ON s.run_id = r.id ORDER BY s.captured_at, s.id`,
  /** Browser captures (H7): state, screenshot and, from migration 043, session steps. */
  CAPTURES: `WITH ${RUN_PARAMS}
SELECT s.id, s.source_url AS url, s.browser_state IS NOT NULL AS observed, s.screenshot IS NOT NULL AS screenshot,
  (to_jsonb(s) - 'screenshot' - 'passage')->'browser_steps' AS steps,
  (to_jsonb(s) - 'screenshot' - 'passage')->>'browser_location' AS location
${OWNED_RUN} JOIN chat_run_sources s ON s.run_id = r.id ORDER BY s.captured_at, s.id`,
  /** The run's actions without inputs or results (tools, states, batches, submitted jobs). */
  ACTIONS: `WITH ${RUN_PARAMS}
SELECT a.id, a.batch, a.tool, a.effect, a.state, a.goal_version AS "goalVersion",
  a.created_at AS "createdAt", a.updated_at AS "updatedAt",
  coalesce(a.receipt_json ? 'handle', false) AS submitted
${OWNED_RUN} JOIN chat_run_actions a ON a.run_id = r.id ORDER BY a.batch, a.ordinal`,
  /**
   * H6L: the attempts of the run's computation jobs and its decisions, with the action each
   * attempt worked on and the Sandbox seconds it charged (the window and the charge are judged
   * from these database times, not from when the driver happened to poll).
   */
  JOB_ATTEMPTS: `WITH ${RUN_PARAMS}
SELECT a.generation, a.operation, a.action_id AS "actionId", x.tool, a.outcome,
  a.started_at AS "startedAt", a.finished_at AS "finishedAt",
  coalesce((a.charged->>'sandboxSeconds')::numeric, 0)::float8 AS "sandboxSeconds"
${OWNED_RUN} JOIN chat_run_attempts a ON a.run_id = r.id
LEFT JOIN chat_run_actions x ON x.run_id = a.run_id AND x.id = a.action_id
WHERE a.operation = 'decision' OR x.tool IN ('run_code', 'run_tests')
ORDER BY a.started_at, a.generation`,
  /** Sandboxes each trial owner launched today: the daily `sandbox:` bucket, one per machine. */
  OWNER_SANDBOXES_TODAY: `WITH ${RUN_PARAMS}
SELECT o.owner, coalesce((SELECT b.requests FROM chat_request_budgets b
    WHERE b.bucket = 'sandbox:' || encode(sha256(convert_to(o.owner, 'UTF8')), 'hex')
      AND b.window_start = (date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')), 0)::integer AS launched
FROM p, unnest(p.owners) AS o(owner)
ORDER BY o.owner`,
  /** Sandbox names the run's cleanup intents hold now (H6, H6L: each must end 404). */
  SANDBOX_NAMES: `WITH ${RUN_PARAMS}
SELECT c.name ${OWNED_RUN} JOIN chat_sandbox_cleanup c ON c.run_id = r.id ORDER BY c.name`,
  /** The run's last progress event time (natural-loss monitor). */
  LAST_EVENT: `WITH ${RUN_PARAMS}
SELECT max(e.created_at) AS "lastEventAt", count(e.*)::integer AS events
${OWNED_RUN} LEFT JOIN chat_run_events e ON e.run_id = r.id`,
  /** Unfinished runs of the trial owners. */
  ACTIVE_TRIAL_RUNS: `WITH ${RUN_PARAMS}
SELECT r.id, r.status, r.workflow_id AS "workflowId", t.user_id AS owner
FROM p, chat_runs r JOIN chat_threads t ON t.id = r.thread_id
WHERE r.completed_at IS NULL AND t.user_id = ANY(p.owners) ORDER BY r.created_at`,
  /** H5: a thread's stored chat file objects ($1 thread, $2 owners). */
  FILE_OBJECTS: `SELECT o.version_id AS "versionId", o.storage_key AS "storageKey", o.size_bytes AS "sizeBytes", o.digest
FROM chat_file_objects o JOIN chat_threads t ON t.id = o.thread_id
WHERE o.thread_id = $1::uuid AND t.user_id = ANY($2::text[]) ORDER BY o.version_id`,
  /** H9: notes holding the marker and decisions of one contract ($1 contract, $2 owners, $3 marker). */
  CONTRACT_CHANGES: `SELECT
  (SELECT count(*) FROM contract_notes n JOIN contracts c ON c.id = n.contract_id
     WHERE c.id = $1::uuid AND c.user_id = ANY($2::text[])
       AND (strpos(n.open_questions, $3) > 0 OR strpos(n.acceptance_reasons, $3) > 0))::integer AS notes,
  (SELECT count(*) FROM clarify_decisions d JOIN contracts c ON c.id = d.contract_id
     WHERE c.id = $1::uuid AND c.user_id = ANY($2::text[]))::integer AS decisions`,
  /** H5: rows still referencing a deleted trial owner ($1 its application ID; counts only). */
  OWNER_RESIDUE: `WITH o AS (SELECT $1::text AS id, encode(sha256(convert_to($1::text, 'UTF8')), 'hex') AS principal)
SELECT (SELECT count(*) FROM chat_threads, o WHERE user_id = o.id)
  + (SELECT count(*) FROM contracts, o WHERE user_id = o.id)
  + (SELECT count(*) FROM contract_files, o WHERE user_id = o.id)
  + (SELECT count(*) FROM contract_notes, o WHERE user_id = o.id)
  + (SELECT count(*) FROM clarify_decisions, o WHERE user_id = o.id)
  + (SELECT count(*) FROM projects, o WHERE user_id = o.id)
  + (SELECT count(*) FROM user_settings, o WHERE user_id = o.id)
  + (SELECT count(*) FROM auth_identities, o WHERE user_id = o.id)
  + (SELECT count(*) FROM application_users u, o WHERE u.id = o.id)
  + (SELECT count(*) FROM chat_admissions a, o WHERE a.principal = o.principal)
  + (SELECT count(*) FROM chat_request_budgets, o WHERE bucket IN (o.principal, 'tasks:' || o.principal, 'sandbox:' || o.principal))
  + (SELECT count(*) FROM generation_operations, o
       WHERE left(entity_key, length(entity_key) - 37) IN ('contract:' || o.id, 'chat:' || o.id)) AS rows`,
} as const;

export type RunRow = {
  id: string;
  threadId: string;
  status: string;
  usage: Record<string, number>;
  budgetMinutes: 30 | 60;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  deadlineAt: Date | null;
  workflowId: string | null;
  generation: number;
  leaseLive: boolean;
  slotHeld: boolean;
  eventSeq: number;
  dispatchKey: string;
  goalVersion: number;
  faultCount: number | null;
};

export type AttemptRow = {
  generation: number;
  operation: string;
  batch: number | null;
  outcome: "saved" | "failed" | "uncertain" | "cancelled" | null;
  startedAt: Date;
  finishedAt: Date | null;
  units: number;
  inputTokens: string | number;
  outputTokens: string | number;
};

export type JobAttemptRow = {
  generation: number;
  operation: string;
  actionId: string | null;
  tool: string | null;
  outcome: string | null;
  startedAt: Date | string;
  finishedAt: Date | string | null;
  sandboxSeconds: number;
};

export class TrialDb {
  private constructor(
    private readonly pool: Pool,
    readonly owners: readonly string[],
  ) {}

  /** Opens the branch database after the host check; a refusal when it is production's. */
  static open(secrets: SecretStore, owners: readonly string[]): TrialDb | Refusal {
    const branch = secrets.read("branch-db-url");
    const productionHost = secrets.read("production-db-host");
    const refusal = checkDbHost(branch, `postgresql://${productionHost}/`);
    if (refusal) return refusal;
    return new TrialDb(new Pool({ connectionString: branch, max: 4, idleTimeoutMillis: 10_000 }), owners);
  }

  async close() {
    await this.pool.end();
  }

  private async rows<T extends QueryResultRow>(text: string, values: unknown[]): Promise<T[]> {
    return (await this.pool.query<T>(text, values)).rows;
  }

  private params(runId: string | null, generation: number | null = null) {
    return SQL.trialParams({ runId, generation, owners: this.owners });
  }

  invariants(runId: string) {
    return this.rows<{ invariant: string; violations: number }>(SQL.INVARIANTS, this.params(runId));
  }

  attempts(runId: string, fromGeneration: number | null = null) {
    return this.rows<AttemptRow>(SQL.ATTEMPT_TIMINGS, this.params(runId, fromGeneration));
  }

  sources(runId: string) {
    return this.rows<{ url: string; status: number; readable: boolean }>(SQL.RUN_SOURCES, this.params(runId));
  }

  /** The one write (F2). Returns the rotated key, or null when the step committed first. */
  async takeover(runId: string, generation: number): Promise<string | null> {
    const rows = await this.rows<{ dispatchKey: string }>(SQL.TAKEOVER, this.params(runId, generation));
    return rows[0]?.dispatchKey ?? null;
  }

  async openDecision(runId: string, after: number | null = null): Promise<number | null> {
    const rows = await this.rows<{ generation: number }>(SQL.OPEN_DECISION_ATTEMPT, this.params(runId, after));
    return rows[0]?.generation ?? null;
  }

  async foreignActiveRuns(): Promise<number> {
    return (await this.rows<{ runs: number }>(SQL.FOREIGN_ACTIVE_RUNS, this.params(null)))[0]?.runs ?? -1;
  }

  async ownerOperations(): Promise<Map<string, number>> {
    const rows = await this.rows<{ owner: string; operations: number }>(SQL.OWNER_OPERATIONS_TODAY, this.params(null));
    return new Map(rows.map((row) => [row.owner, row.operations]));
  }

  async ownerSlots(): Promise<Map<string, number>> {
    const rows = await this.rows<{ owner: string; held: number }>(SQL.OWNER_TASK_SLOTS, this.params(null));
    return new Map(rows.map((row) => [row.owner, row.held]));
  }

  ownerIdsBySubject(subjects: readonly string[]) {
    return this.rows<{ subject: string; userId: string }>(SQL.OWNER_IDS_BY_SUBJECT, [[...subjects]]);
  }

  async latestMigration(): Promise<string | null> {
    return (await this.rows<{ filename: string }>(SQL.LATEST_MIGRATION, []))[0]?.filename ?? null;
  }

  async workflowUnitsUsed(): Promise<number> {
    return (await this.rows<{ used: number }>(SQL.WORKFLOW_UNITS_USED, []))[0]?.used ?? 0;
  }

  async run(runId: string): Promise<RunRow | null> {
    return (await this.rows<RunRow>(DRIVER_SQL.RUN_ROW, this.params(runId)))[0] ?? null;
  }

  sourceIds(runId: string) {
    return this.rows<{ id: string; url: string; capturedAt: Date }>(DRIVER_SQL.SOURCE_IDS, this.params(runId));
  }

  captures(runId: string) {
    return this.rows<{ id: string; url: string; observed: boolean; screenshot: boolean; steps: unknown; location: string | null }>(
      DRIVER_SQL.CAPTURES,
      this.params(runId),
    );
  }

  actions(runId: string) {
    return this.rows<{ id: string; batch: number; tool: string; effect: string; state: string; goalVersion: number; createdAt: Date; updatedAt: Date; submitted: boolean }>(
      DRIVER_SQL.ACTIONS,
      this.params(runId),
    );
  }

  jobAttempts(runId: string) {
    return this.rows<JobAttemptRow>(DRIVER_SQL.JOB_ATTEMPTS, this.params(runId));
  }

  async ownerSandboxes(): Promise<Map<string, number>> {
    const rows = await this.rows<{ owner: string; launched: number }>(DRIVER_SQL.OWNER_SANDBOXES_TODAY, this.params(null));
    return new Map(rows.map((row) => [row.owner, row.launched]));
  }

  async sandboxNames(runId: string): Promise<string[]> {
    return (await this.rows<{ name: string }>(DRIVER_SQL.SANDBOX_NAMES, this.params(runId))).map((row) => row.name);
  }

  async lastEvent(runId: string): Promise<{ lastEventAt: Date | null; events: number } | null> {
    return (await this.rows<{ lastEventAt: Date | null; events: number }>(DRIVER_SQL.LAST_EVENT, this.params(runId)))[0] ?? null;
  }

  activeTrialRuns() {
    return this.rows<{ id: string; status: string; workflowId: string | null; owner: string }>(
      DRIVER_SQL.ACTIVE_TRIAL_RUNS,
      this.params(null),
    );
  }

  fileObjects(threadId: string) {
    return this.rows<{ versionId: string; storageKey: string; sizeBytes: number; digest: string }>(
      DRIVER_SQL.FILE_OBJECTS,
      [threadId, [...this.owners]],
    );
  }

  async contractChanges(contractId: string, marker: string) {
    return (await this.rows<{ notes: number; decisions: number }>(DRIVER_SQL.CONTRACT_CHANGES, [contractId, [...this.owners], marker]))[0]!;
  }

  /** Counts only; `ownerId` must be a trial owner's. */
  async ownerResidue(ownerId: string): Promise<number> {
    if (!this.owners.includes(ownerId)) throw new Error("Residue is counted for trial owners only");
    return Number((await this.rows<{ rows: string | number }>(DRIVER_SQL.OWNER_RESIDUE, [ownerId]))[0]?.rows ?? -1);
  }
}

/** A short-lived connection for subject lookups before the owners' IDs are known. */
export function openForLookup(secrets: SecretStore): TrialDb | Refusal {
  return TrialDb.open(secrets, ["00000000-0000-0000-0000-000000000000"]);
}
