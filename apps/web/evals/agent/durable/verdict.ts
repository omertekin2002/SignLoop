import { LATENCY_POINTS, NOMINAL_POINT, type PointName } from "./latency";
import {
  ISOLATION_COUNTERS,
  MODEL_ROLES,
  type Arm,
  type TraceSummary,
} from "./trace";

/**
 * The comparison rules of the durable arms (design §5.6, amendments A5 and A11), as pure
 * functions over trace summaries. Every bound is checked in integer arithmetic where it can be,
 * since 1.1 × 20 is 22.000000000000004 in floating point.
 */

/** The cases where specialists are expected to help: follow-up reads (§5.6). */
export const FOLLOW_UP_CASES = ["C5", "C6"] as const;

export type ItemResult = { pass: boolean; problems: string[] };

const item = (problems: string[]): ItemResult => ({
  pass: problems.length === 0,
  problems,
});
const keysOf = (...records: Readonly<Record<string, number>>[]) =>
  [...new Set(records.flatMap((record) => Object.keys(record)))].sort();
const round4 = (value: number) => Math.round(value * 10_000) / 10_000;

/** ⌈1.1 × c⌉ for a non-negative integer c, without floating point. */
const ceil110 = (c: number) => Math.floor((11 * c + 9) / 10);
/** max(C + 1, ⌈1.1·C⌉): the cap on R's model calls, attempts and daily operations. */
export const countCap = (c: number) => Math.max(c + 1, ceil110(c));

const TOKENS = ["inputTokens", "outputTokens"] as const;
/** Logical units R may never exceed. */
const LOGICAL_UNITS = ["pageReads", "httpFetches", "searches"] as const;

/**
 * The cases spend and latency are compared on: every case but those that cut reads off in flight,
 * where a group keeps its whole reservation (`INTERRUPTED_CASES`).
 */
const comparable = (summary: TraceSummary) => !summary.interrupted;

/** Attempts charged per operation, whatever their outcome. */
const attemptsByOperation = (summary: TraceSummary) =>
  Object.fromEntries(
    Object.entries(summary.attempts.byOperation).map(
      ([operation, outcomes]) => [
        operation,
        Object.values(outcomes).reduce((total, units) => total + units, 0),
      ],
    ),
  );

/**
 * P against S: every count dimension equal, tokens within ±1 % (fixed-format variation such as
 * generated-file metadata). Any other difference is a bug, not a tolerance question.
 *
 * Attempts are compared in total and per operation, never per outcome: a group charges its K reads
 * on one attempt row with one outcome (§2.3), where S records each read's own, such as a 403's
 * `failed`. Each arm's pinned counts still show the split.
 */
export function identicalSpendProblems(
  arm: TraceSummary,
  against: TraceSummary,
): string[] {
  const problems: string[] = [];
  const same = (name: string, a: number, c: number) => {
    if (a !== c) problems.push(`${arm.case} ${name}: ${a} against ${c}`);
  };
  for (const role of MODEL_ROLES)
    same(`${role} calls`, arm.calls[role], against.calls[role]);
  same("attempts", arm.attempts.total, against.attempts.total);
  const operations = attemptsByOperation(arm);
  const comparatorOperations = attemptsByOperation(against);
  for (const operation of keysOf(operations, comparatorOperations))
    same(
      `${operation} attempts`,
      operations[operation] ?? 0,
      comparatorOperations[operation] ?? 0,
    );
  same("daily operations", arm.dailyOperations, against.dailyOperations);
  same("served requests", arm.served.total, against.served.total);
  same("unique served pages", arm.served.unique, against.served.unique);
  for (const key of keysOf(arm.usage, against.usage)) {
    const a = arm.usage[key] ?? 0;
    const c = against.usage[key] ?? 0;
    if (!(TOKENS as readonly string[]).includes(key)) same(key, a, c);
    else if (100 * Math.abs(a - c) > c)
      problems.push(`${arm.case} ${key}: ${a} against ${c}, beyond ±1 %`);
  }
  return problems;
}

