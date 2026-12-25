import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { flushStorageDeletions, recoverTasks, keepLocalFenced } = vi.hoisted(() => ({
  flushStorageDeletions: vi.fn(),
  recoverTasks: vi.fn(),
  keepLocalFenced: vi.fn(),
}));

vi.mock("@/lib/storage-cleanup", () => ({ flushStorageDeletions }));
vi.mock("@/lib/chat-runs/dispatch", () => ({ recoverTasks }));
// Unified turns have their own sweep (lib/chat-turns/handoff.integration.test.ts).
vi.mock("@/lib/chat-turns/dispatch", () => ({
  recoverTurns: async () => ({ claimed: 0, started: 0, pruned: 0, backlog: 0, failed: false }),
  releaseFencedTurns: async () => {},
}));
vi.mock("@/lib/chat-runs/retirement", () => ({ keepLocalFenced }));
// The real comparison, observed: every header must reach it as two 32-byte digests.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

import { timingSafeEqual } from "node:crypto";
import { GET } from "@/app/api/cron/storage-cleanup/route";

const originalSecret = process.env.CRON_SECRET;
const noRecovery = { claimed: 0, started: 0 };
const cron = (authorization?: string) =>
  GET(
    new Request("http://localhost/api/cron/storage-cleanup", {
      headers: authorization ? { authorization } : {},
    }),
  );

beforeEach(() => {
  recoverTasks.mockResolvedValue({ ...noRecovery, failed: false });
});

afterEach(() => {
  if (originalSecret === undefined) {
    delete process.env.CRON_SECRET;
  } else {
    process.env.CRON_SECRET = originalSecret;
  }
  flushStorageDeletions.mockReset();
  recoverTasks.mockReset();
  keepLocalFenced.mockReset();
  vi.mocked(timingSafeEqual).mockClear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("storage cleanup cron", () => {
  it("rejects requests when the configured secret is missing or incorrect", async () => {
    delete process.env.CRON_SECRET;
    const request = new Request("http://localhost/api/cron/storage-cleanup");
    expect((await GET(request)).status).toBe(401);

    process.env.CRON_SECRET = "expected-secret";
    expect((await GET(request)).status).toBe(401);
    expect(
      (
        await GET(
          new Request("http://localhost/api/cron/storage-cleanup", {
            headers: { authorization: "Bearer wrong-secret" },
          }),
        )
      ).status,
    ).toBe(401);
    expect(flushStorageDeletions).not.toHaveBeenCalled();
    expect(recoverTasks).not.toHaveBeenCalled();
  });

  it("drains full batches and stops after a partial batch", async () => {
    process.env.CRON_SECRET = "expected-secret";
    flushStorageDeletions
      .mockResolvedValueOnce({ claimed: 20, completed: 19 })
      .mockResolvedValueOnce({ claimed: 3, completed: 3 });

    const response = await GET(
      new Request("http://localhost/api/cron/storage-cleanup", {
        headers: { authorization: "Bearer expected-secret" },
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      claimed: 23,
      completed: 22,
      batches: 2,
      moreMayRemain: false,
      recovery: noRecovery,
    });
    expect(flushStorageDeletions).toHaveBeenCalledTimes(2);
    expect(flushStorageDeletions).toHaveBeenCalledWith(20, { deadline: expect.any(Number) });
  });

  it("passes one absolute deadline to every batch and leaves time for settlement", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    process.env.CRON_SECRET = "expected-secret";
    flushStorageDeletions.mockImplementation((_limit, { deadline }) => new Promise((resolve) => {
      setTimeout(() => resolve({ claimed: 20, completed: 16 }), Math.min(230_000, deadline - Date.now()) + 5_000);
    }));

    const result = GET(new Request("http://localhost/api/cron/storage-cleanup", {
      headers: { authorization: "Bearer expected-secret" },
    }));
    await vi.advanceTimersByTimeAsync(245_000);
    const response = await result;
    expect(await response.json()).toEqual({
      claimed: 40,
      completed: 32,
      batches: 2,
      moreMayRemain: true,
      recovery: noRecovery,
    });
    expect(flushStorageDeletions.mock.calls).toEqual([
      [20, { deadline: 240_000 }],
      [20, { deadline: 240_000 }],
    ]);
    expect(Date.now()).toBeLessThan(300_000);
  });

  it("compares the whole header as two equal-length digests", async () => {
    process.env.CRON_SECRET = "expected-secret";
    flushStorageDeletions.mockResolvedValue({ claimed: 0, completed: 0 });
    for (const header of [
      "Bearer wrong-secret",
      "Bearer expected-secre",
      "Bearer expected-secret-and-more",
      "bearer expected-secret",
      "expected-secret",
    ])
      expect((await cron(header)).status).toBe(401);
    expect((await cron("Bearer expected-secret")).status).toBe(200);
    const compared = vi.mocked(timingSafeEqual).mock.calls;
    expect(compared).toHaveLength(6);
    for (const [given, expected] of compared) {
      expect(given.byteLength).toBe(32);
      expect(expected.byteLength).toBe(32);
    }
    expect(flushStorageDeletions).toHaveBeenCalledTimes(1);
    expect(recoverTasks).toHaveBeenCalledTimes(1);
  });
});

describe("daily chat task recovery", () => {
  beforeEach(() => {
    process.env.CRON_SECRET = "expected-secret";
    flushStorageDeletions.mockResolvedValue({ claimed: 0, completed: 0 });
  });

  it("runs the recovery sweep within its own budget and reports its counts only", async () => {
    recoverTasks.mockResolvedValue({ claimed: 3, started: 2, failed: true });
    const response = await cron("Bearer expected-secret");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      claimed: 0,
      completed: 0,
      batches: 1,
      moreMayRemain: false,
      recovery: { claimed: 3, started: 2 },
    });
    expect(recoverTasks.mock.calls).toEqual([
      [{ maxRuns: 64, claimMs: 60_000, returnMs: 120_000 }],
    ]);
    // It returns long before storage cleanup's 240-second deadline.
    expect(recoverTasks.mock.calls[0]![0].returnMs).toBeLessThan(240_000);
  });

  it("starts the sweep beside storage cleanup and answers once both finish", async () => {
    let sweepStarted!: () => void;
    const sweeping = new Promise<void>((resolve) => (sweepStarted = resolve));
    // Storage cleanup finishes only once the sweep has started beside it.
    flushStorageDeletions.mockImplementation(async () => {
      await Promise.race([
        sweeping,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("The sweep waited for storage cleanup.")), 2_000),
        ),
      ]);
      return { claimed: 1, completed: 1 };
    });
    let swept = false;
    recoverTasks.mockImplementation(async () => {
      sweepStarted();
      await new Promise((resolve) => setTimeout(resolve, 20));
      swept = true;
      return { claimed: 1, started: 1, failed: false };
    });
    const response = await cron("Bearer expected-secret");
    expect(swept).toBe(true);
    expect(await response.json()).toEqual({
      claimed: 1,
      completed: 1,
      batches: 1,
      moreMayRemain: false,
      recovery: { claimed: 1, started: 1 },
    });
  });

  it("leaves storage cleanup unchanged when the sweep cannot run", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    recoverTasks.mockRejectedValue(new Error("private-module-detail"));
    const response = await cron("Bearer expected-secret");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      claimed: 0,
      completed: 0,
      batches: 1,
      moreMayRemain: false,
      recovery: noRecovery,
    });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("private");
  });

  it("still fails on a storage error, after the sweep has finished", async () => {
    let swept = false;
    flushStorageDeletions.mockRejectedValue(new Error("storage outage"));
    recoverTasks.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      swept = true;
      return { claimed: 1, started: 1, failed: false };
    });
    await expect(cron("Bearer expected-secret")).rejects.toThrow("storage outage");
    expect(swept).toBe(true);
  });
});

