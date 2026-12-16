import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_USAGE, type TaskUsage } from "./budget";
import { RunError } from "./store";
import {
  finishGroup,
  GroupDeadline,
  readGroup,
  RETRY_WAIT,
  retryAt,
  runWave,
  type GroupMemberResult,
  type StoredResults,
  type WaveRead,
} from "./read-groups";
import type { NewCapture } from "./artifacts";
import type { StepResult } from "./operations";
import type { RunAction, RunRow } from "./types";

const asOf = new Date("2026-12-15T10:00:00.000Z");
const runWith = (usage: Partial<TaskUsage> = {}) =>
  ({
    asOf,
    usage: { ...EMPTY_USAGE, ...usage },
    work: { readRetries: 1 },
  }) as unknown as RunRow;

const RESERVATIONS: Record<string, Partial<TaskUsage>> = {
  read_url: { pageReads: 1, storedBytes: 36_000 },
  http_get: { httpFetches: 1, storedBytes: 36_000 },
  search_web: { searches: 1 },
  read_file: {},
  read_source: {},
};
const menu = {
  parallel: (a: RunAction) => a.tool in RESERVATIONS && a.effect === "read",
  operation: (a: RunAction) => ({
    kind: "read" as const,
    amount: RESERVATIONS[a.tool],
    actionId: a.id,
  }),
};
/** No action has been sent yet. */
const none: ReadonlyMap<string, number> = new Map();
let next = 0;
function act(
  tool: string,
  input: unknown = {},
  extra: Partial<RunAction> = {},
): RunAction {
  const n = next++;
  return {
    id: `action-${n}`,
    batch: 1,
    ordinal: n,
    goalVersion: 1,
    callId: `call-${n}`,
    tool,
    input,
    effect: "read",
    state: "pending",
    result: null,
    receipt: null,
    digest: `digest-${n}`,
    ...extra,
  };
}
const page = (url: string, extra?: Partial<RunAction>) =>
  act("read_url", { url }, extra);
const vendor = (n: number, extra?: Partial<RunAction>) =>
  page(`https://vendor${n}.example.com/pricing`, extra);
const due = (ms: number) => ({
  error: "Too many requests",
  retryAt: new Date(asOf.getTime() + ms).toISOString(),
});
const ids = (pick: ReturnType<typeof readGroup>) =>
  pick && "members" in pick ? pick.members.map((a) => a.id) : pick;