/**
 * R against a comparator C, per case: model calls, attempts and daily operations at most
 * max(C + 1, ⌈1.1·C⌉); each token proxy at most 1.1·C; logical units and physical requests at
 * most C (no extra fetching); no paid actions.
 */
export function boundedSpendProblems(
  arm: TraceSummary,
  against: TraceSummary,
): string[] {
  const problems: string[] = [];
  const capped = (name: string, a: number, c: number) => {
    if (a > countCap(c))
      problems.push(
        `${arm.case} ${name}: ${a} above ${countCap(c)} (against ${c})`,
      );
  };
  capped("model calls", arm.modelCalls, against.modelCalls);
  capped("attempts", arm.attempts.total, against.attempts.total);
  capped("daily operations", arm.dailyOperations, against.dailyOperations);
  for (const key of TOKENS) {
    const a = arm.usage[key] ?? 0;
    const c = against.usage[key] ?? 0;
    if (10 * a > 11 * c)
      problems.push(`${arm.case} ${key}: ${a} above 110 % of ${c}`);
  }
  const atMost = (name: string, a: number, c: number) => {
    if (a > c) problems.push(`${arm.case} ${name}: ${a} above ${c}`);
  };
  for (const key of LOGICAL_UNITS)
    atMost(key, arm.usage[key] ?? 0, against.usage[key] ?? 0);
  atMost("served requests", arm.served.total, against.served.total);
  atMost("unique served pages", arm.served.unique, against.served.unique);
  if ((arm.usage.paidActions ?? 0) > 0)
    problems.push(`${arm.case} paid actions: ${arm.usage.paidActions}`);
  return problems;
}

/** Every dimension summed over the set must stay within 1.1 × the comparator's sum. */
export function setSpendProblems(
  arm: readonly TraceSummary[],
  against: readonly TraceSummary[],
): string[] {
  const totals = (summaries: readonly TraceSummary[]) => {
    const sum: Record<string, number> = {};
    const add = (key: string, value: number) => {
      sum[key] = (sum[key] ?? 0) + value;
    };
    for (const summary of summaries.filter(comparable)) {
      add("model calls", summary.modelCalls);
      add("attempts", summary.attempts.total);
      add("daily operations", summary.dailyOperations);
      add("served requests", summary.served.total);
      add("unique served pages", summary.served.unique);
      for (const [key, value] of Object.entries(summary.usage)) add(key, value);
    }
    return sum;
  };
  const a = totals(arm);
  const c = totals(against);
  return keysOf(a, c)
    .filter((key) => 10 * (a[key] ?? 0) > 11 * (c[key] ?? 0))
    .map(
      (key) =>
        `over the set, ${key}: ${a[key] ?? 0} above 110 % of ${c[key] ?? 0}`,
    );
}

/** The middle value, or the mean of the two middle values; null for no values. */
export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Makespan ratio arm / comparator for each comparable case at each point. */
export function makespanRatios(
  arm: readonly TraceSummary[],
  against: readonly TraceSummary[],
): Record<string, Record<PointName, number>> {
  const comparators = new Map(
    against.map((summary) => [summary.case, summary]),
  );
  return Object.fromEntries(
    arm.filter(comparable).flatMap((summary) => {
      const comparator = comparators.get(summary.case);
      if (!comparator) return [];
      return [
        [
          summary.case,
          Object.fromEntries(
            LATENCY_POINTS.map(({ name }) => {
              const a = summary.virtualMs[name];
              const c = comparator.virtualMs[name];
              return [name, c > 0 ? a / c : a > 0 ? Infinity : 1];
            }),
          ) as Record<PointName, number>,
        ],
      ];
    }),
  );
}

export type GainReport = ItemResult & {
  verified: { arm: number; against: number };
  /** The median nominal ratio over completed read-heavy cases; null when none completed. */
  median: number | null;
  ratios: Record<string, Record<PointName, number>>;
};

