import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { blockOtherOrigins, recordRequests } from "../sample-requests";
import { STUB_PAYEE, STUB_PAYER } from "../stub-model-server";

// Load and interaction performance of the public /sample page (app/sample/page.tsx), the contract
// page rendered from bundled data, in Desktop Chrome with the CPU throttled 4× for the whole run.
// It only reads the page: no request to the API, nothing saved. Run it with `bun run test:e2e:perf`
// after `bun run build`; playwright.perf.config.ts runs it alone, with one worker and no retries.

/** Lighthouse's stand-in for an ordinary laptop or mid-range phone, set before navigation. */
const CPU_THROTTLE_RATE = 4;

// The budgets sit at the Core Web Vitals "poor" boundaries, well above the measured values, as a
// guard against regressions on shared CI runners rather than a target ("good" is LCP <= 2,500 ms,
// CLS <= 0.1 and INP <= 200 ms). If one flakes on CI, raise it here with a reason; don't add retries.
/** Largest Contentful Paint, before the first input. Measured locally (Ryzen 7 5700U): 200–560 ms. */
const LCP_BUDGET_MS = 4_000;
/** Cumulative Layout Shift (largest session window), before the first input. Measured: 0.000. */
const CLS_BUDGET = 0.25;
/**
 * Each interaction's longest Event Timing duration, the page's INP proxy. Measured locally (Ryzen 7
 * 5700U): worst 120–256 ms, picking a party.
 */
const INTERACTION_BUDGET_MS = 500;
/**
 * JavaScript transferred for the page at load (scripts' `encodedBodySize`, as `next start` serves
 * them). Measured baseline: 350,346 bytes (342 KiB in 15 files), on 2026-12-06. The budget allows
 * 20% growth; when a change grows the page's scripts on purpose, measure again and move it here.
 */
const SCRIPT_BYTES_BASELINE = 350_346;
const SCRIPT_BYTES_BUDGET = Math.round(SCRIPT_BYTES_BASELINE * 1.2);

/** Event Timing's smallest threshold: shorter events are never reported. */
const EVENT_DURATION_THRESHOLD_MS = 16;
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

const readPerf = (page: Page) => page.evaluate(() => (window as unknown as PerfWindow).__signloopPerf);

/** Lets the observers' callbacks run: two frames and a task after them. */
const settle = (page: Page) =>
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

/**
 * Proves the page's renderer ran throttled: the same loop is much faster once the throttle is lifted.
 * Called at the end of the run, so the throttle held from navigation to the last interaction.
 */
