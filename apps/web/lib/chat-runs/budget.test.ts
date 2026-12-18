import { describe, expect, it } from "vitest";
import {
  EMPTY_USAGE,
  MAX_NO_PROGRESS_STREAK,
  TASK_LIMITS,
  addUsage,
  deliveryReserveMs,
  detectStall,
  reserveUsage,
  settleUsage,
  taskTimePhase,
  type ProgressEntry,
  type TaskUsage,
} from "./budget";

describe("TASK_LIMITS and EMPTY_USAGE", () => {
  it("defines all eleven pilot dimensions with bounded limits and zero defaults", () => {
    const expectedKeys = [
      "modelCalls",
      "inputTokens",
      "outputTokens",
      "searches",
      "pageReads",
      "httpFetches",
      "draftRevisions",
      "storedBytes",
      "sandboxSeconds",
      "attempts",
      "paidActions",
    ];

    expect(Object.keys(TASK_LIMITS)).toEqual(expectedKeys);
    expect(Object.keys(EMPTY_USAGE)).toEqual(expectedKeys);
    expect(TASK_LIMITS.pageReads).toBe(24);
    expect(TASK_LIMITS.searches).toBe(8);
    expect(TASK_LIMITS.paidActions).toBe(0);
    expect(Object.isFrozen(TASK_LIMITS)).toBe(true);
    expect(Object.isFrozen(EMPTY_USAGE)).toBe(true);

    for (const key of expectedKeys as (keyof TaskUsage)[]) {
      expect(EMPTY_USAGE[key]).toBe(0);
      expect(Number.isSafeInteger(TASK_LIMITS[key])).toBe(true);
      expect(TASK_LIMITS[key]).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("reserveUsage", () => {
  it("reserves within limits without mutating input and rejects over-limit requests", () => {
    const start: TaskUsage = { ...EMPTY_USAGE };
    const afterReads = reserveUsage(start, {
      modelCalls: 2,
      searches: 8,
      pageReads: 24,
      attempts: 10,
    });

    expect(start).toEqual(EMPTY_USAGE);
    expect(afterReads).toEqual({
      ...EMPTY_USAGE,
      modelCalls: 2,
      searches: 8,
      pageReads: 24,
      attempts: 10,
    });

    // At the exact ceiling, +1 fails while +0 succeeds.
    expect(reserveUsage(afterReads!, { pageReads: 1 })).toBeNull();
    expect(reserveUsage(afterReads!, { searches: 1 })).toBeNull();
    expect(reserveUsage(afterReads!, { pageReads: 0, searches: 0 })).toEqual(
      afterReads,
    );

    // Pilot refuses paid actions by default.
    expect(reserveUsage(EMPTY_USAGE, { paidActions: 1 })).toBeNull();
    expect(reserveUsage(EMPTY_USAGE, { paidActions: 0 })).toEqual(EMPTY_USAGE);
  });

  it("handles zero reservations and normalizes negative zero", () => {
    const result = reserveUsage(EMPTY_USAGE, {
      searches: -0,
      pageReads: 0,
      sandboxSeconds: 0,
    });
    expect(result).toEqual(EMPTY_USAGE);
    expect(Object.is(result!.searches, 0)).toBe(true);
    expect(reserveUsage(EMPTY_USAGE, {})).toEqual(EMPTY_USAGE);
  });

  it("blocks additional spend on an overrun dimension without blocking zero deltas on it", () => {
    const overrun: TaskUsage = {
      ...EMPTY_USAGE,
      outputTokens: TASK_LIMITS.outputTokens + 500,
    };

    expect(reserveUsage(overrun, { outputTokens: 1 })).toBeNull();
    expect(
      reserveUsage(overrun, { outputTokens: 0, storedBytes: 1024 }),
    ).toEqual({
      ...overrun,
      storedBytes: 1024,
    });
  });

  it("rejects invalid inputs even when another dimension exceeds its limit", () => {
    expect(() => reserveUsage(EMPTY_USAGE, { searches: -1 })).toThrow(
      RangeError,
    );
    expect(() => reserveUsage(EMPTY_USAGE, { pageReads: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() =>
      reserveUsage(EMPTY_USAGE, { inputTokens: Number.POSITIVE_INFINITY }),
    ).toThrow(RangeError);
    expect(() => reserveUsage(EMPTY_USAGE, { sandboxSeconds: 1.5 })).toThrow(
      RangeError,
    );
    expect(() =>
      reserveUsage(EMPTY_USAGE, {
        searches: TASK_LIMITS.searches + 1,
        pageReads: -1,
      }),
    ).toThrow(RangeError);
    expect(() =>
      reserveUsage({ ...EMPTY_USAGE, attempts: -1 }, { attempts: 1 }),
    ).toThrow(RangeError);
    expect(() => reserveUsage({} as TaskUsage, { attempts: 1 })).toThrow(
      RangeError,
    );
    expect(() =>
      reserveUsage(EMPTY_USAGE, null as unknown as Partial<TaskUsage>),
    ).toThrow(RangeError);
  });

  it("honours a smaller share as limits, and omitting limits equals TASK_LIMITS", () => {
    const share: TaskUsage = {
      ...EMPTY_USAGE,
      pageReads: 2,
      storedBytes: 72_000,
      attempts: 4,
    };
    const one = reserveUsage(EMPTY_USAGE, { pageReads: 1, attempts: 1 }, share);
    expect(one).toEqual({ ...EMPTY_USAGE, pageReads: 1, attempts: 1 });
    const two = reserveUsage(
      one!,
      { pageReads: 1, storedBytes: 36_000 },
      share,
    );
    expect(two).toEqual({
      ...EMPTY_USAGE,
      pageReads: 2,
      storedBytes: 36_000,
      attempts: 1,
    });
    // At the share's ceiling, +1 fails while the run's own limits still allow it.
    expect(reserveUsage(two!, { pageReads: 1 }, share)).toBeNull();
    expect(reserveUsage(two!, { pageReads: 1 })).not.toBeNull();
    // A dimension the share leaves at zero refuses any spend, even one unit.
    expect(reserveUsage(EMPTY_USAGE, { searches: 1 }, share)).toBeNull();
    expect(reserveUsage(EMPTY_USAGE, { searches: 0 }, share)).toEqual(
      EMPTY_USAGE,
    );
    // Usage already above the share blocks spend on that dimension only.
    expect(
      reserveUsage({ ...EMPTY_USAGE, pageReads: 3 }, { pageReads: 1 }, share),
    ).toBeNull();
    expect(
      reserveUsage({ ...EMPTY_USAGE, pageReads: 3 }, { attempts: 1 }, share),
    ).toEqual({ ...EMPTY_USAGE, pageReads: 3, attempts: 1 });

    for (const [usage, amount] of [
      [EMPTY_USAGE, { pageReads: 24, attempts: 180 }],
      [EMPTY_USAGE, { pageReads: 25 }],
      [{ ...EMPTY_USAGE, modelCalls: 59 }, { modelCalls: 1 }],
      [{ ...EMPTY_USAGE, modelCalls: 60 }, { modelCalls: 1 }],
      [{ ...EMPTY_USAGE, outputTokens: 250_000 }, { storedBytes: 1 }],
      [EMPTY_USAGE, { paidActions: 1 }],
    ] as [TaskUsage, Partial<TaskUsage>][])
      expect(reserveUsage(usage, amount, TASK_LIMITS)).toEqual(
        reserveUsage(usage, amount),
      );
  });

  it("adds partial amounts per dimension", () => {
    expect(
      addUsage(
        { pageReads: 1, storedBytes: 36_000 },
        { pageReads: 2, attempts: 3 },
      ),
    ).toEqual({ pageReads: 3, storedBytes: 36_000, attempts: 3 });
    expect(addUsage({}, {})).toEqual({});
    expect(addUsage({ searches: 0 }, {})).toEqual({ searches: 0 });
    expect(() => addUsage({ pageReads: -1 }, {})).toThrow(RangeError);
    expect(() =>
      addUsage({ inputTokens: Number.MAX_SAFE_INTEGER }, { inputTokens: 1 }),
    ).toThrow(RangeError);
  });

  it("rejects limits that are not complete non-negative integers", () => {
    expect(() =>
      reserveUsage(
        EMPTY_USAGE,
        { pageReads: 1 },
        {
          ...TASK_LIMITS,
          pageReads: -1,
        },
      ),
    ).toThrow(RangeError);
    expect(() =>
      reserveUsage(EMPTY_USAGE, { pageReads: 1 }, {
        pageReads: 2,
      } as TaskUsage),
    ).toThrow(RangeError);
    expect(() =>
      reserveUsage(EMPTY_USAGE, {}, null as unknown as TaskUsage),
    ).toThrow(RangeError);
  });
});

describe("settleUsage", () => {
  it("refunds confirmed lower actuals including explicit zero", () => {
    const reserved = reserveUsage(EMPTY_USAGE, {
      modelCalls: 1,
      inputTokens: 20_000,
      outputTokens: 8_000,
      searches: 2,
      attempts: 1,
    })!;

    const settled = settleUsage(
      reserved,
      { inputTokens: 20_000, outputTokens: 8_000, searches: 2 },
      { inputTokens: 12_500, outputTokens: 2_200, searches: 0 },
    );

    expect(settled).toEqual({
      ...EMPTY_USAGE,
      modelCalls: 1,
      inputTokens: 12_500,
      outputTokens: 2_200,
      searches: 0,
      attempts: 1,
    });
  });

  it("does not refund on uncertainty and accounts partial failures and overruns", () => {
    const reservation: Partial<TaskUsage> = {
      modelCalls: 1,
      inputTokens: 15_000,
      outputTokens: 4_000,
      pageReads: 3,
      attempts: 1,
    };
    const reserved = reserveUsage(EMPTY_USAGE, reservation)!;

    // Total uncertainty (e.g. timed-out request with no reported usage): zero refund.
    expect(settleUsage(reserved, reservation, {})).toEqual(reserved);

    // Partial failure: inputTokens known lower, pageReads known lower,
    // outputTokens unknown (must NOT refund), storedBytes unreserved overrun.
    const partial = settleUsage(reserved, reservation, {
      modelCalls: 1,
      inputTokens: 9_000,
      outputTokens: undefined,
      pageReads: 1,
      storedBytes: 4096,
      attempts: 1,
    });
    expect(partial).toEqual({
      ...EMPTY_USAGE,
      modelCalls: 1,
      inputTokens: 9_000,
      outputTokens: 4_000,
      pageReads: 1,
      storedBytes: 4096,
      attempts: 1,
    });

    // Actual overrun above TASK_LIMITS is preserved faithfully.
    const nearCap = reserveUsage(
      { ...EMPTY_USAGE, outputTokens: TASK_LIMITS.outputTokens - 2_000 },
      { outputTokens: 2_000 },
    )!;
    const overran = settleUsage(
      nearCap,
      { outputTokens: 2_000 },
      { outputTokens: 3_750 },
    );
    expect(overran.outputTokens).toBe(TASK_LIMITS.outputTokens + 1_750);
  });

  it("survives JSON serialization across reserve, crash recovery, and settle", () => {
    const reservation: Partial<TaskUsage> = {
      modelCalls: 1,
      inputTokens: 10_000,
      outputTokens: 5_000,
      pageReads: 2,
      attempts: 1,
    };
    const reserved = reserveUsage(EMPTY_USAGE, reservation)!;
    const restoredUsage = JSON.parse(JSON.stringify(reserved)) as TaskUsage;
    const restoredReservation = JSON.parse(
      JSON.stringify(reservation),
    ) as Partial<TaskUsage>;

    const settled = settleUsage(restoredUsage, restoredReservation, {
      modelCalls: 1,
      inputTokens: 6_500,
      pageReads: 2,
      attempts: 1,
    });
    const afterRestart = JSON.parse(JSON.stringify(settled)) as TaskUsage;

    expect(afterRestart).toEqual({
      ...EMPTY_USAGE,
      modelCalls: 1,
      inputTokens: 6_500,
      outputTokens: 5_000, // uncertain, not refunded
      pageReads: 2,
      attempts: 1,
    });

    const next = reserveUsage(afterRestart, {
      modelCalls: 1,
      pageReads: 1,
      attempts: 1,
    });
    expect(next?.pageReads).toBe(3);
    expect(next?.modelCalls).toBe(2);
  });

  it("rejects negative values, invalid numbers, and reservations exceeding usage", () => {
    const reserved = reserveUsage(EMPTY_USAGE, { inputTokens: 100 })!;

    expect(() =>
      settleUsage(reserved, { inputTokens: -1 }, { inputTokens: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      settleUsage(reserved, { inputTokens: 100 }, { inputTokens: -1 }),
    ).toThrow(RangeError);
    expect(() =>
      settleUsage(reserved, { inputTokens: 100 }, { inputTokens: Number.NaN }),
    ).toThrow(RangeError);
    expect(() =>
      settleUsage(reserved, { inputTokens: 100 }, { outputTokens: 1.25 }),
    ).toThrow(RangeError);
    expect(() =>
      settleUsage(reserved, { inputTokens: 101 }, { inputTokens: 50 }),
    ).toThrow(RangeError);
    expect(() =>
      settleUsage(
        { ...EMPTY_USAGE, inputTokens: Number.MAX_SAFE_INTEGER },
        {},
        { inputTokens: 1 },
      ),
    ).toThrow(RangeError);
  });
});

describe("taskTimePhase", () => {
  it("enforces the final 10% delivery reserve and expiry boundaries for 30m and 60m budgets", () => {
    // 30 minutes = 1,800,000 ms; final 10% = 180,000 ms.
    expect(taskTimePhase(1_800_000, 30)).toBe("work");
    expect(taskTimePhase(180_001, 30)).toBe("work");
    expect(taskTimePhase(180_000, 30)).toBe("delivery");
    expect(taskTimePhase(1, 30)).toBe("delivery");
    expect(taskTimePhase(0, 30)).toBe("expired");
    expect(taskTimePhase(-0, 30)).toBe("expired");
    expect(taskTimePhase(-1, 30)).toBe("expired");

    // 60 minutes = 3,600,000 ms; final 10% = 360,000 ms.
    expect(taskTimePhase(3_600_000, 60)).toBe("work");
    expect(taskTimePhase(360_001, 60)).toBe("work");
    expect(taskTimePhase(360_000, 60)).toBe("delivery");
    expect(taskTimePhase(0.5, 60)).toBe("delivery");
    expect(taskTimePhase(0, 60)).toBe("expired");
    expect(taskTimePhase(-60_000, 60)).toBe("expired");
  });

  it("rejects non-finite durations and unsupported budgets", () => {
    expect(() => taskTimePhase(Number.NaN, 30)).toThrow(RangeError);
    expect(() => taskTimePhase(Number.POSITIVE_INFINITY, 30)).toThrow(
      RangeError,
    );
    expect(() => taskTimePhase(Number.NEGATIVE_INFINITY, 60)).toThrow(
      RangeError,
    );
    expect(() => taskTimePhase(100_000, 45 as 30)).toThrow(RangeError);
    expect(() => taskTimePhase(100_000, 0 as 30)).toThrow(RangeError);
    expect(deliveryReserveMs(30)).toBe(180_000);
    expect(deliveryReserveMs(60)).toBe(360_000);
    expect(() => deliveryReserveMs(45 as 30)).toThrow(RangeError);
  });
});

describe("detectStall", () => {
  const entry = (
    fingerprint: string,
    progress = false,
    goalVersion = 1,
  ): ProgressEntry => ({ goalVersion, fingerprint, progress });

  it("escalates direct repetitions from continue to change_strategy after 2 failures, then blocked", () => {
    expect(detectStall([], 1, "fetch:vendor-a:403")).toBe("continue");
    expect(
      detectStall([entry("fetch:vendor-a:403")], 1, "fetch:vendor-a:403"),
    ).toBe("change_strategy");
    expect(
      detectStall(
        [entry("fetch:vendor-a:403"), entry("fetch:vendor-a:403")],
        1,
        "fetch:vendor-a:403",
      ),
    ).toBe("blocked");

    // Changing strategy once and still failing without progress blocks the item.
    expect(
      detectStall(
        [entry("fetch:vendor-a:403"), entry("fetch:vendor-a:403")],
        1,
        "search:vendor-a:empty",
      ),
    ).toBe("blocked");
  });

  it("detects short 2-step and 3-step cycles including across serialization", () => {
    const twoCyclePrefix = [entry("read:pricing"), entry("search:pricing")];
    expect(detectStall(twoCyclePrefix, 1, "read:pricing")).toBe(
      "change_strategy",
    );

    const serializedTwoCycle = JSON.parse(
      JSON.stringify([...twoCyclePrefix, entry("read:pricing")]),
    ) as ProgressEntry[];
    expect(detectStall(serializedTwoCycle, 1, "search:pricing")).toBe(
      "blocked",
    );

    // 3-step cycle after an unrelated failure prefix.
    const threeCycle: ProgressEntry[] = [
      entry("init:miss"),
      entry("step:a"),
      entry("step:b"),
      entry("step:c"),
    ];
    expect(detectStall(threeCycle, 1, "step:a")).toBe("change_strategy");
    expect(detectStall([...threeCycle, entry("step:a")], 1, "step:b")).toBe(
      "blocked",
    );
  });

  it("escalates long streaks of distinct non-progressing steps (e.g. cycling 24 captured sources)", () => {
    const history: ProgressEntry[] = [];
    for (let i = 0; i < MAX_NO_PROGRESS_STREAK; i++) {
      expect(detectStall(history, 1, `read_source:s-${i}`)).toBe("continue");
      history.push(entry(`read_source:s-${i}`));
    }
    expect(detectStall(history, 1, "read_source:s-next")).toBe(
      "change_strategy",
    );
    history.push(entry("read_source:s-next"));
    expect(detectStall(history, 1, "read_source:s-another")).toBe("blocked");
  });

  it("resets after real progress or a goalVersion change", () => {
    const afterProgress: ProgressEntry[] = [
      entry("fetch:vendor-a:403"),
      entry("fetch:vendor-a:403"),
      entry("fetch:vendor-b:ok", true),
    ];
    expect(detectStall(afterProgress, 1, "fetch:vendor-a:403")).toBe(
      "continue",
    );
    expect(
      detectStall(
        [...afterProgress, entry("fetch:vendor-a:403")],
        1,
        "fetch:vendor-a:403",
      ),
    ).toBe("change_strategy");
    expect(
      detectStall(
        [
          ...afterProgress,
          entry("fetch:vendor-a:403"),
          entry("fetch:vendor-a:403"),
        ],
        1,
        "fetch:vendor-a:403",
      ),
    ).toBe("blocked");

    // Steering bumps goalVersion and resets prior-goal stall counts.
    const priorGoal: ProgressEntry[] = [
      entry("draft:pdf:2pages", false, 1),
      entry("draft:pdf:2pages", false, 1),
    ];
    expect(detectStall(priorGoal, 2, "draft:pdf:2pages")).toBe("continue");
    expect(detectStall([], 0, "first-check")).toBe("continue");
  });

  it("rejects invalid goal versions, empty fingerprints, and malformed history", () => {
    expect(() => detectStall([], -1, "fp")).toThrow(RangeError);
    expect(() => detectStall([], 1.5, "fp")).toThrow(RangeError);
    expect(() => detectStall([], Number.NaN, "fp")).toThrow(RangeError);
    expect(() => detectStall([], 1, "")).toThrow(RangeError);
    expect(() => detectStall([], 1, "   ")).toThrow(RangeError);
    expect(() =>
      detectStall(null as unknown as ProgressEntry[], 1, "fp"),
    ).toThrow(RangeError);
    expect(() => detectStall([entry("", false, 1)], 1, "fp")).toThrow(
      RangeError,
    );
    expect(() =>
      detectStall(
        [{ goalVersion: -1, fingerprint: "ok", progress: false }],
        1,
        "fp",
      ),
    ).toThrow(RangeError);
    expect(() =>
      detectStall(
        [
          {
            goalVersion: 1,
            fingerprint: "ok",
            progress: "false" as unknown as boolean,
          },
        ],
        1,
        "fp",
      ),
    ).toThrow(RangeError);
  });
});
