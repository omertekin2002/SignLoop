import { devices, expect, test, type BrowserContext, type Page } from "@playwright/test";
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
import {
  STUB_LONG_DIFFERENCE_COUNT,
  STUB_LONG_MARKER,
  STUB_LONG_PROJECT_DOCUMENTS,
  STUB_LONG_SUMMARY,
  STUB_OBLIGATION_OWNER,
  stubLongContract,
  type StubModelRequest,
} from "../stub-model-server";
import { headerMenuTrigger, sectionToggle } from "./contract-header";
import { AUTH_STATE_PATH, E2E_MODEL_STUB_URL, SIGNED_IN_ORIGIN } from "./env";

// Load and interaction performance of the signed-in contract page (app/contracts/[id]/page.tsx) on
// a long analysis at the caps, in Desktop Chrome with the CPU throttled 4× (the same throttle,
// observers and interaction rule as /sample's spec, ../performance.ts). Its own project in
// playwright.signed-in.config.ts, after the workspace checks and with no retries: a retry would hide
// a slow run. One theme and no axe scan: the other specs cover these cards in both themes.
//
// The analysis is the real analyze route's, from the stub model (../stub-model-server.ts): the long
// fixture (stubLongContract(), over the 15,000-code-point analysis limit, so two section calls and a
// merge) in a project holding STUB_LONG_PROJECT_DOCUMENTS (8 documents, three of them cut), which
// stores 12 verified differences (MAX_PROJECT_DIFFERENCES). The contract is created and uploaded
// through the API in that project, as project-context.spec.ts does, since the dashboard's upload
// dialog doesn't put a contract in a project, and analysed with the page's Start Analysis. The load
// is measured in a new browser context with the same session, so its scripts come from the server
// and not the cache the setup's visit filled, as /sample's first visit does.

// The budgets sit at the Core Web Vitals "poor" boundaries, as /sample's do, as a guard against
// regressions on shared CI runners rather than a target. If one flakes on CI, raise the measured
// baseline it is compared with, not these boundaries; don't add retries.
/** Largest Contentful Paint, before the first input. */
const LCP_BUDGET_MS = 4_000;
/**
 * From navigation until the analysis has rendered: the page renders on the client after
 * `GET /api/contracts/<id>` returns, so LCP alone can come before it. It has rendered once the
 * **Against your project** toggle reads "12 differences" and **Project context used** "8 documents"
 * and the frame showing them has been painted (a task after the next animation frame).
 */
const ANALYSIS_RENDERED_BUDGET_MS = 4_000;
/** Cumulative Layout Shift (largest session window), before the first input. */
const CLS_BUDGET = 0.25;
/** Each interaction's longest Event Timing duration, the page's INP proxy. */
const INTERACTION_BUDGET_MS = 500;
/**
 * JavaScript transferred for the page at load (scripts' `encodedBodySize`, as `next start` serves
 * them). Measured baseline: 503,293 bytes (491.5 KiB in 22 files), in CI on 2026-12-13. Since
 * `/dashboard` became static, that includes its chunks (about 92 KB compressed), which Next
 * prefetches in full once the page's "Back to Dashboard" link is in view, so going back is
 * instant; the contract page's own scripts got smaller. The budget allows 20% growth; when a
 * change grows the page's scripts on purpose, measure again and move it here.
 */
const SCRIPT_BYTES_BASELINE = 503_293;
const SCRIPT_BYTES_BUDGET = Math.round(SCRIPT_BYTES_BASELINE * 1.2);

const DIFFERENCES_TOGGLE = `Against your project: ${STUB_LONG_DIFFERENCE_COUNT} differences`;
const CONTEXT_TOGGLE = `Project context used: ${STUB_LONG_PROJECT_DOCUMENTS.length} documents`;

const blockOtherOrigins = (context: BrowserContext) =>
  context.route(
    (url) => url.origin !== SIGNED_IN_ORIGIN,
    (route) => route.abort("blockedbyclient"),
  );

test.beforeEach(async ({ context }) => {
  await blockOtherOrigins(context);
});

