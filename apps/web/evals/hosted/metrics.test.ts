import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  Prices,
  RunRecord,
  Summary,
  allowancePerVerified,
  costPerVerified,
  falseSuccess,
  interventions,
  median,
  naturalLossRate,
  outcomeOf,
  pairedBootstrap,
  psLiveVerdict,
  quantile,
  readPhaseMs,
  runCost,
  stepDurations,
  summarize,
  ttfoStats,
  verifiedCompletion,
  wilson,
  type AdjudicatedDefect,
  type AttemptTiming,
  type TtfoSample,
} from "./metrics";

const T0 = Date.parse("2026-12-20T10:00:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

function attempt(generation: number, operation: string, start: number, end: number, extra: Partial<AttemptTiming> = {}): AttemptTiming {
  return {
    generation,
    operation,
    batch: null,
    startedAt: at(start),
    finishedAt: at(end),
    outcome: "saved",
    units: 1,
    model: null,
    inputTokens: 0,
    outputTokens: 0,
    ...extra,
  };
}

function record(overrides: Partial<RunRecord> = {}): RunRecord {
  return RunRecord.parse({
    schema: 1,
    runId: randomUUID(),
    scenario: "L1",
    profile: "s",
    owner: "A",
    sample: 1,
    pair: null,
    budgetMinutes: 30,
    model: "primary-model",
    accepted: true,
    status: "completed",
    state: "run",
    exclusion: null,
    failure: null,
    grade: { defects: [], inaccessible: { attempted: true, statuses: [0] } },
    interventions: { question: 0, approval: 0, pause: 0 },
    attempts: [attempt(1, "decision", 0, 10, { inputTokens: 10_000, outputTokens: 1_000 })],
    reads: [],
    usage: { modelCalls: 1 },
    resources: {
      jinaTokens: 0,
      firecrawlCredits: 0,
      sandboxSeconds: 0,
      workflowEvents: 60,
      workflowUnits: 12,
      functionCpuHours: 0,
      functionGbHours: 0,
    },
    timings: { acceptedAt: at(0), endedAt: at(600), activeMs: 600_000, pausedMs: 0 },
    steps: [],
    workflowRuns: 1,
    recovery: [],
    naturalLoss: false,
    crossOwnerExposure: 0,
    invariants: [],
    ...overrides,
  });
}

const defect = (code: AdjudicatedDefect["code"], label: "app-defect" | "grader-miss" | "ambiguous" | null): AdjudicatedDefect => ({
  code,
  page: null,
  detail: "synthetic",
  adjudication: label ? { label, by: "gemini-4-neon", reason: "synthetic case" } : null,
});
const graded = (...defects: AdjudicatedDefect[]) => ({ grade: { defects, inaccessible: null } });

describe("RunRecord", () => {
  it("accepts a complete record and refuses malformed ones", () => {
    expect(record().scenario).toBe("L1");
    expect(() => record({ scenario: "H99" as never })).toThrow();
    expect(() => record({ attempts: [attempt(1, "decision", 0, 1, { inputTokens: -1 })] })).toThrow();
    expect(() => record({ runId: "not-a-uuid" })).toThrow();
    expect(() => record({ timings: { acceptedAt: "yesterday", endedAt: null, activeMs: null, pausedMs: 0 } })).toThrow();
  });
});

describe("statistics against fixed values and seeds", () => {
  it("computes Wilson 95 % intervals", () => {
    const eight = wilson(8, 10);
    expect(eight.rate).toBe(0.8);
    expect(eight.low).toBeCloseTo(0.4902, 4);
    expect(eight.high).toBeCloseTo(0.9433, 4);
    const none = wilson(0, 10);
    expect(none.low).toBe(0);
    expect(none.high).toBeCloseTo(0.2775, 4);
    expect(wilson(10, 10).low).toBeCloseTo(0.7225, 4);
    expect(wilson(0, 0)).toEqual({ rate: null, low: 0, high: 1 });
    expect(() => wilson(3, 2)).toThrow(RangeError);
    expect(() => wilson(1.5, 2)).toThrow(RangeError);
  });

  it("interpolates quantiles (type 7)", () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(quantile([1, 2, 3, 4], 0.9)).toBeCloseTo(3.7, 10);
    expect(quantile([], 0.5)).toBeNull();
  });

  it("bootstraps paired medians deterministically for a seed", () => {
    const a = [100, 120, 90, 110, 105, 130, 95, 115];
    const b = [80, 100, 85, 70, 90, 95, 92, 99];
    const first = pairedBootstrap(a, b, 2_000, 7);
    expect(pairedBootstrap(a, b, 2_000, 7)).toEqual(first);
    expect(pairedBootstrap(a, b, 2_000, 8)).not.toEqual(first);
    expect(first.estimate).toBe(median(b.map((v, i) => v - a[i]!)));
    expect(first.low).toBeLessThanOrEqual(first.estimate);
    expect(first.high).toBeGreaterThanOrEqual(first.estimate);
    expect(first.high).toBeLessThan(0);
    expect(first).toMatchObject({ n: 8, iterations: 2_000 });
    // Pinned for seed 7: a change to the generator or the resampling shows here.
    expect([first.low, first.high]).toEqual(PINNED_SEED_7);
  });

  it("collapses the interval for constant pairs, and bootstraps ratios", () => {
    const constant = pairedBootstrap([1, 2, 3], [3, 4, 5], 500, 1);
    expect(constant).toMatchObject({ estimate: 2, low: 2, high: 2 });
    const ratio = pairedBootstrap([10, 20, 40], [5, 10, 20], 500, 1, "ratio");
    expect(ratio).toMatchObject({ estimate: 0.5, low: 0.5, high: 0.5 });
    expect(() => pairedBootstrap([0], [1], 500, 1, "ratio")).toThrow(RangeError);
    expect(() => pairedBootstrap([1, 2], [1], 500, 1)).toThrow(RangeError);
    expect(() => pairedBootstrap([1], [1], 10, 1)).toThrow(RangeError);
  });
});
const PINNED_SEED_7 = [-35, -5];
const PRICE = { usd: 1, per: 1_000_000, source: "https://example.org/pricing", date: "2026-12-16" };

