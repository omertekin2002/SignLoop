import {
  FROZEN_READER_PREFIX,
  loadFrozenSourceSet,
  normalizeUrl,
  type FrozenSourceSet,
} from "../sources";

/**
 * The virtual clock of the durable arms (design §5.3). It prices a recorded trace after the run,
 * so every parameter point comes from one execution and no behaviour depends on the parameters:
 *
 *   makespan = Σ over advances (W + work) + Σ sleeps floored to whole seconds
 *
 * where work is D = a + b·in/1000 + e·out/1000 per model call (a decision, review or child
 * decision), R(url) per serial read, and the ordinal commit chain for reads observed in flight
 * together. Drafts, verification, the fold and finish cost nothing beyond W. Owner and restart
 * delays are the same in every arm, so they are left out. Sums are kept in integer microseconds,
 * so the result does not depend on the order of the advances.
 */

export type ReadShape =
  | { shape: "table"; multiplier: number }
  | { shape: "flat" }
  | { shape: "straggler" };

export type PointName =
  | "reader-bound"
  | "balanced"
  | "balanced-flat"
  | "balanced-straggler"
  | "model-bound"
  | "slow-model";

export type LatencyPoint = {
  name: PointName;
  /** W: the Workflow step, claim and save around every advance. */
  stepMs: number;
  reads: ReadShape;
  /** c: one ordinal commit of a read inside a group or a delegation wave. */
  commitMs: number;
  /** a: a model call's fixed latency. */
  callMs: number;
  /** b: per 1,000 input tokens. */
  inputMsPer1k: number;
  /** e: per 1,000 output tokens. */
  outputMsPer1k: number;
};

/** The six points, declared before any run. */
export const LATENCY_POINTS: readonly LatencyPoint[] = Object.freeze([
  {
    name: "reader-bound",
    stepMs: 1500,
    reads: { shape: "table", multiplier: 2 },
    commitMs: 80,
    callMs: 1000,
    inputMsPer1k: 50,
    outputMsPer1k: 10_000,
  },
  {
    name: "balanced",
    stepMs: 1200,
    reads: { shape: "table", multiplier: 1 },
    commitMs: 50,
    callMs: 2000,
    inputMsPer1k: 80,
    outputMsPer1k: 20_000,
  },
  {
    name: "balanced-flat",
    stepMs: 1200,
    reads: { shape: "flat" },
    commitMs: 50,
    callMs: 2000,
    inputMsPer1k: 80,
    outputMsPer1k: 20_000,
  },
  {
    name: "balanced-straggler",
    stepMs: 1200,
    reads: { shape: "straggler" },
    commitMs: 50,
    callMs: 2000,
    inputMsPer1k: 80,
    outputMsPer1k: 20_000,
  },
  {
    name: "model-bound",
    stepMs: 800,
    reads: { shape: "table", multiplier: 0.5 },
    commitMs: 30,
    callMs: 2000,
    inputMsPer1k: 120,
    outputMsPer1k: 40_000,
  },
  {
    name: "slow-model",
    stepMs: 500,
    reads: { shape: "table", multiplier: 0.5 },
    commitMs: 30,
    callMs: 20_000,
    inputMsPer1k: 120,
    outputMsPer1k: 40_000,
  },
] satisfies LatencyPoint[]);

/** The nominal point, where the median gain is judged (§5.6). */
export const NOMINAL_POINT: PointName = "balanced";

export function latencyPoint(name: PointName): LatencyPoint {
  return LATENCY_POINTS.find((point) => point.name === name)!;
}

/** Read table ×1: an owner-listed product's page, under whichever address the case lists it. */
export const READ_TABLE_MS: Readonly<Record<string, number>> = Object.freeze({
  Slotwise: 3000,
  "Cadence Hub": 1500,
  Bookwell: 4000,
  Meetfold: 3500,
  "Tandem Slots": 5000,
  Calendrome: 4500,
  "Quorum Book": 3000,
  "Pinpoint Rooms": 5500,
});
/** Any page the owner did not list: a linked page, or an address outside the frozen sets. */
export const LINKED_PAGE_MS = 3000;
/** The flat shape reads every page in 3.0 s. */
export const FLAT_READ_MS = 3000;
/** The straggler shape reads every page in 1.5 s, except the first listed product's in 15 s. */
export const STRAGGLER = Object.freeze({
  product: "Slotwise",
  ms: 15_000,
  otherMs: 1500,
});

/** The page a request reads, as sent: the frozen reader's prefix removed. */
export function readerTarget(url: string): string {
  return url.startsWith(FROZEN_READER_PREFIX)
    ? url.slice(FROZEN_READER_PREFIX.length)
    : url;
}

/** A request's comparable page address: `readerTarget`, then `normalizeUrl`, in lower case. */
export function pageAddress(url: string): string {
  return normalizeUrl(readerTarget(url)).toLowerCase();
}

/** The owner-listed product a read address belongs to, or null for any other page. */
export type ReadIndex = (url: string) => string | null;

export function readIndex(sets: readonly FrozenSourceSet[]): ReadIndex {
  const products = new Map<string, string>();
  for (const set of sets) {
    for (const page of set.pages) {
      if (page.vendor) continue;
      const key = pageAddress(page.url);
      const known = products.get(key);
      if (known !== undefined && known !== page.product)
        throw new Error(
          `${page.url} is listed as ${known} and ${page.product}`,
        );
      products.set(key, page.product);
    }
  }
  return (url) => products.get(pageAddress(url)) ?? null;
}

