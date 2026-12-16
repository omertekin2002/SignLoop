import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { getHookByToken, getRun, start } from "workflow/api";
import { HookConflictError, RunExpiredError } from "workflow/errors";
import { getWorld } from "workflow/runtime";
import { chatTask, taskHookToken } from "../../workflows/chat-task";
import {
  TASK_START_RETENTION,
  taskStartOptions,
} from "../../lib/chat-runs/dispatch";
import { confirmWorkflowStart } from "../../lib/chat-runs/workflow-start";

const HOUR_MS = 3_600_000;

/** Polls the run's metadata, which retention 0 keeps, until it ends. */
async function ended(runId: string) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    const status = await getRun(runId).status;
    if (status !== "pending" && status !== "running") return status;
    await delay(100);
  }
  throw Error("The task run did not end.");
}

// The compiled chatTask on the local World, with dispatch.ts's own start
// options. No database, model or network.
describe("chat task start retention", () => {
  it("purges an ended run's payloads and still refuses a duplicate start for its token", async () => {
    // An ID that is not a UUID makes advanceOnce answer "done" at the first
    // step without touching the database, so the run ends as a finished task's
    // scheduler does.
    const dispatch = { id: "retention-probe", dispatchKey: randomUUID() };
    const token = taskHookToken(dispatch);
    expect(TASK_START_RETENTION).toBe("4h");
    expect(taskStartOptions(token)).toEqual({
      hook: { token, minRetention: "4h" },
      experimental_retention: 0,
    });
    const begin = () =>
      confirmWorkflowStart(token, () =>
        start(chatTask, [dispatch, 0], taskStartOptions(token)),
      );

    const first = await begin();
    expect(first.duplicate).toBe(false);
    const startedAt = Date.now();
    expect(await ended(first.runId)).toBe("completed");

    // Purged: the run stays listed, but its input, output and every step's
    // payloads are gone, and its result reads as expired.
    const world = await getWorld();
    const run = await world.runs.get(first.runId, { resolveData: "all" });
    expect(run.status).toBe("completed");
    expect(run.attributes).toMatchObject({ $retention: "0" });
    expect(run.input).toBeUndefined();
    expect(run.output).toBeUndefined();
    await expect(getRun(first.runId).returnValue).rejects.toSatisfy(
      RunExpiredError.is,
    );
    const steps = await world.steps.list({
      runId: first.runId,
      resolveData: "all",
    });
    expect(steps.data.length).toBeGreaterThan(0);
    for (const step of steps.data) {
      expect(step.status).toBe("completed");
      expect(step.input).toBeUndefined();
      expect(step.output).toBeUndefined();
    }
    // Only the start Hook's token still names the dispatch generation.
    const events = await world.events.list({
      runId: first.runId,
      resolveData: "all",
    });
    expect(events.data.length).toBeGreaterThan(0);
    const kept = JSON.stringify([run, steps.data, events.data]).replaceAll(
      token,
      "[token]",
    );
    expect(kept).not.toContain(dispatch.id);
    expect(kept).not.toContain(dispatch.dispatchKey);

    // The token stays held for TASK_START_RETENTION after the run ended, so a
    // delayed duplicate start finds the ended run instead of starting another.
    expect((await getHookByToken(token)).runId).toBe(first.runId);
    const hook = await world.hooks.getByToken(token);
    expect(hook.runId).toBe(first.runId);
    expect(hook.tokenRetentionUntil?.getTime()).toBeGreaterThanOrEqual(
      startedAt + 4 * HOUR_MS - 60_000,
    );
    expect(hook.tokenRetentionUntil?.getTime()).toBeLessThanOrEqual(
      Date.now() + 4 * HOUR_MS,
    );
    await expect(
      start(chatTask, [dispatch, 0], taskStartOptions(token)),
    ).rejects.toSatisfy(
      (error) =>
        HookConflictError.is(error) && error.conflictingRunId === first.runId,
    );
    expect(await begin()).toEqual({ runId: first.runId, duplicate: true });
    const runs = await world.runs.list({
      workflowName: run.workflowName,
      pagination: { limit: 100 },
    });
    expect(runs.data.map((listed) => listed.runId)).toEqual([first.runId]);
  });
});