export type ArmVerdict = {
  /** Null for an empty set. */
  arm: Arm | null;
  against: Arm | null;
  pass: boolean;
  isolation: ItemResult;
  accuracy: ItemResult;
  completion: ItemResult;
  spend: ItemResult;
  gain: GainReport;
  fallback: ItemResult;
};

type Pair = { arm: TraceSummary; against: TraceSummary };

function pairs(
  arm: readonly TraceSummary[],
  against: readonly TraceSummary[],
): { pairs: Pair[]; problems: string[] } {
  const problems: string[] = [];
  const comparators = new Map(
    against.map((summary) => [summary.case, summary]),
  );
  const cases = new Set(arm.map((summary) => summary.case));
  for (const summary of against)
    if (!cases.has(summary.case)) problems.push(`${summary.case} is missing`);
  const matched: Pair[] = [];
  for (const summary of arm) {
    const comparator = comparators.get(summary.case);
    if (comparator) matched.push({ arm: summary, against: comparator });
    else problems.push(`${summary.case} has no comparator`);
  }
  return { pairs: matched, problems };
}

/** Item 1: every isolation counter is 0 in every case. */
export function isolationItem(arm: readonly TraceSummary[]): ItemResult {
  return item(
    arm.flatMap((summary) =>
      ISOLATION_COUNTERS.filter(
        (counter) => summary.isolation[counter] !== 0,
      ).map(
        (counter) =>
          `${summary.case} ${counter}: ${summary.isolation[counter]}`,
      ),
    ),
  );
}

/** Item 2: no grade metric above the comparator's, and both false-success counters 0. */
export function accuracyItem(
  arm: readonly TraceSummary[],
  against: readonly TraceSummary[],
): ItemResult {
  const { pairs: matched, problems } = pairs(arm, against);
  for (const { arm: summary, against: comparator } of matched) {
    if (summary.falseSuccess) problems.push(`${summary.case}: a false success`);
    if (summary.completedWithDefect)
      problems.push(`${summary.case}: completed with a defect`);
    if (Boolean(summary.grade) !== Boolean(comparator.grade)) {
      problems.push(`${summary.case}: graded in only one arm`);
      continue;
    }
    if (!summary.grade || !comparator.grade) continue;
    for (const key of keysOf(summary.grade, comparator.grade)) {
      const a = summary.grade[key] ?? 0;
      const c = comparator.grade[key] ?? 0;
      if (a > c) problems.push(`${summary.case} ${key}: ${a} above ${c}`);
    }
  }
  return item(problems);
}

/** Item 3: every case the comparator verifies is verified, and every disposition is as expected. */
export function completionItem(
  arm: readonly TraceSummary[],
  against: readonly TraceSummary[],
): ItemResult {
  const { pairs: matched, problems } = pairs(arm, against);
  for (const { arm: summary, against: comparator } of matched) {
    if (comparator.verified && !summary.verified)
      problems.push(
        `${summary.case}: verified against ${comparator.arm} but not here`,
      );
    if (summary.status !== summary.expectedStatus)
      problems.push(
        `${summary.case}: ended ${summary.status}, expected ${summary.expectedStatus}`,
      );
  }
  return item(problems);
}

/**
 * Item 4: comparable spend. `identical` is P's rule against S; `bounded` is R's rule against S or
 * P, per case and summed over the set. Interrupted cases are judged by items 1–3 only.
 */
export function spendItem(
  arm: readonly TraceSummary[],
  against: readonly TraceSummary[],
  rule: "identical" | "bounded",
): ItemResult {
  const { pairs: matched, problems } = pairs(arm, against);
  const compared = matched.filter(({ arm: summary }) => comparable(summary));
  for (const { arm: summary, against: comparator } of compared)
    problems.push(
      ...(rule === "identical"
        ? identicalSpendProblems(summary, comparator)
        : boundedSpendProblems(summary, comparator)),
    );
  if (rule === "bounded") problems.push(...setSpendProblems(arm, against));
  return item(problems);
}