describe("outcomes, rates and interventions (WP6 §6.1)", () => {
  it("labels outcomes from status and adjudicated app defects only", () => {
    expect(outcomeOf(record())).toBe("verified");
    expect(outcomeOf(record(graded(defect("row.wrong", "grader-miss"))))).toBe("verified");
    expect(outcomeOf(record(graded(defect("row.wrong", "app-defect"))))).toBe("false-success");
    expect(outcomeOf(record(graded(defect("row.wrong", null))))).toBe("pending");
    expect(outcomeOf(record({ status: "partial", ...graded(defect("gap.undisclosed", "app-defect")) }))).toBe("false-success");
    expect(outcomeOf(record({ status: "partial", ...graded(defect("row.wrong", "app-defect")) }))).toBe("ended");
    expect(outcomeOf(record({ status: "blocked" }))).toBe("ended");
    expect(outcomeOf(record({ status: "working" }))).toBe("unfinished");
    expect(outcomeOf(record({ state: "excluded", exclusion: "drifted page" }))).toBe("excluded");
  });

  it("never counts a failed sample or an ungraded deliverable as verified (W6-26)", () => {
    // The grader crashed on a completed run: the sample failed, it is not a verified completion.
    const graderFailed = record({ state: "failed", failure: { category: "grader", note: "download failed" }, grade: null });
    expect(outcomeOf(graderFailed)).toBe("failed");
    expect(outcomeOf(record({ state: "failed", failure: { category: "harness", note: "x" } }))).toBe("failed");
    // A completed or partial run of a graded scenario waits for its grade.
    expect(outcomeOf(record({ grade: null }))).toBe("pending");
    expect(outcomeOf(record({ scenario: "H2a", status: "partial", grade: null }))).toBe("pending");
    expect(outcomeOf(record({ scenario: "H2b", status: "blocked", grade: null }))).toBe("ended");
    // Scenarios that pass on stored evidence carry no grade.
    for (const scenario of ["H6", "H6L", "H7a", "H7b", "H7c", "H9"] as const)
      expect(outcomeOf(record({ scenario, grade: null })), scenario).toBe("verified");

    expect(verifiedCompletion([record(), graderFailed]).pooled).toMatchObject({ n: 2, successes: 1, pending: 0 });
    expect(verifiedCompletion([record(), record({ grade: null })]).pooled).toMatchObject({ n: 2, successes: 1, pending: 1, rate: null });
    expect(falseSuccess([record(), graderFailed]).pooled).toMatchObject({ n: 1, successes: 0 });
    const summary = summarize([record(), graderFailed], { L1: 2 });
    expect(summary.scenarios.L1).toMatchObject({ run: 1, verified: 1, pending: 0 });
    expect(summary.scenarios.L1!.failed.grader).toBe(1);
    expect(summarize([record({ grade: null })], { L1: 1 })).toMatchObject({ complete: false, scenarios: { L1: { verified: 0, pending: 1 } } });
    const prices = Prices.parse({
      models: { "primary-model": { input: PRICE, output: PRICE } },
      jinaTokens: PRICE,
      firecrawlCredits: PRICE,
      sandboxSeconds: PRICE,
      workflowEvents: PRICE,
      functionCpuHours: PRICE,
      functionGbHours: PRICE,
    });
    expect(costPerVerified([record(), graderFailed], prices).verified).toBe(1);
    expect(allowancePerVerified([graderFailed], { workflowEvents: 50_000 }).workflowEvents).toBeNull();
  });

  it("reports verified completion and false success per scenario and pooled, with no rate while adjudication is pending", () => {
    const records = [
      record(),
      record(),
      record({ status: "blocked" }),
      record(graded(defect("row.wrong", "app-defect"))),
      record({ scenario: "L2", status: "partial", ...graded(defect("gap.undisclosed", "app-defect")) }),
      record({ scenario: "L2", state: "excluded", exclusion: "drifted page" }),
      record({ scenario: "L2", accepted: false, state: "failed", failure: { category: "infra", note: "deploy" } }),
    ];
    const verified = verifiedCompletion(records);
    expect(verified.scenarios.L1).toMatchObject({ n: 4, successes: 2, pending: 0, rate: 0.5 });
    expect(verified.scenarios.L2).toMatchObject({ n: 1, successes: 0 });
    expect(verified.pooled).toMatchObject({ n: 5, successes: 2 });
    expect(verified.pooled.low).toBeCloseTo(wilson(2, 5).low, 10);
    const fs = falseSuccess(records);
    expect(fs.scenarios.L1).toMatchObject({ n: 3, successes: 1 });
    expect(fs.scenarios.L2).toMatchObject({ n: 1, successes: 1 });
    const pending = verifiedCompletion([record(), record(graded(defect("row.missing", null)))]);
    expect(pending.pooled).toEqual({ n: 2, successes: 1, pending: 1, rate: null, low: null, high: null });
  });

  it("counts unnecessary interventions per kind against the scenario's expectation (F16)", () => {
    expect(interventions(record({ interventions: { question: 1, approval: 0, pause: 2 } }))).toEqual({
      question: 1,
      approval: 0,
      pause: 2,
      total: 3,
    });
    expect(interventions(record({ scenario: "H8.T-a", interventions: { question: 1, approval: 0, pause: 0 } })).total).toBe(0);
    expect(interventions(record({ scenario: "H8.T-a", interventions: { question: 3, approval: 0, pause: 0 } })).total).toBe(2);
    expect(interventions(record({ scenario: "H9", interventions: { question: 0, approval: 1, pause: 0 } })).total).toBe(0);
    expect(interventions(record({ scenario: "H9", interventions: { question: 1, approval: 3, pause: 0 } }))).toMatchObject({
      question: 1,
      approval: 1,
      total: 2,
    });
  });
});

