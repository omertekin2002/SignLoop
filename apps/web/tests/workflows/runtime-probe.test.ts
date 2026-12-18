import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { waitForSleep } from "@workflow/vitest";
import { getRun, resumeHook, start } from "workflow/api";
import { getWorld } from "workflow/runtime";
import {
  hydrateResourceIO,
  observabilityRevivers,
} from "workflow/observability";
import { runtimeProbe, type ProbeMode } from "../../workflows/runtime-probe";
import { confirmWorkflowStart } from "../../lib/chat-runs/workflow-start";

function begin(token: string, mode: ProbeMode) {
  return confirmWorkflowStart(token, () =>
    start(runtimeProbe, [token, mode], { hook: { token, minRetention: "4h" } }),
  );
}

describe("compiled workflow runtime", () => {
  it("reuses the admitted run after duplicate delivery and a lost start response", async () => {
    const token = randomUUID();
    const first = await begin(token, "restart");
    expect(first.duplicate).toBe(false);
    const run = getRun(first.runId);
    const sleepId = await waitForSleep(run);
    expect(await begin(token, "restart")).toEqual({
      runId: first.runId,
      duplicate: true,
    });
    const lost = await confirmWorkflowStart(token, async () => {
      throw new Error("unconfirmed");
    });
    expect(lost).toEqual({ runId: first.runId, duplicate: true });
    await run.wakeUp({ correlationIds: [sleepId] });
    expect(await getRun(first.runId).returnValue).toMatchObject({
      ok: true,
      checks: 2,
    });
    expect(await begin(token, "restart")).toEqual(lost);

    const world = await getWorld();
    const { data } = await world.steps.list({
      runId: first.runId,
      resolveData: "all",
    });
    expect(data).toHaveLength(2);
    for (const step of data) {
      const hydrated = hydrateResourceIO(step, observabilityRevivers);
      expect(hydrated.output).toBe(true);
      expect(JSON.stringify(hydrated)).not.toMatch(
        /private-fixture|provider-detail/,
      );
    }
    const metadata = await world.events.list({
      runId: first.runId,
      resolveData: "all",
    });
    expect(
      JSON.stringify(
        metadata.data.map((event) =>
          hydrateResourceIO(event, observabilityRevivers),
        ),
      ),
    ).not.toMatch(/private-fixture|provider-detail/);
  });
  it("keeps a wake sent before the step registers its wait", async () => {
    const token = randomUUID();
    const { runId } = await begin(token, "wake");
    await resumeHook(token, "wake");
    expect(await getRun(runId).returnValue).toMatchObject({
      ok: true,
      checks: 2,
    });
  });
  it("moves across a real delayed wake without a client subscription", async () => {
    const { runId } = await begin(randomUUID(), "quick");
    const result = await getRun(runId).returnValue;
    expect(result).toMatchObject({
      ok: true,
      checks: 2,
      elapsedMs: expect.any(Number),
    });
    expect((result as { elapsedMs: number }).elapsedMs).toBeGreaterThanOrEqual(
      1400,
    );
  });
});
