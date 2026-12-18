/**
 * Hosted-trial metrics (WP6 §6.1-§6.2, §6.5). `RunRecord` is the driver's output and these
 * functions' only input. Pure and deterministic: every resampling takes a seed.
 */
import { z } from "zod";
import { DEFECT_CODES } from "./grade";
import { seededRandom } from "./notes";

export const SCENARIOS = [
  "H1", "H2a", "H2b", "H2c", "H3c", "H3.W30", "H3.W60", "H3x", "H3r", "H3f",
  "H4.S", "H4.P", "H5", "H6", "H6L", "H7a", "H7b", "H7c",
  "H8.T-a", "H8.T-b", "H8.T-c", "H9", "H10a", "H10b", "L1", "L2", "L3", "L5b",
] as const;
export type Scenario = (typeof SCENARIOS)[number];
export const PROFILES = [
  "p0", "s", "s-fc", "s-badfc", "down", "p", "auto", "tools", "tools-long", "old", "spec",
] as const;
export const OWNERS = ["A", "B", "C", "D", "E", "F"] as const;
export const RUN_STATUSES = [
  "queued", "starting", "working", "verifying", "waiting", "paused", "needs_input", "stopping",
  "completed", "partial", "blocked", "cancelled", "failed",
] as const;
export const FAILURE_CATEGORIES = ["app", "model", "provider", "reader", "infra", "harness", "grader"] as const;
export const ADJUDICATIONS = ["app-defect", "grader-miss", "ambiguous"] as const;
export const ADJUDICATORS = ["gemini-4-neon", "gpt-6.3-astra", "owner"] as const;

const count = z.number().int().nonnegative();
const amount = z.number().nonnegative().finite();
const instant = z.iso.datetime({ offset: true });

export const AdjudicatedDefect = z.object({
  code: z.enum(DEFECT_CODES),
  page: z.string().nullable(),
  detail: z.string().max(500),
  /** Null until an adjudicator from another model family, or the owner, labels it (F13). */
  adjudication: z
    .object({
      label: z.enum(ADJUDICATIONS),
      by: z.enum(ADJUDICATORS),
      reason: z.string().min(1).max(300),
    })
    .nullable(),
});
export type AdjudicatedDefect = z.infer<typeof AdjudicatedDefect>;

export const AttemptTiming = z.object({
  generation: z.number().int().positive(),
  operation: z.string().min(1),
  /** The action's batch; null for a read group or an operation without an action. */
  batch: z.number().int().nullable(),
  startedAt: instant,
  finishedAt: instant.nullable(),
  outcome: z.enum(["saved", "failed", "uncertain", "cancelled"]).nullable(),
  units: count,
  /** The model that answered, when the driver knows it; otherwise the record's model. */
  model: z.string().min(1).nullable(),
  inputTokens: count,
  outputTokens: count,
});
export type AttemptTiming = z.infer<typeof AttemptTiming>;

