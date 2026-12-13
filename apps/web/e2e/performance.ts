import { expect, test, type BrowserContext, type CDPSession, type Page } from "@playwright/test";

// The measurement the performance specs share: /sample's (perf/sample-performance.spec.ts) and the
// signed-in contract page's (signed-in/contract-performance.spec.ts). Each spec keeps its own
// budgets; this holds the CPU throttle and its check, the observers for LCP, layout shifts and
// Event Timing, and the rule for measuring one interaction.

/** Lighthouse's stand-in for an ordinary laptop or mid-range phone, set before navigation. */
export const CPU_THROTTLE_RATE = 4;

/** Event Timing's smallest threshold: shorter events are never reported. */
export const EVENT_DURATION_THRESHOLD_MS = 16;
/** How long an interaction's Event Timing entries may take to arrive after its effect shows. */
const EVENT_ENTRY_TIMEOUT_MS = 10_000;
/** How long a counted interaction may still deliver its entries before it counts as under 16 ms. */
const BELOW_THRESHOLD_GRACE_MS = 1_000;

type PerfWindow = Window & {
  __signloopPerf: {
    lcp: { startTime: number; size: number; element: string }[];
    shifts: { startTime: number; value: number; hadRecentInput: boolean }[];
    events: { name: string; interactionId: number; startTime: number; duration: number }[];
  };
};

/**
 * Observes LCP, layout shifts and Event Timing from the document's start. Runs before the page's own
 * scripts, in the page (so it is plain browser code, not Node).
 */
function installObservers(durationThreshold: number) {
  const perf: PerfWindow["__signloopPerf"] = { lcp: [], shifts: [], events: [] };
  (window as unknown as PerfWindow).__signloopPerf = perf;
  const describe = (element: Element | null) => {
    if (!element) return "(no element)";
    const id = element.id ? `#${element.id}` : "";
    const text = (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    return `<${element.tagName.toLowerCase()}${id}> "${text}"`;
  };
  const observe = (options: PerformanceObserverInit, record: (entry: PerformanceEntry) => void) =>
    new PerformanceObserver((list) => list.getEntries().forEach(record)).observe({ buffered: true, ...options });
  observe({ type: "largest-contentful-paint" }, (entry) => {
    const lcp = entry as PerformanceEntry & { size: number; element: Element | null };
    // Described now: the element may be gone by the time the test reads it.
    perf.lcp.push({ startTime: lcp.startTime, size: lcp.size, element: describe(lcp.element) });
  });
  observe({ type: "layout-shift" }, (entry) => {
    const shift = entry as PerformanceEntry & { value: number; hadRecentInput: boolean };
    perf.shifts.push({ startTime: shift.startTime, value: shift.value, hadRecentInput: shift.hadRecentInput });
  });
  observe({ type: "event", durationThreshold } as PerformanceObserverInit, (entry) => {
    const event = entry as PerformanceEntry & { interactionId: number };
    perf.events.push({
      name: event.name,
      interactionId: event.interactionId,
      startTime: event.startTime,
      duration: event.duration,
    });
  });
}

/**
 * Throttles the page's CPU through CDP and installs the observers for the next navigation. Call it
 * before navigating to the measured page; expectThrottled() checks at the end that it held.
 */
export async function throttleAndObserve(context: BrowserContext, page: Page): Promise<CDPSession> {
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE_RATE });
  await page.addInitScript(installObservers, EVENT_DURATION_THRESHOLD_MS);
  return cdp;
}

const readPerf = (page: Page) => page.evaluate(() => (window as unknown as PerfWindow).__signloopPerf);

/** Lets the observers' callbacks run: two frames and a task after them. */
export const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 50))),
      ),
  );

/** CLS as Chrome reports it: the largest session window (gaps under 1 s, at most 5 s long). */
function cumulativeLayoutShift(shifts: PerfWindow["__signloopPerf"]["shifts"]) {
  let worst = 0;
  let current = 0;
  let windowStart = -Infinity;
  let previous = -Infinity;
  for (const shift of shifts.filter((entry) => !entry.hadRecentInput)) {
    if (shift.startTime - previous >= 1_000 || shift.startTime - windowStart >= 5_000) {
      current = 0;
      windowStart = shift.startTime;
    }
    current += shift.value;
    previous = shift.startTime;
    worst = Math.max(worst, current);
  }
  return worst;
}

export type LoadMetrics = {
  lcpMs: number | null;
  lcpElement: string | null;
  cls: number;
  scriptBytes: number;
  scriptFiles: number;
  fcpMs: number | null;
  ttfbMs: number;
};

/**
 * LCP (the last candidate), CLS, FCP, TTFB and the scripts' transferred bytes (`encodedBodySize`)
 * so far. Read it before the first input: an input ends LCP.
 */
export async function readLoadMetrics(page: Page): Promise<LoadMetrics> {
  const perf = await readPerf(page);
  const lcp = perf.lcp.at(-1) ?? null;
  const timing = await page.evaluate(() => {
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
    const scripts = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).filter(
      (entry) => entry.initiatorType === "script" || new URL(entry.name).pathname.endsWith(".js"),
    );
    return {
      ttfbMs: navigation.responseStart,
      fcpMs: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null,
      scriptBytes: scripts.reduce((sum, entry) => sum + entry.encodedBodySize, 0),
      scriptFiles: scripts.length,
    };
  });
  return {
    lcpMs: lcp?.startTime ?? null,
    lcpElement: lcp?.element ?? null,
    cls: cumulativeLayoutShift(perf.shifts),
    ...timing,
  };
}

