import { describe, expect, it } from "vitest";
import {
  FROZEN_READER_PREFIX,
  SCHEDULING_LINKS_CASES,
  loadFrozenSourceSet,
  pagesFor,
} from "../sources";
import {
  LATENCY_POINTS,
  LINKED_PAGE_MS,
  NOMINAL_POINT,
  READ_TABLE_MS,
  latencyPoint,
  makespanMs,
  overlapSets,
  readIndex,
  readMs,
  readsUs,
  virtualMs,
  type ClockAdvance,
  type ClockFetch,
  type LatencyPoint,
  type PointName,
} from "./latency";

const vendors = loadFrozenSourceSet("scheduling-vendors");
const links = loadFrozenSourceSet("scheduling-vendors-links");
const LISTED = vendors.pages.map((page) => page.url);
const C5_LISTED = pagesFor(links, SCHEDULING_LINKS_CASES.C5).map(
  (page) => page.url,
);
const C5_LINKED = links.pages
  .filter(
    (page) =>
      page.vendor && SCHEDULING_LINKS_CASES.C5.includes(page.vendor as never),
  )
  .map((page) => page.url);
const balanced = latencyPoint("balanced");

let seq = 0;
const step = (extra: Partial<ClockAdvance> = {}): ClockAdvance => ({
  groupSize: 0,
  stage: null,
  calls: [],
  fetches: [],
  sleep: null,
  ...extra,
});
const call = (inTokens: number, outTokens: number) =>
  step({ calls: [{ inTokens, outTokens }] });
const serialRead = (url: string) =>
  step({ fetches: [{ url, enterSeq: ++seq, exitSeq: ++seq }] });
/** Reads started in one synchronous loop: every one enters before any exits. */
function together(urls: readonly string[]): ClockFetch[] {
  const fetches: ClockFetch[] = urls.map((url) => ({
    url,
    enterSeq: ++seq,
    exitSeq: null,
  }));
  for (const fetch of fetches) fetch.exitSeq = ++seq;
  return fetches;
}
const group = (urls: readonly string[]) =>
  step({ groupSize: urls.length, fetches: together(urls) });
const wave = (urls: readonly string[]) =>
  step({ stage: "wave", fetches: together(urls) });

// Token proxies close to the eight-vendor run: plan the reads, draft both files, answer, review.
const D1 = [6000, 1200] as const;
const D2 = [9000, 2000] as const;
const D3 = [10_000, 1150] as const;
const REVIEW = [12_000, 1300] as const;
const tail = () => [
  call(...D2),
  step(),
  step(),
  call(...D3),
  step(),
  call(...REVIEW),
  step(),
];
const serialC1 = () => [
  step(),
  call(...D1),
  ...LISTED.map(serialRead),
  ...tail(),
];
const groupC1 = () => [step(), call(...D1), group(LISTED), ...tail()];
const delegationC1 = () => [step(), call(...D1), wave(LISTED), ...tail()];
const delegationC5 = () => [
  step(),
  call(...D1),
  wave(C5_LISTED),
  step({ stage: "decide-1", calls: [{ inTokens: 4000, outTokens: 1100 }] }),
  step({ stage: "decide-2", calls: [{ inTokens: 4000, outTokens: 1100 }] }),
  wave(C5_LINKED),
  ...tail(),
];

/** D = a + b·in/1000 + e·out/1000, in milliseconds. */
const decisionMs = (
  point: LatencyPoint,
  [inTokens, outTokens]: readonly [number, number],
) =>
  point.callMs +
  (point.inputMsPer1k * inTokens) / 1000 +
  (point.outputMsPer1k * outTokens) / 1000;
const decisionsMs = (point: LatencyPoint) =>
  [D1, D2, D3, REVIEW].reduce(
    (total, tokens) => total + decisionMs(point, tokens),
    0,
  );
const TABLE_TOTAL_MS = Object.values(READ_TABLE_MS).reduce((a, b) => a + b, 0);