let frozen: ReadIndex | undefined;

/** The index of the frozen sets the arms read: `scheduling-vendors` and `scheduling-vendors-links`. */
export function frozenReadIndex(): ReadIndex {
  frozen ??= readIndex(
    ["scheduling-vendors", "scheduling-vendors-links"].map(loadFrozenSourceSet),
  );
  return frozen;
}

/** R(url) at a point. A listed product missing from the read table is an error, not a guess. */
export function readMs(
  url: string,
  point: LatencyPoint,
  index: ReadIndex = frozenReadIndex(),
): number {
  const product = index(url);
  const tableMs = product === null ? LINKED_PAGE_MS : READ_TABLE_MS[product];
  if (tableMs === undefined)
    throw new Error(`The read table has no latency for ${product}`);
  switch (point.reads.shape) {
    case "flat":
      return FLAT_READ_MS;
    case "straggler":
      return product === STRAGGLER.product ? STRAGGLER.ms : STRAGGLER.otherMs;
    case "table":
      return tableMs * point.reads.multiplier;
  }
}

export type ClockCall = { inTokens: number; outTokens: number };
export type ClockFetch = {
  url: string;
  enterSeq: number;
  /** Null when the request never answered: it stays in flight to the end of its advance. */
  exitSeq: number | null;
};
/** The parts of a recorded advance the clock reads (`AdvanceRecord` in trace.ts). */
export type ClockAdvance = {
  groupSize: number;
  stage: string | null;
  calls: readonly ClockCall[];
  fetches: readonly ClockFetch[];
  sleep: { delayMs: number; cause?: "owner" | "restart" } | null;
};

/** D in microseconds: b and e are milliseconds per 1,000 tokens, so microseconds per token. */
export function callUs(call: ClockCall, point: LatencyPoint): number {
  return (
    point.callMs * 1000 +
    point.inputMsPer1k * call.inTokens +
    point.outputMsPer1k * call.outTokens
  );
}

/**
 * Fetches in the order they entered, split into sets observed in flight together: every member of
 * a set entered before any member exited. A fetch that entered after a member of the current set
 * had exited starts the next set, so concurrency is credited only where it was observed.
 */
export function overlapSets<T extends ClockFetch>(
  fetches: readonly T[],
): T[][] {
  const sets: T[][] = [];
  let firstExit = -Infinity;
  for (const fetch of [...fetches].sort((a, b) => a.enterSeq - b.enterSeq)) {
    const exit = fetch.exitSeq ?? Infinity;
    const current = sets.at(-1);
    if (current && fetch.enterSeq < firstExit) {
      current.push(fetch);
      firstExit = Math.min(firstExit, exit);
    } else {
      sets.push([fetch]);
      firstExit = exit;
    }
  }
  return sets;
}

/** A read group and a delegation's wave commit each read on its own, in ordinal order. */
export const commitsEachRead = (advance: ClockAdvance) =>
  advance.groupSize > 0 || advance.stage === "wave";

/**
 * The reads of one advance in microseconds. Each observed set runs the chain commit_i =
 * max(R_i, commit_{i−1}) + c from the set's start and ends at its last commit; sets run one after
 * another. Without per-read commits c is 0, so a serial read costs R(url).
 */
export function readsUs(
  advance: ClockAdvance,
  point: LatencyPoint,
  index: ReadIndex = frozenReadIndex(),
): number {
  const commitUs = commitsEachRead(advance) ? point.commitMs * 1000 : 0;
  let total = 0;
  for (const set of overlapSets(advance.fetches)) {
    let commit = 0;
    for (const fetch of set)
      commit =
        Math.max(readMs(fetch.url, point, index) * 1000, commit) + commitUs;
    total += commit;
  }
  return total;
}

function sleepUs(sleep: ClockAdvance["sleep"]): number {
  if (!sleep || sleep.cause === "owner" || sleep.cause === "restart") return 0;
  return Math.floor(sleep.delayMs / 1000) * 1_000_000;
}

/** One advance in microseconds: W, its model calls and reads, and the sleep that followed it. */
export function advanceUs(
  advance: ClockAdvance,
  point: LatencyPoint,
  index: ReadIndex = frozenReadIndex(),
): number {
  let us =
    point.stepMs * 1000 +
    readsUs(advance, point, index) +
    sleepUs(advance.sleep);
  for (const call of advance.calls) us += callUs(call, point);
  return us;
}

/** The makespan of a recorded run at one point, in milliseconds (exact to the microsecond). */
export function makespanMs(
  advances: readonly ClockAdvance[],
  point: LatencyPoint,
  index: ReadIndex = frozenReadIndex(),
): number {
  let us = 0;
  for (const advance of advances) us += advanceUs(advance, point, index);
  return us / 1000;
}

/** The makespan at every point. */
export function virtualMs(
  advances: readonly ClockAdvance[],
  points: readonly LatencyPoint[] = LATENCY_POINTS,
  index: ReadIndex = frozenReadIndex(),
): Record<PointName, number> {
  return Object.fromEntries(
    points.map((point) => [point.name, makespanMs(advances, point, index)]),
  ) as Record<PointName, number>;
}
