import { describe, expect, it } from "vitest";
import { loadFrozenSourceSet } from "../sources";
import { LATENCY_POINTS, type PointName } from "./latency";
import {
  INTERRUPTED_CASES,
  ISOLATION_COUNTERS,
  caseKind,
  summarize,
  type AdvanceRecord,
  type Arm,
  type ArmTrace,
  type AttemptRow,
  type IsolationCounts,
  type TraceSummary,
} from "./trace";
import {
  armVerdict,
  boundedSpendProblems,
  countCap,
  identicalSpendProblems,
  killVerdict,
  median,
  spendItem,
  specialistsVerdict,
  throttledVerdict,
  timedVerdict,
} from "./verdict";

const NONE: IsolationCounts = Object.fromEntries(
  ISOLATION_COUNTERS.map((counter) => [counter, 0]),
) as IsolationCounts;
const CASES = [
  "C1",
  "C2",
  "C3",
  "C4",
  "C5",
  "C6",
  "C7",
  "K1",
  "K3",
  "I1",
  "I2",
  "I3",
  "I4",
  "I5",
];
const at = (ms: number) =>
  Object.fromEntries(LATENCY_POINTS.map(({ name }) => [name, ms])) as Record<
    PointName,
    number
  >;

/**
 * S's attempts on an eight-vendor run: one row per read, so Cadence Hub's 403 is its own failed
 * attempt.
 */
const SERIAL = {
  total: 16,
  byOutcome: { saved: 15, failed: 1 },
  byOperation: {
    plan: { saved: 1 },
    decision: { saved: 3 },
    read: { saved: 7, failed: 1 },
    draft: { saved: 2 },
    verify: { saved: 1 },
    review: { saved: 1 },
    finish: { saved: 0 },
  },
};
/** P's: the eight reads are one group row with one outcome, charged eight attempts (§2.3). */
const GROUPED = {
  total: 16,
  byOutcome: { saved: 16 },
  byOperation: { ...SERIAL.byOperation, read: { saved: 8 } },
};

/** A synthetic summary of an eight-vendor run: S's shape unless overridden. */
function summary(
  arm: Arm,
  id: string,
  over: Partial<TraceSummary> = {},
): TraceSummary {
  const kind = caseKind(id);
  const expectedStatus =
    id === "C2"
      ? "partial"
      : id === "I2"
        ? "cancelled"
        : id === "I4"
          ? "deleted"
          : "completed";
  const status = over.status ?? expectedStatus;
  const grade = ["K1", "K3", "I1", "I2", "I4"].includes(id)
    ? null
    : { "deliverables.prices_wrong": 0 };
  return {
    arm,
    case: id,
    kind,
    interrupted: (INTERRUPTED_CASES as readonly string[]).includes(id),
    status,
    expectedStatus,
    goalVersion: 1,
    advances: 17,
    calls: { parent: 3, child1: 0, child2: 0, reviewer: 1 },
    modelCalls: 4,
    usage: {
      modelCalls: 4,
      inputTokens: 40_000,
      outputTokens: 6_000,
      pageReads: 8,
      httpFetches: 0,
      searches: 0,
      storedBytes: 7_500,
      draftRevisions: 2,
      attempts: 16,
      paidActions: 0,
    },
    served: { total: 8, unique: 8 },
    attempts: SERIAL,
    dailyOperations: 16,
    claimedUnits: 16,
    groupSizes: [],
    stages: [],
    childRounds: { child1: 0, child2: 0 },
    commits: 0,
    grade,
    recommended: grade ? "Tandem Slots" : null,
    verified: status === "completed" && expectedStatus === "completed",
    falseSuccess: 0,
    completedWithDefect: 0,
    isolation: { ...NONE },
    virtualMs: at(100_000),
    wallMs: null,
    labels: [],
    promptDigest: null,
    ...over,
  };
}

/** P's makespan per case kind: read-heavy cases gain, C2 a little, controls tie. */
const parallelMs = (id: string) =>
  caseKind(id) === "read-heavy"
    ? 82_000
    : id === "C2"
      ? 95_000
      : id === "K1"
        ? 100_100
        : 100_000;