describe("production's local worker fence", () => {
  beforeEach(() => {
    process.env.CRON_SECRET = "expected-secret";
    flushStorageDeletions.mockResolvedValue({ claimed: 0, completed: 0 });
    keepLocalFenced.mockResolvedValue(false);
  });

  it("keeps local workers fenced on production with its own deployment ID, after the sweep", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_production123");
    const order: string[] = [];
    recoverTasks.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("sweep");
      return { claimed: 1, started: 1, failed: false };
    });
    keepLocalFenced.mockImplementation(async () => {
      order.push("fence");
      return true;
    });
    const response = await cron("Bearer expected-secret");
    expect(response.status).toBe(200);
    expect(keepLocalFenced).toHaveBeenCalledExactlyOnceWith();
    expect(order).toEqual(["sweep", "fence"]);
    // The answer stays the same shape.
    expect(await response.json()).toEqual({
      claimed: 0,
      completed: 0,
      batches: 1,
      moreMayRemain: false,
      recovery: { claimed: 1, started: 1 },
    });
  });

  it.each([
    ["a preview", "preview", "dpl_preview123"],
    ["development", "development", "dpl_dev123"],
    ["a machine outside Vercel", undefined, undefined],
  ])("fences nothing on %s", async (_, environment, deployment) => {
    vi.stubEnv("VERCEL_ENV", environment);
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", deployment);
    expect((await cron("Bearer expected-secret")).status).toBe(200);
    expect(keepLocalFenced).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["malformed", "dpl with spaces"],
  ])("fences nothing when production's deployment ID is %s, since production would claim as local", async (_, deployment) => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", deployment);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await cron("Bearer expected-secret");
    expect(response.status).toBe(200);
    expect(keepLocalFenced).not.toHaveBeenCalled();
    expect(errors.mock.calls).toEqual([["Task worker identity unavailable."]]);
  });

  it("leaves the call unchanged when the fence cannot be written", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_production123");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    keepLocalFenced.mockRejectedValue(new Error("private-database-detail"));
    const response = await cron("Bearer expected-secret");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ recovery: noRecovery });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("private");
  });
});
