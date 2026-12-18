// The hosted trials' SQL (evals/hosted/sql.ts, WP6 §7.3, §10 U6.2) proved against the real schema
// and the real task worker on a disposable local PostgreSQL. The driver runs these statements on the
// branch database of a preview; here each one meets the rows the worker itself wrote.
//
// The model is scripted (no provider, key or network), and every owner, thread and run is created
// by this file. Other suites may leave unfinished runs in a shared database, so counts across all
// runs are compared as differences, never as totals.
import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { MockLanguageModelV4 } from "ai/test";
import {
  ATTEMPT_TIMINGS,
  FOREIGN_ACTIVE_RUNS,
  INVARIANTS,
  LATEST_MIGRATION,
  OPEN_DECISION_ATTEMPT,
  OWNER_IDS_BY_SUBJECT,
  OWNER_OPERATIONS_TODAY,
  OWNER_TASK_SLOTS,
  RUN_SOURCES,
  TAKEOVER,
  WORKFLOW_UNITS_USED,
  newestMigration,
  trialParams,
} from "@/evals/hosted/sql";
import { listMigrationFiles } from "../../db/migrations.js";
import { admissionLimits } from "../inference-policy";
import { createChatThreadForUser, deleteChatThreadForUser } from "../server-db";
import { isAttemptCurrent } from "./operations";
import { claimDispatches, confirmDispatch, loadWorkerRun } from "./store";
import { modelRole, task, type Output } from "./test-worker";
import type { Lease, WorkerIdentity } from "./types";
import { advanceTask, type AdvanceResult, type TaskServices } from "./worker";

type Violation = { invariant: string; violations: number };
type Timing = {
  generation: number;
  operation: string;
  outcome: string | null;
  units: number;
};

const rows = async <T>(text: string, values: readonly unknown[] = []) =>
  (await db().query<T & Record<string, unknown>>(text, [...values])).rows as T[];
const scoped = (owners: readonly string[], runId?: string | null, generation?: number | null) =>
  trialParams({ runId, generation, owners });
const invariants = (runId: string, owners: readonly string[]) =>
  rows<Violation>(INVARIANTS, scoped(owners, runId));
const timings = (runId: string, owners: readonly string[], generation?: number) =>
  rows<Timing>(ATTEMPT_TIMINGS, scoped(owners, runId, generation));
const unitsOf = (list: readonly Timing[]) => list.reduce((sum, row) => sum + row.units, 0);
const foreign = async (owners: unknown) =>
  (await rows<{ runs: number }>(FOREIGN_ACTIVE_RUNS, [null, null, owners]))[0]!.runs;
const operationsToday = async (owners: readonly string[]) =>
  rows<{ owner: string; operations: number }>(OWNER_OPERATIONS_TODAY, scoped(owners));
const unfinishedRuns = async () =>
  (await rows<{ n: number }>("SELECT count(*)::integer AS n FROM chat_runs WHERE completed_at IS NULL"))[0]!.n;
const byOwner = <T extends { owner: string }>(list: T[]) =>
  [...list].sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0));

