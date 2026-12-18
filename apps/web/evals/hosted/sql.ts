/**
 * The hosted trials' SQL, as strings only (WP6 §5 H2, §6.3, §7.2). The driver runs them on the
 * branch database after `guards.checkDbHost`; `lib/chat-runs/trial-sql.integration.test.ts`
 * proves them on the real schema.
 *
 * Parameters, for every run- or owner-scoped statement: `$1` run id (uuid, or null),
 * `$2` generation (integer, or null), `$3` the trial owners' application IDs (`text[]`:
 * `application_users.id` and `chat_threads.user_id` are text, so a `uuid[]` would not compare).
 * Each declares all three in a `p` CTE, so unused ones may be null; bind them with
 * `trialParams`. Every such statement is restricted to the trial owners' threads. The
 * exceptions take their own parameters: OWNER_IDS_BY_SUBJECT (`$1` WorkOS subjects),
 * LATEST_MIGRATION and WORKFLOW_UNITS_USED (none).
 */

const PARAMS = "p AS (SELECT $1::uuid AS run_id, $2::integer AS generation, $3::text[] AS owners)";
const UTC_DAY =
  "(date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')";

/** The positional values for a run- or owner-scoped statement. */
export function trialParams(values: {
  runId?: string | null;
  generation?: number | null;
  owners: readonly string[];
}): [string | null, number | null, string[]] {
  if (!values.owners.length || values.owners.some((o) => typeof o !== "string" || o === ""))
    throw new RangeError("The trial owners' application IDs are required");
  if (values.generation != null && !Number.isSafeInteger(values.generation))
    throw new RangeError("A generation is an integer");
  return [values.runId ?? null, values.generation ?? null, [...values.owners]];
}

/**
 * The one write (F2): expire the lease, make recovery due, clear the delivery window, rotate
 * the dispatch key and clear the workflow ID, for the run's current generation `$2` only, while
 * its lease is live. The old worker then finds no row for its key, and the next claim keeps the
 * rotated key (a NULL `workflow_id` is not rotated again). Returns the rotated key; 0 rows when
 * the step committed first (saveStep and surrenderAttempt clear the lease, and only the next
 * claim moves `lease_generation`) or the run is not a trial owner's.
 */
export const TAKEOVER = `WITH ${PARAMS}
UPDATE chat_runs r SET
  lease_until = CASE WHEN r.slot_token IS NULL THEN NULL ELSE clock_timestamp() - interval '1 second' END,
  recover_at = clock_timestamp() - interval '1 second',
  delivery_until = NULL,
  dispatch_key = gen_random_uuid(),
  workflow_id = NULL
FROM chat_threads t, p
WHERE r.id = p.run_id AND r.lease_generation = p.generation AND r.completed_at IS NULL
  AND r.lease_until > clock_timestamp()
  AND t.id = r.thread_id AND t.user_id = ANY(p.owners)
RETURNING r.dispatch_key AS "dispatchKey"`;

/**
 * The run's open decision attempt under a live lease (migration 030), newer than `$2` when it is
 * given, so the driver can wait for the next one after a step committed first.
 */
export const OPEN_DECISION_ATTEMPT = `WITH ${PARAMS}
SELECT a.generation
FROM p
JOIN chat_runs r ON r.id = p.run_id
JOIN chat_threads t ON t.id = r.thread_id AND t.user_id = ANY(p.owners)
JOIN chat_run_attempts a ON a.run_id = r.id AND a.generation = r.lease_generation
WHERE a.operation = 'decision' AND a.finished_at IS NULL
  AND r.lease_until > clock_timestamp() AND r.completed_at IS NULL
  AND (p.generation IS NULL OR a.generation > p.generation)`;

/** `TASK_LIMITS` (`lib/chat-runs/budget.ts`), restated so this folder imports no task code;
 * `guards.test.ts` pins the two equal. */
export const USAGE_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  modelCalls: 60,
  inputTokens: 1_500_000,
  outputTokens: 240_000,
  searches: 8,
  pageReads: 24,
  httpFetches: 16,
  draftRevisions: 20,
  storedBytes: 16 * 1024 * 1024,
  sandboxSeconds: 600,
  attempts: 180,
  paidActions: 0,
});

const LIMIT_ROWS = Object.entries(USAGE_LIMITS)
  .map(([key, max]) => `('${key}', ${max})`)
  .join(", ");