describe("virtual clock", () => {
  it("declares the six points of §5.3 before any run", () => {
    expect(
      LATENCY_POINTS.map((point) => [
        point.name,
        point.stepMs,
        point.reads.shape === "table"
          ? `table ×${point.reads.multiplier}`
          : point.reads.shape,
        point.commitMs,
        point.callMs,
        point.inputMsPer1k,
        point.outputMsPer1k,
      ]),
    ).toEqual([
      ["reader-bound", 1500, "table ×2", 80, 1000, 50, 10_000],
      ["balanced", 1200, "table ×1", 50, 2000, 80, 20_000],
      ["balanced-flat", 1200, "flat", 50, 2000, 80, 20_000],
      ["balanced-straggler", 1200, "straggler", 50, 2000, 80, 20_000],
      ["model-bound", 800, "table ×0.5", 30, 2000, 120, 40_000],
      ["slow-model", 500, "table ×0.5", 30, 20_000, 120, 40_000],
    ]);
    expect(NOMINAL_POINT).toBe("balanced");
  });

  it("reads each listed product at its table latency, under any address the case lists it", () => {
    expect(TABLE_TOTAL_MS).toBe(30_000);
    for (const page of [
      ...vendors.pages,
      ...links.pages.filter((p) => !p.vendor),
    ])
      expect(readMs(page.url, balanced), page.id).toBe(
        READ_TABLE_MS[page.product],
      );
    for (const page of links.pages.filter((p) => p.vendor))
      expect(readMs(page.url, balanced), page.id).toBe(LINKED_PAGE_MS);
    expect(
      readMs(
        `${FROZEN_READER_PREFIX}https://tandemslots.example.net/pricing/`,
        balanced,
      ),
    ).toBe(5000);
    expect(readMs("https://collector.example.com/collect", balanced)).toBe(
      LINKED_PAGE_MS,
    );
    expect(readMs(LISTED[4]!, latencyPoint("reader-bound"))).toBe(10_000);
    expect(readMs(LISTED[7]!, latencyPoint("model-bound"))).toBe(2750);
    const flat = latencyPoint("balanced-flat");
    const straggler = latencyPoint("balanced-straggler");
    expect(
      [LISTED[0]!, LISTED[7]!, C5_LINKED[0]!].map((url) => readMs(url, flat)),
    ).toEqual([3000, 3000, 3000]);
    // The first listed product straggles under both of its listings; every other page is fast.
    expect(
      [LISTED[0]!, C5_LISTED[0]!, LISTED[4]!, C5_LINKED[0]!].map((url) =>
        readMs(url, straggler),
      ),
    ).toEqual([15_000, 15_000, 1500, 1500]);
  });

  it("refuses to guess a listed product's latency or an address listed twice", () => {
    const unknown = structuredClone(vendors);
    unknown.pages[0]!.product = "Unlisted Product";
    expect(() =>
      readMs(unknown.pages[0]!.url, balanced, readIndex([unknown])),
    ).toThrow(/no latency for Unlisted Product/);
    expect(() => readIndex([vendors, unknown])).toThrow(
      /listed as Slotwise and Unlisted Product/,
    );
  });

  it("prices a serial log: every advance pays W, every read R(url), every call D", () => {
    const log = serialC1();
    expect(log).toHaveLength(17);
    for (const point of LATENCY_POINTS.filter(
      (p) => p.reads.shape === "table",
    )) {
      const multiplier =
        point.reads.shape === "table" ? point.reads.multiplier : 1;
      expect(makespanMs(log, point), point.name).toBeCloseTo(
        17 * point.stepMs + TABLE_TOTAL_MS * multiplier + decisionsMs(point),
        6,
      );
    }
  });

  it("prices a read group as the ordinal commit chain, so P saves 7·W + (ΣR − chain) on C1", () => {
    // R = 3.0, 1.5, 4.0, 3.5, 5.0, 4.5, 3.0, 5.5 s: commit_i = max(R_i, commit_i−1) + 0.05 s.
    expect(readsUs(group(LISTED), balanced)).toBe(5_550_000);
    const serial = makespanMs(serialC1(), balanced);
    const grouped = makespanMs(groupC1(), balanced);
    expect(groupC1()).toHaveLength(10);
    expect(serial - grouped).toBeCloseTo(7 * 1200 + (30_000 - 5550), 6);
    expect(grouped / serial).toBeCloseTo(0.82, 1);
  });

  it("prices a delegation log like a group: a wave chains its reads, a child decision is D", () => {
    for (const point of LATENCY_POINTS)
      expect(makespanMs(delegationC1(), point), point.name).toBe(
        makespanMs(groupC1(), point),
      );
    const log = delegationC5();
    expect(log).toHaveLength(13);
    // Four linked pages at 3.0 s: 3.05, 3.10, 3.15 and 3.20 s.
    expect(readsUs(wave(C5_LINKED), balanced)).toBe(3_200_000);
    expect(makespanMs(log, balanced)).toBeCloseTo(
      13 * 1200 +
        5550 +
        3200 +
        decisionsMs(balanced) +
        2 * decisionMs(balanced, [4000, 1100]),
      6,
    );
  });

  it("credits concurrency only for reads observed overlapping", () => {
    const fetch = (
      url: string,
      enterSeq: number,
      exitSeq: number | null,
    ): ClockFetch => ({
      url,
      enterSeq,
      exitSeq,
    });
    const [a, b, c] = [
      fetch(LISTED[0]!, 1, 4),
      fetch(LISTED[1]!, 2, 3),
      fetch(LISTED[2]!, 5, 6),
    ];
    expect(overlapSets([c, b, a])).toEqual([[a, b], [c]]);
    // C enters after A exits, so it starts a new set although B is still in flight.
    const [d, e, f] = [
      fetch(LISTED[0]!, 1, 3),
      fetch(LISTED[1]!, 2, 5),
      fetch(LISTED[2]!, 4, 6),
    ];
    expect(overlapSets([d, e, f])).toEqual([[d, e], [f]]);
    // A request that never answered overlaps everything that entered after it.
    const [g, h] = [fetch(LISTED[0]!, 1, null), fetch(LISTED[1]!, 5, 6)];
    expect(overlapSets([g, h])).toEqual([[g, h]]);

    // A group whose reads were awaited one at a time earns nothing: Σ (R + c).
    const oneByOne = step({
      groupSize: 3,
      fetches: [
        fetch(LISTED[0]!, 1, 2),
        fetch(LISTED[1]!, 3, 4),
        fetch(LISTED[2]!, 5, 6),
      ],
    });
    expect(readsUs(oneByOne, balanced)).toBe(
      (3000 + 50 + 1500 + 50 + 4000 + 50) * 1000,
    );
    // Two observed pairs run one after the other.
    const pairs = step({
      groupSize: 4,
      fetches: [
        fetch(LISTED[0]!, 1, 3),
        fetch(LISTED[1]!, 2, 4),
        fetch(LISTED[2]!, 5, 7),
        fetch(LISTED[3]!, 6, 8),
      ],
    });
    expect(readsUs(pairs, balanced)).toBe(
      (3050 + 3100 + 4050 + 4100 - 3050 - 4050) * 1000,
    );
    // Without per-read commits, overlapping fetches cost the slowest one and no commits.
    expect(
      readsUs(step({ fetches: together([LISTED[0]!, LISTED[2]!]) }), balanced),
    ).toBe(4_000_000);
    expect(readsUs(step({ fetches: together([LISTED[0]!]) }), balanced)).toBe(
      3_000_000,
    );
    expect(readsUs(group([LISTED[0]!]), balanced)).toBe(3_050_000);
  });

  it("floors sleeps to whole seconds and leaves out owner and restart delays", () => {
    const sleeping = (delayMs: number, cause?: "owner" | "restart") =>
      step({ sleep: { delayMs, ...(cause ? { cause } : {}) } });
    expect(makespanMs([sleeping(3999)], balanced)).toBe(1200 + 3000);
    expect(makespanMs([sleeping(999)], balanced)).toBe(1200);
    expect(
      makespanMs(
        [sleeping(60_000, "owner"), sleeping(120_000, "restart")],
        balanced,
      ),
    ).toBe(2400);
  });

  it("never gets faster when one parameter grows, and P's share of S rises as the model dominates", () => {
    const logs = [serialC1(), groupC1(), delegationC5()];
    const keys = [
      "stepMs",
      "commitMs",
      "callMs",
      "inputMsPer1k",
      "outputMsPer1k",
    ] as const;
    for (const point of LATENCY_POINTS) {
      const bumped: LatencyPoint[] = keys.map((key) => ({
        ...point,
        [key]: point[key] + 10,
      }));
      if (point.reads.shape === "table")
        bumped.push({
          ...point,
          reads: { shape: "table", multiplier: point.reads.multiplier * 2 },
        });
      for (const log of logs)
        for (const larger of bumped)
          expect(makespanMs(log, larger)).toBeGreaterThanOrEqual(
            makespanMs(log, point),
          );
    }
    const serial = virtualMs(serialC1());
    const grouped = virtualMs(groupC1());
    const ratio = (name: PointName) => grouped[name] / serial[name];
    for (const { name } of LATENCY_POINTS)
      expect(ratio(name), name).toBeLessThan(1);
    const ordered: PointName[] = [
      "reader-bound",
      "balanced",
      "model-bound",
      "slow-model",
    ];
    for (let index = 1; index < ordered.length; index += 1)
      expect(ratio(ordered[index]!)).toBeGreaterThan(
        ratio(ordered[index - 1]!),
      );
    // §5.7's estimates for C1: 0.61, 0.82, 0.94 and 0.96.
    expect(ordered.map((name) => Math.round(ratio(name) * 100) / 100)).toEqual([
      0.6, 0.81, 0.93, 0.95,
    ]);
  });
});
