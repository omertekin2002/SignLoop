import { expect, test, type Page } from "@playwright/test";
import {
  CPU_THROTTLE_RATE,
  expectThrottled,
  formatMs,
  interactionMeter,
  interactionSummary,
  readLoadMetrics,
  settle,
  throttleAndObserve,
  type InteractionResult,
  type LoadMetrics,
  type ThrottleCheck,
} from "../performance";
import { blockOtherOrigins, recordRequests } from "../sample-requests";
import { STUB_PAYEE, STUB_PAYER } from "../stub-model-server";

// Load and interaction performance of the public /sample page (app/sample/page.tsx), the contract
// page rendered from bundled data, in Desktop Chrome with the CPU throttled 4× for the whole run.
// It only reads the page: no request to the API, nothing saved. Run it with `bun run test:e2e:perf`
// after `bun run build`; playwright.perf.config.ts runs it alone, with one worker and no retries.
// The throttle, the observers and the interaction rule are shared with the signed-in contract
// page's spec (../performance.ts).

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

  const cdp = await throttleAndObserve(context, page);

  const results: {
    cpuThrottleRate: number;
    load?: LoadMetrics;
    interactions: Record<string, InteractionResult>;
    throttle?: ThrottleCheck;
  } = { cpuThrottleRate: CPU_THROTTLE_RATE, interactions: {} };
  const measure = interactionMeter(page, results.interactions, INTERACTION_BUDGET_MS);

  try {
    await test.step("load", async () => {
      const response = await page.goto("/sample");
      expect(response?.status()).toBe(200);
      await expect(page.getByRole("heading", { level: 1 })).toContainText("fictional sample");
      await page.waitForLoadState("networkidle");
      await settle(page);
      // Read before the first input: an input ends LCP, and accepting the notice is one.
      const load = await readLoadMetrics(page);
      results.load = load;
      expect.soft(load.lcpMs, "load: no largest-contentful-paint entry").not.toBeNull();
      if (load.lcpMs !== null) expect.soft(load.lcpMs, `load: LCP over ${LCP_BUDGET_MS} ms`).toBeLessThan(LCP_BUDGET_MS);
      expect.soft(load.cls, `load: CLS over ${CLS_BUDGET}`).toBeLessThan(CLS_BUDGET);
      expect.soft(load.scriptFiles, "load: no script resource recorded").toBeGreaterThan(0);
      expect
        .soft(load.scriptBytes, `load: scripts over ${SCRIPT_BYTES_BUDGET} bytes (baseline ${SCRIPT_BYTES_BASELINE} + 20%)`)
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
    const load = results.load;
    console.log(
      [
        `[perf /sample, CPU ${CPU_THROTTLE_RATE}×] LCP ${formatMs(load?.lcpMs)} (${load?.lcpElement ?? "n/a"})`,
        `CLS ${load ? load.cls.toFixed(3) : "n/a"}`,
        `scripts ${load ? `${(load.scriptBytes / 1024).toFixed(1)} KiB in ${load.scriptFiles} files` : "n/a"}`,
        ...interactionSummary(results.interactions),
        `throttle check ${results.throttle ? `${results.throttle.ratio.toFixed(1)}× slower` : "n/a"}`,
      ].join(" · "),
    );
  }
});