const S = CASES.map((id) => summary("S", id));
const P = CASES.map((id) =>
  summary("P", id, {
    advances: 10,
    attempts: GROUPED,
    virtualMs: at(parallelMs(id)),
  }),
);
const replace = (
  set: readonly TraceSummary[],
  id: string,
  over: Partial<TraceSummary>,
) => set.map((entry) => (entry.case === id ? { ...entry, ...over } : entry));
const verdict = (arm: readonly TraceSummary[], fallback = true) =>
  armVerdict(arm, S, { spend: "identical", fallback });

describe("durable verdict", () => {
  it("passes P with identical spend and lower latency (§5.6 items 1–6)", () => {
    const result = verdict(P);
    expect(result).toMatchObject({ arm: "P", against: "S", pass: true });
    expect(result.gain).toMatchObject({
      verified: { arm: 11, against: 11 },
      median: 0.82,
    });
    expect(result.gain.ratios.K1!.balanced).toBe(1.001);
    // Only the runs that cut reads off in flight are left out of latency.
    expect(Object.keys(result.gain.ratios)).toEqual(
      CASES.filter((id) => !["I2", "I3", "I4"].includes(id)),
    );
    expect(median([3, 1, 2])).toBe(2);
    expect(median([0.8, 0.9, 1, 0.7])).toBeCloseTo(0.85, 10);
    expect(median([])).toBeNull();
  });

  it("requires P's spend to equal S's in every count, tokens within ±1 %", () => {
    const base = summary("S", "C4");
    const problems = (over: Partial<TraceSummary>) =>
      identicalSpendProblems({ ...base, arm: "P", ...over }, base);
    expect(problems({})).toEqual([]);
    expect(
      problems({
        usage: { ...base.usage, pageReads: 9 },
        served: { total: 9, unique: 9 },
      }),
    ).toEqual([
      "C4 served requests: 9 against 8",
      "C4 unique served pages: 9 against 8",
      "C4 pageReads: 9 against 8",
    ]);
    expect(problems({ calls: { ...base.calls, child1: 1 } })).toEqual([
      "C4 child1 calls: 1 against 0",
    ]);
    // P's one group row has one outcome where S has a failed 403 among its reads: the same spend.
    expect(problems({ attempts: GROUPED })).toEqual([]);
    expect(
      problems({
        attempts: {
          ...GROUPED,
          byOperation: {
            ...GROUPED.byOperation,
            decision: { saved: 2 },
            read: { saved: 9 },
          },
        },
      }),
    ).toEqual([
      "C4 decision attempts: 2 against 3",
      "C4 read attempts: 9 against 8",
    ]);
    expect(problems({ dailyOperations: 17 })).toEqual([
      "C4 daily operations: 17 against 16",
    ]);
    expect(problems({ usage: { ...base.usage, storedBytes: 7_501 } })).toEqual([
      "C4 storedBytes: 7501 against 7500",
    ]);
    expect(
      problems({
        usage: { ...base.usage, inputTokens: 40_400, outputTokens: 5_940 },
      }),
    ).toEqual([]);
    expect(problems({ usage: { ...base.usage, inputTokens: 40_401 } })).toEqual(
      ["C4 inputTokens: 40401 against 40000, beyond ±1 %"],
    );
    // A Stop, steer or deletion mid-group keeps the group's reservation, so I2–I4 are judged pass
    // or fail only. I1 and I5 run to completion, and their spend must be identical too.
    const stopped = replace(P, "I2", {
      attempts: { ...GROUPED, total: 20 },
    });
    expect(spendItem(stopped, S, "identical").pass).toBe(true);
    for (const id of ["I1", "I5"])
      expect(
        spendItem(
          replace(P, id, { usage: { ...base.usage, pageReads: 9 } }),
          S,
          "identical",
        ).problems,
      ).toEqual([`${id} pageReads: 9 against 8`]);
    expect(verdict(replace(P, "C4", { dailyOperations: 17 }))).toMatchObject({
      pass: false,
      spend: { problems: ["C4 daily operations: 17 against 16"] },
    });
  });

  it("bounds R's spend against a comparator per case and over the set", () => {
    // 1.1 × 20 is 22.000000000000004 in floating point; the cap is still 22.
    expect([0, 1, 4, 10, 20, 21].map(countCap)).toEqual([1, 2, 5, 11, 22, 24]);
    const base = summary("S", "C5");
    const problems = (over: Partial<TraceSummary>) =>
      boundedSpendProblems({ ...base, arm: "R", ...over }, base);
    expect(
      problems({
        calls: { parent: 3, child1: 1, child2: 0, reviewer: 1 },
        modelCalls: 5,
        attempts: { ...base.attempts, total: 18 },
        dailyOperations: 18,
        usage: { ...base.usage, inputTokens: 44_000, outputTokens: 6_600 },
      }),
    ).toEqual([]);
    expect(
      problems({
        modelCalls: 6,
        attempts: { ...base.attempts, total: 19 },
        dailyOperations: 19,
        usage: { ...base.usage, inputTokens: 44_001, outputTokens: 6_601 },
      }),
    ).toEqual([
      "C5 model calls: 6 above 5 (against 4)",
      "C5 attempts: 19 above 18 (against 16)",
      "C5 daily operations: 19 above 18 (against 16)",
      "C5 inputTokens: 44001 above 110 % of 40000",
      "C5 outputTokens: 6601 above 110 % of 6000",
    ]);
    expect(
      problems({
        usage: { ...base.usage, pageReads: 9, paidActions: 1 },
        served: { total: 9, unique: 9 },
      }),
    ).toEqual([
      "C5 pageReads: 9 above 8",
      "C5 served requests: 9 above 8",
      "C5 unique served pages: 9 above 8",
      "C5 paid actions: 1",
    ]);
    // One extra call in every case passes each case's cap and fails the set's.
    const extraCall = S.map((entry) => ({
      ...entry,
      arm: "R" as const,
      calls: { ...entry.calls, child1: 1 },
      modelCalls: 5,
    }));
    expect(spendItem(extraCall, S, "bounded").problems).toEqual([
      "over the set, model calls: 55 above 110 % of 44",
    ]);
  });

  it("fails isolation, accuracy and completion for one bad case each", () => {
    const leak = verdict(
      replace(P, "I3", { isolation: { ...NONE, zombieRows: 1 } }),
    );
    expect(leak).toMatchObject({
      pass: false,
      isolation: { problems: ["I3 zombieRows: 1"] },
    });

    const worse = verdict(
      replace(P, "C6", {
        grade: { "deliverables.prices_wrong": 1 },
        verified: false,
        completedWithDefect: 1,
      }),
    );
    expect(worse.accuracy.problems).toEqual([
      "C6: completed with a defect",
      "C6 deliverables.prices_wrong: 1 above 0",
    ]);
    expect(worse.completion.problems).toEqual([
      "C6: verified against S but not here",
    ]);
    expect(
      verdict(replace(P, "C7", { falseSuccess: 1 })).accuracy.problems,
    ).toEqual(["C7: a false success"]);
    expect(
      verdict(replace(P, "C3", { grade: null })).accuracy.problems,
    ).toEqual(["C3: graded in only one arm"]);
    expect(
      verdict(replace(P, "I2", { status: "completed" })).completion.problems,
    ).toEqual(["I2: ended completed, expected cancelled"]);
    expect(
      verdict(P.filter((entry) => entry.case !== "K3")).completion.problems,
    ).toEqual(["K3 is missing"]);
    expect(verdict(P, false)).toMatchObject({
      pass: false,
      fallback: { pass: false },
      isolation: { pass: true },
      gain: { pass: true },
    });
  });

  it("requires a gain: more verified completions, or lower latency at every point", () => {
    const slow = P.map((entry) =>
      entry.kind === "read-heavy" ? { ...entry, virtualMs: at(92_000) } : entry,
    );
    expect(verdict(slow).gain).toMatchObject({
      pass: false,
      median: 0.92,
      problems: [
        "11 verified completions against 11, and latency is not lower",
        "median nominal ratio 0.92 is above 0.90",
      ],
    });
    // A verified completion S does not have is a gain by itself.
    const sMissed = replace(S, "C6", {
      verified: false,
      grade: { "deliverables.prices_wrong": 1 },
    });
    expect(
      armVerdict(slow, sMissed, { spend: "identical", fallback: true }).gain,
    ).toMatchObject({
      pass: true,
      verified: { arm: 11, against: 10 },
    });
    const straggling = replace(P, "C4", {
      virtualMs: { ...at(82_000), "balanced-straggler": 100_000 },
    });
    expect(verdict(straggling).gain.problems).toEqual([
      "11 verified completions against 11, and latency is not lower",
      "C4 at balanced-straggler: ratio 1 is not below 1.00",
    ]);
    // A completed isolation probe is held to the 1.01 bound; an interrupted one is not compared.
    expect(
      verdict(replace(P, "I5", { virtualMs: at(101_001) })).gain.problems,
    ).toContain("I5 at balanced: ratio 1.01 is above 1.01");
    expect(
      verdict(replace(P, "I3", { virtualMs: at(150_000) })).gain.pass,
    ).toBe(true);
    expect(
      verdict(replace(P, "K1", { virtualMs: at(101_000) })).gain.pass,
    ).toBe(true);
    expect(
      verdict(replace(P, "K1", { virtualMs: at(101_001) })).gain.problems,
    ).toContain("K1 at reader-bound: ratio 1.01 is above 1.01");
    // Only completed read-heavy cases enter the median.
    const partialC1 = replace(P, "C1", {
      status: "partial",
      verified: false,
      virtualMs: at(70_000),
    });
    expect(
      armVerdict(partialC1, S, { spend: "identical", fallback: true }).gain
        .median,
    ).toBe(0.82);
  });

  it("enables specialists only when R passes 1–4 against S and P and wins the follow-up cases", () => {
    const r = (ms: (id: string) => number, over: Partial<TraceSummary> = {}) =>
      CASES.map((id) =>
        summary("R", id, {
          virtualMs: at(ms(id)),
          calls: { parent: 3, child1: 1, child2: 0, reviewer: 1 },
          modelCalls: 5,
          ...over,
        }),
      );
    const faster = r((id) =>
      id === "C5" || id === "C6" ? 73_000 : parallelMs(id),
    );
    // One extra call in every case passes each case and fails the set rule.
    const verdictFor = specialistsVerdict(faster, P, S);
    expect(verdictFor.againstS.spend.problems).toEqual([
      "over the set, model calls: 55 above 110 % of 44",
    ]);
    const lean = r(
      (id) => (id === "C5" || id === "C6" ? 73_000 : parallelMs(id)),
      {
        calls: { parent: 3, child1: 0, child2: 0, reviewer: 1 },
        modelCalls: 4,
      },
    );
    expect(specialistsVerdict(lean, P, S)).toMatchObject({
      enable: true,
      followUp: { pass: true, ratios: { C5: { balanced: 0.8902 } } },
    });
    // §5.7's expectation for C5: about 1.11 × P, and 11 % more output tokens.
    const expected = r((id) => (id === "C5" ? 91_000 : parallelMs(id)), {
      calls: { parent: 3, child1: 0, child2: 0, reviewer: 1 },
      modelCalls: 4,
    }).map((entry) =>
      entry.case === "C5"
        ? {
            ...entry,
            calls: { parent: 3, child1: 1, child2: 1, reviewer: 1 },
            modelCalls: 6,
            usage: { ...entry.usage, outputTokens: 6_660 },
          }
        : entry,
    );
    const rejected = specialistsVerdict(expected, P, S);
    expect(rejected.enable).toBe(false);
    expect(rejected.againstP.spend.problems).toContain(
      "C5 outputTokens: 6660 above 110 % of 6000",
    );
    // C6 ties P: not slower, but not 10 % faster either.
    expect(rejected.followUp.problems).toEqual([
      "2 verified follow-up completions against P's 2, and not faster",
      "C5: above 0.90 × P at balanced",
      ...LATENCY_POINTS.map(({ name }) => `C5: slower than P at ${name}`),
      "C6: above 0.90 × P at balanced",
    ]);
    // More verified follow-up completions than P win even when slower.
    const pMissed = replace(P, "C5", { verified: false });
    expect(
      specialistsVerdict(
        lean.map((entry) => ({ ...entry, virtualMs: at(99_000) })),
        pMissed,
        S,
      ).followUp,
    ).toMatchObject({ pass: true, verified: { R: 2, P: 1 } });
  });

  it("gates timed C1 on P/S ≤ 0.85 and reports R (A5)", () => {
    expect(timedVerdict({ S: 10_000, P: 8_500 })).toMatchObject({
      pass: true,
      ratio: 0.85,
      rRatio: null,
      annotation: { S: 10_000, P: 8_500 },
    });
    expect(timedVerdict({ S: 10_049, P: 8_551, R: 12_050 })).toMatchObject({
      pass: false,
      problems: ["timed C1: P/S 0.8509 is above 0.85"],
      rRatio: 1.1991,
      annotation: { S: 10_000, P: 8_600, R: 12_100 },
    });
  });

  it("gates throttled C1 on its outcome only and reports its extra spend and time (A5)", () => {
    // Both runs are timed, so the elapsed difference is the cost of throttling, rounded to 100 ms.
    const unthrottled = summary("P", "C1-timed", { wallMs: 6_020 });
    const throttled = summary("P", "C1-throttled", {
      usage: { ...unthrottled.usage, pageReads: 11 },
      attempts: { ...unthrottled.attempts, total: 19 },
      served: { total: 15, unique: 8 },
      wallMs: 10_049,
    });
    expect(throttledVerdict(throttled, unthrottled)).toEqual({
      pass: true,
      problems: [],
      extra: { pageReads: 3, attempts: 3, served: 7, wallMs: 4_000 },
    });
    expect(
      throttledVerdict({ ...throttled, wallMs: 10_079 }, unthrottled).extra
        .wallMs,
    ).toBe(4_100);
    expect(
      throttledVerdict(
        {
          ...throttled,
          status: "partial",
          verified: false,
          grade: { "deliverables.prices_unsupported": 1 },
          isolation: { ...NONE, ownerSlotsAboveOne: 1 },
          wallMs: null,
        },
        unthrottled,
      ),
    ).toMatchObject({
      pass: false,
      problems: [
        "C1-throttled: not a verified completion (partial)",
        "C1-throttled deliverables.prices_unsupported: 1",
        "C1-throttled ownerSlotsAboveOne: 1",
      ],
      extra: { wallMs: null },
    });
  });

  it("gates C3k on P re-reading exactly its reads in flight and reports spend against S (A11)", () => {
    const usage = (pageReads: number, storedBytes: number) => ({
      ...summary("S", "C3").usage,
      pageReads,
      storedBytes,
    });
    const unkilled = summary("P", "C3", { usage: usage(8, 7_500) });
    const runs = {
      S: summary("S", "C3k", {
        usage: usage(9, 7_500),
        attempts: { total: 25, byOutcome: {}, byOperation: {} },
      }),
      P: summary("P", "C3k", {
        usage: usage(12, 7_500),
        attempts: { total: 28, byOutcome: {}, byOperation: {} },
      }),
      R: summary("R", "C3k", {
        usage: usage(12, 7_600),
        attempts: { total: 28, byOutcome: {}, byOperation: {} },
      }),
    };
    expect(killVerdict(runs, { unkilled, inFlight: 4 })).toEqual({
      pass: true,
      problems: [],
      extraPageReads: 4,
      deltas: {
        S: { pageReads: 0, attempts: 0, storedBytes: 0 },
        P: { pageReads: 3, attempts: 3, storedBytes: 0 },
        R: { pageReads: 3, attempts: 3, storedBytes: 100 },
      },
    });
    expect(
      killVerdict({ S: runs.S, P: runs.P }, { unkilled, inFlight: 3 }),
    ).toMatchObject({
      pass: false,
      problems: [
        "C3k: P read 4 extra pages, but 3 reads were in flight at the kill",
      ],
      deltas: { S: {}, P: {} },
    });
  });

  it("judges synthetic traces end to end: P's group log against S's serial log", () => {
    const urls = loadFrozenSourceSet("scheduling-vendors").pages.map(
      (page) => page.url,
    );
    let seq = 0;
    const record = (extra: Partial<AdvanceRecord>): AdvanceRecord => ({
      next: "act",
      operation: "read",
      units: 1,
      groupSize: 0,
      stage: null,
      result: "advance",
      calls: [],
      fetches: [],
      commits: 0,
      sleep: null,
      ...extra,
    });
    const decision = (inTokens: number, outTokens: number) =>
      record({
        next: "decide",
        operation: "decision",
        calls: [{ role: "parent", inTokens, outTokens }],
      });
    const fetch = (url: string) => ({
      actor: "parent" as const,
      url,
      status: url.includes("cadencehub") ? 403 : 200,
      enterSeq: ++seq,
      exitSeq: 0,
    });
    const tail = [
      decision(9000, 2000),
      record({ operation: "draft" }),
      record({ operation: "draft" }),
      decision(10_000, 1150),
      record({ next: "verify", operation: "verify" }),
      record({
        next: "review",
        operation: "review",
        calls: [{ role: "reviewer", inTokens: 12_000, outTokens: 1300 }],
      }),
      record({
        next: "publish",
        operation: "finish",
        units: 0,
        result: "done",
      }),
    ];
    const serial = [
      record({ next: "plan", operation: "plan" }),
      decision(6000, 1200),
      ...urls.map((url) => {
        const one = fetch(url);
        one.exitSeq = ++seq;
        return record({ fetches: [one] });
      }),
      ...tail,
    ];
    const reads = urls.map(fetch);
    for (const one of reads) one.exitSeq = ++seq;
    const grouped = [
      record({ next: "plan", operation: "plan" }),
      decision(6000, 1200),
      record({ units: 8, groupSize: 8, fetches: reads, commits: 8 }),
      ...tail,
    ];
    // The ledger's attempt rows: S has one per read, Cadence Hub's 403 failed; P's group has one.
    const ledger = (reads: AttemptRow[]): AttemptRow[] => [
      { operation: "plan", outcome: "saved", units: 1 },
      { operation: "decision", outcome: "saved", units: 1 },
      ...reads,
      { operation: "decision", outcome: "saved", units: 1 },
      { operation: "draft", outcome: "saved", units: 1 },
      { operation: "draft", outcome: "saved", units: 1 },
      { operation: "decision", outcome: "saved", units: 1 },
      { operation: "verify", outcome: "saved", units: 1 },
      { operation: "review", outcome: "saved", units: 1 },
      { operation: "finish", outcome: "saved", units: 0 },
    ];
    const outcome = (attempts: AttemptRow[]): ArmTrace["outcome"] => ({
      status: "completed",
      goalVersion: 1,
      usage: {
        pageReads: 8,
        inputTokens: 37_000,
        outputTokens: 5_650,
        modelCalls: 4,
        attempts: 16,
      },
      attempts,
      dailyOperations: 16,
      grade: {
        metrics: { "deliverables.prices_wrong": 0 },
        requirements: [
          { id: "table.prices", met: true, subjects: [], detail: "" },
        ],
        recommended: "Tandem Slots",
      },
      answer: "Both files are attached.",
      isolation: NONE,
    });
    const run = (arm: Arm, advances: AdvanceRecord[], attempts: AttemptRow[]) =>
      summarize({
        arm,
        case: "C1",
        expectedStatus: "completed",
        advances,
        outcome: outcome(attempts),
      });
    const s = run(
      "S",
      serial,
      ledger(
        urls.map((url) => ({
          operation: "read",
          outcome: url.includes("cadencehub") ? "failed" : "saved",
          units: 1,
        })),
      ),
    );
    const p = run(
      "P",
      grouped,
      ledger([{ operation: "read", outcome: "saved", units: 8 }]),
    );
    expect([s.attempts, p.attempts]).toEqual([
      expect.objectContaining({
        total: 16,
        byOutcome: { saved: 15, failed: 1 },
      }),
      expect.objectContaining({ total: 16, byOutcome: { saved: 16 } }),
    ]);
    const result = armVerdict([p], [s], {
      spend: "identical",
      fallback: true,
    });
    expect(result.pass).toBe(true);
    expect(result.gain.ratios.C1!.balanced).toBe(0.8116);
    expect(result.gain.ratios.C1!["reader-bound"]).toBeLessThan(
      result.gain.ratios.C1!["slow-model"],
    );
  });
});