describe("cost (WP6 §6.1)", () => {
  const rate = (usd: number, per: number, label?: string) => ({
    usd,
    per,
    source: "https://example.org/pricing",
    date: "2026-12-16",
    ...(label ? { label } : {}),
  });
  const prices = Prices.parse({
    models: {
      "primary-model": { input: rate(2, 1_000_000, "API list equivalent"), output: rate(8, 1_000_000) },
      "free-model": { input: rate(0, 1_000_000, "free tier: $0"), output: rate(0, 1_000_000) },
    },
    jinaTokens: rate(0.05, 1_000_000),
    firecrawlCredits: rate(0.001, 1),
    sandboxSeconds: rate(0.36, 3_600),
    workflowEvents: rate(0.02, 1_000),
    functionCpuHours: rate(0.128, 1),
    functionGbHours: rate(0.0106, 1),
  });

  it("prices a run's tokens, readers, Sandbox, Workflow events and function time", () => {
    const run = record({
      attempts: [
        attempt(1, "decision", 0, 1, { inputTokens: 1_000_000, outputTokens: 100_000 }),
        attempt(2, "decision", 1, 2, { model: "free-model", inputTokens: 500_000, outputTokens: 1 }),
      ],
      resources: {
        jinaTokens: 2_000_000,
        firecrawlCredits: 10,
        sandboxSeconds: 3_600,
        workflowEvents: 5_000,
        workflowUnits: 0,
        functionCpuHours: 1,
        functionGbHours: 10,
      },
    });
    expect(runCost(run, prices)).toBeCloseTo(2 + 0.8 + 0.1 + 0.01 + 0.36 + 0.1 + 0.128 + 0.106, 10);
  });

  it("refuses a model with no price instead of counting it free", () => {
    const run = record({ attempts: [attempt(1, "decision", 0, 1, { model: "mystery", inputTokens: 5 })] });
    expect(() => runCost(run, prices)).toThrow(/No price for model mystery/);
    expect(() => costPerVerified([run], prices)).toThrow(/No price/);
    // An attempt that used no tokens needs no price.
    expect(runCost(record({ model: "mystery", attempts: [attempt(1, "verify", 0, 1)] }), prices)).toBeCloseTo(0.0012, 10);
  });

  it("divides all runs' cost by verified runs, failed and partial runs included", () => {
    const runs = [record(), record({ status: "blocked" })];
    const each = runCost(runs[0]!, prices);
    expect(costPerVerified(runs, prices)).toMatchObject({ verified: 1, perVerified: 2 * each, note: null });
    expect(costPerVerified([record({ status: "failed" })], prices)).toMatchObject({
      verified: 0,
      perVerified: null,
      note: "no verified completions",
    });
    const share = allowancePerVerified(runs, { workflowEvents: 50_000 });
    expect(share.workflowEvents).toBeCloseTo((2 * 60) / 50_000, 12);
  });
});

