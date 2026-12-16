import { describe, expect, it } from "vitest";
import { TASK_LIMITS } from "@/lib/chat-runs/budget";
import { seededRandom } from "./notes";
import {
  CHAT_FILE_MAX_BYTES,
  TASK_MODEL_CALLS,
  TIMED_SCHEDULE,
  calibratedSections,
  isShortRun,
  nextTimerFire,
  recoverBeforeDeadline,
  repeatSections,
  scheduleFor,
  sectionBounds,
  type Calibration,
} from "./schedule";

const MINUTE = 60_000;

describe("the timed schedule (WP6 §5 H3)", () => {
  it("lists the events at their fractions of the active budget, in order", () => {
    expect(TIMED_SCHEDULE.map((e) => [e.fraction, e.event])).toEqual([
      [0.1, "phone-close"],
      [0.2, "laptop-open"],
      [0.25, "takeover"],
      [0.35, "steer"],
      [0.45, "phone-reconnect"],
      [0.55, "pause"],
      [0.6, "second-takeover"],
      [0.65, "capacity-probes"],
    ]);
  });

  it("gives W60 a second takeover and a 5-minute pause, W30 neither", () => {
    const w30 = scheduleFor(30);
    const w60 = scheduleFor(60);
    expect(w30.map((e) => e.event)).not.toContain("second-takeover");
    expect(w60.map((e) => e.event)).toContain("second-takeover");
    expect(w30.find((e) => e.event === "pause")).toMatchObject({ atActiveMs: 16.5 * MINUTE, pauseMs: 3 * MINUTE });
    expect(w60.find((e) => e.event === "pause")).toMatchObject({ atActiveMs: 33 * MINUTE, pauseMs: 5 * MINUTE });
    expect(w30.find((e) => e.event === "steer")!.atActiveMs).toBe(10.5 * MINUTE);
  });
});

describe("calibration (H3c)", () => {
  const base: Calibration = {
    budgetMinutes: 30,
    t0Ms: 4 * MINUTE,
    tMs: 14 * MINUTE,
    calibrationCalls: 20,
    sectionBytes: 7_900,
  };

  it("restates the limits it bounds by", () => {
    expect(TASK_MODEL_CALLS).toBe(TASK_LIMITS.modelCalls);
    expect(CHAT_FILE_MAX_BYTES).toBe(4 * 1024 * 1024);
    expect(sectionBounds(base)).toEqual({ byBytes: 530, byCalls: 72 });
  });

  it("applies N = clamp(round(24 × (0.8 × budget − T0) / (T − T0)), 12, 96)", () => {
    expect(calibratedSections(base)).toBe(48);
    expect(calibratedSections({ ...base, tMs: 60 * MINUTE })).toBe(12);
    expect(calibratedSections({ ...base, budgetMinutes: 60, calibrationCalls: 10 })).toBe(96);
  });

  it("uses 96 sections when the notes add at most 2 minutes", () => {
    expect(calibratedSections({ ...base, tMs: base.t0Ms + 2 * MINUTE, calibrationCalls: 10 })).toBe(96);
    expect(calibratedSections({ ...base, tMs: base.t0Ms - MINUTE, calibrationCalls: 10 })).toBe(96);
  });

  it("lets the model-call limit and the file ceiling win over the clamp", () => {
    expect(calibratedSections({ ...base, budgetMinutes: 60 })).toBe(72);
    expect(calibratedSections({ ...base, calibrationCalls: 160 })).toBe(9);
    expect(calibratedSections({ ...base, sectionBytes: 100_000 })).toBe(41);
    expect(() => calibratedSections({ ...base, calibrationCalls: 0 })).toThrow(RangeError);
  });

  it("repeats a short run with 1.5 × N, bounded the same way", () => {
    expect(repeatSections(48, base)).toBe(72);
    expect(repeatSections(48, { ...base, calibrationCalls: 10 })).toBe(72);
    expect(repeatSections(80, { ...base, calibrationCalls: 10 })).toBe(96);
    expect(repeatSections(40, { ...base, calibrationCalls: 30 })).toBe(48);
    expect(isShortRun(17 * MINUTE, 30)).toBe(true);
    expect(isShortRun(18 * MINUTE, 30)).toBe(false);
  });
});

describe("nextTimerFire (the laptop timer, OnCalendar=*-*-* *:50:00)", () => {
  const fire = (iso: string, zone?: string) => nextTimerFire(new Date(iso), 50, zone).toISOString();

  it("finds the next :50 in Istanbul time, strictly after the loss", () => {
    expect(fire("2026-12-20T10:12:00Z")).toBe("2026-12-20T10:50:00.000Z");
    expect(fire("2026-12-20T10:49:59.999Z")).toBe("2026-12-20T10:50:00.000Z");
    expect(fire("2026-12-20T10:50:00.000Z")).toBe("2026-12-20T11:50:00.000Z");
    expect(fire("2026-12-20T10:50:00.001Z")).toBe("2026-12-20T11:50:00.000Z");
  });

  it("crosses midnight", () => {
    // 23:55 in Istanbul is 20:55 UTC; the next mark is 00:50 on the next local day.
    expect(fire("2026-12-20T20:55:00Z")).toBe("2026-12-20T21:50:00.000Z");
    expect(fire("2026-12-31T23:55:00Z", "UTC")).toBe("2027-01-01T00:50:00.000Z");
  });

  it("follows the zone's offset, half-hour offsets included", () => {
    // 15:30 in Kolkata (UTC+5:30); the local :50 is 10:20 UTC.
    expect(fire("2026-12-20T10:00:00Z", "Asia/Kolkata")).toBe("2026-12-20T10:20:00.000Z");
    expect(() => nextTimerFire(new Date(), 60)).toThrow(RangeError);
  });
});

describe("recoverBeforeDeadline (WP6 §6.2)", () => {
  it("is 0.25 for 30-minute and 0.5 for 60-minute tasks under an hourly sweep", () => {
    expect(recoverBeforeDeadline(30)).toBeCloseTo(0.25, 12);
    expect(recoverBeforeDeadline(60)).toBeCloseTo(0.5, 12);
    expect(recoverBeforeDeadline(120)).toBeCloseTo(0.75, 12);
    expect(recoverBeforeDeadline(30, 15)).toBeCloseTo(0.75, 12);
  });

  it("falls with an added recovery delay, to 0 when the delay uses the whole budget", () => {
    expect(recoverBeforeDeadline(30, 60, 5 * MINUTE)).toBeCloseTo(312.5 / 1800, 12);
    expect(recoverBeforeDeadline(30, 60, 30 * MINUTE)).toBe(0);
    expect(() => recoverBeforeDeadline(0)).toThrow(RangeError);
  });

  it("agrees with a seeded simulation of uniform loss times and sweep phases", () => {
    const random = seededRandom("recovery");
    for (const [budget, cadence, delay] of [
      [30, 60, 0],
      [60, 60, 3],
      [90, 60, 0],
      [30, 15, 5],
    ] as const) {
      let recovered = 0;
      const n = 100_000;
      for (let i = 0; i < n; i++)
        if (random() * budget + random() * cadence + delay < budget) recovered++;
      expect(recovered / n, `${budget}/${cadence}/${delay}`).toBeCloseTo(
        recoverBeforeDeadline(budget, cadence, delay * MINUTE),
        2,
      );
    }
  });
});