/** Runs `seed` and then `check` in one transaction that is always rolled back. */
async function rolledBack<T>(seed: (client: PoolClient) => Promise<unknown>, check: (client: PoolClient) => Promise<T>) {
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    await seed(client);
    return await check(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

/** Everything a late write by a fenced scheduler could change. */
const FOOTPRINT = `SELECT r.state_version AS version, r.event_seq AS events, r.lease_generation AS generation,
    r.status, r.work_json AS work, r.usage_json AS usage, r.dispatch_key AS "dispatchKey",
    r.workflow_id AS "workflowId", r.completed_at AS "completedAt",
    (SELECT coalesce(jsonb_agg(jsonb_build_array(a.id, a.state, a.result_json) ORDER BY a.id), '[]')
       FROM chat_run_actions a WHERE a.run_id = r.id) AS actions,
    (SELECT coalesce(jsonb_agg(jsonb_build_array(t.generation, t.outcome, t.charged) ORDER BY t.generation), '[]')
       FROM chat_run_attempts t WHERE t.run_id = r.id) AS attempts,
    (SELECT count(*)::integer FROM chat_run_files f WHERE f.run_id = r.id) AS files,
    (SELECT count(*)::integer FROM chat_messages m WHERE m.thread_id = r.thread_id) AS messages
  FROM chat_runs r WHERE r.id = $1`;
/** Whether `marker` is stored anywhere a decision's result could land. */
const STORED = `SELECT
    (SELECT count(*)::integer FROM chat_runs WHERE id = $1
       AND (work_json::text LIKE '%' || $2 || '%' OR coalesce(previous_work::text, '') LIKE '%' || $2 || '%'
         OR last_message LIKE '%' || $2 || '%'))
  + (SELECT count(*)::integer FROM chat_run_events WHERE run_id = $1 AND message LIKE '%' || $2 || '%')
  + (SELECT count(*)::integer FROM chat_run_actions WHERE run_id = $1
       AND (input_json::text LIKE '%' || $2 || '%' OR coalesce(result_json::text, '') LIKE '%' || $2 || '%'))
  + (SELECT count(*)::integer FROM chat_run_files WHERE run_id = $1 AND text_content LIKE '%' || $2 || '%')
  + (SELECT count(*)::integer FROM chat_messages WHERE thread_id = (SELECT thread_id FROM chat_runs WHERE id = $1)
       AND content LIKE '%' || $2 || '%') AS n`;

const usage = {
  inputTokens: { total: 120, noCache: 100, cacheRead: 20, cacheWrite: undefined },
  outputTokens: { total: 30, text: 10, reasoning: 20 },
};
/**
 * The scripted model a replacement scheduler runs with: the parent answers `answer`, and the
 * reviewer passes every requirement. It reads the run as `worker` only, so a call made for any
 * other scheduler fails.
 */
function replacementServices(worker: WorkerIdentity, answer: string): TaskServices {
  const languageModel = new MockLanguageModelV4({
    doGenerate: async (args) => {
      const run = await loadWorkerRun(worker);
      if (!run) throw new Error("The replacement scheduler no longer holds the run.");
      const output: Output =
        modelRole(args) === "reviewer"
          ? [
              {
                name: "submit_review",
                input: {
                  items: run.work.requirements.map((requirement) => ({
                    requirementId: requirement.id,
                    status: "passed",
                    feedback: "The outcome matches this requested item and its evidence.",
                    sourceIds: [],
                  })),
                },
              },
            ]
          : answer;
      return {
        content:
          typeof output === "string"
            ? [{ type: "text", text: output }]
            : output.map((call) => ({
                type: "tool-call" as const,
                toolName: call.name,
                toolCallId: "call-" + randomUUID(),
                input: JSON.stringify(call.input),
              })),
        finishReason: { unified: typeof output === "string" ? "stop" : "tool-calls", raw: undefined },
        warnings: [],
        usage,
      };
    },
  });
  return { providers: [{ kind: "language-model", model: "stub", provider: "scripted", languageModel }] };
}

/** Advance as `worker` until it is done, making each wait due at once. */
async function drainAs(worker: WorkerIdentity, services: TaskServices, limit = 20) {
  for (let i = 0; i < limit; i++) {
    const step = await advanceTask(worker, services);
    if (step.state === "done") return i + 1;
    if (step.state === "sleep")
      await db().query("UPDATE chat_runs SET next_wake_at = clock_timestamp() WHERE id = $1", [worker.id]);
  }
  throw new Error("The replacement scheduler did not finish the run.");
}

/** A scripted parent decision held open on the model until `release()`. */
function gate() {
  let enter!: () => void;
  const entered = new Promise<"held">((resolve) => (enter = () => resolve("held")));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  return {
    entered,
    release,
    /** Called by the script: the decision is open from here until `release()`. */
    async hold() {
      enter();
      await released;
    },
  };
}
type Gate = ReturnType<typeof gate>;

/**
 * Advances `t` as its first scheduler until the decision behind `held` is open on the model; every
 * step before it must return. The pending advance comes back wrapped, since awaiting it here would
 * wait for the release.
 */
async function advanceUntilHeld(t: Awaited<ReturnType<typeof task>>, held: Gate) {
  let running: Promise<AdvanceResult> = t.advance();
  for (let steps = 1; (await Promise.race([held.entered, running])) !== "held"; steps++) {
    expect(await running, "steps before the held decision").toEqual({ state: "advance" });
    if (steps > 5) throw new Error("No step reached the held decision.");
    running = t.advance();
  }
  return { running };
}

/**
 * A run of a new owner whose first parent decision waits for `release()`. Returns once that call
 * is open on the model, with the pending advance. Any later parent call fails.
 */
async function heldDecision(answer: string) {
  const held = gate();
  const t = await task("Say hello.", async (step) => {
    if (step > 0) throw new Error("Only the held decision runs on the first scheduler.");
    await held.hold();
    return answer;
  });
  // The steps before the first decision (the plan) each return; the decision stays open.
  const { running } = await advanceUntilHeld(t, held);
  return { t, release: held.release, running };
}

/**
 * The fields `isAttemptCurrent` reads (`operations.ts`). The test builds the old scheduler's lease
 * from these only, so a field `Lease` gains later (W6's `identity`) needs no change here; the
 * `true` before the takeover is the control that the lease is complete for that check.
 */
type AttemptCheck = Pick<Lease, "id" | "userId" | "threadId" | "version" | "generation" | "workflowId" | "dispatchKey">;
const attemptCurrent = (lease: AttemptCheck) => isAttemptCurrent(lease as Lease);

/** The scheduling columns a takeover writes, and the run's footprint. */
const SCHEDULE = `SELECT lease_until AS "leaseUntil", recover_at AS "recoverAt", delivery_until AS "deliveryUntil",
    slot_token AS "slotToken" FROM chat_runs WHERE id = $1`;
const scheduleAndFootprint = async (id: string) => ({
  ...(await rows<Record<string, unknown>>(SCHEDULE, [id]))[0],
  ...(await rows<Record<string, unknown>>(FOOTPRINT, [id]))[0],
});

database("hosted trial SQL on the real schema", () => {
  setupTaskDatabase();

  it("takes over a held decision: the old scheduler is fenced, recovery keeps the rotated key, and the late result is never saved", async () => {
    const stranger = await taskOwner();
    const late = "LATE-RESULT-" + randomUUID();
    const { t, release, running } = await heldDecision(late);
    const owners = [t.userId, stranger.userId];
    const run = await t.load();
    const old: WorkerIdentity = { id: t.id, dispatchKey: run.dispatchKey, workflowId: run.workflowId! };
    const oldLease: AttemptCheck = {
      ...old,
      userId: t.userId,
      threadId: t.threadId,
      version: run.version,
      generation: run.generation,
    };
    const g = run.generation;

    // The driver finds the open decision attempt; a newer one, or one of another owner, is not there.
    expect(await rows(OPEN_DECISION_ATTEMPT, scoped(owners, t.id))).toEqual([{ generation: g }]);
    expect(await rows(OPEN_DECISION_ATTEMPT, scoped(owners, t.id, g))).toEqual([]);
    expect(await rows(OPEN_DECISION_ATTEMPT, scoped([stranger.userId], t.id))).toEqual([]);
    // The held call holds one of the owner's task slots.
    expect(await rows(OWNER_TASK_SLOTS, scoped(owners))).toEqual(
      byOwner([
        { owner: t.userId, held: 1 },
        { owner: stranger.userId, held: 0 },
      ]),
    );
    expect(await attemptCurrent(oldLease)).toBe(true);

    // Owner-guarded and generation-guarded: neither statement touches the run.
    const excluded = await db().query(TAKEOVER, scoped([stranger.userId], t.id, g));
    expect(excluded.rowCount).toBe(0);
    const earlier = await db().query(TAKEOVER, scoped(owners, t.id, g - 1));
    expect(earlier.rowCount).toBe(0);
    expect(await loadWorkerRun(old)).not.toBeNull();
    expect(await attemptCurrent(oldLease)).toBe(true);

    const takeover = await db().query<{ dispatchKey: string }>(TAKEOVER, scoped(owners, t.id, g));
    expect(takeover.rowCount).toBe(1);
    const rotated = takeover.rows[0]!.dispatchKey;
    expect(rotated).not.toBe(old.dispatchKey);
    expect(
      (
        await rows(
          `SELECT dispatch_key AS "dispatchKey", workflow_id AS "workflowId", delivery_until AS "deliveryUntil",
             lease_generation AS generation, lease_until <= clock_timestamp() AS expired,
             recover_at <= clock_timestamp() AS due
           FROM chat_runs WHERE id = $1`,
          [t.id],
        )
      )[0],
    ).toEqual({ dispatchKey: rotated, workflowId: null, deliveryUntil: null, generation: g, expired: true, due: true });
    expect(await loadWorkerRun(old)).toBeNull();
    expect(await attemptCurrent(oldLease)).toBe(false);
    expect(await rows(OPEN_DECISION_ATTEMPT, scoped(owners, t.id))).toEqual([]);

    // Recovery claims the run once, keeping the rotated key, and a new scheduler registers.
    expect(await claimDispatches(t.id)).toEqual([{ id: t.id, dispatchKey: rotated }]);
    const replacement: WorkerIdentity = { id: t.id, dispatchKey: rotated, workflowId: "wrun_trial_" + randomUUID() };
    expect(await confirmDispatch(replacement)).toBe(true);
    expect(await confirmDispatch(old)).toBe(false);
    expect(await confirmDispatch({ ...replacement, workflowId: "wrun_intruder_" + randomUUID() })).toBe(false);

    // The held result arrives after the takeover: nothing it carries is saved.
    const footprint = (await rows(FOOTPRINT, [t.id]))[0];
    release();
    const result = await running;
    expect(["advance", "sleep"]).toContain(result.state);
    expect((await rows(FOOTPRINT, [t.id]))[0]).toEqual(footprint);
    expect((await rows<{ n: number }>(STORED, [t.id, late]))[0]!.n).toBe(0);

    // The replacement finishes the run; the held attempt was retired as uncertain and charged in full.
    const answer = "Hello from the replacement scheduler.";
    await drainAs(replacement, replacementServices(replacement, answer));
    expect(
      (
        await rows(
          `SELECT r.status, m.content FROM chat_runs r JOIN chat_messages m ON m.id = r.assistant_message_id
           WHERE r.id = $1`,
          [t.id],
        )
      )[0],
    ).toEqual({
      status: "completed",
      content: `${answer}\n\n_Reviewed for:_ \`Say hello.\``,
    });
    expect((await rows<{ n: number }>(STORED, [t.id, late]))[0]!.n).toBe(0);
    const held = await rows(
      `SELECT outcome, charged = reservation AS "chargedInFull" FROM chat_run_attempts
       WHERE run_id = $1 AND generation = $2`,
      [t.id, g],
    );
    expect(held).toEqual([{ outcome: "uncertain", chargedInFull: true }]);

    // Every invariant holds, the run's units match its ledger, usage and the owner's day.
    expect(await invariants(t.id, owners)).toEqual([]);
    const all = await timings(t.id, owners);
    expect(all.map((row) => row.generation)).toEqual(
      [...all.map((row) => row.generation)].sort((a, b) => a - b),
    );
    expect(all.filter((row) => row.generation === g)).toEqual([
      expect.objectContaining({ operation: "decision", outcome: "uncertain" }),
    ]);
    expect(all.filter((row) => row.generation > g).length).toBeGreaterThan(0);
    expect(all.every((row) => row.outcome !== null)).toBe(true);
    const units = unitsOf(all);
    expect(units).toBeGreaterThan(0);
    expect((await timings(t.id, owners, g + 1)).map((row) => row.generation)).toEqual(
      all.filter((row) => row.generation > g).map((row) => row.generation),
    );
    const { attempts } = (await rows<{ attempts: number }>(
      "SELECT (usage_json->>'attempts')::integer AS attempts FROM chat_runs WHERE id = $1",
      [t.id],
    ))[0]!;
    expect(attempts).toBe(units);
    expect(await operationsToday([t.userId])).toEqual([{ owner: t.userId, operations: units }]);

    // A finished run is never taken over.
    const finished = (await rows<{ generation: number }>(
      "SELECT lease_generation AS generation FROM chat_runs WHERE id = $1",
      [t.id],
    ))[0]!.generation;
    expect((await db().query(TAKEOVER, scoped(owners, t.id, finished))).rowCount).toBe(0);
  }, 30_000);

  it("takes over nothing once the decision committed first, and the driver's next try takes over the next open decision", async () => {
    const late = "LATE-RESULT-" + randomUUID();
    const first = gate();
    const second = gate();
    const t = await task(
      "Offline only. Only use the attached notes. Name the checkpoint in the notes and its minute.",
      async (step, run) => {
        if (step === 0) {
          await first.hold();
          return [{ name: "read_file", input: { fileId: run.input.files[0]!.id } }];
        }
        if (step === 1) {
          await second.hold();
          return late;
        }
        throw new Error("Only two decisions run on the first scheduler.");
      },
      { document: "Synthetic trial notes. Checkpoint Alpha is planned at minute 10." },
    );
    const owners = [t.userId];
    const { running: firstDecision } = await advanceUntilHeld(t, first);
    const [open] = await rows<{ generation: number }>(OPEN_DECISION_ATTEMPT, scoped(owners, t.id));
    const g = open!.generation;

    // The step commits before the driver's TAKEOVER: its decision is saved and no decision is open.
    first.release();
    expect(await firstDecision).toEqual({ state: "advance" });
    expect((await timings(t.id, owners, g))[0]).toMatchObject({ generation: g, operation: "decision", outcome: "saved" });
    expect(await rows(OPEN_DECISION_ATTEMPT, scoped(owners, t.id))).toEqual([]);
    const run = await t.load();
    const old: WorkerIdentity = { id: t.id, dispatchKey: run.dispatchKey, workflowId: run.workflowId! };

    // TAKEOVER of the committed generation returns 0 rows (sql.ts, WP6 §5 H2) and writes nothing:
    // the first scheduler keeps its key, workflow, lease and recovery time, and goes on.
    const before = await scheduleAndFootprint(t.id);
    const missed = await db().query(TAKEOVER, scoped(owners, t.id, g));
    expect(missed.rowCount).toBe(0);
    expect(await scheduleAndFootprint(t.id)).toEqual(before);
    expect(await loadWorkerRun(old)).not.toBeNull();

    // The driver's next try: the first scheduler reads the notes and opens its next decision, which
    // OPEN_DECISION_ATTEMPT reports as newer than g; g itself is still never taken over.
    const { running: secondDecision } = await advanceUntilHeld(t, second);
    const [next] = await rows<{ generation: number }>(OPEN_DECISION_ATTEMPT, scoped(owners, t.id, g));
    const g2 = next!.generation;
    expect(g2).toBeGreaterThan(g);
    expect((await db().query(TAKEOVER, scoped(owners, t.id, g))).rowCount).toBe(0);
    const [readAction] = await rows<{ id: string; state: string }>(
      "SELECT id, state FROM chat_run_actions WHERE run_id = $1 AND tool = 'read_file'",
      [t.id],
    );
    expect(readAction).toMatchObject({ state: "succeeded" });

    const takeover = await db().query<{ dispatchKey: string }>(TAKEOVER, scoped(owners, t.id, g2));
    expect(takeover.rowCount).toBe(1);
    const rotated = takeover.rows[0]!.dispatchKey;
    expect(rotated).not.toBe(old.dispatchKey);
    expect(await loadWorkerRun(old)).toBeNull();

    // The held second decision arrives late: nothing it carries is saved.
    const footprint = (await rows(FOOTPRINT, [t.id]))[0];
    second.release();
    expect(["advance", "sleep"]).toContain((await secondDecision).state);
    expect((await rows(FOOTPRINT, [t.id]))[0]).toEqual(footprint);
    expect((await rows<{ n: number }>(STORED, [t.id, late]))[0]!.n).toBe(0);

    // Recovery keeps the rotated key; the replacement finishes. The committed decision stays saved
    // and the work it led to keeps its ID; only the interrupted one is retired as uncertain.
    expect(await claimDispatches(t.id)).toEqual([{ id: t.id, dispatchKey: rotated }]);
    const replacement: WorkerIdentity = { id: t.id, dispatchKey: rotated, workflowId: "wrun_trial_" + randomUUID() };
    expect(await confirmDispatch(replacement)).toBe(true);
    const answer = "Checkpoint Alpha is planned at minute 10.";
    await drainAs(replacement, replacementServices(replacement, answer));
    expect(
      (
        await rows(
          `SELECT r.status, m.content FROM chat_runs r JOIN chat_messages m ON m.id = r.assistant_message_id
           WHERE r.id = $1`,
          [t.id],
        )
      )[0],
    ).toEqual({
      status: "completed",
      content: `${answer}\n\n_Reviewed for:_ \`Offline only.\` · \`Name the checkpoint in the notes and its minute.\``,
    });
    expect((await rows<{ n: number }>(STORED, [t.id, late]))[0]!.n).toBe(0);
    expect(
      await rows("SELECT id, state FROM chat_run_actions WHERE run_id = $1 AND tool = 'read_file'", [t.id]),
    ).toEqual([readAction]);
    const all = await timings(t.id, owners);
    expect(all.filter((row) => row.generation === g || row.generation === g2)).toEqual([
      expect.objectContaining({ generation: g, operation: "decision", outcome: "saved" }),
      expect.objectContaining({ generation: g2, operation: "decision", outcome: "uncertain" }),
    ]);
    expect(await invariants(t.id, owners)).toEqual([]);
    expect(await operationsToday(owners)).toEqual([{ owner: t.userId, operations: unitsOf(all) }]);
  }, 30_000);

  it("checks every invariant on a finished run, and reports each seeded violation for that run only", async () => {
    const stranger = await taskOwner();
    const notes = "Synthetic trial notes. Checkpoint Alpha is planned at minute 10.";
    const x = await task(
      "Offline only. Only use the attached notes. Name the checkpoint in the notes and its minute.",
      (step, run) =>
        step === 0
          ? [{ name: "read_file", input: { fileId: run.input.files[0]!.id } }]
          : "The notes name checkpoint Alpha at minute 10.",
      { document: notes },
    );
    await x.drain();
    // The same owner's run on another thread.
    const thread = await createChatThreadForUser({ userId: x.userId });
    const y = await task("Say hello.", () => "Hello.", { owner: { userId: x.userId, threadId: thread!.id } });
    await y.drain();
    const owners = [x.userId, stranger.userId];
    expect((await rows<{ status: string }>("SELECT status FROM chat_runs WHERE id = ANY($1::uuid[])", [[x.id, y.id]])).map((r) => r.status)).toEqual(["completed", "completed"]);
    const [action] = await rows<{ id: string }>("SELECT id FROM chat_run_actions WHERE run_id = $1 AND tool = 'read_file'", [x.id]);
    expect(action).toBeDefined();
    expect(await invariants(x.id, owners)).toEqual([]);
    expect(await invariants(y.id, owners)).toEqual([]);

    const seeds: [string, string, Violation[]][] = [
      [
        "an executing action",
        "UPDATE chat_run_actions SET state = 'executing' WHERE run_id = $1 AND tool = 'read_file'",
        [{ invariant: "action.executing", violations: 1 }],
      ],
      [
        "an attempt without an outcome",
        `UPDATE chat_run_attempts SET outcome = NULL, finished_at = NULL
         WHERE run_id = $1 AND generation = (SELECT max(generation) FROM chat_run_attempts WHERE run_id = $1)`,
        [{ invariant: "attempt.open", violations: 1 }],
      ],
      [
        "a future lease, which also holds a slot",
        "UPDATE chat_runs SET slot_token = gen_random_uuid(), lease_until = clock_timestamp() + interval '1 minute' WHERE id = $1",
        [
          { invariant: "lease.future", violations: 1 },
          { invariant: "slot.finished", violations: 1 },
        ],
      ],
      [
        "a slot left on the finished run",
        "UPDATE chat_runs SET slot_token = gen_random_uuid(), lease_until = clock_timestamp() - interval '1 minute' WHERE id = $1",
        [{ invariant: "slot.finished", violations: 1 }],
      ],
      [
        "usage over a limit, and a usage value that is not a number",
        `UPDATE chat_runs SET usage_json = usage_json || '{"searches": 9, "pageReads": "25"}'::jsonb WHERE id = $1`,
        [{ invariant: "usage.limit", violations: 2 }],
      ],
      [
        "usage attempts that differ from the ledger",
        `UPDATE chat_runs SET usage_json = jsonb_set(usage_json, '{attempts}', to_jsonb((usage_json->>'attempts')::integer + 2))
         WHERE id = $1`,
        [{ invariant: "usage.attempts", violations: 2 }],
      ],
      [
        "a claim that charged the day more than its attempt",
        `UPDATE chat_run_attempts SET reservation = jsonb_set(reservation, '{attempts}', to_jsonb((reservation->>'attempts')::integer + 3))
         WHERE run_id = $1 AND generation = (SELECT min(generation) FROM chat_run_attempts
           WHERE run_id = $1 AND charged IS NOT NULL AND reservation ? 'attempts')`,
        [{ invariant: "operations.charged", violations: 3 }],
      ],
      [
        "a second message for the turn",
        `INSERT INTO chat_messages (thread_id, role, content, position, metadata_json)
         SELECT r.thread_id, 'user', 'Repeated.', (SELECT max(position) + 1 FROM chat_messages WHERE thread_id = r.thread_id),
           jsonb_build_object('turnId', r.turn_id)
         FROM chat_runs r WHERE r.id = $1`,
        [{ invariant: "turn.pair", violations: 1 }],
      ],
      [
        "an answer that no longer follows its question",
        `UPDATE chat_messages SET position = position + 100
         WHERE id = (SELECT assistant_message_id FROM chat_runs WHERE id = $1)`,
        [{ invariant: "turn.pair", violations: 1 }],
      ],
      [
        "a sandbox still due for cleanup",
        "INSERT INTO chat_sandbox_cleanup (name, run_id) VALUES ('sl-c-' || gen_random_uuid(), $1)",
        [{ invariant: "sandbox.cleanup", violations: 1 }],
      ],
    ];
    for (const [name, seed, expected] of seeds)
      await rolledBack(
        (client) => client.query(seed, [x.id]),
        async (client) => {
          expect((await client.query(INVARIANTS, scoped(owners, x.id))).rows, name).toEqual(expected);
          // Another run of the same owner never shows a violation of this one.
          expect((await client.query(INVARIANTS, scoped(owners, y.id))).rows, name).toEqual([]);
        },
      );
    // Nothing seeded survived.
    expect(await invariants(x.id, owners)).toEqual([]);

    // A run that is not a trial owner's, or does not exist, is reported missing and nothing else.
    expect(await invariants(x.id, [stranger.userId])).toEqual([{ invariant: "run.missing", violations: 1 }]);
    expect(await invariants(randomUUID(), owners)).toEqual([{ invariant: "run.missing", violations: 1 }]);

    // RUN_SOURCES: a 2xx read is readable unless its passage says it could not be read.
    const before = await rows(RUN_SOURCES, scoped(owners, x.id));
    const captures: [string, number, string][] = [
      ["https://example.org/read", 200, "A readable passage."],
      ["https://example.org/failed", 200, "This page could not be read. It returned nothing."],
      ["https://example.org/missing", 404, "Not found."],
    ];
    await rolledBack(
      async (client) => {
        // One statement each, so their capture times keep this order.
        for (const [url, status, passage] of captures)
          await client.query(
            `INSERT INTO chat_run_sources (run_id, action_id, source_url, title, passage, status, digest)
             VALUES ($1, $2, $3, 'Trial page', $4::text, $5, encode(sha256(convert_to($4::text, 'UTF8')), 'hex'))`,
            [x.id, action!.id, url, passage, status],
          );
      },
      async (client) => {
        expect((await client.query(RUN_SOURCES, scoped(owners, x.id))).rows).toEqual([
          ...before,
          { url: "https://example.org/read", status: 200, readable: true },
          { url: "https://example.org/failed", status: 200, readable: false },
          { url: "https://example.org/missing", status: 404, readable: false },
        ]);
        expect((await client.query(RUN_SOURCES, scoped([stranger.userId], x.id))).rows).toEqual([]);
      },
    );
  }, 30_000);

  it("checks a run on its own rows when its owner deleted another thread the same UTC day", async () => {
    const first = await task("Say hello.", () => "Hello.");
    await first.drain();
    const owners = [first.userId];
    const firstUnits = unitsOf(await timings(first.id, owners));
    expect(firstUnits).toBeGreaterThan(0);
    const thread = await createChatThreadForUser({ userId: first.userId });
    expect(await deleteChatThreadForUser({ userId: first.userId, threadId: first.threadId })).toBe(true);
    const second = await task("Say hello again.", () => "Hello again.", {
      owner: { userId: first.userId, threadId: thread!.id },
    });
    await second.drain();
    const secondUnits = unitsOf(await timings(second.id, owners));

    // The owner's day still holds the deleted run's operations; its attempts are gone with it, so a
    // comparison of the owner's day with the owner's surviving attempts would report a difference.
    expect(await operationsToday(owners)).toEqual([{ owner: first.userId, operations: firstUnits + secondUnits }]);
    const [surviving] = await rows<{ units: number }>(
      `SELECT coalesce(sum((coalesce(a.charged, a.reservation)->>'attempts')::integer), 0)::integer AS units
       FROM chat_run_attempts a JOIN chat_runs r ON r.id = a.run_id JOIN chat_threads t ON t.id = r.thread_id
       WHERE t.user_id = $1`,
      [first.userId],
    );
    expect(surviving).toEqual({ units: secondUnits });
    // The run-scoped invariants hold.
    expect(await invariants(second.id, owners)).toEqual([]);
    expect(await invariants(first.id, owners)).toEqual([{ invariant: "run.missing", violations: 1 }]);
    expect(await timings(first.id, owners)).toEqual([]);
  }, 30_000);

  it("counts other owners' unfinished runs, and fails closed when the owner list is missing or holds a NULL", async () => {
    const a = await task("Say hello.", () => "Hello.");
    const c = await task("Say hello.", () => "Hello.");
    vi.stubEnv("CHAT_TASK_OWNER_IDS", [a.userId, c.userId].join(","));
    // Both runs are accepted and unfinished.
    const total = await unfinishedRuns();
    expect(await foreign([a.userId])).toBe(total - 1);
    expect(await foreign([a.userId, c.userId])).toBe(total - 2);
    expect((await rows<{ runs: number }>(FOREIGN_ACTIVE_RUNS, scoped([a.userId, c.userId])))[0]!.runs).toBe(total - 2);
    // An owner list the statement cannot read counts every run it cannot place.
    expect(await foreign(null)).toBe(total);
    expect(await foreign([])).toBe(total);
    expect(await foreign([null])).toBe(total);
    expect(await foreign([a.userId, null])).toBe(total - 1);
    // A finished run is no longer counted.
    await c.drain();
    expect(await unfinishedRuns()).toBe(total - 1);
    expect(await foreign([a.userId])).toBe(total - 2);
    await a.drain();
    expect(await foreign([a.userId])).toBe(total - 2);
  }, 30_000);

  it("reads each owner's operations for today's UTC window only, and the remaining lookups on the real schema", async () => {
    const owner = await taskOwner();
    const other = await taskOwner();
    // An ID outside ASCII proves the bucket is the SHA-256 of the ID's UTF-8 bytes, as in the app.
    const accented = "trial-owner-çğü-" + randomUUID();
    const bucket = (id: string) => "tasks:" + admissionLimits(id).principal;
    const today = "date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";
    const yesterday = "(date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') - interval '1 day') AT TIME ZONE 'UTC'";
    await rolledBack(
      (client) =>
        client.query(
          `INSERT INTO chat_request_budgets (bucket, window_start, requests)
           VALUES ($1, ${today}, 7), ($1, ${yesterday}, 50), ($2, ${today}, 3)`,
          [bucket(owner.userId), bucket(accented)],
        ),
      async (client) =>
        expect((await client.query(OWNER_OPERATIONS_TODAY, scoped([owner.userId, other.userId, accented]))).rows).toEqual(
          byOwner([
            { owner: owner.userId, operations: 7 },
            { owner: other.userId, operations: 0 },
            { owner: accented, operations: 3 },
          ]),
        ),
    );

    // OWNER_IDS_BY_SUBJECT maps WorkOS subjects only.
    const subject = (label: string) => `user_trial_${label}_${randomUUID()}`;
    const [first, second, elsewhere] = [subject("a"), subject("b"), subject("c")];
    await rolledBack(
      (client) =>
        client.query(
          `INSERT INTO auth_identities (provider, subject, user_id)
           VALUES ('workos', $1, $3), ('workos', $2, $4), ('another', $5, $3)`,
          [first, second, owner.userId, other.userId, elsewhere],
        ),
      async (client) =>
        expect((await client.query(OWNER_IDS_BY_SUBJECT, [[second, first, elsewhere, subject("missing")]])).rows).toEqual(
          [
            { subject: first, userId: owner.userId },
            { subject: second, userId: other.userId },
          ].sort((p, q) => (p.subject < q.subject ? -1 : 1)),
        ),
    );

    // LATEST_MIGRATION names the newest migration file the runner applied.
    expect(await rows(LATEST_MIGRATION)).toEqual([{ filename: newestMigration(await listMigrationFiles()) }]);

    // WORKFLOW_UNITS_USED reads today's `workflow` bucket only.
    const { used } = (await rows<{ used: number }>(WORKFLOW_UNITS_USED))[0]!;
    await rolledBack(
      (client) =>
        client.query(
          `INSERT INTO chat_request_budgets AS b (bucket, window_start, requests)
           VALUES ('workflow', ${today}, 9), ('workflow', ${yesterday}, 40)
           ON CONFLICT (bucket, window_start) DO UPDATE SET requests = b.requests + EXCLUDED.requests`,
        ),
      async (client) => expect((await client.query(WORKFLOW_UNITS_USED)).rows).toEqual([{ used: used + 9 }]),
    );
  }, 30_000);
});