describe("readGroup", () => {
  it("takes the contiguous parallel prefix from the head and stops at a serial action", () => {
    const batch = [
      vendor(1),
      vendor(2),
      act("ask_owner", { question: "Who?" }),
      vendor(3),
    ];
    expect(ids(readGroup(runWith(), batch, batch[0]!, menu, none))).toEqual([
      batch[0]!.id,
      batch[1]!.id,
    ]);
    // A draft of a parallel tool is not a read, and an unknown tool is never parallel.
    const drafts = [vendor(4), vendor(5, { effect: "draft" }), vendor(6)];
    expect(ids(readGroup(runWith(), drafts, drafts[0]!, menu, none))).toEqual([
      drafts[0]!.id,
    ]);
    const plan = [vendor(7), act("update_plan"), vendor(8)];
    expect(ids(readGroup(runWith(), plan, plan[0]!, menu, none))).toEqual([
      plan[0]!.id,
    ]);
  });

  it("skips members an earlier group settled and starts at the head", () => {
    const batch = [
      vendor(1, { state: "succeeded" }),
      vendor(2),
      vendor(3, { state: "failed" }),
      vendor(4),
    ];
    expect(ids(readGroup(runWith(), batch, batch[1]!, menu, none))).toEqual([
      batch[1]!.id,
      batch[3]!.id,
    ]);
  });

  it("caps a group at eight members, at width, at two searches and at two reads per host", () => {
    const ten = Array.from({ length: 10 }, (_, n) => vendor(n));
    expect(ids(readGroup(runWith(), ten, ten[0]!, menu, none))).toHaveLength(8);
    expect(ids(readGroup(runWith(), ten, ten[0]!, menu, none, 3))).toHaveLength(
      3,
    );
    expect(ids(readGroup(runWith(), ten, ten[0]!, menu, none, 1))).toHaveLength(
      1,
    );
    expect(
      ids(readGroup(runWith(), ten, ten[0]!, menu, none, 20)),
    ).toHaveLength(8);

    const searches = [
      act("search_web", { query: "one" }),
      act("search_web", { query: "two" }),
      act("search_web", { query: "three" }),
      vendor(1),
    ];
    expect(
      ids(readGroup(runWith(), searches, searches[0]!, menu, none)),
    ).toEqual(searches.slice(0, 2).map((a) => a.id));

    // www. is the same host, and an http_get counts toward its host too.
    const host = [
      page("https://same.example.com/a"),
      page("https://www.same.example.com/b"),
      act("http_get", { url: "https://same.example.com/c.json" }),
      vendor(1),
    ];
    expect(ids(readGroup(runWith(), host, host[0]!, menu, none))).toEqual(
      host.slice(0, 2).map((a) => a.id),
    );
    // Documents and captured sources have no host.
    const local = [
      act("read_file", { fileId: "f" }),
      act("read_file", { fileId: "f", offset: 12_000 }),
      act("read_file", { fileId: "f", offset: 24_000 }),
      act("read_source", { id: "s" }),
    ];
    expect(
      ids(readGroup(runWith(), local, local[0]!, menu, none)),
    ).toHaveLength(4);
  });

  it("folds each member's whole reservation and attempt, and stops at the first that does not fit", () => {
    const batch = [
      act("search_web", { query: "q" }),
      vendor(1),
      vendor(2),
      vendor(3),
    ];
    const pick = readGroup(
      runWith({ pageReads: 23 }),
      batch,
      batch[0]!,
      menu,
      none,
    );
    expect(ids(pick)).toEqual(batch.slice(0, 2).map((a) => a.id));
    expect(pick).toMatchObject({
      amount: { pageReads: 1, storedBytes: 36_000, searches: 1 },
      after: { pageReads: 24, storedBytes: 36_000, searches: 1, attempts: 2 },
    });
    // No member runs on its attempt alone: a later read that fits is not taken past one that does not.
    const mixed = [
      act("search_web", { query: "q" }),
      vendor(4),
      act("read_file", { fileId: "f" }),
    ];
    expect(
      ids(readGroup(runWith({ pageReads: 24 }), mixed, mixed[0]!, menu, none)),
    ).toEqual([mixed[0]!.id]);
  });

  it("keeps room after each later member for every retry S may send of each earlier page read or fetch before the next read, and for its own next retry", () => {
    const four = [vendor(1), vendor(2), vendor(3), vendor(4)];
    const at = (usage: Partial<TaskUsage>, batch = four) =>
      ids(readGroup(runWith(usage), batch, batch[0]!, menu, none));
    // Five pages are left: two reads, both retries of the first and the second's own retry still
    // fit, and a third read would not.
    expect(at({ pageReads: 19 })).toEqual([four[0]!.id, four[1]!.id]);
    // Four are left: the second read would fit beside both of the first one's retries, which S
    // sends before it when the first is throttled twice, but its own retry, which S decides only
    // after them, would not.
    expect(at({ pageReads: 20 })).toEqual([four[0]!.id]);
    expect(at({ pageReads: 21 })).toEqual([four[0]!.id]);
    expect(at({ pageReads: 22 })).toEqual([four[0]!.id]);
    // A fresh budget still gives a first group of eight: eight reads, two retries of each of the
    // first seven and one of the eighth take 23 of the 24 pages.
    const ten = Array.from({ length: 10 }, (_, n) => vendor(n + 10));
    expect(at({}, ten)).toHaveLength(8);
    expect(at({ pageReads: 1 }, ten)).toHaveLength(8);
    expect(at({ pageReads: 2 }, ten)).toHaveLength(7);
    expect(at({ pageReads: 3 }, ten)).toHaveLength(7);
    // Searches, documents and captured sources are never retried, so they keep no room, but
    // they still leave room for the reads before them.
    const mixed = [
      vendor(5),
      act("search_web", { query: "q" }),
      act("read_source", { id: "s" }),
      vendor(6),
    ];
    expect(at({ pageReads: 21 }, mixed)).toEqual(
      mixed.slice(0, 3).map((a) => a.id),
    );
    expect(at({ pageReads: 21, attempts: 176 }, mixed)).toEqual(
      mixed.slice(0, 2).map((a) => a.id),
    );
    // Fetches keep room in their own budget, and every read keeps room for its attempts and bytes.
    const fetches = [1, 2, 3].map((n) =>
      act("http_get", { url: `https://api${n}.example.com/v1/prices` }),
    );
    expect(at({ httpFetches: 11 }, fetches)).toEqual(
      fetches.slice(0, 2).map((a) => a.id),
    );
    expect(at({ httpFetches: 12 }, fetches)).toEqual([fetches[0]!.id]);
    expect(at({ attempts: 175 })).toEqual([four[0]!.id, four[1]!.id]);
    expect(at({ attempts: 176 })).toEqual([four[0]!.id]);
    const ceiling = 16 * 1024 * 1024;
    expect(at({ storedBytes: ceiling - 5 * 36_000 })).toEqual([
      four[0]!.id,
      four[1]!.id,
    ]);
    expect(at({ storedBytes: ceiling - 5 * 36_000 + 1 })).toEqual([
      four[0]!.id,
    ]);
  });

  it("keeps room for two retries of a read never sent, one of a read on its second send and none on its third", () => {
    const first = vendor(1);
    const second = vendor(2);
    const pair = [first, second];
    // [sends of the first read, the most pages spent with which the second still joins it]. Behind
    // a retry of the first read, the second, never sent, also keeps room for its own next retry.
    for (const [sent, most] of [
      [0, 19],
      [1, 20],
      [2, 22],
      // A count above two leaves no room, never a negative one.
      [3, 22],
    ] as const) {
      const sends = new Map([[first.id, sent]]);
      expect(
        ids(readGroup(runWith({ pageReads: most }), pair, first, menu, sends)),
        `${sent} sends, ${most} pages`,
      ).toEqual([first.id, second.id]);
      expect(
        ids(
          readGroup(runWith({ pageReads: most + 1 }), pair, first, menu, sends),
        ),
        `${sent} sends, ${most + 1} pages`,
      ).toEqual([first.id]);
    }
    // Each earlier read keeps its own room: one retry for the first, on its second send, and
    // none for the second, on its third. A third read, never sent, joins with five pages left
    // (its own page and retry and the first one's retry), not four.
    const third = vendor(3);
    const sends = new Map([
      [first.id, 1],
      [second.id, 2],
    ]);
    const three = [first, second, third];
    expect(
      ids(readGroup(runWith({ pageReads: 19 }), three, first, menu, sends)),
    ).toEqual(three.map((a) => a.id));
    expect(
      ids(readGroup(runWith({ pageReads: 20 }), three, first, menu, sends)),
    ).toEqual([first.id, second.id]);
    // Sends of a read the group does not hold change nothing.
    expect(
      ids(
        readGroup(
          runWith({ pageReads: 19 }),
          [second, third],
          second,
          menu,
          new Map([[first.id, 2]]),
        ),
      ),
    ).toEqual([second.id, third.id]);
    expect(
      ids(
        readGroup(
          runWith({ pageReads: 20 }),
          [second, third],
          second,
          menu,
          new Map([[first.id, 2]]),
        ),
      ),
    ).toEqual([second.id]);
  });

  it("keeps room for a later page read's or fetch's own next retry behind an earlier retry, unless it is on its third send, and for nothing else", () => {
    const first = vendor(1);
    const second = vendor(2);
    const pair = [first, second];
    // The most pages spent with which the whole batch still forms one group.
    const most = (sends: ReadonlyMap<string, number>, batch = pair) => {
      for (let pages = 24; pages >= 0; pages--) {
        const picked = ids(
          readGroup(
            runWith({ pageReads: pages }),
            batch,
            batch[0]!,
            menu,
            sends,
          ),
        );
        if (Array.isArray(picked) && picked.length === batch.length)
          return pages;
      }
      return null;
    };
    // The first read can be retried once more, so the second keeps room for its own next retry
    // while it has one: on its first and second sends, not on its third.
    for (const [sent, pages] of [
      [0, 20],
      [1, 20],
      [2, 21],
    ] as const)
      expect(
        most(
          new Map([
            [first.id, 1],
            [second.id, sent],
          ]),
        ),
        `second read after ${sent} sends`,
      ).toBe(pages);
    // Nothing before it can be retried, so S decides its retry on the same usage: no room.
    expect(most(new Map([[first.id, 2]]))).toBe(22);
    const search = act("search_web", { query: "q" });
    expect(most(none, [search, second])).toBe(23);
    // The head needs only its own page, as S's claim does.
    expect(
      ids(readGroup(runWith({ pageReads: 23 }), pair, first, menu, none)),
    ).toEqual([first.id]);
    // A search, a document or a captured source is never retried, so it keeps no room of its own,
    // only the first read's retry.
    for (const later of [
      search,
      act("read_file", { fileId: "f" }),
      act("read_source", { id: "s" }),
    ])
      expect(most(new Map([[first.id, 1]]), [first, later]), later.tool).toBe(
        22,
      );
    // A fetch keeps room for its own retry in its own budget.
    const fetches = [1, 2].map((n) =>
      act("http_get", { url: `https://api${n}.example.com/v1/prices` }),
    );
    const fetched = (sent: number) => new Map([[fetches[0]!.id, sent]]);
    for (const [sent, count] of [
      [1, 12],
      [2, 14],
    ] as const) {
      expect(
        ids(
          readGroup(
            runWith({ httpFetches: count }),
            fetches,
            fetches[0]!,
            menu,
            fetched(sent),
          ),
        ),
      ).toEqual(fetches.map((a) => a.id));
      expect(
        ids(
          readGroup(
            runWith({ httpFetches: count + 1 }),
            fetches,
            fetches[0]!,
            menu,
            fetched(sent),
          ),
        ),
      ).toEqual([fetches[0]!.id]);
    }
  });

  it("yields null when even the head does not fit, attempts included", () => {
    const batch = [vendor(1), vendor(2)];
    expect(
      readGroup(runWith({ pageReads: 24 }), batch, batch[0]!, menu, none),
    ).toBeNull();
    expect(
      readGroup(runWith({ attempts: 180 }), batch, batch[0]!, menu, none),
    ).toBeNull();
    expect(
      ids(readGroup(runWith({ attempts: 179 }), batch, batch[0]!, menu, none)),
    ).toEqual([batch[0]!.id]);
    expect(
      readGroup(
        runWith({ storedBytes: 16 * 1024 * 1024 - 35_999 }),
        batch,
        batch[0]!,
        menu,
        none,
      ),
    ).toBeNull();
  });

  it("never lets a later read overtake a retry that is not yet due, and waits when the head is one", () => {
    const later = vendor(1, { result: due(11_000) });
    const sooner = vendor(2, { result: due(4_000) });
    const ready = vendor(3, { result: due(-1) });
    const fresh = vendor(4);
    // The head waits for its own due time, whatever is due behind it.
    expect(
      readGroup(runWith(), [later, sooner, ready, fresh], later, menu, none),
    ).toEqual({ waitMs: 11_000 });
    expect(readGroup(runWith(), [later, sooner], later, menu, none)).toEqual({
      waitMs: 11_000,
    });
    // A due retry is read like any other member, and selection stops at the first that is not.
    expect(
      ids(
        readGroup(
          runWith(),
          [ready, fresh, sooner, vendor(5)],
          ready,
          menu,
          none,
        ),
      ),
    ).toEqual([ready.id, fresh.id]);
    expect(
      ids(readGroup(runWith(), [fresh, later, vendor(6)], fresh, menu, none)),
    ).toEqual([fresh.id]);
    // Members an earlier group settled are passed over; a waiting retry still stops the group.
    const settled = vendor(7, { state: "succeeded" });
    expect(
      ids(
        readGroup(
          runWith(),
          [ready, settled, sooner, fresh],
          ready,
          menu,
          none,
        ),
      ),
    ).toEqual([ready.id]);
    // Waiting reads before a serial action keep the batch in order.
    const ask = act("ask_owner", { question: "Who?" });
    expect(readGroup(runWith(), [later, ask], later, menu, none)).toEqual({
      waitMs: 11_000,
    });
    expect(readGroup(runWith(), [ask], ask, menu, none)).toBeNull();
  });

  it("treats an executing member, left by a lost lease, as pending", () => {
    const batch = [
      vendor(1, { state: "executing", result: due(60_000) }),
      vendor(2),
    ];
    expect(ids(readGroup(runWith(), batch, batch[0]!, menu, none))).toEqual(
      batch.map((a) => a.id),
    );
  });
});