/**
 * The end-of-run invariants (WP6 §6.3), one row per violated invariant with its count; no rows
 * when all hold. `run.missing` when the run is not a trial owner's. Every check reads this run's
 * rows only, so another run of the owner, or a thread the owner deleted the same day, never
 * shows here:
 * - `operations.charged`: the daily operations the run's claims charged (each claim charges its
 *   reservation's `attempts` to the owner's UTC day and never refunds them, `claimOperation`)
 *   equal the attempts its ledger charged (`charged`, or the reservation of an open attempt);
 * - `usage.attempts`: `usage_json.attempts` equals that same sum.
 * The owner's whole-day bucket is compared by the driver, as the change of OWNER_OPERATIONS_TODAY
 * around a run against the run's units. Whether every Workflow run of the task ended comes from
 * `vercel workflow inspect`, not from SQL.
 */
export const INVARIANTS = `WITH ${PARAMS},
run AS (
  SELECT r.id, r.thread_id, r.turn_id, r.completed_at, r.lease_until, r.slot_token, r.usage_json,
    r.user_message_id, r.assistant_message_id, t.user_id AS owner
  FROM p JOIN chat_runs r ON r.id = p.run_id
  JOIN chat_threads t ON t.id = r.thread_id AND t.user_id = ANY(p.owners)
),
limits(key, max) AS (VALUES ${LIMIT_ROWS}),
checks(invariant, violations) AS (
  SELECT 'run.missing', CASE WHEN EXISTS (SELECT 1 FROM run) THEN 0 ELSE 1 END
  UNION ALL SELECT 'action.executing',
    (SELECT count(*) FROM chat_run_actions a JOIN run ON a.run_id = run.id WHERE a.state = 'executing')
  UNION ALL SELECT 'attempt.open',
    (SELECT count(*) FROM chat_run_attempts a JOIN run ON a.run_id = run.id WHERE a.outcome IS NULL)
  UNION ALL SELECT 'lease.future',
    (SELECT count(*) FROM run WHERE run.lease_until > clock_timestamp())
  UNION ALL SELECT 'slot.finished',
    (SELECT count(*) FROM run WHERE run.completed_at IS NOT NULL AND run.slot_token IS NOT NULL)
  UNION ALL SELECT 'usage.limit',
    (SELECT count(*) FROM run CROSS JOIN LATERAL jsonb_each(run.usage_json) u(key, value)
       JOIN limits l ON l.key = u.key
       WHERE CASE WHEN jsonb_typeof(u.value) = 'number' THEN (u.value)::text::numeric > l.max ELSE true END)
  UNION ALL SELECT 'turn.pair',
    (SELECT count(*) FROM run WHERE run.completed_at IS NOT NULL AND NOT (
       (SELECT count(*) FROM chat_messages m
          WHERE m.thread_id = run.thread_id AND m.metadata_json->>'turnId' = run.turn_id::text) = 1
       AND EXISTS (
         SELECT 1 FROM chat_messages u
         JOIN chat_messages a ON a.thread_id = u.thread_id AND a.position = u.position + 1
         WHERE u.id = run.user_message_id AND a.id = run.assistant_message_id
           AND u.thread_id = run.thread_id AND u.role = 'user' AND a.role = 'assistant'
           AND u.metadata_json->>'turnId' = run.turn_id::text)))
  UNION ALL SELECT 'sandbox.cleanup',
    (SELECT count(*) FROM chat_sandbox_cleanup c JOIN run ON c.run_id = run.id)
  UNION ALL SELECT 'operations.charged',
    (SELECT abs(coalesce(sum((a.reservation->>'attempts')::integer), 0)
        - coalesce(sum((coalesce(a.charged, a.reservation)->>'attempts')::integer), 0))
     FROM chat_run_attempts a JOIN run ON a.run_id = run.id)
  UNION ALL SELECT 'usage.attempts',
    (SELECT abs(coalesce((run.usage_json->>'attempts')::integer, 0)
        - coalesce((SELECT sum((coalesce(a.charged, a.reservation)->>'attempts')::integer)
            FROM chat_run_attempts a WHERE a.run_id = run.id), 0))
     FROM run)
)
SELECT invariant, violations::integer AS violations FROM checks
WHERE coalesce(violations, 0) > 0 ORDER BY invariant`;

/**
 * Every attempt of the run in generation order, with its batch (null for a read group), the
 * units charged and the token amounts, for step durations, the read phase and cost. `$2`, when
 * given, skips earlier generations.
 */