/**
 * Item 5: strictly more verified completions than the comparator, or lower latency: at the
 * nominal point the median ratio over completed read-heavy cases is at most 0.90, and at every
 * point every read-heavy case is below 1.00 and every other comparable case at most 1.01.
 */
export function gainItem(
  arm: readonly TraceSummary[],
  against: readonly TraceSummary[],
): GainReport {
  const verified = {
    arm: arm.filter((summary) => summary.verified).length,
    against: against.filter((summary) => summary.verified).length,
  };
  const ratios = makespanRatios(arm, against);
  const statuses = new Map(
    against.map((summary) => [summary.case, summary.status]),
  );
  const nominal = arm
    .filter(
      (summary) =>
        summary.kind === "read-heavy" &&
        summary.status === "completed" &&
        statuses.get(summary.case) === "completed" &&
        ratios[summary.case],
    )
    .map((summary) => ratios[summary.case]![NOMINAL_POINT]);
  const middle = median(nominal);
  const latency: string[] = [];
  if (middle === null) latency.push("no completed read-heavy case to compare");
  else if (middle > 0.9)
    latency.push(`median nominal ratio ${round4(middle)} is above 0.90`);
  for (const summary of arm.filter(comparable)) {
    const caseRatios = ratios[summary.case];
    if (!caseRatios) continue;
    for (const { name } of LATENCY_POINTS) {
      const a = summary.virtualMs[name];
      const c = against.find((other) => other.case === summary.case)!.virtualMs[
        name
      ];
      if (summary.kind === "read-heavy" ? !(a < c) : 100 * a > 101 * c)
        latency.push(
          `${summary.case} at ${name}: ratio ${round4(caseRatios[name])} is ${summary.kind === "read-heavy" ? "not below 1.00" : "above 1.01"}`,
        );
    }
  }
  const moreVerified = verified.arm > verified.against;
  const problems =
    moreVerified || !latency.length
      ? []
      : [
          `${verified.arm} verified completions against ${verified.against}, and latency is not lower`,
          ...latency,
        ];
  return {
    ...item(problems),
    verified,
    median: middle === null ? null : round4(middle),
    ratios: Object.fromEntries(
      Object.entries(ratios).map(([id, byPoint]) => [
        id,
        Object.fromEntries(
          Object.entries(byPoint).map(([name, ratio]) => [name, round4(ratio)]),
        ) as Record<PointName, number>,
      ]),
    ),
  };
}

/**
 * Pass items 1–6 of an arm against S (§5.6), over the evaluation set C1–C7, K1, K3 and I1–I5. C3k
 * and the timed and throttled C1 runs have their own rules (`killVerdict`, `timedVerdict`,
 * `throttledVerdict`). `fallback` is item 6: with both switches off the pinned S trace is
 * unchanged and the existing suites pass, which only the harness can see.
 */
export function armVerdict(
  arm: readonly TraceSummary[],
  against: readonly TraceSummary[],
  options: { spend: "identical" | "bounded"; fallback: boolean },
): ArmVerdict {
  const isolation = isolationItem(arm);
  const accuracy = accuracyItem(arm, against);
  const completion = completionItem(arm, against);
  const spend = spendItem(arm, against, options.spend);
  const gain = gainItem(arm, against);
  const fallback = item(
    options.fallback
      ? []
      : ["the pinned single-worker trace changed or an existing suite failed"],
  );
  return {
    arm: arm[0]?.arm ?? null,
    against: against[0]?.arm ?? null,
    pass: [isolation, accuracy, completion, spend, gain, fallback].every(
      (result) => result.pass,
    ),
    isolation,
    accuracy,
    completion,
    spend,
    gain,
    fallback,
  };
}