/** The longest interaction (Event Timing entries grouped by `interactionId`) that began after `since`. */
async function worstInteractionSince(page: Page, since: number) {
  const { events } = await readPerf(page);
  const byInteraction = new Map<number, { duration: number; events: string[] }>();
  for (const event of events) {
    if (event.interactionId === 0 || event.startTime < since) continue;
    const interaction = byInteraction.get(event.interactionId) ?? { duration: 0, events: [] };
    interaction.duration = Math.max(interaction.duration, event.duration);
    interaction.events.push(event.name);
    byInteraction.set(event.interactionId, interaction);
  }
  const interactions = [...byInteraction.values()].sort((a, b) => b.duration - a.duration);
  return interactions.length ? { ...interactions[0], interactions: interactions.length } : null;
}

export type InteractionResult = {
  durationMs: number | null;
  belowThreshold: boolean;
  events: string[];
  interactions: number;
};

/**
 * Returns `measure(name, act)`, which performs one interaction and records its longest Event
 * Timing duration in `results` under `name`, failing softly at `budgetMs`. `act` must wait for the
 * interaction's visible effect. Event Timing never reports an event under 16 ms, so an interaction
 * with no entry passes only when `performance.interactionCount` shows the browser counted it (it
 * was then faster than the threshold); one the browser never counted fails the test, since that is
 * a measurement that silently recorded nothing.
 */
export function interactionMeter(page: Page, results: Record<string, InteractionResult>, budgetMs: number) {
  return async function measure(name: string, act: () => Promise<void>) {
    await test.step(name, async () => {
      const interactionCount = () =>
        page.evaluate(() => (performance as Performance & { interactionCount?: number }).interactionCount ?? null);
      const since = await page.evaluate(() => performance.now());
      const countBefore = await interactionCount();
      await act();
      const started = Date.now();
      let worst = await worstInteractionSince(page, since);
      let counted = false;
      while (!worst && Date.now() - started < EVENT_ENTRY_TIMEOUT_MS) {
        await settle(page);
        worst = await worstInteractionSince(page, since);
        const countAfter = await interactionCount();
        counted = countBefore !== null && countAfter !== null && countAfter > countBefore;
        // A counted interaction's entries come with the paint after it; past that, it was too fast.
        if (counted && Date.now() - started > BELOW_THRESHOLD_GRACE_MS) break;
      }
      // The interaction's later entries (a click's after its pointerdown) arrive with the same paint.
      await settle(page);
      worst = (await worstInteractionSince(page, since)) ?? worst;
      results[name] = {
        durationMs: worst?.duration ?? null,
        belowThreshold: !worst && counted,
        events: worst?.events ?? [],
        interactions: worst?.interactions ?? 0,
      };
      expect
        .soft(
          worst !== null || counted,
          `${name}: the browser recorded no interaction (no Event Timing entry and no change in performance.interactionCount); a silent measurement must not pass`,
        )
        .toBe(true);
      if (worst)
        expect
          .soft(worst.duration, `${name}: ${worst.duration} ms is over the ${budgetMs} ms budget`)
          .toBeLessThan(budgetMs);
    });
  };
}

/** Wall-clock time of a fixed loop in the page's main thread, the best of three runs. */
const busyLoopMs = (page: Page) =>
  page.evaluate(() => {
    const times: number[] = [];
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      let sink = 0;
      for (let i = 0; i < 3_000_000; i++) sink += Math.sqrt(i);
      times.push(performance.now() - start);
      (window as unknown as { __sink: number }).__sink = sink;
    }
    return Math.min(...times);
  });

export type ThrottleCheck = { throttledLoopMs: number; unthrottledLoopMs: number; ratio: number };

/**
 * Proves the page's renderer ran throttled: the same loop is much faster once the throttle is lifted.
 * Called at the end of the run, so the throttle held from navigation to the last interaction.
 */
export async function expectThrottled(page: Page, cdp: CDPSession): Promise<ThrottleCheck> {
  await busyLoopMs(page); // warms the loop up, so the comparison is between compiled runs
  const throttled = await busyLoopMs(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const unthrottled = await busyLoopMs(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE_RATE });
  const ratio = throttled / Math.max(unthrottled, 0.1);
  expect(ratio, `the CPU throttle held (loop ${throttled.toFixed(1)} ms vs ${unthrottled.toFixed(1)} ms)`).toBeGreaterThan(
    CPU_THROTTLE_RATE / 2,
  );
  return { throttledLoopMs: throttled, unthrottledLoopMs: unthrottled, ratio };
}

/** A duration for the summary line: rounded milliseconds, or "n/a". */
export const formatMs = (value: number | null | undefined) => (value == null ? "n/a" : `${Math.round(value)} ms`);

/** The summary line's interaction parts and the worst of them. */
export function interactionSummary(results: Record<string, InteractionResult>): string[] {
  const measured = Object.entries(results);
  const worst = measured.reduce<[string, number] | null>(
    (max, [name, { durationMs }]) => (durationMs != null && (!max || durationMs > max[1]) ? [name, durationMs] : max),
    null,
  );
  return [
    ...measured.map(
      ([name, { durationMs, belowThreshold }]) =>
        `${name} ${belowThreshold ? `< ${EVENT_DURATION_THRESHOLD_MS} ms` : formatMs(durationMs)}`,
    ),
    `worst interaction ${worst ? `${formatMs(worst[1])} (${worst[0]})` : "n/a"}`,
  ];
}
