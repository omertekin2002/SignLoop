import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chatTask,
  TASK_SLEEP_CAP_MS as WORKFLOW_SLEEP_CAP_MS,
} from "@/workflows/chat-task";
import { LEASE_SECONDS } from "./operations";
import {
  STEP_FAILURE_DELAYS_MS,
  stepFailureDelay,
  TASK_SLEEP_CAP_MS,
} from "./schedule-policy";

// chatTask runs here as a plain function: the Workflow primitives are replaced, every step fails,
// and each sleep is recorded.
const workflow = vi.hoisted(() => ({ slept: [] as number[] }));
vi.mock("workflow", () => ({
  createHook: () => ({ then: () => new Promise<never>(() => {}) }),
  getWorkflowMetadata: () => ({ workflowRunId: "wrun_test" }),
  sleep: async (ms: number) => {
    workflow.slept.push(ms);
  },
}));
vi.mock("./dispatch", () => ({
  advanceOnce: async () => ({ state: "failed" }),
  handoffTask: async () => false,
}));

afterEach(() => {
  workflow.slept = [];
  vi.restoreAllMocks();
});

/** A small seeded generator in [0, 1), standing in for a Workflow run's seeded Math.random. */
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every delay one Workflow run takes before it releases its generation. */
function delays(random: () => number) {
  const out: number[] = [];
  for (let failures = 0; ; failures++) {
    const delay = stepFailureDelay(failures, random);
    if (delay === undefined) return out;
    out.push(delay);
  }
}

describe("stepFailureDelay", () => {
  it("waits three times, 5, 30 and 120 s at least, then releases the run", () => {
    expect(STEP_FAILURE_DELAYS_MS).toEqual([5_000, 30_000, 120_000]);
    expect(delays(() => 0)).toEqual([5_000, 30_000, 120_000]);
    expect(stepFailureDelay(3, () => 0)).toBeUndefined();
    expect(stepFailureDelay(-1, () => 0)).toBeUndefined();
  });

  it("sums above a worker lease even with no jitter, so a lost attempt has expired before the last try", () => {
    const shortest = delays(() => 0).reduce((sum, ms) => sum + ms, 0);
    expect(shortest).toBe(155_000);
    expect(shortest).toBeGreaterThan(LEASE_SECONDS * 1000);
    expect(LEASE_SECONDS * 1000).toBe(120_000);
  });

  it("adds at most 20 % jitter", () => {
    for (const drawn of [0, 0.1, 0.5, 0.75, 0.999_999_999, 1, 7, -3, Number.NaN])
      for (const [failures, base] of STEP_FAILURE_DELAYS_MS.entries()) {
        const delay = stepFailureDelay(failures, () => drawn)!;
        expect(Number.isInteger(delay)).toBe(true);
        expect(delay).toBeGreaterThanOrEqual(base);
        expect(delay).toBeLessThanOrEqual(base * 1.2);
      }
    expect(stepFailureDelay(0, () => 0.5)).toBe(5_500);
    expect(stepFailureDelay(1, () => 0.5)).toBe(33_000);
    expect(stepFailureDelay(2, () => 0.999_999_999)).toBe(143_999);
    for (let seed = 0; seed < 200; seed++)
      for (const [failures, delay] of delays(seeded(seed)).entries())
        expect(delay / STEP_FAILURE_DELAYS_MS[failures]!).toBeLessThanOrEqual(1.2);
  });

  it("is deterministic for a seeded random, drawing only when it returns a delay", () => {
    for (const seed of [1, 42, 20261216]) {
      const first = delays(seeded(seed));
      expect(delays(seeded(seed))).toEqual(first);
      expect(first).toHaveLength(3);
    }
    expect(delays(seeded(1))).not.toEqual(delays(seeded(2)));
    let draws = 0;
    const counted = () => {
      draws += 1;
      return 0.3;
    };
    delays(counted);
    expect(draws).toBe(3);
  });
});

describe("chatTask's failed steps", () => {
  const dispatch = {
    id: "3f2c1b0a-9e8d-4c7b-8a69-5d4e3f2a1b0c",
    dispatchKey: "key",
  } as Parameters<typeof chatTask>[0];

  it("wait the jittered policy delays drawn from the run's Math.random, then release", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    expect(await chatTask(dispatch)).toEqual({ ended: "released" });
    expect(workflow.slept).toEqual([5_500, 33_000, 132_000]);
    expect(Math.random).toHaveBeenCalledTimes(3);
  });

  it("wait exactly the base delays when the draw is 0", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(await chatTask(dispatch)).toEqual({ ended: "released" });
    expect(workflow.slept).toEqual([...STEP_FAILURE_DELAYS_MS]);
  });
});

describe("schedule-policy.ts", () => {
  it("imports nothing, so the Workflow bundle can load it", () => {
    const source = readFileSync(
      new URL("./schedule-policy.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/^\s*import\b/m);
    expect(source).not.toMatch(/\bfrom\s+["']/);
    expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
  });

  it("holds the Workflow's sleep cap, which chat-task.ts re-exports for dispatch.ts", () => {
    expect(WORKFLOW_SLEEP_CAP_MS).toBe(TASK_SLEEP_CAP_MS);
    expect(Number.isSafeInteger(TASK_SLEEP_CAP_MS)).toBe(true);
  });
});