async function expectThrottled(page: Page, cdp: CDPSession) {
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

const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const switcher = (page: Page) => page.getByRole("radiogroup", { name: "Which party are you?" });
// The sample's fictional earlier draft (`SAMPLE_EARLIER_CONTRACT_TITLE` in `lib/sample-contract.ts`).
const COMPARE_HEADING = "Changes since Website Services Agreement, earlier draft (fictional sample)";

test(`/sample loads and responds within budget with the CPU throttled ${CPU_THROTTLE_RATE}×`, async ({
  page,
  context,
  request,
}, testInfo) => {
  await blockOtherOrigins(context);
  const requests = recordRequests(page);
  // One request first, so the measured load is the page's and not a cold server's first response.
  expect((await request.get("/sample")).status()).toBe(200);

  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE_RATE });
  await page.addInitScript(installObservers, EVENT_DURATION_THRESHOLD_MS);

  const results: {
    cpuThrottleRate: number;
    load?: {
      lcpMs: number | null;
      lcpElement: string | null;
      cls: number;
      scriptBytes: number;
      scriptFiles: number;
      fcpMs: number | null;
      ttfbMs: number;
    };
    interactions: Record<
      string,
      { durationMs: number | null; belowThreshold: boolean; events: string[]; interactions: number }
    >;
    throttle?: Awaited<ReturnType<typeof expectThrottled>>;
  } = { cpuThrottleRate: CPU_THROTTLE_RATE, interactions: {} };

  /**
   * Performs one interaction and records its longest Event Timing duration. `act` must wait for the
   * interaction's visible effect. Event Timing never reports an event under 16 ms, so an interaction
   * with no entry passes only when `performance.interactionCount` shows the browser counted it (it
   * was then faster than the threshold); one the browser never counted fails the test, since that
   * is a measurement that silently recorded nothing.
   */
  async function measure(name: string, act: () => Promise<void>) {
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
      results.interactions[name] = {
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
          .soft(worst.duration, `${name}: ${worst.duration} ms is over the ${INTERACTION_BUDGET_MS} ms budget`)
          .toBeLessThan(INTERACTION_BUDGET_MS);
    });
  }

  try {
    await test.step("load", async () => {
      const response = await page.goto("/sample");
      expect(response?.status()).toBe(200);
      await expect(page.getByRole("heading", { level: 1 })).toContainText("fictional sample");
      await page.waitForLoadState("networkidle");
      await settle(page);
      // Read before the first input: an input ends LCP, and accepting the notice is one.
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
      results.load = {
        lcpMs: lcp?.startTime ?? null,
        lcpElement: lcp?.element ?? null,
        cls: cumulativeLayoutShift(perf.shifts),
        ...timing,
      };
      expect.soft(lcp, "load: no largest-contentful-paint entry").not.toBeNull();
      if (lcp) expect.soft(lcp.startTime, `load: LCP over ${LCP_BUDGET_MS} ms`).toBeLessThan(LCP_BUDGET_MS);
      expect.soft(results.load.cls, `load: CLS over ${CLS_BUDGET}`).toBeLessThan(CLS_BUDGET);
      expect.soft(timing.scriptFiles, "load: no script resource recorded").toBeGreaterThan(0);
      expect
        .soft(timing.scriptBytes, `load: scripts over ${SCRIPT_BYTES_BUDGET} bytes (baseline ${SCRIPT_BYTES_BASELINE} + 20%)`)
        .toBeLessThanOrEqual(SCRIPT_BYTES_BUDGET);

      // A first visit opens the privacy notice over the page, as on every public page.
      const notice = page.getByRole("alertdialog", { name: "SignLoop Privacy Notice" });
      await notice.getByRole("button", { name: "I Understand and Accept" }).click();
      await expect(notice).toBeHidden();
    });

    // The party switch: a first pick, then Change party, which reopens it, and the other side.
    const partyCard = page.locator("#your-party");
    await measure("pick a party", async () => {
      await switcher(page).getByRole("radio", { name: STUB_PAYEE }).click();
      await expect(partyCard.getByRole("status")).toHaveText(`You are ${STUB_PAYEE}.`);
    });
    await measure("open Change party", async () => {
      await partyCard.getByRole("button", { name: "Change party" }).click();
      await expect(switcher(page)).toBeVisible();
    });
    await measure("switch party", async () => {
      await switcher(page).getByRole("radio", { name: STUB_PAYER }).click();
      await expect(partyCard.getByRole("status")).toHaveText(`You are ${STUB_PAYER}.`);
    });

    // A matched quotation, from Ways to end it (its card loads open).
    const dialog = page.getByRole("dialog", { name: "Extracted contract text" });
    await measure("open a matched quotation", async () => {
      await region(page, "Term, renewal and how it ends")
        .getByRole("button", { name: "View matched quotation of exit right 2" })
        .click();
      await expect(dialog.locator("mark")).toBeVisible();
    });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await measure("Expand all", async () => {
      await page.getByRole("button", { name: "Expand all", exact: true }).click();
      await expect(page.getByRole("button", { name: "Collapse all", exact: true })).toBeVisible();
    });
    await measure("Collapse all", async () => {
      await page.getByRole("button", { name: "Collapse all", exact: true }).click();
      await expect(page.getByRole("button", { name: "Expand all", exact: true })).toBeVisible();
    });

    const compareCard = region(page, COMPARE_HEADING);
    await measure("open Compare with its earlier draft", async () => {
      await page.getByRole("button", { name: "Compare with its earlier draft", exact: true }).click();
      await expect(compareCard).toBeVisible();
    });
    await compareCard.getByRole("button", { name: "Stop comparing" }).click();
    await expect(compareCard).toHaveCount(0);

    await measure("open the Export menu", async () => {
      await page.getByRole("button", { name: "Export", exact: true }).click();
      await expect(page.getByRole("menu")).toBeVisible();
    });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    results.throttle = await expectThrottled(page, cdp);
    await page.waitForLoadState("networkidle");
    expect(requests.api()).toEqual([]);
    expect(await requests.writes()).toEqual([]);
  } finally {
    await testInfo.attach("sample-performance.json", {
      body: JSON.stringify(results, null, 2),
      contentType: "application/json",
    });
    const ms = (value: number | null | undefined) => (value == null ? "n/a" : `${Math.round(value)} ms`);
    const measured = Object.entries(results.interactions);
    const worst = measured.reduce<[string, number] | null>(
      (max, [name, { durationMs }]) => (durationMs != null && (!max || durationMs > max[1]) ? [name, durationMs] : max),
      null,
    );
    const load = results.load;
    console.log(
      [
        `[perf /sample, CPU ${CPU_THROTTLE_RATE}×] LCP ${ms(load?.lcpMs)} (${load?.lcpElement ?? "n/a"})`,
        `CLS ${load ? load.cls.toFixed(3) : "n/a"}`,
        `scripts ${load ? `${(load.scriptBytes / 1024).toFixed(1)} KiB in ${load.scriptFiles} files` : "n/a"}`,
        ...measured.map(
          ([name, { durationMs, belowThreshold }]) =>
            `${name} ${belowThreshold ? `< ${EVENT_DURATION_THRESHOLD_MS} ms` : ms(durationMs)}`,
        ),
        `worst interaction ${worst ? `${ms(worst[1])} (${worst[0]})` : "n/a"}`,
        `throttle check ${results.throttle ? `${results.throttle.ratio.toFixed(1)}× slower` : "n/a"}`,
      ].join(" · "),
    );
  }
});
