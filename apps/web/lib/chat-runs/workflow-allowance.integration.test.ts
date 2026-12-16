import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as usage } from "@/app/api/usage/route";
import { getInferenceQuota } from "../server-db";
import { submitCommand } from "./commands";
import { advanceOnce, dispatchTask, wakeTask } from "./dispatch";
import { ENDINGS } from "./endings";
import { taskFailure } from "./http";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  loadWorkerRun,
  RunError,
  type Owner,
} from "./store";
import { taskHookToken } from "@/workflows/chat-task";
import type { RunCommand, RunInput, WorkerIdentity } from "./types";
import { advanceTask } from "./worker";
import {
  ALLOWANCE_JITTER_MS,
  ALLOWANCE_MESSAGE,
  DAILY_WORKFLOW_UNITS,
  reserveWorkflowUnit,
  START_RESERVE_UNITS,
} from "./workflow-allowance";

// The daily Workflow allowance against real SQL: reservations in today's `workflow` bucket, a
// step, a start and a wake that find it used up, and the starts it refuses. VERCEL is stubbed to
// 1 where a test enforces the allowance; only the Workflow API is simulated. Every test removes
// the bucket again, and both today's and tomorrow's rows are filled, so a test that crosses
// 00:00 UTC still sees the allowance it set.

const api = vi.hoisted(() => ({
  start: vi.fn(),
  getHookByToken: vi.fn(),
  resumeHook: vi.fn(),
}));
vi.mock("workflow/api", () => api);
const auth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({ auth }));

const input: RunInput = {
  text: "Compare these vendors",
  files: [],
  budgetMinutes: 30,
};
const MINUTE = 60_000;

/** Today's (and tomorrow's) used units. */
async function setUsed(units: number) {
  await db().query(
    `INSERT INTO chat_request_budgets(bucket,window_start,requests)
     SELECT 'workflow', day, $1::integer FROM (
       SELECT date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS today) t,
       LATERAL (VALUES (t.today), (t.today + interval '1 day')) AS days(day)
     ON CONFLICT (bucket,window_start) DO UPDATE SET requests=EXCLUDED.requests`,
    [units],
  );
}
async function used() {
  return (
    await db().query<{ used: number }>(
      `SELECT coalesce((SELECT requests FROM chat_request_budgets WHERE bucket='workflow'
         AND window_start=date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),0)::integer AS used`,
    )
  ).rows[0]!.used;
}
const onVercel = () => vi.stubEnv("VERCEL", "1");

async function accept(owner?: Owner) {
  owner ??= await taskOwner();
  const result = await acceptRun(owner, randomUUID(), input);
  if (!("id" in result)) throw Error("unexpected replay");
  return { ...owner, id: result.id };
}
/** An accepted run whose scheduler has bound its generation. */
async function begin(owner?: Owner) {
  const accepted = await accept(owner);
  const dispatch = (await claimDispatches(accepted.id))[0]!;
  const worker: WorkerIdentity = { ...dispatch, workflowId: randomUUID() };
  expect(await confirmDispatch(worker)).toBe(true);
  return { ...accepted, worker };
}
/** Moves the run's deadline past the next 00:00 UTC, so the allowance resets first. */
async function lastsPastMidnight(id: string) {
  await db().query(
    `UPDATE chat_runs SET deadline_at=date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
       + interval '2 days' WHERE id=$1`,
    [id],
  );
}
const command = async (t: { userId: string; id: string }, action: RunCommand) =>
  submitCommand(t.userId, t.id, {
    commandId: randomUUID(),
    expectedVersion: (
      await db().query<{ version: number }>(
        "SELECT state_version AS version FROM chat_runs WHERE id=$1",
        [t.id],
      )
    ).rows[0]!.version,
    action,
  });
async function row(id: string) {
  return (
    await db().query<{
      status: string;
      message: string;
      version: number;
      dispatchKey: string;
      workflowId: string | null;
      deliveryUntil: Date | null;
      recoverAt: Date;
      midnight: Date;
      completed: boolean;
      attempts: number;
      lastEvent: string;
    }>(
      `SELECT status, last_message AS message, state_version AS version, dispatch_key AS "dispatchKey",
         workflow_id AS "workflowId", delivery_until AS "deliveryUntil", recover_at AS "recoverAt",
         date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + interval '1 day' AS midnight,
         completed_at IS NOT NULL AS completed,
         (SELECT count(*)::integer FROM chat_run_attempts WHERE run_id=r.id) AS attempts,
         (SELECT message FROM chat_run_events WHERE run_id=r.id ORDER BY seq DESC LIMIT 1) AS "lastEvent"
       FROM chat_runs r WHERE id=$1`,
      [id],
    )
  ).rows[0]!;
}
async function reply(threadId: string) {
  return (
    await db().query<{ content: string }>(
      `SELECT content FROM chat_messages WHERE thread_id=$1 AND role='assistant'
       ORDER BY position DESC LIMIT 1`,
      [threadId],
    )
  ).rows[0]?.content;
}
/** Recovery is due between 00:00 and 00:15 UTC. */
function expectParkedUntilMidnight(r: Awaited<ReturnType<typeof row>>) {
  const at = r.recoverAt.getTime();
  expect(at).toBeGreaterThanOrEqual(r.midnight.getTime());
  expect(at).toBeLessThanOrEqual(r.midnight.getTime() + ALLOWANCE_JITTER_MS);
}