async function stubRequests(page: Page): Promise<StubModelRequest[]> {
  // The stub runs in the runner's global setup, outside the page's origin.
  const response = await page.context().request.get(`${E2E_MODEL_STUB_URL}/__e2e/requests`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { data: StubModelRequest[] }).data;
}

/**
 * Records, from the document's start, when the analysis has rendered: the first time both toggles'
 * labels are in the document, stamped a task after the next animation frame, so after the frame
 * that paints them. Runs in the page before its own scripts (plain browser code).
 */
function observeAnalysisRendered(labels: string[]) {
  const target = window as unknown as { __signloopAnalysisRenderedMs: number | null };
  target.__signloopAnalysisRenderedMs = null;
  const rendered = () =>
    labels.every((label) => document.querySelector(`button[aria-label="${CSS.escape(label)}"]`) !== null);
  const observer = new MutationObserver(() => {
    if (!rendered()) return;
    observer.disconnect();
    requestAnimationFrame(() =>
      setTimeout(() => {
        target.__signloopAnalysisRenderedMs = performance.now();
      }),
    );
  });
  observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-label"] });
}

type StoredDetail = {
  projectContextChange: unknown;
  analyses: {
    resultJson: {
      summary?: { what_it_is?: string };
      project_context?: {
        documents: { id: string | null; title: string; truncated: boolean; charactersRead: number }[];
        notRead: number;
      };
      project_differences?: {
        contract_citation: { status: string };
        project_citation: { document_id: string | null; title: string; quote: string };
      }[];
      project_differences_unverified?: number;
    };
  }[];
};