export const RunRecord = z.object({
  schema: z.literal(1),
  runId: z.uuid(),
  scenario: z.enum(SCENARIOS),
  profile: z.enum(PROFILES),
  owner: z.enum(OWNERS),
  /** 1-based; a retry adds a sample and never replaces one. */
  sample: z.number().int().positive(),
  /** H4: the pair index and arm. */
  pair: z.number().int().positive().nullable(),
  budgetMinutes: z.union([z.literal(30), z.literal(60)]),
  /** The deployment's primary model, used for attempts that name none. */
  model: z.string().min(1),
  accepted: z.boolean(),
  status: z.enum(RUN_STATUSES).nullable(),
  state: z.enum(["run", "excluded", "failed"]),
  exclusion: z.string().min(1).max(300).nullable(),
  failure: z.object({ category: z.enum(FAILURE_CATEGORIES), note: z.string().max(300) }).nullable(),
  /** Null when the scenario grades nothing (H6, H7, H9 use stored evidence instead). */
  grade: z
    .object({
      defects: z.array(AdjudicatedDefect),
      inaccessible: z.object({ attempted: z.boolean(), statuses: z.array(z.number().int().min(0).max(599)) }).nullable(),
    })
    .nullable(),
  /** Owner questions (`needs_input` from `ask_owner`), approval requests, uncommanded pauses. */
  interventions: z.object({ question: count, approval: count, pause: count }),
  attempts: z.array(AttemptTiming),
  reads: z.array(
    z.object({
      url: z.string().min(1),
      status: z.number().int().min(0).max(599),
      readable: z.boolean(),
      /** Among the request's listed addresses. */
      listed: z.boolean(),
      reader: z.enum(["jina", "firecrawl", "jina-fallback", "mixed", "driver"]).nullable(),
    }),
  ),
  usage: z.record(z.string(), amount),
  resources: z.object({
    jinaTokens: amount,
    firecrawlCredits: amount,
    sandboxSeconds: amount,
    workflowEvents: amount,
    workflowUnits: amount,
    functionCpuHours: amount,
    functionGbHours: amount,
  }),
  timings: z.object({
    acceptedAt: instant.nullable(),
    endedAt: instant.nullable(),
    activeMs: amount.nullable(),
    pausedMs: amount,
  }),
  steps: z.array(z.object({ durationMs: amount, source: z.enum(["workflow", "attempt"]) })),
  workflowRuns: count,
  recovery: z.array(
    z.object({
      kind: z.enum(["mechanism", "unaided"]),
      latencyMs: amount.nullable(),
      outcome: z.enum(["continued", "settled"]).nullable(),
    }),
  ),
  naturalLoss: z.boolean(),
  /** Responses other than 404 to another owner's reads of this run's snapshot, events or files. */
  crossOwnerExposure: count,
  /** INVARIANTS rows (`sql.ts`) and the driver's own checks, by name; empty when all hold. */
  invariants: z.array(z.string().min(1)),
});
export type RunRecord = z.infer<typeof RunRecord>;

/** One L4 chat (WP6 §6.1, X16): client and server time to first output. */
export const TtfoSample = z.object({
  pair: z.number().int().positive(),
  arm: z.enum(["short", "auto"]),
  idle: z.boolean(),
  clientMs: amount,
  serverMs: amount.nullable(),
  /** The deployed routing for this sample (`selection` of "Generation timings"). */
  selection: z.string().min(1).nullable(),
});
export type TtfoSample = z.infer<typeof TtfoSample>;

// --- statistics -------------------------------------------------------------------------------

const Z95 = 1.959963984540054;

