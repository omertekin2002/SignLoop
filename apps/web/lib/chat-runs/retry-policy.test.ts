import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatDecisionAttempt } from "@repo/chat-engine/chat-decision";
import { EMPTY_USAGE } from "./budget";
import { retryDecision } from "./progress";
import { retryHint as researchRetryHint } from "./research";
import { nodeDraw } from "./retry-draw";
import {
  capacityWait,
  decisionHint,
  decisionRetryDelay,
  inlinePause,
  readRetryDelay,
  retryHint,
  retryPhaseFits,
  type Draw,
} from "./retry-policy";
import type { RunRow } from "./types";

// node:crypto's randomInt, as production calls it, unless a test fixes what it returns. Every call
// is recorded with its exact arguments, so a test can prove the policy keeps each call's arity.
const crypto = vi.hoisted(() => ({
  fixed: undefined as number | undefined,
  calls: [] as unknown[][],
}));
vi.mock("node:crypto", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:crypto")>();
  const draw = real.randomInt as (...args: unknown[]) => number;
  const randomInt = ((...args: unknown[]) => {
    crypto.calls.push(args);
    return crypto.fixed ?? draw(...args);
  }) as typeof real.randomInt;
  return { ...real, randomInt };
});

afterEach(() => {
  crypto.fixed = undefined;
  crypto.calls = [];
});

/** A draw that records each call's arguments and returns `value(args)`. */
function recording(value: (args: number[]) => number) {
  const calls: number[][] = [];
  const draw = ((...args: number[]) => {
    calls.push(args);
    return value(args);
  }) as Draw;
  return { draw, calls };
}

/** The arms suite's fixed-jitter draw: randomInt(max) is 0, randomInt(min, max) is min. */
const armsDraw = (args: number[]) => (args.length === 2 ? args[0]! : 0);
/** The specialists suite's `jitter = 0` draw: one-argument calls are 0, two-argument ones real. */
const specialistsDraw = (args: number[]) =>
  args.length === 2 ? args[0]! + ((args[1]! - args[0]!) >> 1) : 0;

const JITTERS = [0, 1, 250, 499, 500, 998, 999];
const HINTS = [0, 1, 999.5, 1500, 2000, 3999, 7000, 8001, 60_000, 89_000];