test(`the contract page loads a long analysis with 8 project documents and 12 differences, and responds, within budget with the CPU throttled ${CPU_THROTTLE_RATE}×`, async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const stamp = Date.now();

  // A project with the 8 context documents, added last to first so the prompt (most recent first)
  // reads them in STUB_LONG_PROJECT_DOCUMENTS's order.
  const createdProject = await page.request.post("/api/projects", {
    data: { title: `E2E performance project ${stamp}` },
  });
  expect(createdProject.status()).toBe(201);
  const { id: projectId } = (await createdProject.json()) as { id: string };
  for (const [index, document] of [...STUB_LONG_PROJECT_DOCUMENTS.entries()].reverse()) {
    const added = await page.request.post(`/api/projects/${projectId}/context`, {
      multipart: {
        title: document.title,
        documentType: document.documentType,
        file: {
          name: `e2e-performance-context-${index + 1}.txt`,
          mimeType: "text/plain",
          buffer: Buffer.from(document.text),
        },
      },
    });
    expect(added.ok()).toBe(true);
  }
  const listed = (await (await page.request.get(`/api/projects/${projectId}/context`)).json()) as {
    data: { id: string; title: string }[];
  };
  const idOf = (title: string) => listed.data.find((document) => document.title === title)?.id;

  // The long fixture in that project, analysed by the real route against the stub.
  const contractTitle = `E2E performance contract ${stamp}`;
  const created = await page.request.post("/api/contracts", { data: { title: contractTitle, projectId } });
  expect(created.status()).toBe(201);
  const { id: contractId } = (await created.json()) as { id: string };
  const upload = await page.request.post(`/api/contracts/${contractId}/upload`, {
    multipart: {
      file: { name: "e2e-long-services-agreement.txt", mimeType: "text/plain", buffer: Buffer.from(stubLongContract()) },
    },
  });
  expect(upload.status()).toBe(200);

  await page.goto(`/contracts/${contractId}`);
  await expect(page.getByRole("heading", { level: 1, name: contractTitle, exact: true })).toBeVisible();
  const analysed = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/contracts/${contractId}/analyze`,
  );
  await page.getByRole("button", { name: "Start Analysis" }).click();
  expect((await analysed).status()).toBe(200);
  await expect(page.getByText("Analysis complete", { exact: true })).toBeVisible({ timeout: 60_000 });

  // Two section calls and the merge reached the stub (no other spec sends the long fixture); nothing
  // about the analysis is fulfilled.
  const analysisRequests = (await stubRequests(page)).filter((request) => request.kind === "analysis");
  expect(analysisRequests.filter((request) => request.question.includes(STUB_LONG_MARKER))).toHaveLength(2);
  expect(analysisRequests.filter((request) => request.question.includes(STUB_LONG_SUMMARY))).toHaveLength(1);

  // What GET /api/contracts/<id> returns: 12 verified differences from the project's documents, all
  // 8 documents read (the first two and the last cut), and nothing changed since.
  const detail = (await (await page.request.get(`/api/contracts/${contractId}`)).json()) as StoredDetail;
  expect(detail.projectContextChange).toBeNull();
  const stored = detail.analyses[0]!.resultJson;
  expect(stored.summary?.what_it_is).toBe(STUB_LONG_SUMMARY);
  expect(stored.project_context?.notRead).toBe(0);
  expect(stored.project_context?.documents.map(({ id, title, truncated }) => ({ id, title, truncated }))).toEqual(
    STUB_LONG_PROJECT_DOCUMENTS.map(({ title }, index) => ({
      id: idOf(title),
      title,
      truncated: index < 2 || index === STUB_LONG_PROJECT_DOCUMENTS.length - 1,
    })),
  );
  expect(stored.project_differences).toHaveLength(STUB_LONG_DIFFERENCE_COUNT);
  expect(stored.project_differences_unverified).toBe(0);
  expect(stored.project_differences!.every((difference) => difference.contract_citation.status === "verified")).toBe(true);
  expect(new Set(stored.project_differences!.map((difference) => difference.project_citation.document_id))).toEqual(
    new Set(STUB_LONG_PROJECT_DOCUMENTS.map(({ title }) => idOf(title))),
  );

  const results: {
    cpuThrottleRate: number;
    contractId: string;
    load?: LoadMetrics & { analysisRenderedMs: number | null };
    /** `GET /api/contracts/<id>` on the measured load, from its resource timing; recorded only. */
    detailRequest?: { serverMs: number; durationMs: number; encodedBodyBytes: number } | null;
    interactions: Record<string, InteractionResult>;
    throttle?: ThrottleCheck;
  } = { cpuThrottleRate: CPU_THROTTLE_RATE, contractId, interactions: {} };
  // The measured load: a new context with the same session and an empty cache, and a new page
  // with the CPU throttled from its start.
  const measured = await browser.newContext({
    ...devices["Desktop Chrome"],
    baseURL: SIGNED_IN_ORIGIN,
    storageState: AUTH_STATE_PATH,
  });
  try {
    await blockOtherOrigins(measured);
    await measurePage(await measured.newPage());
  } finally {
    await measured.close();
  }
  expect(pageErrors).toEqual([]);

  async function measurePage(page: Page) {
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const measure = interactionMeter(page, results.interactions, INTERACTION_BUDGET_MS);

    try {
      const cdp = await throttleAndObserve(measured, page);
      await page.addInitScript(observeAnalysisRendered, [DIFFERENCES_TOGGLE, CONTEXT_TOGGLE]);

      await test.step("load", async () => {
        const response = await page.goto(`/contracts/${contractId}`);
        expect(response?.status()).toBe(200);
        await expect(page.getByRole("button", { name: DIFFERENCES_TOGGLE })).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole("button", { name: CONTEXT_TOGGLE })).toBeVisible();
        await page.waitForLoadState("networkidle");
        await settle(page);
        // Read before the first input: an input ends LCP.
        const load = await readLoadMetrics(page);
        const analysisRenderedMs = await page.evaluate(
          () => (window as unknown as { __signloopAnalysisRenderedMs: number | null }).__signloopAnalysisRenderedMs,
        );
        results.load = { ...load, analysisRenderedMs };
        results.detailRequest = await page.evaluate((path) => {
          const entry = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).find(
            (resource) => new URL(resource.name).pathname === path,
          );
          return entry
            ? {
                serverMs: entry.responseStart - entry.requestStart,
                durationMs: entry.duration,
                encodedBodyBytes: entry.encodedBodySize,
              }
            : null;
        }, `/api/contracts/${contractId}`);

        expect.soft(load.lcpMs, "load: no largest-contentful-paint entry").not.toBeNull();
        if (load.lcpMs !== null) expect.soft(load.lcpMs, `load: LCP over ${LCP_BUDGET_MS} ms`).toBeLessThan(LCP_BUDGET_MS);
        expect.soft(analysisRenderedMs, "load: the analysis-rendered time was not recorded").not.toBeNull();
        if (analysisRenderedMs !== null)
          expect
            .soft(analysisRenderedMs, `load: the analysis rendered after ${ANALYSIS_RENDERED_BUDGET_MS} ms`)
            .toBeLessThan(ANALYSIS_RENDERED_BUDGET_MS);
        expect.soft(load.cls, `load: CLS over ${CLS_BUDGET}`).toBeLessThan(CLS_BUDGET);
        expect.soft(load.scriptFiles, "load: no script resource recorded").toBeGreaterThan(0);
        expect
          .soft(load.scriptBytes, `load: scripts over ${SCRIPT_BYTES_BUDGET} bytes (baseline ${SCRIPT_BYTES_BASELINE} + 20%)`)
          .toBeLessThanOrEqual(SCRIPT_BYTES_BUDGET);
        expect.soft(results.detailRequest, `load: no resource timing for GET /api/contracts/${contractId}`).not.toBeNull();
      });

      await measure("Expand all", async () => {
        await page.getByRole("button", { name: "Expand all", exact: true }).click();
        await expect(page.getByRole("button", { name: "Collapse all", exact: true })).toBeVisible();
      });
      await measure("Collapse all", async () => {
        await page.getByRole("button", { name: "Collapse all", exact: true }).click();
        await expect(page.getByRole("button", { name: "Expand all", exact: true })).toBeVisible();
      });

      const againstCard = page.getByRole("region", { name: "Against your project" });
      await measure("open Against your project from the nav", async () => {
        await page
          .getByRole("navigation", { name: "Contract sections" })
          .getByRole("link", { name: "Against your project", exact: true })
          .click();
        await expect(sectionToggle(page, "project-differences")).toHaveAttribute("aria-expanded", "true");
        await expect(againstCard).toBeFocused();
      });

      const source = page.getByRole("dialog", { name: "Extracted contract text" });
      await measure("open a difference's View in contract", async () => {
        await againstCard
          .getByRole("list", { name: "Differences from your project" })
          .getByRole("listitem")
          .first()
          .getByRole("button", { name: /^View in contract/ })
          .click();
        await expect(source).toBeVisible();
      });
      await expect(source.getByRole("region", { name: "Source passage" }).locator("mark")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(source).toBeHidden();

      const partyCard = page.getByRole("region", { name: "Which party are you?" });
      await measure("pick a party", async () => {
        await partyCard
          .getByRole("group", { name: "Which party are you?" })
          .getByRole("button")
          .filter({ hasText: STUB_OBLIGATION_OWNER })
          .click();
        await expect(partyCard.getByRole("status")).toHaveText(`You are ${STUB_OBLIGATION_OWNER}.`);
      });

      await measure("open the Export menu", async () => {
        await headerMenuTrigger(page, "Export").click();
        await expect(page.getByRole("menu")).toBeVisible();
      });
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);

      results.throttle = await expectThrottled(page, cdp);
    } finally {
      await testInfo.attach("contract-performance.json", {
        body: JSON.stringify(results, null, 2),
        contentType: "application/json",
      });
      const load = results.load;
      const detailRequest = results.detailRequest;
      console.log(
        [
          `[perf /contracts/<id>, CPU ${CPU_THROTTLE_RATE}×] LCP ${formatMs(load?.lcpMs)} (${load?.lcpElement ?? "n/a"})`,
          `analysis rendered ${formatMs(load?.analysisRenderedMs)}`,
          `CLS ${load ? load.cls.toFixed(3) : "n/a"}`,
          `scripts ${load ? `${load.scriptBytes} bytes (${(load.scriptBytes / 1024).toFixed(1)} KiB) in ${load.scriptFiles} files` : "n/a"}`,
          `GET /api/contracts/<id> server ${formatMs(detailRequest?.serverMs)}`,
          ...interactionSummary(results.interactions),
          `throttle check ${results.throttle ? `${results.throttle.ratio.toFixed(1)}× slower` : "n/a"}`,
        ].join(" · "),
      );
    }
  }
});