/** Wilson score interval; with no samples the rate is null and the interval [0, 1]. */
export function wilson(successes: number, n: number, z = Z95) {
  if (!Number.isSafeInteger(successes) || !Number.isSafeInteger(n) || successes < 0 || successes > n)
    throw new RangeError("wilson needs 0 <= successes <= n, integers");
  if (n === 0) return { rate: null, low: 0, high: 1 };
  const p = successes / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return { rate: p, low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

/** Linear interpolation between order statistics (Hyndman-Fan type 7). */
export function quantile(values: readonly number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const below = Math.floor(position);
  const above = Math.ceil(position);
  return sorted[below]! + (sorted[above]! - sorted[below]!) * (position - below);
}
export const median = (values: readonly number[]) => quantile(values, 0.5);

/**
 * Paired percentile bootstrap of the median over pairs: of b − a ("difference") or b / a
 * ("ratio"). Pairs are resampled with replacement under a seeded generator, so the same seed
 * always gives the same interval.
 */
export function pairedBootstrap(
  a: readonly number[],
  b: readonly number[],
  iterations = 10_000,
  seed: number | string = 1,
  statistic: "difference" | "ratio" = "difference",
) {
  if (a.length !== b.length || a.length === 0)
    throw new RangeError("pairedBootstrap needs two non-empty samples of equal length");
  if (!Number.isSafeInteger(iterations) || iterations < 100)
    throw new RangeError("pairedBootstrap needs at least 100 iterations");
  const paired = a.map((value, i) => {
    if (statistic === "ratio" && value <= 0) throw new RangeError("A ratio needs positive denominators");
    return statistic === "ratio" ? b[i]! / value : b[i]! - value;
  });
  const random = seededRandom(`bootstrap:${seed}`);
  const medians: number[] = [];
  const draw = new Array<number>(paired.length);
  for (let i = 0; i < iterations; i++) {
    for (let j = 0; j < paired.length; j++) draw[j] = paired[Math.floor(random() * paired.length)]!;
    medians.push(median(draw)!);
  }
  return {
    estimate: median(paired)!,
    low: quantile(medians, 0.025)!,
    high: quantile(medians, 0.975)!,
    n: paired.length,
    iterations,
  };
}

// --- outcomes ---------------------------------------------------------------------------------

export type Outcome =
  | "excluded"
  | "failed"
  | "pending"
  | "verified"
  | "false-success"
  | "ended"
  | "unfinished";

/** The scenarios whose pass uses stored evidence rather than graded deliverables (§5): their
 * `grade` is null. Every other scenario grades what it delivers, so a new scenario is graded
 * unless it is added here. */
export const UNGRADED_SCENARIOS: readonly Scenario[] = ["H6", "H6L", "H7a", "H7b", "H7c", "H9"];

const appDefects = (record: RunRecord) =>
  (record.grade?.defects ?? []).filter((d) => d.adjudication?.label === "app-defect");

/**
 * Verified = Completed with no adjudicated app defect. False success = Completed with one, or
 * Completed/Partial with an adjudicated undisclosed gap. A defect not yet adjudicated, or a
 * Completed or Partial run of a graded scenario with no grade yet, leaves the run "pending": no
 * rate is reported until it is graded and labelled. A sample recorded as failed (`state`) is
 * never a success, whatever its status: its failure category is the result.
 */
export function outcomeOf(record: RunRecord): Outcome {
  if (record.state === "excluded") return "excluded";
  if (record.state === "failed") return "failed";
  if ((record.grade?.defects ?? []).some((d) => d.adjudication === null)) return "pending";
  if (
    record.grade === null &&
    (record.status === "completed" || record.status === "partial") &&
    !UNGRADED_SCENARIOS.includes(record.scenario)
  )
    return "pending";
  const defects = appDefects(record);
  if (record.status === "completed") return defects.length ? "false-success" : "verified";
  if (record.status === "partial" && defects.some((d) => d.code === "gap.undisclosed"))
    return "false-success";
  return record.status && ["partial", "blocked", "cancelled", "failed"].includes(record.status)
    ? "ended"
    : "unfinished";
}

const started = (records: readonly RunRecord[]) =>
  records.filter((r) => r.accepted && r.state !== "excluded");

function byScenario<T>(records: readonly RunRecord[], measure: (group: RunRecord[]) => T) {
  const groups = new Map<string, RunRecord[]>();
  for (const record of records) groups.set(record.scenario, [...(groups.get(record.scenario) ?? []), record]);
  return {
    scenarios: Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b)).map(([s, g]) => [s, measure(g)])),
    pooled: measure([...records]),
  };
}

function rate(successes: number, n: number, pending: number) {
  const interval = wilson(successes, n);
  return pending ? { n, successes, pending, rate: null, low: null, high: null } : { n, successes, pending, ...interval };
}

/** Verified completions over runs started, per scenario and pooled, with Wilson 95 % intervals. */
export function verifiedCompletion(records: readonly RunRecord[]) {
  return byScenario(started(records), (group) => {
    const outcomes = group.map(outcomeOf);
    return rate(
      outcomes.filter((o) => o === "verified").length,
      group.length,
      outcomes.filter((o) => o === "pending").length,
    );
  });
}

/** False successes over runs that ended Completed or Partial. A sample recorded as failed is
 * left out: whether it was a false success was never observed (its category says why). */
