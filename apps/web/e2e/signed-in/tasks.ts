import { randomUUID } from "node:crypto";
import {
  expect,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import type { AccountQuota, UsageResponse } from "../../lib/inference-policy";
import {
  isFinished,
  type RunEvent,
  type RunReceipt,
  type RunSnapshot,
  type RunStatus,
} from "../../lib/chat-runs/types";
import type { Theme } from "../axe";
import { recordCspViolations, type CspViolation } from "../csp";
import type { StubModelRequest } from "../stub-model-server";
import { HOLD_LIMIT_MS, type StubTaskRegistration } from "../stub-task-mode";
import { E2E_MODEL_STUB_URL, TASK_AUTH_STATE_PATH, TASK_ORIGIN } from "./env";

// Helpers for the saved-task specs, which run against the 3103 server (e2e/signed-in/task-server.ts)
// and script the stub model's task mode (e2e/stub-task-mode.ts) through its control endpoints. The
// stub runs in the runner's global setup, so specs reach it over HTTP from their worker process;
// browsers reach only TASK_ORIGIN.

// ---- Stub model controls ---------------------------------------------------------------------

/** Registers a script for the task whose current request names `registration.token`. */
export async function registerTask(registration: StubTaskRegistration): Promise<void> {
  const response = await stubRequest("POST", "/__e2e/tasks", registration);
  if (response.status !== 201) {
    throw new Error(`The stub refused the task script ${registration.token} (${response.status})`);
  }
}

/** Unregisters a script; the stub answers any decision it still holds with the script's step. */
export async function unregisterTask(token: string): Promise<boolean> {
  const response = await stubRequest("DELETE", `/__e2e/tasks?token=${encodeURIComponent(token)}`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { unregistered: boolean }).unregistered;
}

/** Answers every decision held for `token` and stops holding its later decisions. */
export async function releaseTask(token: string): Promise<number> {
  const response = await stubRequest("POST", "/__e2e/tasks/release", { token });
  expect(response.status).toBe(200);
  return ((await response.json()) as { released: number }).released;
}

/** How many decisions the stub holds for `token`, and for how long the oldest has waited. */
export async function heldCount(token: string): Promise<{ held: number; oldestMs: number | null }> {
  const response = await stubRequest("GET", `/__e2e/tasks/held?token=${encodeURIComponent(token)}`);
  expect(response.status).toBe(200);
  return (await response.json()) as { held: number; oldestMs: number | null };
}

/** Waits until the stub holds at least `count` decisions for `token`. */
export async function waitForHeld(token: string, count = 1, timeout = 45_000): Promise<void> {
  await expect
    .poll(async () => (await heldCount(token)).held, {
      message: `the stub holds a decision for ${token}`,
      timeout,
      intervals: [50, 100, 200],
    })
    .toBeGreaterThanOrEqual(count);
}

/** The stub's records of task decisions and reviews, optionally only those `token` answered. */
export async function taskRequests(token?: string): Promise<StubModelRequest[]> {
  const response = await stubRequest("GET", "/__e2e/requests");
  expect(response.status).toBe(200);
  const { data } = (await response.json()) as { data: StubModelRequest[] };
  return data.filter(
    (entry) =>
      (entry.kind === "task" || entry.kind === "task-review") &&
      (token === undefined || entry.token === token),
  );
}

/**
 * Every hold ended well inside the task server's 80-second model attempt: no decision for `token`
 * reached the stub's hold limit, the longest hold (or a hold still running) was shorter than it,
 * and, given the run, its progress never said the model request was being retried.
 */
export async function expectHoldsBounded(
  token: string,
  run?: { page: Page; runId: string },
): Promise<void> {
  const records = await taskRequests(token);
  expect(
    records.filter((entry) => entry.expired).length,
    `decisions for ${token} that reached the stub's hold limit`,
  ).toBe(0);
  const now = Date.now();
  const longest = Math.max(
    0,
    ...records.map((entry) =>
      entry.heldMs ?? (entry.answered || entry.aborted ? 0 : now - (entry.receivedAt ?? now)),
    ),
  );
  expect(longest, `the longest hold for ${token}, in milliseconds`).toBeLessThan(HOLD_LIMIT_MS);
  if (run) {
    const { lastSeq } = await snapshot(run.page, run.runId);
    const events = await runEvents(run.page, run.runId, Math.max(0, lastSeq - 128));
    expect(
      events.filter((event) => event.message.includes("Retrying the model request")),
      "progress lines retrying the model request",
    ).toEqual([]);
  }
}

async function stubRequest(method: "GET" | "POST" | "DELETE", path: string, body?: unknown) {
  return fetch(`${E2E_MODEL_STUB_URL}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
}

// ---- Devices -----------------------------------------------------------------------------------

/** What a page that landed on WorkOS means for these specs. */
export const SESSION_EXPIRED = "The WorkOS session expired or was rotated";

export type TaskDevice = {
  context: BrowserContext;
  page: Page;
  /** Requests the route guard aborted and uncaught page errors; a passing test leaves it empty. */
  issues: string[];
  violations: CspViolation[];
};

/**
 * A new browser context for the task server, with the newest session: `from`'s current storage
 * state when given (so a session WorkOS rotated in one context reaches the next), else the saved
 * task state. Its route guard aborts every request the page starts for another origin. Playwright
 * continues a redirect's later hops without routing them, so a TASK_ORIGIN response that redirects
 * elsewhere (AuthKit's sign-in redirect for an expired session) still reaches that host. Any
 * navigation to WorkOS, routed or a redirect hop (an expired or rotated session), is reported once
 * as SESSION_EXPIRED.
 */
export async function device(
  browser: Browser,
  options: { width: number; height?: number; theme: Theme; from?: BrowserContext },
): Promise<TaskDevice> {
  const context = await browser.newContext({
    baseURL: TASK_ORIGIN,
    storageState: options.from ? await options.from.storageState() : TASK_AUTH_STATE_PATH,
    viewport: { width: options.width, height: options.height ?? (options.width < 600 ? 740 : 900) },
    colorScheme: options.theme,
  });
  // next-themes reads the stored choice before the first paint (e2e/axe.ts startInTheme). The error
  // page of an aborted navigation has no storage; that abort is already recorded as an issue.
  await context.addInitScript((value) => {
    try {
      window.localStorage.setItem("theme", value);
    } catch {
      // No storage in this document.
    }
  }, options.theme);
  const issues: string[] = [];
  // Every hop of a redirect fires a request event, though only the first reaches the route below.
  context.on("request", (request) => {
    if (
      request.isNavigationRequest() &&
      isWorkOSHost(hostnameOf(request.url())) &&
      !issues.includes(SESSION_EXPIRED)
    ) {
      issues.push(SESSION_EXPIRED);
    }
  });
  await context.route(
    (url) => url.origin !== TASK_ORIGIN,
    (route) => {
      const request = route.request();
      // A navigation to WorkOS is recorded by the request listener above, as SESSION_EXPIRED.
      if (!(request.isNavigationRequest() && isWorkOSHost(hostnameOf(request.url())))) {
        issues.push(`Unexpected request to ${new URL(request.url()).origin}`);
      }
      return route.abort();
    },
  );
  const page = await context.newPage();
  page.on("pageerror", (error) => issues.push(`Page error: ${error.message.slice(0, 300)}`));
  const violations = await recordCspViolations(page);
  return { context, page, issues, violations };
}

/**
 * Navigates a device's page within the task server, failing with SESSION_EXPIRED when the session
 * is gone (a WorkOS navigation was recorded, or the page ended on a WorkOS or AuthKit host).
 */
export async function open(target: TaskDevice, path: string): Promise<void> {
  const sessionGone = () =>
    target.issues.includes(SESSION_EXPIRED) || isWorkOSHost(hostnameOf(target.page.url()));
  try {
    await target.page.goto(path);
  } catch (error) {
    if (sessionGone()) throw new Error(SESSION_EXPIRED);
    throw error;
  }
  if (sessionGone()) throw new Error(SESSION_EXPIRED);
  expect(new URL(target.page.url()).origin).toBe(TASK_ORIGIN);
}

export function expectNoIssues(target: Pick<TaskDevice, "issues">, where: string): void {
  if (target.issues.includes(SESSION_EXPIRED)) throw new Error(SESSION_EXPIRED);
  expect(target.issues, `aborted requests and page errors on ${where}`).toEqual([]);
}

/** Writes a context's newest session back to the saved task state for later contexts and specs. */
export async function saveSession(context: BrowserContext): Promise<void> {
  await context.storageState({ path: TASK_AUTH_STATE_PATH });
}

function isWorkOSHost(hostname: string): boolean {
  return (
    hostname === "api.workos.com" ||
    hostname.endsWith(".workos.com") ||
    hostname.endsWith(".authkit.app")
  );
}

// "" for a URL without a host (about:blank, a chrome-error page) or one that does not parse.
function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// ---- The card ------------------------------------------------------------------------------------

export const card = (page: Page): Locator => page.getByRole("region", { name: "Background task" });

/** One of the card's buttons (Pause, Resume, Stop, Change direction, Queue next, Task details). */
export const control = (page: Page, name: string | RegExp): Locator =>
  card(page).getByRole("button", { name, exact: typeof name === "string" });

// A scrollable card may hold controls below the fold; none may overflow sideways
// (tests/task-browser/task.test.ts).
export async function fitsWidth(page: Page): Promise<void> {
  expect(await card(page).evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (const button of await card(page).getByRole("button").all()) {
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  }
}

// ---- Tasks ---------------------------------------------------------------------------------------

export type StartedTask = {
  threadId: string;
  runId: string;
  turnId: string;
  /** The account's quota as the task was admitted (the 202 receipt). */
  quota: AccountQuota | undefined;
};

/**
 * Sends `text` from the open composer as a timed task and returns the run the app accepted, read
 * from the chat route's 202 `{ type: "task", run }` line.
 */
export async function startTask(
  page: Page,
  { text, mode = "30" }: { text: string; mode?: "30" | "60" },
): Promise<StartedTask> {
  await page.getByRole("combobox", { name: "Reply mode" }).selectOption(mode);
  await page.getByRole("textbox", { name: "Chat message" }).fill(text);
  // The composer cancels its stream after consuming the single receipt. Chromium can
  // discard the body before response.text() runs, so capture the real 202 once in
  // transit and forward it unchanged. Never resubmit a turn to recover its receipt.
  let body = "";
  await page.route(
    `${TASK_ORIGIN}/api/chat`,
    async (route) => {
      const result = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
      if (result.status() === 202) body = await result.text();
      await route.fulfill({ response: result });
    },
    { times: 1 },
  );
  const accepted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/chat",
  );
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const response = await accepted;
  expect(response.status(), "the chat route accepted the task").toBe(202);
  const [line] = body.split("\n");
  const receipt = JSON.parse(line ?? "") as { type: string; run: RunReceipt; quota?: AccountQuota };
  expect(receipt.type).toBe("task");
  return {
    threadId: receipt.run.threadId,
    runId: receipt.run.id,
    turnId: receipt.run.turnId,
    quota: receipt.quota,
  };
}

/** The owner's snapshot of a run, through the app's own route. */
export async function snapshot(page: Page, runId: string): Promise<RunSnapshot> {
  const response = await page.request.get(`${TASK_ORIGIN}/api/chat/runs/${runId}`);
  expect(response.status(), "the run's snapshot").toBe(200);
  return ((await response.json()) as { data: RunSnapshot }).data;
}

/**
 * The run's progress events after `after`, read from the events route in the page (so a session
 * refresh updates the page's own cookie). The route streams the backlog, then keeps the connection
 * open while the run is active; this reads until the stream ends, the route's first keep-alive
 * (no more backlog), a resync, or 10 seconds, and returns the complete lines read by then. The
 * page must be on the task server.
 */
export async function runEvents(page: Page, runId: string, after = 0): Promise<RunEvent[]> {
  expect(new URL(page.url()).origin, "runEvents reads from a page on the task server").toBe(TASK_ORIGIN);
  const result = await page.evaluate(
    async ({ path }) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      const read: string[] = [];
      let status = 0;
      try {
        const response = await fetch(path, { signal: controller.signal, cache: "no-store" });
        status = response.status;
        if (!response.ok || !response.body) return { status, lines: read };
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split("\n");
          buffer = parts.pop() ?? "";
          let idle = false;
          for (const part of parts) {
            if (part === ":") idle = true;
            else if (part) read.push(part);
          }
          if (idle || read.some((part) => part.includes('"resync"'))) break;
        }
        controller.abort();
        return { status, lines: read };
      } catch {
        // At the time limit, the complete lines read so far (an active run may never go quiet).
        return { status, lines: read };
      } finally {
        clearTimeout(timer);
      }
    },
    { path: `/api/chat/runs/${runId}/events?after=${after}` },
  );
  expect(result.status, "the run's events").toBe(200);
  const events = result.lines.map((line) => JSON.parse(line) as RunEvent | { type: string });
  if (events.some((event) => "type" in event)) {
    throw new Error("The events route asked for a resync: the cursor is older than the kept events");
  }
  return events as RunEvent[];
}

/** Waits until the run's status is one of `statuses`, and returns that snapshot. */
export async function waitForStatus(
  page: Page,
  runId: string,
  statuses: RunStatus | readonly RunStatus[],
  timeout = 60_000,
): Promise<RunSnapshot> {
  const wanted: readonly RunStatus[] = typeof statuses === "string" ? [statuses] : statuses;
  let latest: RunSnapshot | undefined;
  await expect
    .poll(
      async () => {
        latest = await snapshot(page, runId);
        return wanted.includes(latest.status) || isFinished(latest.status);
      },
      { message: `the run reaches ${wanted.join(" or ")}`, timeout, intervals: [50, 100, 200] },
    )
    .toBe(true);
  expect(wanted, latest!.message).toContain(latest!.status);
  return latest!;
}

/**
 * Stops a run that is still active through the app's own command route (Stop skips the version
 * check), then waits until it has finished; used in afterEach so no run keeps a slot.
 */
export async function stopTask(page: Page, runId: string, timeout = 60_000): Promise<void> {
  const current = await snapshot(page, runId);
  if (isFinished(current.status)) return;
  const response = await page.request.post(`${TASK_ORIGIN}/api/chat/runs/${runId}/commands`, {
    data: { commandId: randomUUID(), expectedVersion: current.version, action: { type: "stop" } },
  });
  // A run that finished between the two reads refuses the command; the wait below still holds.
  if (!response.ok()) {
    const after = await snapshot(page, runId);
    if (!isFinished(after.status)) {
      throw new Error(`Stop was refused (${response.status()}) while the run was ${after.status}`);
    }
    return;
  }
  await expect
    .poll(async () => isFinished((await snapshot(page, runId)).status), {
      message: "the stopped run finishes",
      timeout,
      intervals: [50, 100, 200],
    })
    .toBe(true);
}

// ---- Usage -------------------------------------------------------------------------------------

export async function accountUsage(page: Page): Promise<UsageResponse> {
  const response = await page.request.get(`${TASK_ORIGIN}/api/usage`);
  expect(response.status(), "the account's usage").toBe(200);
  return (await response.json()) as UsageResponse;
}

/**
 * Requests charged between two reads of the account's quota, or null when an hour boundary fell
 * between them (the window reset), in which case the spec skips that delta with an annotation.
 */
export function chargedBetween(before: AccountQuota, after: AccountQuota): number | null {
  return before.resetAt === after.resetAt ? after.used - before.used : null;
}

/** The last check of every task test: no admission slot is still held (polled up to 10 s). */
export async function expectSlotsFree(page: Page): Promise<void> {
  await expect
    .poll(async () => (await accountUsage(page)).account.concurrency.inUse, {
      message: "admission slots in use",
      timeout: 10_000,
      intervals: [50, 100, 200],
    })
    .toBe(0);
}

// ---- Contracts -----------------------------------------------------------------------------------

/** Analyses an uploaded contract from its page with the stub model (draft-comparison.spec.ts). */
export async function analyseContract(page: Page, id: string, title: string): Promise<void> {
  await page.goto(`/contracts/${id}`);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const analysed = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/contracts/${id}/analyze`,
  );
  await page.getByRole("button", { name: "Start Analysis" }).click();
  expect((await analysed).status()).toBe(200);
  await expect(
    page.getByRole("region", { name: "Before you sign: what to clarify" }),
  ).toBeVisible({ timeout: 30_000 });
}