describe("retryAt", () => {
  it("reads the database's due time from a result and ignores anything else", () => {
    expect(
      retryAt({ result: { retryAt: "2026-12-15T10:00:11.123456+00:00" } }),
    ).toBe(Date.parse("2026-12-15T10:00:11.123Z"));
    for (const result of [
      null,
      "2026-12-15T10:00:11Z",
      [{ retryAt: "2026-12-15T10:00:11Z" }],
      { retryAt: 5 },
      { retryAt: "soon" },
      { status: 429 },
    ])
      expect(retryAt({ result })).toBeNull();
  });
});

type Gate<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
};
function gate<T>(): Gate<T> {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
/** Readers that answer when released, or reject when the lane aborts, as research does. */
function readers(lane: AbortController, count: number) {
  const gates = Array.from({ length: count }, () => gate<string>());
  const started: number[] = [];
  const settled: number[] = [];
  const reads: WaveRead<string>[] = gates.map((g, n) => ({
    key: `read-${n}`,
    start() {
      started.push(n);
      if (lane.signal.aborted) g.reject(lane.signal.reason);
      lane.signal.addEventListener(
        "abort",
        () => g.reject(lane.signal.reason),
        { once: true },
      );
      return g.promise.finally(() => settled.push(n));
    },
  }));
  return { gates, reads, started, settled };
}

describe("runWave", () => {
  afterEach(() => vi.useRealTimers());

  it("starts every read at once and commits in ordinal order, each as soon as it and every earlier read are done", async () => {
    const lane = new AbortController();
    const { gates, reads, started } = readers(lane, 4);
    const commits: string[] = [];
    const wave = runWave({
      reads,
      signal: new AbortController().signal,
      lane,
      networkMs: 60_000,
      async commit(read, outcome) {
        commits.push(`${read.key}:${outcome}`);
      },
    });
    expect(started).toEqual([0, 1, 2, 3]);
    gates[3]!.resolve("d");
    gates[2]!.resolve("c");
    await tick();
    expect(commits).toEqual([]);
    gates[0]!.resolve("a");
    await tick();
    expect(commits).toEqual(["read-0:a"]);
    gates[1]!.resolve("b");
    await wave;
    expect(commits).toEqual(["read-0:a", "read-1:b", "read-2:c", "read-3:d"]);
    expect(lane.signal.aborted).toBe(false);
  });

  it("cuts off a read that is still running at the network deadline and commits the rest", async () => {
    const lane = new AbortController();
    const { gates, reads } = readers(lane, 3);
    const commits: string[] = [];
    const wave = runWave({
      reads,
      signal: new AbortController().signal,
      lane,
      networkMs: 20,
      async commit(read, outcome) {
        commits.push(`${read.key}:${outcome}`);
      },
    });
    gates[0]!.resolve("a");
    await wave;
    expect(lane.signal.reason).toBeInstanceOf(GroupDeadline);
    expect(commits).toEqual(["read-0:a", "read-1:cut-off", "read-2:cut-off"]);
  });

  it("forwards an operation abort into the lane, joins every started read and rethrows", async () => {
    const operation = new AbortController();
    const lane = new AbortController();
    const { gates, reads, settled } = readers(lane, 3);
    // One reader ignores the abort for a while; the wave still waits for it.
    let slow!: () => void;
    reads[2] = {
      key: "read-2",
      start: () =>
        new Promise<string>((_, reject) => {
          slow = () => {
            settled.push(2);
            reject(new Error("late"));
          };
        }),
    };
    const commits: string[] = [];
    const wave = runWave({
      reads,
      signal: operation.signal,
      lane,
      networkMs: 60_000,
      async commit(read) {
        commits.push(read.key);
      },
    });
    gates[0]!.resolve("a");
    await tick();
    const reason = new Error("Stopped");
    operation.abort(reason);
    let finished = false;
    void wave.catch(() => (finished = true));
    await tick(20);
    expect(lane.signal.reason).toBe(reason);
    expect(finished).toBe(false);
    slow();
    await expect(wave).rejects.toBe(reason);
    expect(settled.sort()).toEqual([0, 1, 2]);
    expect(commits).toEqual(["read-0"]);
  });

  it("never commits a cut-off once the operation itself was aborted", async () => {
    const operation = new AbortController();
    const lane = new AbortController();
    const { reads } = readers(lane, 2);
    const commits: string[] = [];
    const wave = runWave({
      reads,
      signal: operation.signal,
      lane,
      networkMs: 10,
      async commit(read, outcome) {
        commits.push(`${read.key}:${outcome}`);
        // The watcher stops the operation while the first cut-off is saved.
        operation.abort(new Error("Lease lost"));
      },
    });
    await expect(wave).rejects.toThrow("This read did not finish in time.");
    expect(commits).toEqual(["read-0:cut-off"]);
  });

  it("aborts the lane on a failed commit, joins the reads and rethrows the commit error", async () => {
    const lane = new AbortController();
    const { gates, reads, settled } = readers(lane, 3);
    const failure = new RunError("stale");
    const wave = runWave({
      reads,
      signal: new AbortController().signal,
      lane,
      networkMs: 60_000,
      async commit() {
        throw failure;
      },
    });
    gates[0]!.resolve("a");
    await expect(wave).rejects.toBe(failure);
    expect(lane.signal.reason).toBe(failure);
    expect(settled.sort()).toEqual([0, 1, 2]);
  });

  it("handles every rejection at once, so reads that fail behind a pending commit are never unhandled", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const lane = new AbortController();
      const { gates, reads } = readers(lane, 3);
      const first = gate<void>();
      const wave = runWave({
        reads,
        signal: new AbortController().signal,
        lane,
        networkMs: 60_000,
        commit: () => first.promise,
      });
      gates[0]!.resolve("a");
      await tick();
      // Both later reads reject while the first commit is still pending.
      lane.abort(new Error("Lane closed"));
      await tick(30);
      first.resolve();
      await expect(wave).rejects.toThrow("Lane closed");
      await tick(30);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("treats a read that throws as it starts like a rejection, after the others are joined", async () => {
    const lane = new AbortController();
    const { gates, reads, settled } = readers(lane, 2);
    const broken = new Error("broken reader");
    reads.splice(1, 0, {
      key: "broken",
      start() {
        throw broken;
      },
    });
    const wave = runWave({
      reads,
      signal: new AbortController().signal,
      lane,
      networkMs: 60_000,
      commit: async () => {},
    });
    gates[0]!.resolve("a");
    await expect(wave).rejects.toBe(broken);
    expect(settled.sort()).toEqual([0, 1]);
  });

  it("works with a caller's private lane: an aborted operation closes it at once, and the listener is gone afterwards", async () => {
    const aborted = new AbortController();
    aborted.abort(new Error("Already stopped"));
    const lane = new AbortController();
    const { reads } = readers(lane, 2);
    await expect(
      runWave({
        reads,
        signal: aborted.signal,
        lane,
        networkMs: 60_000,
        commit: async () => {},
      }),
    ).rejects.toThrow("Already stopped");
    expect(lane.signal.aborted).toBe(true);

    const operation = new AbortController();
    const remove = vi.spyOn(operation.signal, "removeEventListener");
    const own = new AbortController();
    const { gates, reads: more } = readers(own, 1);
    gates[0]!.resolve("a");
    await runWave({
      reads: more,
      signal: operation.signal,
      lane: own,
      networkMs: 60_000,
      commit: async () => {},
    });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    operation.abort();
    expect(own.signal.aborted).toBe(false);
  });

  it("refuses a deadline that is not a finite number before any read starts, and caps a long one", async () => {
    // Node would run these timers after 1 ms and cut off every read. A missing end time gives NaN.
    for (const networkMs of [NaN, Infinity, -Infinity]) {
      const operation = new AbortController();
      const listen = vi.spyOn(operation.signal, "addEventListener");
      const lane = new AbortController();
      const { reads, started } = readers(lane, 2);
      const commit = vi.fn(async () => {});
      await expect(
        runWave({ reads, signal: operation.signal, lane, networkMs, commit }),
      ).rejects.toBeInstanceOf(RangeError);
      expect(started).toEqual([]);
      expect(commit).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
      expect(lane.signal.aborted).toBe(false);
    }
    const lane = new AbortController();
    const { gates, reads } = readers(lane, 1);
    const commits: string[] = [];
    const wave = runWave({
      reads,
      signal: new AbortController().signal,
      lane,
      networkMs: 2 ** 32,
      async commit(read, outcome) {
        commits.push(`${read.key}:${outcome}`);
      },
    });
    await tick(20);
    gates[0]!.resolve("a");
    await wave;
    expect(commits).toEqual(["read-0:a"]);
    expect(lane.signal.aborted).toBe(false);
  });
});

describe("finishGroup", () => {
  const capture = (url: string) => ({
    id: url,
    url,
    title: "Pricing",
    status: 200,
    passage: "Text",
  });
  const member = (
    action: RunAction,
    state: RunAction["state"],
    extra: Partial<GroupMemberResult> = {},
  ): GroupMemberResult => ({
    action: { ...action, state, result: { status: 200 } },
    outcome: { output: { status: 200 }, message: "Read a public source" },
    usage: { pageReads: 1, storedBytes: 36_000 },
    ...extra,
  });
  /** The database's copy of these rows: each one's state and result as a later wake loads it. */
  const storedFrom = (rows: Pick<RunAction, "id" | "state" | "result">[]) =>
    vi.fn<StoredResults>(
      async (ids) =>
        new Map(
          rows
            .filter((row) => ids.includes(row.id))
            .map(({ id, state, result }) => [id, { state, result }]),
        ),
    );
  const options = (
    stored = storedFrom([]),
    fold = vi.fn((_u: RunAction[], o: StepResult, _c: NewCapture[]) => o),
  ) => ({
    fold,
    current: [capture("https://vendor1.example.com/pricing")],
    startedAt: Date.now(),
    checkpoint: vi.fn(async () => {}),
    stored,
  });

  it("folds a finished batch in ordinal order with the members' usage, after the checkpoint", async () => {
    const batch = [vendor(1, { state: "succeeded" }), vendor(2), vendor(3)];
    const o = options(
      storedFrom([
        { ...batch[1]!, state: "succeeded", result: { status: 200 } },
      ]),
    );
    const result = await finishGroup(
      runWith(),
      batch,
      [
        member(batch[1]!, "succeeded", {
          usage: { pageReads: 1, storedBytes: 9 },
        }),
        member(batch[2]!, "failed", {
          usage: { pageReads: 0, storedBytes: 0 },
        }),
      ],
      o,
    );
    expect(o.checkpoint).toHaveBeenCalledWith("group-saved");
    expect(o.fold).toHaveBeenCalledTimes(1);
    const [updated, outcome, current] = o.fold.mock.calls[0]!;
    expect(updated.map((a) => [a.id, a.state])).toEqual([
      [batch[0]!.id, "succeeded"],
      [batch[1]!.id, "succeeded"],
      [batch[2]!.id, "failed"],
    ]);
    expect(current).toEqual(o.current);
    expect(outcome).toEqual({
      work: { readRetries: undefined },
      group: { ids: [batch[1]!.id, batch[2]!.id] },
      usage: { pageReads: 1, storedBytes: 9 },
      message: "Read 2 sources",
    });
    expect(result).toBe(outcome);
  });

  it("folds every member but the batch's last action as its commit stored it, as the single worker folds earlier reads", async () => {
    const page = (n: number) => `https://vendor${n}.example.com/pricing`;
    // A read's result as research builds it, and as the database returns it: shorter keys first.
    const read = (n: number) => ({
      sourceId: `source-${n}`,
      url: page(n),
      status: 200,
      truncated: false,
      content: `Vendor ${n} costs $${n} per user per month.`,
    });
    const kept = (n: number) => ({
      url: page(n),
      status: 200,
      content: `Vendor ${n} costs $${n} per user per month.`,
      sourceId: `source-${n}`,
      truncated: false,
    });
    const batch = [
      vendor(1, { state: "succeeded", result: kept(1) }),
      vendor(2),
      vendor(3),
      vendor(4),
    ];
    const done = [2, 3, 4].map((n) => {
      const state = n === 3 ? "failed" : "succeeded";
      return member(batch[n - 1]!, state, {
        action: { ...batch[n - 1]!, state, result: read(n) },
        outcome: { output: read(n), message: "Read a public source" },
      });
    });
    const stored = storedFrom([
      { ...batch[1]!, state: "succeeded", result: kept(2) },
      { ...batch[2]!, state: "failed", result: kept(3) },
    ]);
    const o = options(stored);
    await finishGroup(runWith(), batch, done, o);
    expect(stored).toHaveBeenCalledTimes(1);
    expect(stored).toHaveBeenCalledWith([batch[1]!.id, batch[2]!.id]);
    const [updated] = o.fold.mock.calls[0]!;
    expect(updated.map((a) => [a.state, JSON.stringify(a.result)])).toEqual([
      // An earlier group's member, as this wake loaded it.
      ["succeeded", JSON.stringify(kept(1))],
      ["succeeded", JSON.stringify(kept(2))],
      ["failed", JSON.stringify(kept(3))],
      // The final member, as the single worker holds its last read.
      ["succeeded", JSON.stringify(read(4))],
    ]);
    expect(JSON.stringify(kept(2))).not.toBe(JSON.stringify(read(2)));

    // A group of one folds its only member as read, without loading anything.
    const one = [vendor(5)];
    const alone = options();
    await finishGroup(
      runWith(),
      one,
      [
        member(one[0]!, "succeeded", {
          action: { ...one[0]!, state: "succeeded", result: read(5) },
        }),
      ],
      alone,
    );
    expect(alone.stored).not.toHaveBeenCalled();
    expect(JSON.stringify(alone.fold.mock.calls[0]![0][0]!.result)).toBe(
      JSON.stringify(read(5)),
    );

    // A retry read after the batch's last action: S held only that last action in memory, so
    // the retried member is folded as its commit stored it, and the last action as loaded.
    const retried = [
      vendor(6, { state: "pending", result: due(-1) }),
      vendor(7, { state: "succeeded", result: kept(7) }),
    ];
    const again = storedFrom([
      { ...retried[0]!, state: "succeeded", result: kept(6) },
    ]);
    const late = options(again);
    await finishGroup(
      runWith(),
      retried,
      [
        member(retried[0]!, "succeeded", {
          action: { ...retried[0]!, state: "succeeded", result: read(6) },
          outcome: { output: read(6), message: "Read a public source" },
        }),
      ],
      late,
    );
    expect(again).toHaveBeenCalledWith([retried[0]!.id]);
    expect(
      late.fold.mock.calls[0]![0].map((a) => JSON.stringify(a.result)),
    ).toEqual([JSON.stringify(kept(6)), JSON.stringify(kept(7))]);
  });

  it("refuses to fold a member whose commit is not stored as it was made", async () => {
    const batch = [vendor(1), vendor(2)];
    const done = [
      member(batch[0]!, "succeeded"),
      member(batch[1]!, "succeeded"),
    ];
    for (const rows of [
      [],
      [{ ...batch[0]!, state: "pending" as const, result: { status: 200 } }],
    ]) {
      const o = options(storedFrom(rows));
      await expect(
        finishGroup(runWith(), batch, done, o),
      ).rejects.toMatchObject({ code: "stale" });
      expect(o.fold).not.toHaveBeenCalled();
    }
  });

  it("waits for the first open action's planned retry, the only action that can run next, and never folds", async () => {
    const batch = [vendor(1), vendor(2), vendor(3)];
    const o = options();
    const result = await finishGroup(
      runWith(),
      batch,
      [
        member(batch[0]!, "pending", { delayMs: 12_345 }),
        member(batch[1]!, "succeeded"),
        member(batch[2]!, "pending", { delayMs: 4_321 }),
      ],
      o,
    );
    expect(o.fold).not.toHaveBeenCalled();
    expect(o.stored).not.toHaveBeenCalled();
    // A later retry that is due sooner still waits behind the first.
    expect(result).toMatchObject({
      status: "waiting",
      delayMs: 12_345,
      message: RETRY_WAIT,
      group: { ids: batch.map((a) => a.id) },
    });
  });

  it("waits for a retry that stopped selection by its stored due time, and leaves due work for the next wake", async () => {
    const read = vendor(2);
    const stopped = vendor(1, { result: due(30_000) });
    const o = options();
    const waiting = await finishGroup(
      runWith(),
      [read, stopped],
      [member(read, "succeeded")],
      o,
    );
    expect(waiting).toMatchObject({ status: "waiting", message: RETRY_WAIT });
    expect(waiting.delayMs).toBeGreaterThan(29_000);
    expect(waiting.delayMs).toBeLessThanOrEqual(30_000);
    expect(o.stored).not.toHaveBeenCalled();
    for (const open of [
      vendor(3, { result: due(-5) }),
      vendor(4),
      act("ask_owner", { question: "Who?" }),
    ]) {
      // A retry whose time has come, a read past the width or a serial action is due now.
      const result = await finishGroup(
        runWith(),
        [read, open],
        [member(read, "succeeded")],
        options(),
      );
      expect(result).toEqual({
        work: { readRetries: undefined },
        group: { ids: [read.id] },
        usage: { pageReads: 1, storedBytes: 36_000 },
        message: "Read 1 source",
      });
      // Behind this group's own retry, the same action waits for it, as S sends nothing first.
      const behind = await finishGroup(
        runWith(),
        [read, open],
        [member(read, "pending", { delayMs: 5_000 })],
        options(),
      );
      expect(behind).toEqual({
        work: { readRetries: undefined },
        group: { ids: [read.id] },
        usage: { pageReads: 1, storedBytes: 36_000 },
        status: "waiting",
        delayMs: 5_000,
        message: RETRY_WAIT,
      });
    }
  });

  it("refuses a member that changed run state", async () => {
    const batch = [vendor(1)];
    for (const outcome of [
      { change: { question: "Who?" } },
      { receipt: { kind: "x" } },
      { resume: true },
    ])
      await expect(
        finishGroup(
          runWith(),
          batch,
          [
            member(batch[0]!, "succeeded", {
              outcome: { output: {}, message: "Read", ...outcome },
            }),
          ],
          options(),
        ),
      ).rejects.toMatchObject({ code: "invalid" });
  });
});