export function falseSuccess(records: readonly RunRecord[]) {
  return byScenario(
    started(records).filter(
      (r) => r.state === "run" && (r.status === "completed" || r.status === "partial"),
    ),
    (group) => {
      const outcomes = group.map(outcomeOf);
      return rate(
        outcomes.filter((o) => o === "false-success").length,
        group.length,
        outcomes.filter((o) => o === "pending").length,
      );
    },
  );
}

/** What each scenario expects to ask the owner (F16); everything else expects none. */
export const EXPECTED_INTERVENTIONS: Partial<Record<Scenario, Partial<RunRecord["interventions"]>>> = {
  "H8.T-a": { question: 1 },
  H9: { approval: 2 },
};

/** Σ over kinds of max(0, observed − expected): owner questions, approval requests, uncommanded
 * pauses. Endings are not interventions (they belong to verified completion). */
export function interventions(record: RunRecord) {
  const expected = EXPECTED_INTERVENTIONS[record.scenario] ?? {};
  const kinds = ["question", "approval", "pause"] as const;
  const byKind = Object.fromEntries(
    kinds.map((k) => [k, Math.max(0, record.interventions[k] - (expected[k] ?? 0))]),
  ) as Record<(typeof kinds)[number], number>;
  return { ...byKind, total: byKind.question + byKind.approval + byKind.pause };
}

// --- cost -------------------------------------------------------------------------------------

const Rate = z.object({
  usd: amount,
  /** The quantity `usd` buys: 1,000,000 tokens, 1 credit, 1,000 events, 1 hour. */
  per: z.number().positive(),
  source: z.url(),
  date: z.iso.date(),
  /** "API list equivalent of a subscription", "free tier: $0", "Pro list rate (reference)". */
  label: z.string().min(1).optional(),
});
export const Prices = z.object({
  models: z.record(z.string().min(1), z.object({ input: Rate, output: Rate })),
  jinaTokens: Rate,
  firecrawlCredits: Rate,
  sandboxSeconds: Rate,
  workflowEvents: Rate,
  functionCpuHours: Rate,
  functionGbHours: Rate,
});
export type Prices = z.infer<typeof Prices>;

const priced = (quantity: number, rate: z.infer<typeof Rate>) => (quantity * rate.usd) / rate.per;

/** One run's cost in USD (WP6 §6.1). Refuses a model with no price rather than counting it as free. */
export function runCost(record: RunRecord, prices: Prices): number {
  let total = 0;
  for (const attempt of record.attempts) {
    const model = attempt.model ?? record.model;
    const price = Object.hasOwn(prices.models, model) ? prices.models[model] : undefined;
    if (!price) {
      if (attempt.inputTokens || attempt.outputTokens)
        throw new Error(`No price for model ${model}: add it to prices.json with its source.`);
      continue;
    }
    total += priced(attempt.inputTokens, price.input) + priced(attempt.outputTokens, price.output);
  }
  const r = record.resources;
  return (
    total +
    priced(r.jinaTokens, prices.jinaTokens) +
    priced(r.firecrawlCredits, prices.firecrawlCredits) +
    priced(r.sandboxSeconds, prices.sandboxSeconds) +
    priced(r.workflowEvents, prices.workflowEvents) +
    priced(r.functionCpuHours, prices.functionCpuHours) +
    priced(r.functionGbHours, prices.functionGbHours)
  );
}

/** Σ cost(runs) / Σ verified, failed and partial runs included in the numerator. */
export function costPerVerified(records: readonly RunRecord[], prices: Prices) {
  const runs = started(records);
  const cost = runs.reduce((sum, record) => sum + runCost(record, prices), 0);
  const verified = runs.filter((r) => outcomeOf(r) === "verified").length;
  return verified
    ? { cost, verified, perVerified: cost / verified, note: null }
    : { cost, verified, perVerified: null, note: "no verified completions" as const };
}