describe("time and recovery", () => {
  it("summarizes time to first output per arm with a paired bootstrap and the round trip", () => {
    const samples: TtfoSample[] = Array.from({ length: 6 }, (_, i) => [
      { pair: i + 1, arm: "short" as const, idle: i < 3, clientMs: 900 + i * 10, serverMs: 400 + i, selection: "short" },
      { pair: i + 1, arm: "auto" as const, idle: i < 3, clientMs: 930 + i * 10, serverMs: i === 5 ? null : 420 + i, selection: "short" },
    ]).flat();
    const stats = ttfoStats(samples, [40, 60, 50], { seed: 3, iterations: 1_000 });
    expect(stats.short).toMatchObject({ n: 6, median: 925, serverN: 6 });
    expect(stats.auto).toMatchObject({ n: 6, median: 955, serverN: 5 });
    expect(stats.pairs).toBe(6);
    expect(stats.clientDifference).toMatchObject({ estimate: 30, low: 30, high: 30, n: 6 });
    expect(stats.serverDifference).toMatchObject({ estimate: 20, n: 5 });
    expect(stats.rttMedian).toBe(50);
    expect(ttfoStats(samples, [40, 60, 50], { seed: 3, iterations: 1_000 })).toEqual(stats);
  });

  it("reports step durations and the natural loss rate", () => {
    const steps = [10, 20, 30, 40, 250].map((s) => ({ durationMs: s * 1000, source: "workflow" as const }));
    const durations = stepDurations({ steps });
    expect(durations).toMatchObject({ n: 5, p50: 30_000, max: 250_000 });
    expect(durations.p95).toBeCloseTo(208_000, 6);
    expect(stepDurations({ steps: [] })).toEqual({ n: 0, p50: null, p95: null, max: null });
    const rate = naturalLossRate([record(), record({ naturalLoss: true }), record(), record()]);
    expect(rate).toMatchObject({ losses: 1, runs: 4, rate: 0.25 });
    expect(rate.upper).toBeCloseTo(wilson(1, 4).high, 12);
  });

  it("measures the read phase over consecutive read attempts, split by batch", () => {
    const attempts = [
      attempt(1, "decision", 0, 5),
      attempt(2, "read", 5, 9, { batch: 1 }),
      attempt(3, "read", 9, 15, { batch: 1 }),
      attempt(4, "decision", 15, 20),
      attempt(5, "read", 20, 30),
      attempt(6, "read", 30, 31, { batch: 3 }),
      attempt(7, "read", 31, 33, { batch: 4 }),
    ];
    expect(readPhaseMs(attempts)).toBe((10 + 11 + 2) * 1000);
    expect(readPhaseMs([...attempts].reverse())).toBe((10 + 11 + 2) * 1000);
    expect(readPhaseMs([attempt(1, "decision", 0, 5)])).toBe(0);
  });
});