describe("decision retries", () => {
  it("equal today's 1000 · 2^retries + randomInt(1000) without a hint, with one one-argument draw", () => {
    for (const retries of [1, 2])
      for (const jitter of JITTERS) {
        const { draw, calls } = recording(() => jitter);
        expect(decisionRetryDelay(retries, draw)).toBe(
          1000 * 2 ** retries + jitter,
        );
        expect(calls).toEqual([[1000]]);
      }
    for (const value of [armsDraw, specialistsDraw]) {
      const { draw, calls } = recording(value);
      expect(decisionRetryDelay(1, draw)).toBe(2000);
      expect(decisionRetryDelay(2, draw)).toBe(4000);
      expect(calls).toEqual([[1000], [1000]]);
    }
  });

  it("wait for a usable hint, from the same draw, at most 90 s", () => {
    for (const retries of [1, 2])
      for (const hint of HINTS)
        for (const jitter of JITTERS) {
          const { draw, calls } = recording(() => jitter);
          expect(decisionRetryDelay(retries, draw, hint)).toBe(
            Math.min(90_000, Math.max(hint, 1000 * 2 ** retries) + jitter),
          );
          expect(calls).toEqual([[1000]]);
        }
    const { draw } = recording(() => 999);
    expect(decisionRetryDelay(1, draw, 600_000)).toBe(90_000);
    // Not a hint: the delay is today's.
    for (const hint of [-1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(decisionRetryDelay(1, recording(() => 7).draw, hint)).toBe(2007);
  });

  it("fall back to the hint-free delay of the same draw when the hinted one is not usable", () => {
    const seen: number[] = [];
    const { draw, calls } = recording(() => 400);
    const delay = decisionRetryDelay(2, draw, 7000, (ms) => {
      seen.push(ms);
      return false;
    });
    expect(delay).toBe(4400);
    expect(seen).toEqual([7400]);
    expect(calls).toEqual([[1000]]);
    // A hint below the backoff changes nothing, so nothing needs checking.
    expect(
      decisionRetryDelay(2, recording(() => 400).draw, 1000, () => {
        throw Error("unexpected check");
      }),
    ).toBe(4400);
  });
});

describe("read retries", () => {
  it("equal the serial and grouped ceil(max(hint, 2000 · 2^sent) + randomInt(1000))", () => {
    for (const sent of [0, 1, 2])
      for (const hint of HINTS)
        for (const jitter of JITTERS) {
          const { draw, calls } = recording(() => jitter);
          expect(readRetryDelay(sent, hint, draw)).toBe(
            Math.ceil(Math.max(hint, 2000 * 2 ** sent) + jitter),
          );
          expect(calls).toEqual([[1000]]);
        }
    for (const value of [armsDraw, specialistsDraw]) {
      const { draw, calls } = recording(value);
      expect(readRetryDelay(0, 0, draw)).toBe(2000);
      expect(readRetryDelay(1, 3000, draw)).toBe(4000);
      expect(readRetryDelay(1, 7000, draw)).toBe(7000);
      expect(calls).toEqual([[1000], [1000], [1000]]);
    }
  });

  it("equal the researchers' min(89_999, ceil(max(hint, 2000 · 2^(sends - 1)) + randomInt(1000)))", () => {
    for (const sends of [1, 2])
      for (const hint of [...HINTS, 89_000.4])
        for (const jitter of JITTERS) {
          const { draw, calls } = recording(() => jitter);
          expect(
            readRetryDelay(sends - 1, hint, draw, { capMs: 89_999 }),
          ).toBe(
            Math.min(
              89_999,
              Math.ceil(Math.max(hint, 2000 * 2 ** (sends - 1)) + jitter),
            ),
          );
          expect(calls).toEqual([[1000]]);
        }
    expect(
      readRetryDelay(1, 89_000, recording(() => 999).draw, { capMs: 89_999 }),
    ).toBe(89_999);
  });
});

describe("inline and capacity waits", () => {
  it("make today's two-argument calendar draw", () => {
    const { draw, calls } = recording((args) => args[0]! + 17);
    expect(inlinePause(draw)).toBe(817);
    expect(calls).toEqual([[800, 1_601]]);
    expect(inlinePause(recording(armsDraw).draw)).toBe(800);
  });

  it("equal today's randomInt(8_000, 15_001) for the first 32 seconds", () => {
    for (const waited of [0, 1, 8_000, 31_999, 32_000, 32_003, -5, Number.NaN])
      for (const drawn of [8_000, 11_234, 15_000]) {
        const { draw, calls } = recording(() => drawn);
        expect(capacityWait(draw, waited)).toBe(drawn);
        expect(calls).toEqual([[8_000, 15_001]]);
      }
    expect(capacityWait(recording(armsDraw).draw, 30_000)).toBe(8_000);
  });

  it("grow to a quarter of the time waited, at most 90 s", () => {
    const low = recording(() => 8_000).draw;
    expect(capacityWait(low, 32_004)).toBe(8_001);
    expect(capacityWait(low, 60_000)).toBe(15_000);
    expect(capacityWait(low, 120_000)).toBe(30_000);
    expect(capacityWait(low, 200_003)).toBe(50_000);
    expect(capacityWait(low, 360_000)).toBe(90_000);
    expect(capacityWait(low, 3_600_000)).toBe(90_000);
    // A draw above the grown wait still wins, so the wait never shrinks.
    expect(capacityWait(recording(() => 15_000).draw, 40_000)).toBe(15_000);
    // An hour of contention: about 40 wakes instead of about 300 at 8-15 s.
    let waited = 0;
    let wakes = 0;
    const mid = recording(() => 11_500).draw;
    while (waited < 3_600_000) {
      waited += capacityWait(mid, waited);
      wakes += 1;
    }
    expect(wakes).toBeLessThan(60);
  });
});

describe("provider delay hints", () => {
  const failed = (
    provider: string,
    model: string,
    retryAfterMs?: number,
  ): ChatDecisionAttempt => ({
    provider,
    model,
    outcome: "failed",
    failure: { provider, model, errorClass: "AI_APICallError", statusCode: 429 },
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });

  it("apply only to the candidate the retry calls", () => {
    const attempts = [
      failed("primary", "large", 7000),
      failed("fallback", "small", 3000),
    ];
    expect(decisionHint(attempts, { provider: "primary", model: "large" })).toBe(
      7000,
    );
    expect(
      decisionHint(attempts, { provider: "fallback", model: "small" }),
    ).toBe(3000);
    // Same provider, another model; another provider, same model; no candidate.
    expect(
      decisionHint(attempts, { provider: "primary", model: "small" }),
    ).toBeUndefined();
    expect(
      decisionHint(attempts, { provider: "other", model: "large" }),
    ).toBeUndefined();
    expect(decisionHint(attempts, undefined)).toBeUndefined();
    expect(decisionHint([], { provider: "primary", model: "large" })).toBe(
      undefined,
    );
  });

  it("take the largest failed hint of that candidate and ignore answers and unhinted failures", () => {
    const candidate = { provider: "primary", model: "large" };
    expect(
      decisionHint(
        [
          failed("primary", "large", 2000),
          failed("primary", "large"),
          failed("primary", "large", 9000),
          {
            provider: "primary",
            model: "large",
            outcome: "responded",
            retryAfterMs: 60_000,
          },
          failed("fallback", "small", 80_000),
        ],
        candidate,
      ),
    ).toBe(9000);
    expect(
      decisionHint([failed("primary", "large")], candidate),
    ).toBeUndefined();
  });
});

describe("retryDecision's phase fallback", () => {
  // A 30-minute budget keeps its last 3 minutes for verification and delivery.
  const RESERVE = 180_000;
  const run = (next: "decide" | "review", remainingMs: number, retries = 0) =>
    ({
      work: { next, retries },
      remainingMs,
      input: { budgetMinutes: 30 },
    }) as unknown as RunRow;

  it("uses a decision's hint only while the retry still starts in work time", () => {
    crypto.fixed = 500;
    expect(retryDecision(run("decide", 25 * 60_000), {}, false, 7000)).toMatchObject({
      status: "waiting",
      delayMs: 7500,
      work: { retries: 1 },
    });
    // 7.5 s would end in the delivery phase; the same draw's 2.5 s does not.
    expect(
      retryDecision(run("decide", RESERVE + 5_000), {}, false, 7000).delayMs,
    ).toBe(2500);
    expect(
      retryDecision(run("decide", RESERVE + 7_501), {}, false, 7000).delayMs,
    ).toBe(7500);
    expect(
      retryDecision(run("decide", RESERVE + 5_000, 1), {}, false, 7000)
        .delayMs,
    ).toBe(4500);
    expect(crypto.calls).toEqual([[1000], [1000], [1000], [1000]]);
  });

  it("lets a review's hint run into the delivery phase but not past expiry", () => {
    crypto.fixed = 500;
    expect(
      retryDecision(run("review", RESERVE + 5_000), {}, false, 7000),
    ).toMatchObject({ delayMs: 7500, message: "Retrying the independent check" });
    expect(retryDecision(run("review", 7_501), {}, false, 7000).delayMs).toBe(
      7500,
    );
    expect(retryDecision(run("review", 7_500), {}, false, 7000).delayMs).toBe(
      2500,
    );
  });

  it("checks a hint against the time left after the failed call, not when the step began", () => {
    crypto.fixed = 500;
    // 15 s past the reserve when the step began leaves room for a 7.5 s wait, but not after a
    // 10 s call: the wait would end 2.5 s into the delivery phase.
    expect(
      retryDecision(run("decide", RESERVE + 15_000), {}, false, 7000).delayMs,
    ).toBe(7500);
    expect(
      retryDecision(run("decide", RESERVE + 15_000), {}, false, 7000, 10_000)
        .delayMs,
    ).toBe(2500);
    expect(
      retryDecision(run("decide", RESERVE + 17_501), {}, false, 7000, 10_000)
        .delayMs,
    ).toBe(7500);
    // A review may wait into the delivery phase, but must start before expiry.
    expect(
      retryDecision(run("review", 17_501), {}, false, 7000, 10_000).delayMs,
    ).toBe(7500);
    expect(
      retryDecision(run("review", 17_501), {}, false, 7000, 10_001).delayMs,
    ).toBe(2500);
    // A negative or NaN elapsed time counts as none.
    for (const elapsed of [-60_000, Number.NaN])
      expect(
        retryDecision(run("decide", RESERVE + 7_501), {}, false, 7000, elapsed)
          .delayMs,
      ).toBe(7500);
    // Without a hint the elapsed time changes nothing: today's delay, one draw.
    crypto.calls = [];
    expect(
      retryDecision(run("decide", 1_000), {}, false, undefined, 600_000)
        .delayMs,
    ).toBe(2500);
    expect(crypto.calls).toEqual([[1000]]);
  });

  it("keeps today's delay, one draw and endings without a hint", () => {
    crypto.fixed = 321;
    // Today's delay applies whatever the phase, as before.
    expect(retryDecision(run("decide", 1_000), {}).delayMs).toBe(2321);
    expect(retryDecision(run("decide", 1_000, 1), {}).delayMs).toBe(4321);
    expect(crypto.calls).toEqual([[1000], [1000]]);
    crypto.calls = [];
    const usage = { ...EMPTY_USAGE, modelCalls: 1 };
    expect(retryDecision(run("decide", 1_000, 2), usage, false, 7000)).toEqual({
      work: {
        next: "finish",
        retries: 2,
        ending: {
          status: "blocked",
          reason: "The model could not produce a usable next step.",
        },
      },
      message: "The model could not produce a usable next step.",
      failure: true,
      usage,
    });
    expect(retryDecision(run("review", 1_000), {}, true, 7000).work).toEqual({
      next: "finish",
      retries: 0,
      ending: {
        status: "blocked",
        reason: "The independent reviewer could not verify every requirement.",
      },
    });
    expect(crypto.calls).toEqual([]);
  });

  it("phase rules: decisions need work time, reviews any time before expiry", () => {
    expect(retryPhaseFits("work", false)).toBe(true);
    expect(retryPhaseFits("delivery", false)).toBe(false);
    expect(retryPhaseFits("expired", false)).toBe(false);
    expect(retryPhaseFits("work", true)).toBe(true);
    expect(retryPhaseFits("delivery", true)).toBe(true);
    expect(retryPhaseFits("expired", true)).toBe(false);
  });
});

describe("nodeDraw", () => {
  it("calls node:crypto's randomInt with exactly the arguments it gets", () => {
    crypto.fixed = 3;
    expect(nodeDraw(1000)).toBe(3);
    expect(nodeDraw(800, 1_601)).toBe(3);
    expect(crypto.calls).toEqual([[1000], [800, 1_601]]);
    crypto.fixed = undefined;
    for (let i = 0; i < 50; i++) {
      const one = nodeDraw(1000);
      expect(Number.isInteger(one) && one >= 0 && one < 1000).toBe(true);
      const two = nodeDraw(8_000, 15_001);
      expect(Number.isInteger(two) && two >= 8_000 && two < 15_001).toBe(true);
    }
  });
});

describe("retryHint", () => {
  it("is the reader's hint research.ts has always exported", () => {
    expect(researchRetryHint).toBe(retryHint);
    const now = Date.UTC(2026, 11, 16);
    expect(retryHint(503, "7", now)).toBe(7000);
    expect(retryHint(429, null, now)).toBe(0);
    expect(retryHint(429, "89", now)).toBe(89_000);
    expect(retryHint(429, "90", now)).toBeUndefined();
    expect(retryHint(404, "1", now)).toBeUndefined();
  });
});