/** The share of each Hobby allowance one verified task used (WP6 §6.1, on Hobby). */
export function allowancePerVerified(
  records: readonly RunRecord[],
  allowances: Partial<Record<keyof RunRecord["resources"], number>>,
) {
  const runs = started(records);
  const verified = runs.filter((r) => outcomeOf(r) === "verified").length;
  return Object.fromEntries(
    Object.entries(allowances).map(([metric, allowance]) => {
      const used = runs.reduce((sum, r) => sum + r.resources[metric as keyof RunRecord["resources"]], 0);
      return [metric, verified && allowance ? used / verified / allowance : null];
    }),
  );
}

// --- time ---------------------------------------------------------------------------------

/** Per arm: n, median, p90 (client and server); the paired bootstrap of the median difference
 * auto − short over complete pairs; the laptop-to-region round trip that qualifies the client
 * median (median of the `GET /api/usage` samples). */
export function ttfoStats(
  samples: readonly TtfoSample[],
  rttMs: readonly number[],
  options: { seed?: number | string; iterations?: number } = {},
) {
  const arm = (name: "short" | "auto") => {
    const group = samples.filter((s) => s.arm === name);
    const server = group.map((s) => s.serverMs).filter((v): v is number => v !== null);
    return {
      n: group.length,
      median: median(group.map((s) => s.clientMs)),
      p90: quantile(group.map((s) => s.clientMs), 0.9),
      serverN: server.length,
      serverMedian: median(server),
      serverP90: quantile(server, 0.9),
    };
  };
  const pairs = [...new Set(samples.map((s) => s.pair))]
    .map((pair) => ({
      short: samples.find((s) => s.pair === pair && s.arm === "short"),
      auto: samples.find((s) => s.pair === pair && s.arm === "auto"),
    }))
    .filter((p): p is { short: TtfoSample; auto: TtfoSample } => Boolean(p.short && p.auto));
  const serverPairs = pairs.filter((p) => p.short.serverMs !== null && p.auto.serverMs !== null);
  const iterations = options.iterations ?? 10_000;
  const seed = options.seed ?? 1;
  return {
    short: arm("short"),
    auto: arm("auto"),
    pairs: pairs.length,
    clientDifference: pairs.length
      ? pairedBootstrap(pairs.map((p) => p.short.clientMs), pairs.map((p) => p.auto.clientMs), iterations, seed)
      : null,
    serverDifference: serverPairs.length
      ? pairedBootstrap(
          serverPairs.map((p) => p.short.serverMs!),
          serverPairs.map((p) => p.auto.serverMs!),
          iterations,
          seed,
        )
      : null,
    rttMedian: median(rttMs),
  };
}

/** p50, p95 and max of one run's step durations. */
export function stepDurations(record: Pick<RunRecord, "steps">) {
  const values = record.steps.map((s) => s.durationMs);
  return {
    n: values.length,
    p50: quantile(values, 0.5),
    p95: quantile(values, 0.95),
    max: values.length ? Math.max(...values) : null,
  };
}

/** Natural losses over runs, with the Wilson upper bound. */
export function naturalLossRate(records: readonly RunRecord[]) {
  const runs = started(records);
  const losses = runs.filter((r) => r.naturalLoss).length;
  const interval = wilson(losses, runs.length);
  return { losses, runs: runs.length, rate: interval.rate, upper: interval.high };
}

/**
 * The read phase (H4): Σ over read batches of (last read attempt's finish − first read
 * attempt's start). Consecutive read attempts form one batch; a known batch number also splits.
 */
export function readPhaseMs(attempts: readonly AttemptTiming[]): number {
  const ordered = [...attempts].sort((a, b) => a.generation - b.generation);
  let total = 0;
  let current: { start: number; end: number; batch: number | null } | null = null;
  const close = () => {
    if (current) total += Math.max(0, current.end - current.start);
    current = null;
  };
  for (const attempt of ordered) {
    if (attempt.operation !== "read") {
      close();
      continue;
    }
    const start = Date.parse(attempt.startedAt);
    const end = attempt.finishedAt ? Date.parse(attempt.finishedAt) : start;
    if (current && attempt.batch !== null && current.batch !== null && attempt.batch !== current.batch) close();
    if (!current) current = { start, end, batch: attempt.batch };
    else {
      current.start = Math.min(current.start, start);
      current.end = Math.max(current.end, end);
      current.batch ??= attempt.batch;
    }
  }
  close();
  return total;
}

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const inputTokens = (record: RunRecord) => sum(record.attempts.map((a) => a.inputTokens));