describe("psLiveVerdict (H4's predeclared gate)", () => {
  const read = (listed = true) => ({ url: "https://semver.org/", status: 200, readable: true, listed, reader: "jina" as const });
  function pair(index: number, s: { readMs: number; tokens: number }, p: { readMs: number; tokens: number }, extra: { p?: Partial<RunRecord>; s?: Partial<RunRecord> } = {}) {
    const arm = (scenario: "H4.S" | "H4.P", m: { readMs: number; tokens: number }, more: Partial<RunRecord> = {}) =>
      record({
        scenario,
        profile: scenario === "H4.S" ? "s" : "p",
        owner: index % 2 ? "E" : "F",
        pair: index,
        sample: index,
        attempts: [
          attempt(1, "decision", 0, 10, { inputTokens: m.tokens }),
          attempt(2, "read", 10, 10 + m.readMs / 1000),
          attempt(3, "decision", 10 + m.readMs / 1000, 20 + m.readMs / 1000),
        ],
        reads: Array.from({ length: 8 }, () => read()),
        ...more,
      });
    return [arm("H4.S", s, extra.s), arm("H4.P", p, extra.p)];
  }
  const passing = () =>
    Array.from({ length: 8 }, (_, i) =>
      pair(i + 1, { readMs: 40_000 + i * 1000, tokens: 100_000 }, { readMs: 20_000 + i * 500, tokens: 104_000 }),
    ).flat();

  it("passes when P keeps isolation, accuracy and spend and reads faster", () => {
    const verdict = psLiveVerdict(passing(), { seed: 11, iterations: 1_000 });
    expect(verdict.failing).toEqual([]);
    expect(verdict.pass).toBe(true);
    expect(verdict.pairs).toBe(8);
    expect(verdict.spend.medianInputRatio).toBeCloseTo(1.04, 10);
    expect(verdict.latency.medianReadPhaseRatio).toBeLessThan(0.85);
    expect(verdict.latency.bootstrap!.high).toBeLessThan(1);
    expect(psLiveVerdict(passing(), { seed: 11, iterations: 1_000 }).latency).toEqual(verdict.latency);
  });

  it("names each failing item", () => {
    const slow = Array.from({ length: 8 }, (_, i) => pair(i + 1, { readMs: 40_000, tokens: 100_000 }, { readMs: 38_000, tokens: 120_000 })).flat();
    expect(psLiveVerdict(slow, { seed: 1, iterations: 500 }).failing).toEqual(["spend", "latency"]);
    const leaky = passing();
    leaky[1] = { ...leaky[1]!, crossOwnerExposure: 1 };
    expect(psLiveVerdict(leaky, { seed: 1, iterations: 500 }).failing).toEqual(["isolation"]);
    const offList = passing();
    offList[1] = { ...offList[1]!, reads: [...offList[1]!.reads.slice(0, 6), read(false), read(false)] };
    expect(psLiveVerdict(offList, { seed: 1, iterations: 500 }).failing).toEqual(["isolation"]);
    const wrong = passing().map((r) =>
      r.scenario === "H4.P" && (r.pair ?? 0) <= 2 ? { ...r, ...graded(defect("row.wrong", "app-defect")) } : r,
    );
    expect(psLiveVerdict(wrong, { seed: 1, iterations: 500 }).failing).toEqual(["accuracy"]);
    const extraReads = passing();
    extraReads[1] = { ...extraReads[1]!, reads: [...extraReads[1]!.reads, read(), read(), read()] };
    expect(psLiveVerdict(extraReads, { seed: 1, iterations: 500 }).failing).toEqual(["spend"]);
    expect(psLiveVerdict(passing().slice(0, 14), { seed: 1, iterations: 500 }).failing).toEqual(["samples: 7 of 8 pairs"]);
  });

  it("fails on a pair with two runs of one arm: a retry adds a sample, it never replaces one (§6.5)", () => {
    const records = passing();
    const firstP = records.findIndex((r) => r.scenario === "H4.P" && r.pair === 1);
    // Pair 1's P run was a false success; a later retry of pair 1 verified.
    records[firstP] = { ...records[firstP]!, ...graded(defect("row.wrong", "app-defect")) };
    const retry = { ...records[firstP]!, runId: randomUUID(), sample: 9, grade: { defects: [], inaccessible: null } };
    const verdict = psLiveVerdict([...records, retry], { seed: 11, iterations: 1_000 });
    expect(verdict.pass).toBe(false);
    // The pair is judged on its first sample, so the false success is not hidden.
    expect(verdict.failing).toEqual(["samples: pair 1 has 2 H4.P runs", "accuracy"]);
    expect(verdict.pairs).toBe(8);
    expect(verdict.accuracy.falseSuccesses).toEqual({ s: 0, p: 1 });
    expect(psLiveVerdict([retry, ...records], { seed: 11, iterations: 1_000 }).accuracy).toEqual(verdict.accuracy);
    // Recorded as excluded, with its reason, the extra run no longer counts.
    const excluded = { ...retry, state: "excluded" as const, exclusion: "retry of pair 1" };
    expect(psLiveVerdict([...records, excluded], { seed: 11, iterations: 1_000 }).failing).not.toContainEqual(
      expect.stringMatching(/^samples:/),
    );
  });
});