export const ATTEMPT_TIMINGS = `WITH ${PARAMS}
SELECT a.generation, a.operation, x.batch, a.outcome,
  a.started_at AS "startedAt", a.finished_at AS "finishedAt",
  coalesce((coalesce(a.charged, a.reservation)->>'attempts')::integer, 0) AS units,
  coalesce((coalesce(a.charged, a.reservation)->>'inputTokens')::bigint, 0) AS "inputTokens",
  coalesce((coalesce(a.charged, a.reservation)->>'outputTokens')::bigint, 0) AS "outputTokens"
FROM p
JOIN chat_runs r ON r.id = p.run_id
JOIN chat_threads t ON t.id = r.thread_id AND t.user_id = ANY(p.owners)
JOIN chat_run_attempts a ON a.run_id = r.id
LEFT JOIN chat_run_actions x ON x.run_id = a.run_id AND x.id = a.action_id
WHERE p.generation IS NULL OR a.generation >= p.generation
ORDER BY a.generation`;

/** The run's saved sources, for the grader's `served` list. A failed read saves a passage that
 * starts "This page could not be read" (`research.ts`), so `readable` is a 2xx status without it. */
export const RUN_SOURCES = `WITH ${PARAMS}
SELECT s.source_url AS url, s.status,
  (s.status BETWEEN 200 AND 299 AND s.passage NOT LIKE 'This page could not be read%') AS readable
FROM p
JOIN chat_runs r ON r.id = p.run_id
JOIN chat_threads t ON t.id = r.thread_id AND t.user_id = ANY(p.owners)
JOIN chat_run_sources s ON s.run_id = r.id
ORDER BY s.captured_at, s.id`;

/** Unfinished runs whose thread owner is not a trial owner: a preview sweep would run copies of a
 * real owner's tasks, so the driver refuses to sweep unless this is 0 (WP6 §3.2). Counted only.
 * It fails closed: with no owners bound, or a NULL among them, an owner it cannot place counts
 * as foreign, so every unfinished run is counted rather than none. */
export const FOREIGN_ACTIVE_RUNS = `WITH ${PARAMS}
SELECT count(*)::integer AS runs
FROM p, chat_runs r JOIN chat_threads t ON t.id = r.thread_id
WHERE r.completed_at IS NULL AND NOT coalesce(t.user_id = ANY(p.owners), false)`;

/** Each trial owner's daily operations today (bucket `tasks:<sha256(owner)>`, the owner's UTC day,
 * `reserveDailyOperation`). The driver reads it before and after a run of one owner and compares
 * the change with the units of the run's attempts (ATTEMPT_TIMINGS); `operations.charged` in
 * INVARIANTS checks the run's own rows. */
export const OWNER_OPERATIONS_TODAY = `WITH ${PARAMS}
SELECT o.owner, coalesce((SELECT b.requests FROM chat_request_budgets b
    WHERE b.bucket = 'tasks:' || encode(sha256(convert_to(o.owner, 'UTF8')), 'hex')
      AND b.window_start = ${UTC_DAY}), 0)::integer AS operations
FROM p, unnest(p.owners) AS o(owner)
ORDER BY o.owner`;

/** Task slots each trial owner holds now (H3's probes send 2 − h short chats). */
export const OWNER_TASK_SLOTS = `WITH ${PARAMS}
SELECT o.owner, (SELECT count(*) FROM chat_admissions a
    WHERE a.principal = encode(sha256(convert_to(o.owner, 'UTF8')), 'hex')
      AND a.slot_kind = 'task' AND a.expires_at > clock_timestamp())::integer AS held
FROM p, unnest(p.owners) AS o(owner)
ORDER BY o.owner`;

/** `$1`: the trial users' WorkOS subjects. Their application IDs, by subject. */
export const OWNER_IDS_BY_SUBJECT = `SELECT subject, user_id AS "userId"
FROM auth_identities WHERE provider = 'workos' AND subject = ANY($1::text[])
ORDER BY subject`;

/** The newest migration file the database recorded (H0: the trial commit's newest file). */
export const LATEST_MIGRATION = `SELECT filename FROM schema_migrations ORDER BY filename DESC LIMIT 1`;

/** Workflow units this database used today (bucket `workflow`, X13), for `checkBlockBudget`. */
export const WORKFLOW_UNITS_USED = `SELECT coalesce(sum(requests), 0)::integer AS used
FROM chat_request_budgets WHERE bucket = 'workflow' AND window_start = ${UTC_DAY}`;

/** The newest migration file among a commit's `db/migrations` (numbered names sort by number). */
export function newestMigration(files: readonly string[]): string | null {
  const sql = files
    .map((file) => file.split("/").at(-1)!)
    .filter((name) => /^\d{3}_[\w-]+\.sql$/.test(name))
    .sort();
  return sql.at(-1) ?? null;
}