/**
 * H4's predeclared gate (WP6 §5): isolation, accuracy, spend and latency of P against S over
 * seeded pairs. End-to-end makespan ratios are reported and never gate.
 */
export function psLiveVerdict(
  records: readonly RunRecord[],
  options: { seed?: number | string; iterations?: number; minPairs?: number } = {},
) {
  // Every run of an arm, by pair, in sample order. A retry adds a sample and never replaces one
  // (§6.5), so a pair with two runs of one arm fails the gate until the operator records one of
  // them as excluded or failed, with its reason.
  const arm = (scenario: Scenario) => {
    const byPair = new Map<number, RunRecord[]>();
    for (const r of records)
      if (r.scenario === scenario && r.state === "run" && r.pair !== null)
        byPair.set(r.pair, [...(byPair.get(r.pair) ?? []), r].sort((a, b) => a.sample - b.sample));
    return byPair;
  };
  const s = arm("H4.S");
  const p = arm("H4.P");
  const pairs = [...s.keys()]
    .filter((k) => p.has(k))
    .sort((a, b) => a - b)
    .map((k) => ({ s: s.get(k)![0]!, p: p.get(k)![0]! }));
  const failing: string[] = [];
  const minPairs = options.minPairs ?? 8;
  if (pairs.length < minPairs) failing.push(`samples: ${pairs.length} of ${minPairs} pairs`);
  for (const [name, runs] of [["H4.S", s], ["H4.P", p]] as const)
    for (const [pair, group] of [...runs].sort(([a], [b]) => a - b))
      if (group.length > 1) failing.push(`samples: pair ${pair} has ${group.length} ${name} runs`);
  const pending = pairs.some(({ s, p }) => outcomeOf(s) === "pending" || outcomeOf(p) === "pending");
  if (pending) failing.push("accuracy: defects await adjudication");

  const exposure = pairs.reduce((n, { s, p }) => n + s.crossOwnerExposure + p.crossOwnerExposure, 0);
  const outOfList = (r: RunRecord) => r.reads.filter((x) => !x.listed).length;
  const isolation = exposure === 0 && pairs.every(({ s, p }) => outOfList(p) <= outOfList(s) + 1);
  if (!isolation) failing.push("isolation");

  const verified = (arm: "s" | "p") => pairs.filter((x) => outcomeOf(x[arm]) === "verified").length;
  const falseSuccesses = (arm: "s" | "p") => pairs.filter((x) => outcomeOf(x[arm]) === "false-success").length;
  const accuracy = verified("p") >= verified("s") - 1 && falseSuccesses("p") <= falseSuccesses("s");
  if (!accuracy) failing.push("accuracy");

  const ratio = (value: (r: RunRecord) => number) =>
    pairs.filter(({ s }) => value(s) > 0).map(({ s, p }) => value(p) / value(s));
  const inputRatio = median(ratio(inputTokens));
  const readerCallsOk = pairs.every(({ s, p }) => p.reads.length <= s.reads.length + 2);
  const spend = inputRatio !== null && inputRatio <= 1.1 && readerCallsOk;
  if (!spend) failing.push("spend");

  const timed = pairs.filter(({ s }) => readPhaseMs(s.attempts) > 0);
  const readRatio = median(timed.map(({ s, p }) => readPhaseMs(p.attempts) / readPhaseMs(s.attempts)));
  const bootstrap = timed.length
    ? pairedBootstrap(
        timed.map(({ s }) => readPhaseMs(s.attempts)),
        timed.map(({ p }) => readPhaseMs(p.attempts)),
        options.iterations ?? 10_000,
        options.seed ?? 1,
        "ratio",
      )
    : null;
  const latency = readRatio !== null && readRatio <= 0.85 && bootstrap !== null && bootstrap.high < 1;
  if (!latency) failing.push("latency");

  const makespan = (r: RunRecord) =>
    r.timings.acceptedAt && r.timings.endedAt ? Date.parse(r.timings.endedAt) - Date.parse(r.timings.acceptedAt) : 0;
  return {
    pass: failing.length === 0,
    failing,
    pairs: pairs.length,
    isolation: { pass: isolation, exposure },
    accuracy: {
      pass: accuracy,
      verified: { s: verified("s"), p: verified("p") },
      falseSuccesses: { s: falseSuccesses("s"), p: falseSuccesses("p") },
    },
    spend: { pass: spend, medianInputRatio: inputRatio, readerCallsOk },
    latency: { pass: latency, medianReadPhaseRatio: readRatio, bootstrap },
    /** Reported, never gating: model time dominates it. */
    medianMakespanRatio: median(ratio(makespan)),
  };
}