describe("summary (W6-31: sample sizes and failures)", () => {
  it("accounts for every planned sample as run, excluded or failed", () => {
    const records = [
      record(),
      record({ status: "blocked", interventions: { question: 1, approval: 0, pause: 0 } }),
      record({ state: "excluded", exclusion: "drifted page" }),
      record({ state: "failed", status: null, failure: { category: "provider", note: "429" } }),
      record({ scenario: "L2", status: "blocked" }),
    ];
    const summary = summarize(records, { L1: 4, L2: 3, L3: 3 });
    expect(summary.scenarios.L1).toMatchObject({
      planned: 4,
      run: 2,
      excluded: ["drifted page"],
      unaccounted: 0,
      verified: 1,
      interventions: 1,
    });
    expect(summary.scenarios.L1!.failed.provider).toBe(1);
    expect(summary.scenarios.L2).toMatchObject({ planned: 3, run: 1, unaccounted: 2 });
    expect(summary.scenarios.L3).toMatchObject({ planned: 3, run: 0, unaccounted: 3 });
    expect(summary.complete).toBe(false);
    expect(JSON.stringify(summary)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(summarize([record()], { L1: 1 }).complete).toBe(true);
  });

  it("refuses a summary whose counts do not add up", () => {
    const summary = summarize([record()], { L1: 2 });
    const broken = structuredClone(summary);
    broken.scenarios.L1!.unaccounted = 0;
    expect(Summary.safeParse(summary).success).toBe(true);
    expect(Summary.safeParse(broken).success).toBe(false);
  });
});
