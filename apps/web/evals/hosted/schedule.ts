/**
 * Schedule math for the timed workloads and the recovery cadence (WP6 §5 H3, H10, §6.2). Pure.
 */

export type TimedEvent =
  | "phone-close"
  | "laptop-open"
  | "takeover"
  | "steer"
  | "phone-reconnect"
  | "pause"
  | "second-takeover"
  | "capacity-probes";

/** H3's events as fractions of each run's active budget; the second takeover is W60's only. */
export const TIMED_SCHEDULE: readonly { fraction: number; event: TimedEvent; w60Only?: true }[] =
  Object.freeze([
    { fraction: 0.1, event: "phone-close" },
    { fraction: 0.2, event: "laptop-open" },
    { fraction: 0.25, event: "takeover" },
    { fraction: 0.35, event: "steer" },
    { fraction: 0.45, event: "phone-reconnect" },
    { fraction: 0.55, event: "pause" },
    { fraction: 0.6, event: "second-takeover", w60Only: true },
    { fraction: 0.65, event: "capacity-probes" },
  ]);

/** The pause at 55 %: 3 minutes for W30, 5 for W60, then resume. */
export const PAUSE_MS = { 30: 3 * 60_000, 60: 5 * 60_000 } as const;

/** The events of one workload, with the active time at which each is due. */
export function scheduleFor(budgetMinutes: 30 | 60) {
  const budgetMs = budgetMinutes * 60_000;
  return TIMED_SCHEDULE.filter((e) => budgetMinutes === 60 || !e.w60Only).map((e) => ({
    event: e.event,
    fraction: e.fraction,
    atActiveMs: Math.round(e.fraction * budgetMs),
    ...(e.event === "pause" ? { pauseMs: PAUSE_MS[budgetMinutes] } : {}),
  }));
}

/** Calibration's section count bounds. */
export const CALIBRATION_SECTIONS = 24;
export const MIN_SECTIONS = 12;
export const MAX_SECTIONS = 96;
/** `TASK_LIMITS.modelCalls` (`lib/chat-runs/budget.ts`), restated; `schedule.test.ts` pins it. */
export const TASK_MODEL_CALLS = 60;
/** The chat file ceiling (`lib/chat-file-storage.ts`, 4 MiB). */
export const CHAT_FILE_MAX_BYTES = 4 * 1024 * 1024;

export type Calibration = {
  budgetMinutes: 30 | 60;
  /** Median active time of H1 and H2c (no notes). */
  t0Ms: number;
  /** H3c's active time with 24 sections. */
  tMs: number;
  /** Model calls H3c made with 24 sections. */
  calibrationCalls: number;
  /** Bytes per notes section (about 7.9 KB). */
  sectionBytes: number;
};

/** The hard bounds: the 4 MiB file ceiling, and the 60 model calls scaled from H3c's calls per
 * section. They win over the [12, 96] clamp. */
export function sectionBounds(c: Pick<Calibration, "calibrationCalls" | "sectionBytes">) {
  if (!(c.sectionBytes > 0) || !(c.calibrationCalls > 0))
    throw new RangeError("Calibration needs positive section bytes and model calls");
  return {
    byBytes: Math.floor(CHAT_FILE_MAX_BYTES / c.sectionBytes),
    byCalls: Math.floor((TASK_MODEL_CALLS * CALIBRATION_SECTIONS) / c.calibrationCalls),
  };
}

/**
 * N(budget) = clamp(round(24 × (0.8 × budget − T0) / (T − T0)), 12, 96), or 96 when
 * T ≤ T0 + 2 min, then bounded by the file ceiling and the model-call limit (WP6 §5 H3c).
 */
export function calibratedSections(c: Calibration): number {
  const budgetMs = c.budgetMinutes * 60_000;
  const formula =
    c.tMs <= c.t0Ms + 2 * 60_000
      ? MAX_SECTIONS
      : Math.min(
          MAX_SECTIONS,
          Math.max(MIN_SECTIONS, Math.round((CALIBRATION_SECTIONS * (0.8 * budgetMs - c.t0Ms)) / (c.tMs - c.t0Ms))),
        );
  const { byBytes, byCalls } = sectionBounds(c);
  return Math.max(1, Math.min(formula, byBytes, byCalls));
}

/** A "short" run is repeated once with N × 1.5, bounded as above. */
export function repeatSections(n: number, c: Pick<Calibration, "calibrationCalls" | "sectionBytes">): number {
  const { byBytes, byCalls } = sectionBounds(c);
  return Math.max(1, Math.min(MAX_SECTIONS, Math.round(n * 1.5), byBytes, byCalls));
}

/** A run that used less than 0.6 of its active budget is "short" (WP6 §5 H3). */
export const SHORT_RUN_FRACTION = 0.6;
export const isShortRun = (activeMs: number, budgetMinutes: 30 | 60) =>
  activeMs < SHORT_RUN_FRACTION * budgetMinutes * 60_000;

function localMinute(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour12: false,
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant));
  const value = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { minute: value("minute"), second: value("second") };
}

/**
 * The laptop timer's next firing after a loss (`OnCalendar=*-*-* *:50:00`, local time): the
 * first whole minute strictly after `tLoss` whose local minute is `minute`. Works in any time
 * zone, including across midnight and offset changes.
 */
export function nextTimerFire(tLoss: Date, minute = 50, timeZone = "Europe/Istanbul"): Date {
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) throw new RangeError("minute is 0-59");
  let at = Math.floor(tLoss.getTime() / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < 24 * 60; i++, at += 60_000) {
    const local = localMinute(at, timeZone);
    if (local.minute === minute && local.second === 0) return new Date(at);
  }
  throw new Error(`No :${minute} mark within a day in ${timeZone}`);
}

/**
 * The modelled probability that a run lost at a uniformly random point of its budget is
 * recovered before its deadline, when sweeps come every `cadenceMinutes` at a uniformly random
 * phase and recovery adds `extraDelayMs` (lease expiry, for example). With no extra delay this
 * is B / (2C) for B ≤ C: 0.25 for 30-minute and 0.5 for 60-minute tasks under an hourly sweep.
 */
export function recoverBeforeDeadline(
  budgetMinutes: number,
  cadenceMinutes = 60,
  extraDelayMs = 0,
): number {
  const b = budgetMinutes * 60_000;
  const c = cadenceMinutes * 60_000;
  if (!(b > 0) || !(c > 0) || !(extraDelayMs >= 0)) throw new RangeError("Positive durations only");
  // Loss time l ~ U[0, b], wait w ~ U[0, c]; recovered when l + w + extraDelay < b.
  const s = b - extraDelayMs;
  if (s <= 0) return 0;
  const upper = Math.min(b, s);
  const area =
    s <= c
      ? s * upper - (upper * upper) / 2
      : s >= b + c
        ? b * c
        : c * (s - c) + (s * upper - (upper * upper) / 2) - (s * (s - c) - ((s - c) * (s - c)) / 2);
  return Math.min(1, Math.max(0, area / (b * c)));
}