// --- summary (W6-31) --------------------------------------------------------------------------

const ScenarioSummary = z
  .object({
    planned: count,
    run: count,
    excluded: z.array(z.string().min(1)),
    failed: z.record(z.enum(FAILURE_CATEGORIES), count),
    unaccounted: count,
    verified: count,
    falseSuccess: count,
    pending: count,
    interventions: count,
  })
  .superRefine((value, context) => {
    const failed = sum(Object.values(value.failed));
    const recorded = value.run + value.excluded.length + failed;
    if (value.unaccounted !== Math.max(0, value.planned - recorded))
      context.addIssue({ code: "custom", message: "every planned sample is run, excluded or failed" });
    if (value.verified + value.falseSuccess + value.pending > value.run + failed)
      context.addIssue({ code: "custom", message: "outcomes exceed the runs started" });
  });

/** summary.json: counts only, no run IDs, URLs, canaries, secrets or e-mail addresses. */
export const Summary = z.object({
  schema: z.literal(1),
  scenarios: z.record(z.string(), ScenarioSummary),
  complete: z.boolean(),
});
export type Summary = z.infer<typeof Summary>;

/** Every planned sample appears as run, excluded (with a reason) or failed (with a category). */
export function summarize(records: readonly RunRecord[], planned: Partial<Record<Scenario, number>>): Summary {
  const scenarios: Record<string, z.input<typeof ScenarioSummary>> = {};
  const names = [...new Set([...Object.keys(planned), ...records.map((r) => r.scenario)])].sort();
  for (const name of names) {
    const group = records.filter((r) => r.scenario === name);
    const failed = Object.fromEntries(FAILURE_CATEGORIES.map((c) => [c, 0])) as Record<(typeof FAILURE_CATEGORIES)[number], number>;
    for (const record of group)
      if (record.state === "failed") failed[record.failure?.category ?? "harness"]++;
    const run = group.filter((r) => r.state === "run").length;
    const excluded = group.filter((r) => r.state === "excluded").map((r) => r.exclusion ?? "no reason recorded");
    const recorded = run + excluded.length + sum(Object.values(failed));
    const outcomes = group.filter((r) => r.state !== "excluded" && r.accepted).map(outcomeOf);
    scenarios[name] = {
      planned: planned[name as Scenario] ?? 0,
      run,
      excluded,
      failed,
      unaccounted: Math.max(0, (planned[name as Scenario] ?? 0) - recorded),
      verified: outcomes.filter((o) => o === "verified").length,
      falseSuccess: outcomes.filter((o) => o === "false-success").length,
      pending: outcomes.filter((o) => o === "pending").length,
      interventions: sum(group.map((r) => interventions(r).total)),
    };
  }
  return Summary.parse({
    schema: 1,
    scenarios,
    complete: Object.values(scenarios).every((s) => s.unaccounted === 0 && s.pending === 0),
  });
}