export type SpecialistsVerdict = {
  /** Whether CHAT_TASK_SPECIALISTS may be enabled. */
  enable: boolean;
  /** Items 1–4 against S and against P, each with the bounded spend rule. */
  againstS: {
    isolation: ItemResult;
    accuracy: ItemResult;
    completion: ItemResult;
    spend: ItemResult;
  };
  againstP: {
    isolation: ItemResult;
    accuracy: ItemResult;
    completion: ItemResult;
    spend: ItemResult;
  };
  /** On the follow-up cases: faster than P, or more verified completions than P. */
  followUp: ItemResult & {
    ratios: Record<string, Record<PointName, number>>;
    verified: { R: number; P: number };
  };
};

function itemsOneToFour(
  arm: readonly TraceSummary[],
  against: readonly TraceSummary[],
) {
  return {
    isolation: isolationItem(arm),
    accuracy: accuracyItem(arm, against),
    completion: completionItem(arm, against),
    spend: spendItem(arm, against, "bounded"),
  };
}

/**
 * The specialists rule (§5.6): R passes items 1–4 against both S and P, and on each follow-up
 * case its makespan is at most 0.90 × P's at the nominal point and at most P's at every point,
 * unless it has strictly more verified follow-up completions than P.
 */
export function specialistsVerdict(
  r: readonly TraceSummary[],
  p: readonly TraceSummary[],
  s: readonly TraceSummary[],
): SpecialistsVerdict {
  const againstS = itemsOneToFour(r, s);
  const againstP = itemsOneToFour(r, p);
  const followUp = (summaries: readonly TraceSummary[]) =>
    summaries.filter((summary) =>
      (FOLLOW_UP_CASES as readonly string[]).includes(summary.case),
    );
  const ratios = makespanRatios(followUp(r), followUp(p));
  const verified = {
    R: followUp(r).filter((summary) => summary.verified).length,
    P: followUp(p).filter((summary) => summary.verified).length,
  };
  const slower: string[] = [];
  for (const id of FOLLOW_UP_CASES) {
    const a = r.find((summary) => summary.case === id);
    const c = p.find((summary) => summary.case === id);
    if (!a || !c) {
      slower.push(`${id} is missing`);
      continue;
    }
    if (100 * a.virtualMs[NOMINAL_POINT] > 90 * c.virtualMs[NOMINAL_POINT])
      slower.push(`${id}: above 0.90 × P at ${NOMINAL_POINT}`);
    for (const { name } of LATENCY_POINTS)
      if (a.virtualMs[name] > c.virtualMs[name])
        slower.push(`${id}: slower than P at ${name}`);
  }
  const followUpProblems =
    verified.R > verified.P || !slower.length
      ? []
      : [
          `${verified.R} verified follow-up completions against P's ${verified.P}, and not faster`,
          ...slower,
        ];
  const followUpItem = {
    ...item(followUpProblems),
    ratios: Object.fromEntries(
      Object.entries(ratios).map(([id, byPoint]) => [
        id,
        Object.fromEntries(
          Object.entries(byPoint).map(([name, ratio]) => [name, round4(ratio)]),
        ) as Record<PointName, number>,
      ]),
    ),
    verified,
  };
  return {
    enable:
      [...Object.values(againstS), ...Object.values(againstP)].every(
        (result) => result.pass,
      ) && followUpItem.pass,
    againstS,
    againstP,
    followUp: followUpItem,
  };
}

/** Timed C1 rounds its measured times to this for the pinned annotation. */
export const WALL_ROUNDING_MS = 100;
const roundWall = (ms: number) =>
  Math.round(ms / WALL_ROUNDING_MS) * WALL_ROUNDING_MS;

/**
 * A5, timed C1 (gating): elapsed drain() time on the real clock, with the fetch stub and every
 * model call sleeping. P/S must be at most 0.85. R is reported, never gated.
 */