database("daily Workflow allowance", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("CHAT_TASK_WORKFLOW_UNITS", "");
    api.start.mockImplementation(async () => ({
      runId: "wrun_" + randomUUID(),
    }));
    api.resumeHook.mockResolvedValue({});
  });
  afterEach(async () => {
    await db().query(
      "DELETE FROM chat_request_budgets WHERE bucket='workflow'",
    );
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("CHAT_TASK_WORKFLOW_UNITS", "");
    vi.resetAllMocks();
  });

  it("reserves at most 250 units a day, or a preview's own number, one at a time", async () => {
    onVercel();
    await setUsed(DAILY_WORKFLOW_UNITS - 2);
    expect([
      await reserveWorkflowUnit(),
      await reserveWorkflowUnit(),
      await reserveWorkflowUnit(),
    ]).toEqual([true, true, false]);
    expect(await used()).toBe(250);
    // Production ignores the override; a preview honours it.
    vi.stubEnv("CHAT_TASK_WORKFLOW_UNITS", "252");
    vi.stubEnv("VERCEL_ENV", "production");
    expect(await reserveWorkflowUnit()).toBe(false);
    vi.stubEnv("VERCEL_ENV", "preview");
    expect([
      await reserveWorkflowUnit(),
      await reserveWorkflowUnit(),
      await reserveWorkflowUnit(),
    ]).toEqual([true, true, false]);
    expect(await used()).toBe(252);
    // Concurrent reservations never pass the limit.
    vi.stubEnv("VERCEL_ENV", "production");
    await setUsed(240);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => reserveWorkflowUnit()),
    );
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(await used()).toBe(250);
  });

  it("takes one unit per step and start, and parks a running task until 00:00 UTC when none is left", async () => {
    const t = await begin();
    await lastsPastMidnight(t.id);
    onVercel();
    // The plan step takes one unit.
    expect(await advanceOnce(t.worker, false)).toEqual({ state: "advance" });
    expect(await used()).toBe(1);
    await setUsed(DAILY_WORKFLOW_UNITS);
    const before = await row(t.id);
    expect(await advanceOnce(t.worker, false)).toEqual({ state: "done" });
    const parked = await row(t.id);
    expect(parked).toMatchObject({
      status: "waiting",
      message: ALLOWANCE_MESSAGE,
      version: before.version + 1,
      workflowId: null,
      deliveryUntil: null,
      completed: false,
      attempts: before.attempts,
      lastEvent: ALLOWANCE_MESSAGE,
    });
    expect(parked.dispatchKey).not.toBe(t.worker.dispatchKey);
    expectParkedUntilMidnight(parked);
    expect(await used()).toBe(DAILY_WORKFLOW_UNITS);
    // The old scheduler holds nothing, and nothing is due before the reset.
    expect(await loadWorkerRun(t.worker)).toBeNull();
    expect(await claimDispatches(t.id)).toEqual([]);
    expect(api.start).not.toHaveBeenCalled();

    // After 00:00 UTC the sweep starts it again under the new key, taking a unit.
    await db().query(
      "DELETE FROM chat_request_budgets WHERE bucket='workflow'",
    );
    await db().query(
      "UPDATE chat_runs SET recover_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [t.id],
    );
    expect(await dispatchTask(t.id)).toBe(true);
    expect(api.start).toHaveBeenCalledTimes(1);
    expect(api.start.mock.calls[0]![1]).toEqual([
      { id: t.id, dispatchKey: parked.dispatchKey },
      0,
    ]);
    expect(await used()).toBe(1);
  });

  it("ends a task whose time runs out before the reset with the allowance ending", async () => {
    const t = await begin();
    await db().query(
      "UPDATE chat_runs SET deadline_at=clock_timestamp()+interval '20 seconds' WHERE id=$1",
      [t.id],
    );
    onVercel();
    await setUsed(DAILY_WORKFLOW_UNITS);
    expect(await advanceOnce(t.worker, false)).toEqual({ state: "done" });
    expect(await row(t.id)).toMatchObject({
      status: "blocked",
      completed: true,
    });
    const content = await reply(t.threadId);
    expect(content).toContain(ENDINGS.allowance.reason);
    expect(content).toContain(ENDINGS.allowance.step as string);
    expect(content).not.toContain(ENDINGS.time.reason);
    expect(await used()).toBe(DAILY_WORKFLOW_UNITS);
  });

  it("still settles Stop and expired tasks, in this process and without a unit", async () => {
    const [woken, stepped, expired] = [
      await begin(),
      await begin(),
      await begin(),
    ];
    onVercel();
    await setUsed(DAILY_WORKFLOW_UNITS);
    // Stop's wake settles through the dispatcher.
    await command(woken, { type: "stop" });
    expect(await wakeTask(woken.id)).toBe("pending");
    expect(await row(woken.id)).toMatchObject({
      status: "cancelled",
      completed: true,
    });
    expect(await reply(woken.threadId)).toContain(ENDINGS.cancelled.reason);
    // A step that finds Stop settles it instead of parking.
    await command(stepped, { type: "stop" });
    expect(await advanceOnce(stepped.worker, false)).toEqual({ state: "done" });
    expect(await row(stepped.id)).toMatchObject({
      status: "cancelled",
      completed: true,
    });
    // An expired task gets the time ending, as recovery would give it.
    await db().query(
      "UPDATE chat_runs SET deadline_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [expired.id],
    );
    expect(await advanceOnce(expired.worker, false)).toEqual({ state: "done" });
    expect(await row(expired.id)).toMatchObject({
      status: "blocked",
      completed: true,
    });
    expect(await reply(expired.threadId)).toContain(ENDINGS.time.reason);
    expect(api.start).not.toHaveBeenCalled();
    expect(api.resumeHook).not.toHaveBeenCalled();
    expect(await used()).toBe(DAILY_WORKFLOW_UNITS);
  });

  it("starts nothing when a start finds no unit, and settles or parks the claimed run", async () => {
    const later = await accept();
    await lastsPastMidnight(later.id);
    const soon = await accept();
    const { dispatchKey } = await row(later.id);
    onVercel();
    await setUsed(DAILY_WORKFLOW_UNITS);
    expect(await dispatchTask(later.id)).toBe(false);
    const parked = await row(later.id);
    expect(parked).toMatchObject({
      status: "waiting",
      message: ALLOWANCE_MESSAGE,
      workflowId: null,
      deliveryUntil: null,
      completed: false,
      attempts: 0,
    });
    expect(parked.dispatchKey).not.toBe(dispatchKey);
    expectParkedUntilMidnight(parked);
    // A 30-minute task would end before it could restart: it ends now, unless the test runs in
    // the half hour before 00:00 UTC, when its restart may still come first.
    expect(await dispatchTask(soon.id)).toBe(false);
    const ended = await row(soon.id);
    if (ended.midnight.getTime() - Date.now() > 31 * MINUTE) {
      expect(ended).toMatchObject({ status: "blocked", completed: true });
      expect(await reply(soon.threadId)).toContain(ENDINGS.allowance.reason);
    } else expect(["blocked", "waiting"]).toContain(ended.status);
    expect(api.start).not.toHaveBeenCalled();
    expect(await used()).toBe(DAILY_WORKFLOW_UNITS);
  });

  it("leaves a wake to the run's next step without a unit, keeping an owner wait frozen", async () => {
    const t = await begin();
    await lastsPastMidnight(t.id);
    await command(t, { type: "pause" });
    onVercel();
    await setUsed(DAILY_WORKFLOW_UNITS);
    expect(await wakeTask(t.id)).toBe("pending");
    expect(api.resumeHook).not.toHaveBeenCalled();
    await setUsed(DAILY_WORKFLOW_UNITS - 1);
    expect(await wakeTask(t.id)).toBe("woken");
    expect(api.resumeHook).toHaveBeenCalledExactlyOnceWith(
      taskHookToken(t.worker),
      "wake",
    );
    expect(await used()).toBe(DAILY_WORKFLOW_UNITS);

    // The paused run's next step parks it and keeps the pause and its 24 hours.
    const before = await row(t.id);
    expect(before.status).toBe("paused");
    expect(await advanceOnce(t.worker, false)).toEqual({ state: "done" });
    const parked = await row(t.id);
    expect(parked).toMatchObject({
      status: "paused",
      message: before.message,
      version: before.version,
      lastEvent: before.lastEvent,
      workflowId: null,
      completed: false,
    });
    expect(parked.dispatchKey).not.toBe(t.worker.dispatchKey);
    expectParkedUntilMidnight(parked);

    // Resuming dispatches it, which starts nothing and parks it as waiting.
    await command(t, { type: "resume" });
    expect(await wakeTask(t.id)).toBe("pending");
    expect(await row(t.id)).toMatchObject({
      status: "waiting",
      message: ALLOWANCE_MESSAGE,
      workflowId: null,
      completed: false,
    });
    expect(api.start).not.toHaveBeenCalled();
    expect(await used()).toBe(DAILY_WORKFLOW_UNITS);
  });

  it("refuses new tasks and follow-ups below the start reserve, charging nothing, and says so in usage", async () => {
    const t = await begin();
    const newcomer = await taskOwner();
    auth.mockResolvedValue({ userId: newcomer.userId });
    const access = async () => (await (await usage()).json()).tasks;
    const open = await access();
    expect(open).toBeDefined();
    expect(open.paused).toBeUndefined();
    const quota = async () => [
      (await getInferenceQuota(t.userId)).account.used,
      (await getInferenceQuota(newcomer.userId)).account.used,
    ];
    const charged = await quota();

    onVercel();
    await setUsed(DAILY_WORKFLOW_UNITS - START_RESERVE_UNITS + 1);
    const refused = await acceptRun(newcomer, randomUUID(), input).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(RunError);
    expect(refused).toMatchObject({ code: "exhausted" });
    const response = taskFailure(refused);
    expect(response.status).toBe(429);
    expect(response.headers.get("Cache-Control")).toBe(
      "private, no-store, no-transform",
    );
    expect(await response.json()).toEqual({
      error:
        "Background tasks have used today's allowance. Choose a quick reply, or try again after 00:00 UTC.",
      code: "exhausted",
    });
    await expect(
      command(t, { type: "queue_next", text: "Then check the totals." }),
    ).rejects.toMatchObject({ code: "exhausted" });
    expect(await quota()).toEqual(charged);
    expect(
      (
        await db().query(
          `SELECT count(*)::int AS n FROM chat_runs WHERE thread_id=$1
             OR (thread_id=$2 AND status='queued')`,
          [newcomer.threadId, t.threadId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(await used()).toBe(DAILY_WORKFLOW_UNITS - START_RESERVE_UNITS + 1);
    expect(await access()).toEqual({
      ...open,
      automatic: false,
      paused: "allowance",
    });

    // Closed starts take precedence.
    await db().query(
      "SELECT 1 FROM set_chat_task_controls(p_starts_open=>false)",
    );
    try {
      expect((await access()).paused).toBe("closed");
    } finally {
      await db().query(
        "SELECT 1 FROM set_chat_task_controls(p_starts_open=>true)",
      );
    }

    // With the reserve left, both are admitted again.
    await setUsed(DAILY_WORKFLOW_UNITS - START_RESERVE_UNITS);
    expect(await access()).toEqual(open);
    await command(t, { type: "queue_next", text: "Then check the totals." });
    expect(await acceptRun(newcomer, randomUUID(), input)).toMatchObject({
      duplicate: false,
    });
  });

  it("enforces nothing off Vercel, whatever the bucket says", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("CHAT_TASK_WORKFLOW_UNITS", "1");
    await setUsed(DAILY_WORKFLOW_UNITS + 10);
    const owner = await taskOwner();
    auth.mockResolvedValue({ userId: owner.userId });
    expect((await (await usage()).json()).tasks.paused).toBeUndefined();
    const accepted = await accept(owner);
    expect(await dispatchTask(accepted.id)).toBe(true);
    expect(api.start).toHaveBeenCalledTimes(1);
    const t = await begin();
    expect(await advanceOnce(t.worker, false)).toEqual({ state: "advance" });
    expect(await wakeTask(t.id)).toBe("woken");
    await command(t, { type: "queue_next", text: "Then check the totals." });
    expect(await used()).toBe(DAILY_WORKFLOW_UNITS + 10);
  });

  it("rechecks an owner wait hourly", async () => {
    const t = await begin();
    await command(t, { type: "pause" });
    expect(await advanceTask(t.worker)).toEqual({
      state: "sleep",
      delayMs: 60 * MINUTE,
    });
    expect(await advanceOnce(t.worker, false)).toEqual({
      state: "sleep",
      delayMs: 60 * MINUTE,
    });
  });
});