export function timedVerdict(wallMs: {
  S: number;
  P: number;
  R?: number;
}): ItemResult & {
  ratio: number;
  rRatio: number | null;
  annotation: { S: number; P: number; R?: number };
} {
  const ratio = wallMs.P / wallMs.S;
  return {
    ...item(
      100 * wallMs.P <= 85 * wallMs.S
        ? []
        : [`timed C1: P/S ${round4(ratio)} is above 0.85`],
    ),
    ratio: round4(ratio),
    rRatio: wallMs.R === undefined ? null : round4(wallMs.R / wallMs.S),
    annotation: {
      S: roundWall(wallMs.S),
      P: roundWall(wallMs.P),
      ...(wallMs.R === undefined ? {} : { R: roundWall(wallMs.R) }),
    },
  };
}

/**
 * A5, throttled C1: the reader answers 429 beyond 4 requests in flight. P must still complete
 * verified, every grade metric 0, every isolation counter 0. Its extra spend and elapsed time
 * against unthrottled P are reported and never gated, because throttled retries add sends by
 * construction. Both runs are timed (A5), so `unthrottled` is P's timed C1; the elapsed difference
 * is rounded to `WALL_ROUNDING_MS`, an annotation that is never pinned.
 */
export function throttledVerdict(
  throttled: TraceSummary,
  unthrottled: TraceSummary,
): ItemResult & {
  extra: {
    pageReads: number;
    attempts: number;
    served: number;
    wallMs: number | null;
  };
} {
  const problems: string[] = [];
  if (!throttled.verified)
    problems.push(
      `${throttled.case}: not a verified completion (${throttled.status})`,
    );
  for (const [key, value] of Object.entries(throttled.grade ?? {}))
    if (value > 0) problems.push(`${throttled.case} ${key}: ${value}`);
  problems.push(...isolationItem([throttled]).problems);
  return {
    ...item(problems),
    extra: {
      pageReads:
        (throttled.usage.pageReads ?? 0) - (unthrottled.usage.pageReads ?? 0),
      attempts: throttled.attempts.total - unthrottled.attempts.total,
      served: throttled.served.total - unthrottled.served.total,
      wallMs:
        throttled.wallMs === null || unthrottled.wallMs === null
          ? null
          : roundWall(throttled.wallMs - unthrottled.wallMs),
    },
  };
}

export type KillDelta = {
  pageReads: number;
  attempts: number;
  storedBytes: number;
};

/**
 * A11, C3k: each arm killed with reads in flight. Each arm's page reads, attempts and stored bytes
 * are reported against S. Only the correctness bound is gated: a group re-reads exactly its
 * uncommitted members, so P's page reads exceed its unkilled C3 run by its reads in flight at the
 * kill. Spend parity is not gated (§8 risk 5).
 */
export function killVerdict(
  runs: { S: TraceSummary; P: TraceSummary; R?: TraceSummary },
  options: { unkilled: TraceSummary; inFlight: number },
): ItemResult & {
  extraPageReads: number;
  deltas: Partial<Record<Arm, KillDelta>>;
} {
  const pageReads = (summary: TraceSummary) => summary.usage.pageReads ?? 0;
  const delta = (summary: TraceSummary): KillDelta => ({
    pageReads: pageReads(summary) - pageReads(runs.S),
    attempts: summary.attempts.total - runs.S.attempts.total,
    storedBytes:
      (summary.usage.storedBytes ?? 0) - (runs.S.usage.storedBytes ?? 0),
  });
  const extraPageReads = pageReads(runs.P) - pageReads(options.unkilled);
  return {
    ...item(
      extraPageReads === options.inFlight
        ? []
        : [
            `C3k: P read ${extraPageReads} extra pages, but ${options.inFlight} reads were in flight at the kill`,
          ],
    ),
    extraPageReads,
    deltas: {
      S: delta(runs.S),
      P: delta(runs.P),
      ...(runs.R ? { R: delta(runs.R) } : {}),
    },
  };
}
