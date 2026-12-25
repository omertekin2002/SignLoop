import {
  db,
  setupTaskDatabase,
  taskOwner,
} from "@/lib/chat-runs/test-database";
import { task } from "@/lib/chat-runs/test-worker";
import { syntheticCalendar } from "@/lib/chat-runs/test-calendar";
import { GET as calendarSettings, DELETE as disconnectCalendar } from "@/app/api/calendar/route";
import {
  getActiveRunId,
  getRunSnapshot,
  type Owner,
} from "@/lib/chat-runs/store";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir, readFile } from "node:fs/promises";
import {
  afterEach,
  beforeEach,
  beforeAll,
  afterAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { expectNoA11yViolations } from "@/e2e/axe";
import {
  savedVersions,
  getActions,
  latestDrafts,
  readSources,
} from "@/lib/chat-runs/artifacts";
import { jobs } from "@/lib/chat-runs/compute/jobs";
import type { executeSandbox } from "@/lib/chat-runs/compute/sandbox";
import { POST as upload } from "@/app/api/chat/files/route";
import {
  appendChatMessagesToThread,
  createAnalysisForContract,
  createContractForUser,
  getChatRunScreenshotForUser,
  getContractWithLatestAnalysisForUser,
  getInferenceQuota,
  saveContractUploadForUser,
} from "@/lib/server-db";
import {
  CONTRACT_ID as FIXTURE_CONTRACT_ID,
  CONTRACT_TEXT,
  storedAnalysis,
} from "@/lib/fixtures/clarify-analysis";
import { GET as usage } from "@/app/api/usage/route";
import { POST as send } from "@/app/api/chat/route";
import {
  GET as list,
  POST as createThread,
} from "@/app/api/chat/threads/route";
import { GET as thread } from "@/app/api/chat/threads/[id]/route";
import { POST as promote } from "@/app/api/chat/threads/promote/route";
import { POST as escalate } from "@/app/api/chat/threads/[id]/escalate/route";
import { GET as file } from "@/app/api/chat/threads/[id]/files/[fileId]/route";
import { GET as screenshot } from "@/app/api/chat/runs/[id]/sources/[sourceId]/screenshot/route";
import {
  PUBLIC_PAGE,
  PUBLIC_HTML,
  PUBLIC_FAQ_PAGE,
  PUBLIC_TEAM_PAGE,
  SESSION_SITE,
  screenshotPng,
} from "@/lib/chat-runs/browser/fixtures";
import type { RunSession } from "@/lib/chat-runs/browser/session-types";
import { closeSharedBrowserServer, runLocalSession } from "./local-session";
import { GET as snapshot } from "@/app/api/chat/runs/[id]/route";
import { GET as events } from "@/app/api/chat/runs/[id]/events/route";
import { POST as command } from "@/app/api/chat/runs/[id]/commands/route";
import {
  frozenReaderResponse,
  loadFrozenSourceSet,
} from "@/evals/agent/sources";
import comparison from "@/evals/agent/cases/vendor-comparison-04.json";
import oracle from "@/evals/agent/oracle/vendor-comparison-04.json";

const auth = vi.hoisted(() => vi.fn());
const pageAdapter = vi.hoisted(() => ({
  visit: vi.fn(),
  get: vi.fn(),
  session: vi.fn<RunSession>(),
}));
vi.mock("@/lib/chat-runs/browser/sandbox", async (original) => ({
  ...(await original<typeof import("@/lib/chat-runs/browser/sandbox")>()),
  visitPage: pageAdapter.visit,
}));
// A session call runs the deployed session program on local Chromium (`runLocalSession`).
vi.mock("@/lib/chat-runs/browser/session-sandbox", async (original) => ({
  ...(await original<
    typeof import("@/lib/chat-runs/browser/session-sandbox")
  >()),
  runSession: pageAdapter.session,
}));
vi.mock("@repo/chat-engine/public-http-request", async (original) => ({
  ...(await original<typeof import("@repo/chat-engine/public-http-request")>()),
  requestPublicHttp: pageAdapter.get,
}));
const sandbox = vi.hoisted(() => vi.fn<typeof executeSandbox>());
vi.mock("@/lib/chat-runs/compute/sandbox", async (original) => ({
  ...(await original<typeof import("@/lib/chat-runs/compute/sandbox")>()),
  executeSandbox: sandbox,
}));
vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/telemetry", () => ({
  isTelemetryEnabled: false,
  flushTelemetry: vi.fn(),
}));
vi.mock("@/lib/chat-runs/dispatch", () => ({
  dispatchTask: async () => false,
  wakeTask: async () => "pending",
}));
vi.mock("@/lib/model-settings", async (original) => ({
  ...(await original<typeof import("@/lib/model-settings")>()),
  getModelAvailabilitySnapshot: async () => ({
    availablePrimaryModels: [],
    availableImageInputModels: [],
    imageGenerationAvailable: false,
  }),
}));

let browser: Browser;
let js: Buffer, css: string;
let owner: Owner;
const contexts: BrowserContext[] = [];
const issues: string[] = [];
const requests: string[] = [];
const sourceSet = loadFrozenSourceSet("scheduling-vendors");
const servers: Server[] = [];
const params = (id: string) => ({ params: Promise.resolve({ id }) });
type Faults = {
  loseAcceptance?: boolean;
  losePromotion?: boolean;
  loseFinal?: boolean;
  loseControl?: boolean;
};

// Bridge loopback requests to the actual HTTP handlers. The first chunk of
// each subscription is followed by a cut to exercise reconnect on every wake.
async function bridge(request: Request, theme: string, faults: Faults) {
  const path = new URL(request.url).pathname;
  if (path === "/")
    return new Response(
      '<!doctype html><html lang="en" class="' +
        theme +
        '"><head><title>Saved chat</title><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><main id="workspace" style="height:100dvh"></main><script type="module" src="/app.js"></script></body></html>',
      { headers: { "content-type": "text/html" } },
    );
  if (path === "/app.css")
    return new Response(css, { headers: { "content-type": "text/css" } });
  if (path === "/app.js")
    return new Response(new Uint8Array(js), {
      headers: { "content-type": "text/javascript" },
    });
  if (path.startsWith("/_next/") || path === "/favicon.ico")
    return new Response(null, { status: 404 });
  const [, , , , id, sub, fileId] = path.split("/");
  let response: Response;
  if (path === "/api/usage") response = await usage();
  else if (path === "/api/calendar" && request.method === "GET") response = await calendarSettings();
  else if (path === "/api/calendar" && request.method === "DELETE") response = await disconnectCalendar(request);
  else if (path === "/api/chat/files") response = await upload(request);
  else if (path === "/api/chat") {
    if ((await request.clone().json()).temporary === true) {
      requests.push("temporary");
      return new Response(JSON.stringify({
        type: "done", message: "The blue room.", mode: "chat", persisted: false,
      }) + "\n", { headers: { "content-type": "application/x-ndjson" } });
    }
    requests.push("send");
    response = await send(request);
    if (faults.loseAcceptance && response.status === 202) {
      faults.loseAcceptance = false;
      return null;
    }
  } else if (path === "/api/chat/threads/promote") {
    requests.push("move");
    response = await promote(request);
    if (faults.losePromotion && response.ok) {
      faults.losePromotion = false;
      return null;
    }
  } else if (path === "/api/chat/threads")
    response =
      request.method === "POST"
        ? await createThread(request)
        : await list(request);
  else if (path.startsWith("/api/chat/threads/") && id) {
    if (sub === "files" && fileId)
      response = await file(request, {
        params: Promise.resolve({ id, fileId }),
      });
    else if (sub === "escalate") {
      requests.push("escalate");
      response = await escalate(request, params(id));
    } else {
      response = await thread(request, params(id));
      if (
        faults.loseFinal &&
        (await response.clone().json()).data?.messages.length
      ) {
        faults.loseFinal = false;
        return null;
      }
    }
  } else if (path.startsWith("/api/chat/runs/") && id) {
    if (sub === "commands") {
      requests.push((await request.clone().json()).commandId);
      response = await command(request, params(id));
      if (faults.loseControl && response.ok) {
        faults.loseControl = false;
        return null;
      }
    } else if (sub === "sources" && fileId && path.endsWith("/screenshot")) {
      response = await screenshot(request, {
        params: Promise.resolve({ id, sourceId: fileId }),
      });
    } else if (sub === "events") {
      response = await events(request, params(id));
      if (response.ok) {
        const reader = response.body!.getReader();
        const { value } = await reader.read();
        await reader.cancel();
        return new Response(new Uint8Array(value ?? []), {
          headers: response.headers,
        });
      }
    } else response = await snapshot(request, params(id));
  } else {
    issues.push("Unexpected path " + path);
    return null;
  }
  return response;
}

async function device(
  width: number,
  theme: "light" | "dark",
  faults: Faults = {},
  path?: string,
) {
  const access = randomUUID();
  const server = createServer(async (req, res) => {
    if (req.headers.cookie !== "synthetic=" + access) {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const request = new Request(base + req.url, {
        method: req.method,
        headers: { "content-type": req.headers["content-type"] ?? "",
          ...(req.headers.origin ? {origin:req.headers.origin} : {}),
          ...(req.headers["sec-fetch-site"] ? {"sec-fetch-site":String(req.headers["sec-fetch-site"])} : {}),
        },
        body: body.length ? Buffer.concat(body) : null,
      });
      const reply = await bridge(request, theme, faults);
      if (!reply) {
        res.writeHead(200, { "content-type": "application/json" }).end("{");
        return;
      }
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.end(Buffer.from(await reply.arrayBuffer()));
    } catch (error) {
      issues.push(String(error));
      res.destroy();
    }
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw Error("No loopback test port");
  const base = "http://127.0.0.1:" + address.port;
  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: { width, height: width < 400 ? 667 : 850 },
    hasTouch: width < 400,
    isMobile: width < 400,
    colorScheme: theme,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  contexts.push(context);
  await context.addCookies([
    {
      name: "synthetic",
      value: access,
      url: base,
      httpOnly: true,
      sameSite: "Strict",
    },
  ]);
  await context.route(
    (url) => url.origin !== base,
    (route) => {
      issues.push("Unexpected off-site request");
      return route.abort();
    },
  );
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on("pageerror", (error) => issues.push(error.message.slice(0, 300)));
  await page.goto(base + (path ?? "/?" + owner.threadId));
  return page;
}
const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });
const mode = (page: Page) => page.getByRole("combobox", { name: "Reply mode" });
const input = (page: Page) =>
  page.getByRole("textbox", { name: "Chat message" });
const card = (page: Page) =>
  page.getByRole("region", { name: "Background task" });
// Chromium lays out in 1/64 px, but a box inside a dialog centred by a transform comes back through
// 32-bit floats, so a 40 px button can read 39.9999. Snapping to the layout grid undoes only that.
async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  const snap = (value: number) => Math.round(value * 64) / 64;
  return (
    box && {
      x: snap(box.x),
      y: snap(box.y),
      width: snap(box.width),
      height: snap(box.height),
    }
  );
}
async function visibleControls(page: Page) {
  expect(
    await card(page).evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  for (const control of await card(page).getByRole("button").all()) {
    const box = await boxOf(control);
    expect(box).toBeTruthy();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(
      page.viewportSize()!.height,
    );
  }
}
async function accepted() {
  const run = await getActiveRunId(owner);
  expect(run).toBeTruthy();
  return { ...owner, ...run! };
}
// A scrollable card may hold controls below the fold; none may overflow sideways.
async function fitsWidth(page: Page) {
  expect(
    await card(page).evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  for (const control of await card(page).getByRole("button").all()) {
    await control.scrollIntoViewIfNeeded();
    const box = await boxOf(control);
    expect(box).toBeTruthy();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  }
}
// The theme lives in <html>'s class, so an open page can be scanned in the other theme too.
async function retheme(page: Page, theme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate((next) => {
    document.documentElement.classList.remove("light", "dark");
    document.documentElement.classList.add(next);
  }, theme);
}
const CONTRACT_TITLE = "Gym membership";
async function analysedContract(userId: string) {
  const contract = await createContractForUser({
    userId,
    title: CONTRACT_TITLE,
  });
  expect(
    await saveContractUploadForUser({
      userId,
      contractId: contract.id,
      projectId: null,
      title: CONTRACT_TITLE,
      fileName: "gym.txt",
      storageKey: "task-browser-" + contract.id,
      bucket: "test",
      contentType: "text/plain",
      sizeBytes: CONTRACT_TEXT.length,
      extractionMethod: null,
      extractionConfidence: null,
      text: CONTRACT_TEXT,
    }),
  ).toBe("saved");
  const current = await getContractWithLatestAnalysisForUser(
    userId,
    contract.id,
  );
  const { id: analysisId } = await createAnalysisForContract({
    userId,
    contractId: contract.id,
    expectedRevision: current!.revision,
    riskBadge: "LOW",
    resultJson: JSON.parse(
      JSON.stringify(storedAnalysis()).replaceAll(
        FIXTURE_CONTRACT_ID,
        contract.id,
      ),
    ),
    llmProvider: "test",
    llmModel: "test",
  });
  return { contractId: contract.id, analysisId };
}
async function savedFields(contractId: string) {
  const { rows } = await db().query<{
    jurisdiction: string | null;
    notes: { acceptanceReasons: string; openQuestions: string }[];
  }>(
    `SELECT c.confirmed_jurisdiction AS jurisdiction,
       coalesce((SELECT jsonb_agg(jsonb_build_object('acceptanceReasons',n.acceptance_reasons,
         'openQuestions',n.open_questions)) FROM contract_notes n WHERE n.contract_id=c.id),'[]') AS notes
     FROM contracts c WHERE c.id=$1`,
    [contractId],
  );
  return rows[0]!;
}
async function proposedChanges(runId: string) {
  const { rows } = await db().query<{
    tool: string;
    state: string;
    approved: boolean | null;
  }>(
    `SELECT tool,state,approved FROM chat_run_actions
      WHERE run_id=$1 AND effect IN ('local','external') ORDER BY batch,ordinal`,
    [runId],
  );
  return rows;
}

describe("saved tasks on independent devices", () => {
  beforeAll(() => {
    if (!process.env.SIGNLOOP_TEST_DATABASE_URL) {
      throw new Error(
        "A disposable test database is required (set SIGNLOOP_TEST_DATABASE_URL).",
      );
    }
  });
  setupTaskDatabase();
  beforeAll(async () => {
    const dir = ".next/static/chunks/";
    [css, js, browser] = await Promise.all([
      readdir(dir).then(async (entries) => {
        const sheets = entries.filter((name) => name.endsWith(".css"));
        return (
          await Promise.all(sheets.map((name) => readFile(dir + name, "utf8")))
        ).join("\n");
      }),
      promisify(execFile)("bun", ["tests/task-browser/bundle.mjs"], {
        encoding: "buffer",
        maxBuffer: 8 * 1024 * 1024,
      }).then(({ stdout }) => stdout),
      chromium.launch(),
    ]);
    if (!css.includes("--color-electric-iris"))
      throw Error("Build the web application before the browser test.");
  });
  beforeEach(async () => {
    owner = await taskOwner();
    auth.mockResolvedValue(owner);
    vi.stubEnv("CHAT_TASK_AUTO", "1");
    vi.stubEnv("CHAT_TASK_FILES", "1");
    vi.stubEnv("CHAT_TASK_COMPUTE", "0");
    vi.stubEnv("CHAT_TASK_CONTRACTS", "0");
    vi.stubEnv("CHAT_TASK_CALENDAR", "0");
    vi.stubEnv("CHAT_TASK_CALENDAR_SEND", "0");
    vi.stubEnv("CHAT_TASK_APPROVALS", "0");
    vi.stubEnv("CHAT_TOOL_APPROVAL_SECRET", "");
    sandbox.mockReset();
    for (const key of [
      "BRAVE_SEARCH_API_KEY",
      "FIRECRAWL_API_KEY",
      "GEMINI_API_KEY",
      "JINA_API_KEY",
    ])
      vi.stubEnv(key, "");
    vi.stubGlobal("fetch", async (resource: RequestInfo | URL) => {
      const read = frozenReaderResponse(
        sourceSet,
        resource instanceof Request ? resource.url : String(resource),
      );
      if (!read) throw Error("Only frozen sources are available.");
      return read.response;
    });
  });
  afterEach(async () => {
    // Pages first: one still open when its server goes would report failed requests as issues.
    await Promise.all(contexts.splice(0).map((context) => context.close()));
    await Promise.all(
      servers.splice(0).map((server) => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      }),
    );
    requests.length = 0;
    vi.unstubAllGlobals();
    expect(issues.splice(0)).toEqual([]);
  });
  afterAll(async () => {
    await Promise.all([browser?.close(), closeSharedBrowserServer()]);
  });

  it.each([
    { theme: "light", draft: "Work in the background and repeat the room name.", suggested: true },
    { theme: "dark", draft: "Please repeat the room name.", suggested: false },
  ] as const)("moves a temporary conversation by keyboard at 320 px in $theme mode and retries a lost acknowledgement", async ({ theme, draft, suggested }) => {
    vi.stubEnv("CHAT_TASK_AUTO", "0");
    const phone = await device(320, theme, { losePromotion: true }, "/#temporary");
    const first = "Which room are we in?";
    await input(phone).fill(first);
    await button(phone, "Send message").press("Enter");
    await phone.getByText("The blue room.", { exact: true }).first().waitFor();
    await input(phone).fill(draft);
    const move = button(phone, "Move conversation to saved chat");
    if (!suggested) {
      const options = phone.getByText("Background task options", { exact: true });
      await options.waitFor();
      expect(await move.count()).toBe(0);
      await options.press("Enter");
    }
    await move.waitFor();
    expect(requests).toEqual(["temporary"]);
    for (const control of [move, button(phone, "Copy to saved chat")]) {
      const bounds = await boxOf(control);
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
      expect(await control.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    await expectNoA11yViolations(phone, { theme });
    await move.press("Enter");
    await phone.getByText(/Could not confirm the save/).waitFor();
    expect(await input(phone).inputValue()).toBe(draft);
    await expect.poll(() => move.evaluate((el) => document.activeElement === el)).toBe(true);
    await phone.keyboard.press("Enter");
    // The button becomes "Moving…" while the save is pending. Wait for the
    // saved composer's focus, which also requires its thread to have loaded.
    await expect.poll(() => input(phone).evaluate((el) => document.activeElement === el)).toBe(true);
    expect(await move.count()).toBe(0);
    await phone.getByText(first, { exact: true }).first().waitFor();
    expect(await input(phone).inputValue()).toBe(draft);
    expect(await mode(phone).inputValue()).toBe("30");
    expect(requests).toEqual(["temporary", "move", "move"]);
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(0);
    const { rows } = await db().query(
      "SELECT id FROM chat_threads WHERE user_id = $1 AND id <> $2",
      [owner.userId, owner.threadId],
    );
    expect(rows).toHaveLength(1);
    owner.threadId = rows[0]!.id;
    expect(await getActiveRunId(owner)).toBeFalsy();
    await phone.keyboard.press("Enter");
    await button(phone, "Pause").waitFor();
    const t = await task(draft, () => "We are in the blue room.", { accepted: await accepted() });
    await t.drain();
    expect(t.prompts[0]).toContain(first);
    expect(t.prompts[0]).toContain("The blue room.");
    await phone.getByText("We are in the blue room.", { exact: true }).first().waitFor();
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(1);
    expect(requests.filter((value) => value === "send")).toHaveLength(1);
  });

  it("opens observed billing evidence on a phone and downloads it after completion on a second device", async () => {
    const url = PUBLIC_PAGE;
    const bytes = screenshotPng();
    const text = "Use the browser to switch from annual to monthly at " + url;
    vi.stubEnv("CHAT_TASK_BROWSER", "1");
    vi.stubEnv("CHAT_TASK_BROWSER_PAGES", JSON.stringify({ [url]: [] }));
    pageAdapter.get
      .mockReset()
      .mockResolvedValue(
        new Response(PUBLIC_HTML, { headers: { "content-type": "text/html" } }),
      );
    pageAdapter.visit.mockReset().mockResolvedValue({
      removed: true,
      seconds: 5,
      result: {
        url,
        title: "Example plans",
        view: "monthly",
        text: "USD 9 per person",
        screenshot: bytes,
      },
    });
    const phone = await device(320, "light");
    await mode(phone).selectOption("30");
    await input(phone).fill(text);
    await button(phone, "Send message").click();
    await button(phone, "Pause").waitFor();
    const t = await task(
      text,
      (i) =>
        i === 0
          ? [{ name: "browse_page", input: { url, view: "monthly" } }]
          : "It costs USD 9 per person [1].",
      { accepted: await accepted() },
    );
    await t.advanceMany(3);
    await button(phone, /Task details/).press("Enter");
    await card(phone)
      .getByText("Observed · Monthly billing selected")
      .waitFor();
    await visibleControls(phone);
    await expectNoA11yViolations(phone, { theme: "light" });
    const download = async (page: Page) => {
      const pending = page.waitForEvent("download");
      await page
        .getByRole("link", { name: /Download screenshot of Example plans/ })
        .press("Enter");
      const file = await pending;
      expect(file.suggestedFilename()).toMatch(
        /^screenshot-[a-f0-9-]{36}\.png$/,
      );
      expect(await readFile(await file.path())).toEqual(bytes);
    };
    await download(phone);
    await phone.context().close();
    await t.restart();
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    vi.stubEnv("CHAT_TASK_BROWSER", "0");
    const desktop = await device(1200, "dark");
    await desktop.getByText("Browser captures", { exact: true }).press("Enter");
    await desktop.getByText("Observed · Monthly billing selected").waitFor();
    await download(desktop);
    await expectNoA11yViolations(desktop, { theme: "dark" });
    expect(pageAdapter.visit).toHaveBeenCalledOnce();
  });

  it("follows a link and selects monthly in a browser session on a phone, then reviews the steps by keyboard on a desktop after completion", async () => {
    const faq = PUBLIC_FAQ_PAGE;
    const team = PUBLIC_TEAM_PAGE;
    const text =
      "Use the browser to open " +
      faq +
      ", follow its link back to the team plan and switch to monthly billing.";
    vi.stubEnv("CHAT_TASK_BROWSER", "1");
    vi.stubEnv("CHAT_TASK_BROWSER_SESSIONS", "1");
    onTestFinished(() => {
      vi.stubEnv("CHAT_TASK_BROWSER", "0");
      vi.stubEnv("CHAT_TASK_BROWSER_SESSIONS", "0");
    });
    // Public reads come from the two synthetic sites, which the session program then replays.
    pageAdapter.get.mockReset().mockImplementation(async (url: URL) => {
      const file = SESSION_SITE[url.href];
      if (!file) return new Response(null, { status: 404 });
      return new Response(
        typeof file.body === "string" ? file.body : new Uint8Array(file.body),
        { headers: { "content-type": file.type } },
      );
    });
    pageAdapter.session.mockReset().mockImplementation(runLocalSession);
    const phone = await device(320, "light");
    await mode(phone).selectOption("30");
    await input(phone).fill(text);
    await button(phone, "Send message").press("Enter");
    await button(phone, "Pause").waitFor();
    const t = await task(
      text,
      async (i, run) =>
        i === 0
          ? [{ name: "browser_open", input: { url: faq } }]
          : i === 1
            ? [
                {
                  name: "browser_act",
                  input: {
                    session: (await getActions(run)).find(
                      (a) => a.tool === "browser_open",
                    )!.id,
                    from: 1,
                    steps: [
                      { action: "follow", url: team },
                      { action: "click", role: "button", name: "Monthly" },
                    ],
                  },
                },
              ]
            : "Monthly billing is selected on the team plan [2].",
      { accepted: await accepted() },
    );
    for (let step = 0; (await readSources(t)).length < 2; step++) {
      expect(step).toBeLessThan(12);
      await t.advance();
    }
    const opened = { label: "Opened the page", url: faq };
    const sources = await readSources(t);
    expect(sources).toMatchObject([
      {
        url: faq,
        browserLocation: faq,
        browserSteps: [opened],
        browserState: "Public page as opened",
      },
      {
        url: team,
        browserLocation: team,
        browserSteps: [
          opened,
          { label: "Followed “Back to the team plan”", url: team },
          { label: "Selected “Monthly”" },
        ],
        browserState: "Monthly billing selected",
      },
    ]);
    const stored = await getChatRunScreenshotForUser(
      owner.userId,
      t.id,
      sources[1]!.id,
    );
    expect(stored).toBeTruthy();
    const download = async (page: Page) => {
      const pending = page.waitForEvent("download");
      await page
        .getByRole("link", { name: "Download screenshot of Team plan" })
        .press("Enter");
      const file = await pending;
      expect(file.suggestedFilename()).toMatch(
        /^screenshot-[a-f0-9-]{36}\.png$/,
      );
      expect(await readFile(await file.path())).toEqual(stored!.data);
    };
    // Only the capture that took steps lists them, in order, and neither page showed an address
    // other than its own. The list is text: nothing in it takes focus, and long addresses wrap.
    async function reviewSteps(page: Page) {
      const list = page.getByRole("list", { name: "Steps taken" });
      await list.waitFor();
      expect(await list.getByRole("listitem").allTextContents()).toEqual([
        "Opened the page · " + faq,
        "Followed “Back to the team plan” · " + team,
        "Selected “Monthly”",
      ]);
      expect(await list.evaluate((node) => node.tagName)).toBe("OL");
      await page.getByText("Observed · Public page as opened").waitFor();
      await page.getByText("Observed · Monthly billing selected").waitFor();
      expect(await page.getByText(/^Address · /).count()).toBe(0);
      expect(
        await list
          .locator("a, button, input, select, textarea, [tabindex]")
          .count(),
      ).toBe(0);
      expect(
        await list.evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
    }

    await button(phone, /Task details/).press("Enter");
    await reviewSteps(phone);
    await fitsWidth(phone);
    const tabs = async (page: Page, count: number) => {
      const reached: string[] = [];
      for (let i = 0; i < count; i++) {
        await page.keyboard.press("Tab");
        reached.push(
          await page.evaluate(
            () => document.activeElement?.textContent?.trim() ?? "",
          ),
        );
      }
      return reached;
    };
    // The steps add no stop: Tab goes from the details toggle through each source's page and
    // screenshot links (newest first) to the task's controls.
    await button(phone, /Task details/).focus();
    expect(await tabs(phone, 5)).toEqual([
      "Team plan",
      "Download screenshot of Team plan",
      "Billing FAQ",
      "Download screenshot of Billing FAQ",
      "Pause",
    ]);
    await download(phone);
    await expectNoA11yViolations(phone, { theme: "light" });
    await retheme(phone, "dark");
    await expectNoA11yViolations(phone, { theme: "dark" });
    await phone.context().close();

    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(pageAdapter.session).toHaveBeenCalledTimes(2);
    const fetched = pageAdapter.get.mock.calls.map(([url]) => String(url));
    expect(fetched.filter((url) => url === faq || url === team)).toEqual([
      faq,
      team,
    ]);
    // Saved captures stay readable once the browser is switched off.
    vi.stubEnv("CHAT_TASK_BROWSER_SESSIONS", "0");
    vi.stubEnv("CHAT_TASK_BROWSER", "0");
    const desktop = await device(1280, "dark");
    const captures = desktop.getByText("Browser captures", { exact: true });
    await captures.press("Enter");
    await reviewSteps(desktop);
    await captures.focus();
    expect(await tabs(desktop, 2)).toEqual([
      "Download screenshot of Team plan",
      "Download screenshot of Billing FAQ",
    ]);
    await download(desktop);
    await expectNoA11yViolations(desktop, { theme: "dark" });
    await retheme(desktop, "light");
    await expectNoA11yViolations(desktop, { theme: "light" });
  }, 120_000);

  it("closes the phone after three reads, replaces the worker, steers on desktop and reopens both repaired downloads", async () => {
    const text = comparison.turns[0]!.user;
    const phone = await device(375, "light");
    await mode(phone).selectOption("30");
    await input(phone).fill(text);
    await button(phone, "Send message").click();
    await button(phone, "Pause").waitFor();
    const reads = oracle.steps[0]!.tool_calls!,
      correct = oracle.steps[3]!.tool_calls!,
      final = oracle.steps[4]!.text!;
    const table = correct[0]!.input as { content: string };
    const early = {
      name: "create_file",
      input: {
        ...table,
        content: table.content.replace(
          "$9 per user per month, month to month | 108.00",
          "$7 per user per month | 84.00",
        ),
      },
    };
    const script = [
      reads.slice(0, 4),
      reads.slice(4),
      [early],
      final,
      correct,
      final,
    ];
    const t = await task(text, (i) => script[i]!, {
      accepted: await accepted(),
    });
    await t.advanceMany(5);
    await button(phone, /Task details/).click();
    await card(phone).getByText("Recent sources").waitFor();
    // The requirement list with each state and the request's interpretation, the header's
    // count and the clock (WP2 §2.13). Nothing is checked yet: no draft exists.
    await card(phone)
      .getByText(/^SignLoop checks: 8 products: /)
      .waitFor();
    await card(phone).getByText("0 of 4 checked", { exact: true }).waitFor();
    const requirements = card(phone)
      .getByRole("heading", { name: "Requirements", exact: true })
      .locator("xpath=following-sibling::ul[1]/li");
    const listed = await requirements.allTextContents();
    expect(listed).toHaveLength(4);
    for (const item of listed) expect(item).toMatch(/^Pending · /);
    await card(phone)
      .getByText(/\d+:\d{2} of 30 min/)
      .waitFor();
    expect(await card(phone).getByRole("link").count()).toBe(3);
    await visibleControls(phone);
    await expectNoA11yViolations(phone, { theme: "light" });
    await phone.context().close();

    await t.advanceMany(1);
    await t.restart();
    expect((await t.load()).usage.pageReads).toBe(4);
    const desktop = await device(1280, "dark");
    const direction = button(desktop, "Change direction");
    await direction.press("Enter");
    const editor = desktop.getByRole("textbox", {
      name: "Update the current task",
    });
    await editor.waitFor();
    expect(
      await editor.evaluate((node) => node === document.activeElement),
    ).toBe(true);
    await editor.press("Escape");
    expect(
      await direction.evaluate((node) => node === document.activeElement),
    ).toBe(true);
    await direction.press("Space");
    const steer = "Only recommend products with a confirmed free trial.";
    await editor.fill(steer);
    await expectNoA11yViolations(desktop, { theme: "dark" });
    await button(desktop, "Apply change").press("Enter");
    await editor.waitFor({ state: "hidden" });
    await card(desktop).getByText(steer, { exact: true }).waitFor();
    expect((await t.snapshot())!.goalVersion).toBe(2);
    await desktop.context().close();
    await t.drain();
    expect(t.prompts[4]).toMatch(/Calendrome/);
    expect(t.prompts[4]).toContain("no readable PDF");
    expect(t.reviews).toHaveLength(1);
    expect((await t.snapshot())?.status).toBe("completed");
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(1);
    const reconnected = await device(320, "dark");
    const links = reconnected.locator("a[download]");
    await links.first().waitFor();
    expect(await links.count()).toBe(2);
    for (const link of await links.all()) {
      const download = reconnected.waitForEvent("download");
      await link.click();
      const result = await download;
      expect(await result.failure(), result.url()).toBeNull();
      const bytes = await readFile(await result.path());
      if (result.suggestedFilename().endsWith(".pdf"))
        expect(bytes.toString("ascii", 0, 4)).toBe("%PDF");
      else expect(bytes.toString()).toContain("108.00");
    }
    expect(requests.filter((r) => r === "send")).toHaveLength(1);
  });

  it("selects a previous file, edits section three and keeps both downloads on a second device", async () => {
    const original =
      "Section one\nOpen.\nSection two\nDraft.\nSection three\nThirty days.";
    const first = await task(
      "Write a TXT file of notes.",
      (i) =>
        i === 0
          ? [
              {
                name: "create_file",
                input: { name: "notes", format: "txt", content: original },
              },
            ]
          : "The notes are attached.",
      { owner },
    );
    await first.drain();
    const [saved] = await savedVersions(owner.userId, owner.threadId);
    const page = await device(320, "light");
    const picker = page.getByRole("combobox", { name: "Use saved file" });
    await picker.selectOption({ label: "notes.txt · v1" });
    expect(await mode(page).inputValue()).toBe("30");
    const remove = button(page, "Remove notes.txt · v1");
    await remove.press("Enter");
    await picker.selectOption(saved!.id);
    await remove.waitFor();
    await expectNoA11yViolations(page, { theme: "light" });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    const request = "Change section three to sixty days. Offline only.";
    await input(page).fill(request);
    await button(page, "Send message").press("Enter");
    await button(page, "Pause").waitFor();
    const run = await accepted();
    const ref = { fileId: saved!.fileId, expectedVersion: saved!.id };
    const edit = await task(
      request,
      (i) =>
        i === 0
          ? [
              {
                name: "read_file_range",
                input: { ...ref, offset: original.indexOf("Section three") },
              },
            ]
          : i === 1
            ? [
                {
                  name: "edit_file",
                  input: {
                    ...ref,
                    find: "Thirty days.",
                    replace: "Sixty days.",
                  },
                },
              ]
            : "Section three now says sixty days.",
      { accepted: run },
    );
    expect((await edit.load()).input.files.map((f) => f.id)).toEqual([
      saved!.id,
    ]);
    await page.context().close();
    await edit.drain();
    const second = await device(1280, "dark");
    await second
      .getByRole("combobox", { name: "Use saved file" })
      .locator("option", { hasText: "notes.txt · v2" })
      .waitFor({ state: "attached" });
    await expectNoA11yViolations(second, { theme: "dark" });
    const links = second.locator("a[download]");
    await links.nth(1).waitFor();
    const contents = new Set<string>();
    for (const link of await links.all()) {
      const pending = second.waitForEvent("download");
      await link.click();
      const download = await pending;
      expect(await download.failure()).toBeNull();
      contents.add(await readFile(await download.path(), "utf8"));
    }
    expect(contents).toEqual(
      new Set([original, original.replace("Thirty", "Sixty")]),
    );
  }, 30000);

  it("selects just one input, cancels a running job by keyboard and reopens the verified output from the reply", async () => {
    vi.stubEnv("CHAT_TASK_COMPUTE", "1");
    const phone = await device(375, "light");
    const consent = phone.getByRole("checkbox", {
      name: /Run and test Python or JavaScript/,
    });
    await mode(phone).selectOption("30");
    expect(await consent.isChecked()).toBe(false);
    await consent.press("Space");
    await mode(phone).selectOption("short");
    expect(await consent.count()).toBe(0);
    await mode(phone).selectOption("30");
    expect(await consent.isChecked()).toBe(false);
    await consent.press("Space");
    const selecting = phone.waitForEvent("filechooser");
    await button(phone, "Attach files").click();
    const picker = await selecting;
    expect(await picker.element().getAttribute("accept")).toContain(".csv");
    const csv = Buffer.from("Item,Cost\nBook,7\nPen,3");
    await picker.setFiles({
      name: "Cost.csv",
      mimeType: "text/csv",
      buffer: csv,
    });
    await phone.getByText("Cost.csv", { exact: true }).first().waitFor();
    const text =
      "Run and test the sum of the Cost column in the attached CSV using Python.";
    await input(phone).fill(text);
    await expectNoA11yViolations(phone, { theme: "light" });
    await button(phone, "Send message").press("Enter");
    await button(phone, "Pause").waitFor();
    const result = "Total is 10";
    const t = await task(
      text,
      async (i, run) => {
        if (!i)
          return [
            {
              name: "create_file",
              input: {
                name: "total",
                format: "py",
                content:
                  'import csv\nrows = list(csv.reader(open("input-1.csv")))\nprint("Total is", sum(int(r[1]) for r in rows[1:]))',
              },
            },
          ];
        if (i <= 2)
          return [
            {
              name: "run_code",
              input: {
                scriptId: (await latestDrafts(run))[0]!.id,
                inputIds: [run.input.files[0]!.id],
              },
            },
          ];
        if (i === 3)
          return [
            {
              name: "run_tests",
              input: {
                jobId: jobs(await getActions(run)).at(-1)!.id,
                assertions: [{ stdout: result }],
              },
            },
          ];
        return "The sum is 10.";
      },
      { accepted: await accepted() },
    );
    expect((await t.load()).input).toMatchObject({
      compute: true,
      files: [{ name: "Cost.csv" }],
    });
    sandbox
      .mockImplementationOnce(async (_name, _program, signal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return { result: null, removed: true, seconds: 45 };
      })
      .mockResolvedValue({
        result: {
          exitCode: 0,
          stdout: result + "\n",
          stderr: "",
          oversized: false,
        },
        removed: true,
        seconds: 3,
      });
    await t.advanceMany(4);
    const active = t.advance();
    try {
      const cancel = button(phone, "Cancel job and pause");
      await cancel.waitFor();
      expect(sandbox.mock.calls[0]![1].inputs.map((i) => i.data)).toEqual([
        csv,
      ]);
      await button(phone, /Task details/).press("Enter");
      await card(phone).getByText("Recent code runs").waitFor();
      await visibleControls(phone);
      await expectNoA11yViolations(phone, { theme: "light" });
      await cancel.press("Enter");
      await button(phone, "Resume").waitFor();
    } finally {
      if ((await t.snapshot())?.status !== "paused")
        await t.command({ type: "stop" });
      await active;
    }
    expect((await t.snapshot())?.jobs?.[0]?.status).toBe("interrupted");
    await phone.reload();
    await button(phone, "Resume").press("Enter");
    await button(phone, "Pause").waitFor();
    await t.advanceMany(3);
    await button(phone, /Task details/).press("Enter");
    await card(phone).getByText("Output preview").first().press("Enter");
    await card(phone).getByText(result, { exact: true }).first().waitFor();
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(sandbox).toHaveBeenCalledTimes(3);
    await phone.getByText("The sum is 10.", { exact: true }).first().waitFor();
    await mode(phone).selectOption("30");
    expect(await consent.isChecked()).toBe(false);
    vi.stubEnv("CHAT_TASK_COMPUTE", "0");
    const desktop = await device(1280, "dark");
    await desktop.getByText("Recent code runs", { exact: true }).press("Enter");
    await desktop.getByText("Output preview").first().press("Enter");
    await desktop.getByText(result, { exact: true }).first().waitFor();
    await desktop
      .getByText(/total.py · v1 · Tests · passed · exit 0/)
      .waitFor();
    await expectNoA11yViolations(desktop, { theme: "dark" });
    await mode(desktop).selectOption("30");
    expect(
      await desktop.getByRole("checkbox", { name: /Run and test/ }).count(),
    ).toBe(0);
  }, 40_000);

  it("recovers lost acceptance, command and final responses, keeping the same turn and command identities", async () => {
    const faults = { loseAcceptance: true, loseControl: true, loseFinal: true };
    const page = await device(320, "light", faults);
    const text = "Write a haiku in the background.";
    await mode(page).selectOption("auto");
    await input(page).fill(text);
    expect(await mode(page).inputValue()).toBe("auto");
    await button(page, "Send message").click();
    await button(page, "Pause").waitFor();
    const run = await accepted();
    const t = await task(
      text,
      () =>
        "Old pond in the shade\nA small frog disturbs the light\nRipples climb the bank",
      { accepted: run },
    );
    await button(page, "Change direction").click();
    const editor = page.getByRole("textbox", {
      name: "Update the current task",
    });
    await editor.fill("Use a pond.");
    await button(page, "Apply change").click();
    await card(page).getByRole("alert").waitFor();
    await visibleControls(page);
    await button(page, "Apply change").click();
    await editor.waitFor({ state: "hidden" });
    expect(requests[1]).toBeTruthy();
    expect(requests[1]).toBe(requests[2]);
    expect((await t.snapshot())!.amendments).toEqual(["Use a pond."]);
    await button(page, "Pause").click();
    await button(page, "Resume").waitFor();
    await page.reload();
    await button(page, "Resume").click();
    await button(page, "Pause").waitFor();
    await t.drain();
    await page
      .getByText(/Old pond in the shade/)
      .first()
      .waitFor();
    expect(faults).toEqual({
      loseAcceptance: false,
      loseControl: false,
      loseFinal: false,
    });
    expect(await card(page).count()).toBe(0);
    expect(requests.filter((r) => r === "send")).toHaveLength(1);
    expect((await t.turn())!).toHaveLength(2);
  });

  it("keeps a queued turn separate and switches to it after Stop", async () => {
    const page = await device(375, "dark");
    await mode(page).selectOption("60");
    await input(page).fill("Draft an outline.");
    await button(page, "Send message").click();
    await button(page, "Queue next").click();
    const current = await accepted();
    expect(
      (await getRunSnapshot(owner.userId, current.id))!.input.budgetMinutes,
    ).toBe(60);
    await page
      .getByRole("textbox", { name: /Next task/ })
      .fill("Write a poem.");
    await button(page, "Add to queue").click();
    await card(page)
      .getByText(/Queued next/)
      .waitFor();
    await button(page, "Stop").click();
    await card(page)
      .getByText("Stopping your task", { exact: false })
      .last()
      .waitFor();
    const t = await task("Draft an outline.", () => "never", {
      accepted: current,
    });
    await t.drain();
    await card(page).getByText("Write a poem.", { exact: true }).waitFor();
    expect((await accepted()).id).not.toBe(current.id);
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(2);
  });

  it("refuses a missing date and a guest the server rejects on their own fields, approves the exact Calendar invitation by keyboard and checks an unknown outcome on a second device without resending", async()=>{
    const g=await syntheticCalendar(owner.userId);
    g.control.loseAck=true;
    g.control.hideEvent=true;
    vi.stubEnv("CHAT_TASK_COMPUTE","1");
    const phone=await device(320,"light");
    const picker=(page:Page)=>page.getByRole("combobox",{name:"Google Calendar"});
    await mode(phone).waitFor();
    expect(await picker(phone).count()).toBe(0);
    await mode(phone).selectOption("30");
    expect(await picker(phone).inputValue()).toBe("");
    await picker(phone).selectOption("invite");
    expect(await button(phone,"Attach files").isDisabled()).toBe(true);
    expect(await phone.getByRole("checkbox",{name:/Run and test/}).count()).toBe(0);
    await phone.getByText(g.account.email,{exact:true}).waitFor();
    // The slot and the guests come from the composer's own fields; the message only describes the meeting.
    const field=(page:Page,name:string)=>page.getByLabel(name,{exact:true});
    const focused=(locator:Locator)=>locator.evaluate((node)=>node===document.activeElement);
    /** What a field's aria-describedby reads, its problem first. */
    const described=(locator:Locator)=>locator.evaluate((node)=>(node.getAttribute("aria-describedby")??"")
      .split(" ").map((id)=>document.getElementById(id)?.textContent??"").join(" ").trim());
    const sends=()=>requests.filter((r)=>r==="send").length;

    // A send without a date is refused here, before any request, on the Date field.
    await input(phone).fill(g.request("invite"));
    await button(phone,"Send message").click();
    await phone.getByRole("alert").getByText("Choose the meeting date.",{exact:true}).waitFor();
    await expect.poll(()=>focused(field(phone,"Date"))).toBe(true);
    expect(await field(phone,"Date").getAttribute("aria-invalid")).toBe("true");
    expect(await described(field(phone,"Date"))).toBe("Choose the meeting date.");
    expect(sends()).toBe(0);

    // The thread holds a message now, so the column no longer scrolls for the intro, and the fields
    // make the composer taller than this phone. From the column's top, as right after choosing a
    // mode, the user's own scroll must reach the message box and Send. (Clicking Send scrolled the
    // column by script, which works even on a column that hides its overflow.)
    await input(phone).evaluate((node)=>{
      for(let parent=node.parentElement;parent;parent=parent.parentElement) parent.scrollTop=0;
    });
    const outOfView=async(locator:Locator)=>{
      const box=await boxOf(locator);
      return !box || box.y<0 || box.y+box.height>phone.viewportSize()!.height;
    };
    expect(await outOfView(button(phone,"Send message"))).toBe(true);
    const help=(await boxOf(phone.getByText(/^Describe the meeting in your message/)))!;
    await phone.mouse.move(help.x+help.width/2,help.y+help.height/2);
    await phone.mouse.wheel(0,1000);
    for(const control of [input(phone),button(phone,"Send message")])
      await expect.poll(()=>outOfView(control)).toBe(false);

    await field(phone,"Date").fill(g.date);
    await field(phone,"Start").fill("10:00");
    await field(phone,"End").fill("10:30");
    await field(phone,"Time zone").selectOption("Europe/Istanbul");
    // The composer reads this address as one guest; the server's stricter rule refuses it before
    // accepting anything.
    await field(phone,"Guests").fill("a..b@example.org");
    await phone.getByText(/Read as 1 guest: a\.\.b@example\.org/).waitFor();
    expect(await phone.locator("[aria-invalid=true]").count()).toBe(0);
    await button(phone,"Retry").click();
    const invalidGuest="a..b@example.org isn't a valid email address.";
    await phone.getByRole("alert").getByText(invalidGuest,{exact:true}).waitFor();
    await expect.poll(()=>focused(field(phone,"Guests"))).toBe(true);
    expect(await field(phone,"Guests").getAttribute("aria-invalid")).toBe("true");
    expect(await described(field(phone,"Guests"))).toMatch(/^a\.\.b@example\.org isn't a valid email address\. Up to 5/);
    // The choice is back in the composer, so a Retry sends the corrected one.
    expect(await picker(phone).inputValue()).toBe("invite");
    expect(await field(phone,"Date").inputValue()).toBe(g.date);
    expect(await field(phone,"Guests").inputValue()).toBe("a..b@example.org");
    expect(sends()).toBe(1);
    expect(await getActiveRunId(owner)).toBeNull();
    // assistant-ui shows a refused send's error on its reply, then rethrows it, so each refusal is
    // also an uncaught rejection in the page. Nothing else may be.
    await expect.poll(()=>issues).toEqual(["Choose the meeting date.",invalidGuest]);
    issues.length=0;

    await field(phone,"Guests").fill("guest@example.org");
    await phone.getByText(/Read as 1 guest: guest@example\.org/).waitFor();
    expect(await phone.locator("[aria-invalid=true]").count()).toBe(0);
    expect(await phone.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await expectNoA11yViolations(phone,{theme:"light"});
    await button(phone,"Retry").press("Enter");
    await button(phone,"Pause").waitFor();
    expect(sends()).toBe(2);
    const current=await accepted();
    const t=await task(g.request("invite"),g.script("invite"),{accepted:current});
    expect((await t.load()).input.calendar).toEqual(g.task("invite"));
    await t.advanceMany(6);
    const approval=phone.getByRole("region",{name:"Send calendar invitation"});
    await approval.waitFor();
    for(const text of [g.invitation.title,g.invitation.description,g.invitation.attendees[0]!,g.slot.start,g.slot.end,g.slot.timeZone,g.account.email]){
      await approval.getByText(text,{exact:true}).waitFor();
    }
    expect(g.inserts).toHaveLength(0);
    await fitsWidth(phone);
    await expectNoA11yViolations(phone,{theme:"light"});
    await button(phone,"Send invitation").press("Enter");
    await approval.waitFor({state:"detached"});
    await phone.context().close();
    expect(g.inserts).toHaveLength(0);
    await t.advanceMany(1);
    expect(g.inserts).toHaveLength(1);

    const desktop=await device(1280,"dark");
    await button(desktop,"Check Google Calendar").waitFor();
    await desktop.reload();
    await button(desktop,/^Outcome unknown/).waitFor();
    expect(await button(desktop,/Send invitation|Change direction|Answer question/).count()).toBe(0);
    await expectNoA11yViolations(desktop,{theme:"dark"});
    g.control.hideEvent=false;
    await button(desktop,"Check Google Calendar").press("Enter");
    await card(desktop).getByText(/Checking the original event in Google Calendar/).waitFor();
    await t.drain();
    await desktop.getByText("Event created.",{exact:true}).waitFor();
    expect(g.reads).toEqual([g.inserts[0]!.id,g.inserts[0]!.id]);
    expect(g.inserts).toHaveLength(1);
    expect(g.unexpected).toEqual([]);
    expect((await t.snapshot())!.status).toBe("completed");
    await mode(desktop).selectOption("30");
    expect(await picker(desktop).inputValue()).toBe("");
  });

  it("disconnects Google Calendar by keyboard and leaves sending opt-in", async()=>{
    const g=await syntheticCalendar(owner.userId);
    const phone=await device(320,"light",{},"/#calendar-settings");
    await phone.getByText(g.account.email,{exact:true}).waitFor();
    await button(phone,"Disconnect Google Calendar").press("Enter");
    await phone.getByRole("alertdialog").waitFor();
    await expectNoA11yViolations(phone,{theme:"light"});
    await button(phone,"Disconnect").press("Enter");
    const notice=phone.getByRole("status");
    await notice.getByText(/Google Calendar disconnected/).waitFor();
    await expect.poll(()=>notice.evaluate(el=>el===document.activeElement)).toBe(true);
    expect(g.control.revocations).toBe(1);
    expect(g.inserts).toHaveLength(0);
    const desktop=await device(1280,"dark",{},"/#calendar-settings");
    await button(desktop,"Connect Google Calendar").waitFor();
    const opt=desktop.getByRole("checkbox",{name:/Also allow sending invitations/});
    expect(await opt.isChecked()).toBe(false);
    await opt.press("Space");
    expect(await opt.isChecked()).toBe(true);
    await expectNoA11yViolations(desktop,{theme:"dark"});
    expect(g.unexpected).toEqual([]);
  });

  it("approves contract notes by keyboard on a phone, denies the jurisdiction after a desktop reload and saves only the approved change", async () => {
    vi.stubEnv("CHAT_TASK_CONTRACTS", "1");
    vi.stubEnv("CHAT_TASK_APPROVALS", "1");
    vi.stubEnv(
      "CHAT_TOOL_APPROVAL_SECRET",
      "synthetic-task-approval-secret-0123456789",
    );
    const { contractId, analysisId } = await analysedContract(owner.userId);
    const nothingSaved = { jurisdiction: null, notes: [] };
    const notes = {
      acceptanceReasons: "The monthly fee is fixed for twelve months.",
      openQuestions: "Can the membership be paused while travelling?",
    };
    const text =
      "Save my contract notes and set the jurisdiction to England and Wales.";

    // Start where the contract page's Ask button leads: a new chat about it.
    const phone = await device(
      320,
      "light",
      {},
      "/#" +
        new URLSearchParams({ contract: contractId, title: CONTRACT_TITLE }),
    );
    await phone.getByRole("link", { name: CONTRACT_TITLE }).waitFor();
    await mode(phone).selectOption("30");
    await input(phone).fill(text);
    await button(phone, "Send message").press("Enter");
    await button(phone, "Pause").waitFor();
    const started = await db().query<{ threadId: string }>(
      `SELECT r.thread_id AS "threadId" FROM chat_runs r
        JOIN chat_threads t ON t.id=r.thread_id WHERE t.user_id=$1`,
      [owner.userId],
    );
    expect(started.rows).toHaveLength(1);
    owner = { ...owner, threadId: started.rows[0]!.threadId };
    const run = await accepted();

    const t = await task(
      text,
      async (i, current) => {
        const target = current.focus!.contractId;
        if (i === 0)
          return [
            { name: "get_notes", input: { contractId: target } },
            { name: "get_analysis", input: { contractId: target } },
          ];
        if (i === 1) {
          const reads = await getActions(current);
          const read = (tool: string) =>
            reads.find((a) => a.tool === tool && a.state === "succeeded")!
              .result as Record<string, string | null>;
          return [
            {
              name: "save_notes",
              input: {
                contractId: target,
                ...notes,
                expectedUpdatedAt: read("get_notes").updatedAt,
              },
            },
            {
              name: "set_jurisdiction",
              input: {
                contractId: target,
                jurisdiction: "England and Wales",
                expectedUpdatedAt: read("get_analysis").jurisdictionConfirmedAt,
              },
            },
          ];
        }
        return "I saved your contract notes. You declined the jurisdiction change, so it was not set.";
      },
      { accepted: run },
    );
    expect((await t.load()).focus).toMatchObject({
      contractId,
      title: CONTRACT_TITLE,
      analysisId,
    });
    // Plan, both reads proposed, each read run, then both changes proposed.
    await t.advanceMany(5);
    const waiting = await t.snapshot();
    expect(waiting).toMatchObject({
      status: "needs_input",
      approvals: [
        {
          kind: "contract",
          tool: "save_notes",
          contractTitle: CONTRACT_TITLE,
          cost: 0,
          input: { ...notes, expectedUpdatedAt: null },
        },
        {
          kind: "contract",
          tool: "set_jurisdiction",
          contractTitle: CONTRACT_TITLE,
          cost: 0,
          input: { jurisdiction: "England and Wales", expectedUpdatedAt: null },
        },
      ],
    });
    expect(JSON.stringify(waiting)).not.toMatch(/signature|binding/);
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    expect(await savedFields(contractId)).toEqual(nothingSaved);

    const group = (page: Page) =>
      page.getByRole("group", { name: "2 changes need your approval" });
    const notesCard = (page: Page) =>
      group(page).getByRole("region", {
        name: /^Approve contract notes update\s*, change 1 of 2$/,
      });
    const placeCard = (page: Page) =>
      group(page).getByRole("region", {
        name: /^Approve confirmed jurisdiction\s*, change 2 of 2$/,
      });
    const approvedNote =
      "Approved. SignLoop makes this change after you answer the other requests.";
    await button(phone, /^Needs your approval/).waitFor();
    for (const value of [
      CONTRACT_TITLE,
      notes.acceptanceReasons,
      notes.openQuestions,
    ])
      await notesCard(phone).getByText(value, { exact: true }).waitFor();
    await placeCard(phone)
      .getByText("England and Wales", { exact: true })
      .waitFor();
    expect(await button(phone, "Pause").count()).toBe(0);
    await notesCard(phone)
      .getByRole("button", { name: "Approve change 1 of 2" })
      .press("Enter");
    await notesCard(phone).getByText(approvedNote).waitFor();
    await notesCard(phone).getByText("Answer recorded").waitFor();
    await group(phone)
      .getByText(/^1 of 2 answered/)
      .waitFor();
    expect(await notesCard(phone).getByRole("button").count()).toBe(0);
    const nextHeading = placeCard(phone).getByRole("heading", {
      name: /^Approve confirmed jurisdiction\s*, change 2 of 2$/,
    });
    await expect
      .poll(
        () => nextHeading.evaluate((node) => node === document.activeElement),
        { timeout: 5000 },
      )
      .toBe(true);
    // One answer is not authority to write while its sibling waits.
    expect(await proposedChanges(run.id)).toEqual([
      { tool: "save_notes", state: "pending", approved: true },
      { tool: "set_jurisdiction", state: "proposed", approved: null },
    ]);
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    expect(await savedFields(contractId)).toEqual(nothingSaved);
    await fitsWidth(phone);
    await expectNoA11yViolations(phone, { theme: "light" });
    await phone.context().close();

    const desktop = await device(1280, "dark");
    await group(desktop).waitFor();
    await desktop.reload();
    await desktop.getByRole("link", { name: CONTRACT_TITLE }).waitFor();
    await notesCard(desktop).getByText(approvedNote).waitFor();
    expect(await notesCard(desktop).getByRole("button").count()).toBe(0);
    await group(desktop)
      .getByText(/^1 of 2 answered/)
      .waitFor();
    await placeCard(desktop)
      .getByRole("button", { name: "Approve change 2 of 2" })
      .waitFor();
    await expectNoA11yViolations(desktop, { theme: "dark" });
    await placeCard(desktop)
      .getByRole("button", { name: "Deny change 2 of 2" })
      .press("Enter");
    await group(desktop).waitFor({ state: "detached" });
    const outcome = (summary: string) =>
      card(desktop).getByRole("listitem").filter({ hasText: summary });
    await outcome(
      "Confirmed jurisdiction — you declined this change.",
    ).waitFor();
    expect(
      await desktop.getByRole("button", { name: /^(Approve|Deny)\b/ }).count(),
    ).toBe(0);
    // Focus leaves with the answered buttons and lands on the progress line.
    await expect
      .poll(
        () =>
          desktop.evaluate(() =>
            document.activeElement?.getAttribute("role") === "status"
              ? (document.activeElement.textContent ?? "")
              : "",
          ),
        { timeout: 5000 },
      )
      .toContain("Continuing your task");
    expect(await proposedChanges(run.id)).toEqual([
      { tool: "save_notes", state: "pending", approved: true },
      { tool: "set_jurisdiction", state: "denied", approved: false },
    ]);
    expect(await savedFields(contractId)).toEqual(nothingSaved);

    // The worker makes the approved change once, in its own checkpoint.
    await t.advanceMany(1);
    const saved = { jurisdiction: null, notes: [notes] };
    expect(await savedFields(contractId)).toEqual(saved);
    expect(await proposedChanges(run.id)).toEqual([
      { tool: "save_notes", state: "succeeded", approved: true },
      { tool: "set_jurisdiction", state: "denied", approved: false },
    ]);
    await outcome("Saved the contract notes.").waitFor();
    await outcome(
      "Confirmed jurisdiction — you declined this change.",
    ).waitFor();
    await expectNoA11yViolations(desktop, { theme: "dark" });
    const commands = await db().query<{ operationId: string }>(
      `SELECT body->>'operationId' AS "operationId" FROM chat_run_commands
        WHERE run_id=$1 AND body->>'type'='approval'`,
      [run.id],
    );
    expect(new Set(commands.rows.map((c) => c.operationId)).size).toBe(2);
    expect(requests).toHaveLength(3);
    expect(requests.filter((r) => r === "send")).toHaveLength(1);
    expect(new Set(requests).size).toBe(3);

    // The denied sibling keeps the verifier from accepting a complete answer.
    await t.drain();
    expect((await t.snapshot())?.status).toBe("partial");
    expect(t.reviews).toHaveLength(0);
    expect(t.tools[0]).toEqual(
      expect.arrayContaining(["get_notes", "get_analysis"]),
    );
    expect(t.tools[0]).not.toContain("save_notes");
    expect(t.tools[1]).toEqual(
      expect.arrayContaining(["save_notes", "set_jurisdiction"]),
    );
    for (const offered of t.tools.slice(2)) {
      expect(offered).not.toContain("save_notes");
      expect(offered).not.toContain("set_jurisdiction");
    }
    expect(t.prompts[2]).toContain("denied");
    // The receipt also appears in the live card. Wait for the saved reply.
    await card(desktop).waitFor({ state: "detached" });
    await desktop
      .getByText(
        "Confirmed jurisdiction — you declined this change. It was not made.",
      )
      .first()
      .waitFor();
    expect(await card(desktop).count()).toBe(0);
    expect(
      await desktop.getByRole("button", { name: /^(Approve|Deny)\b/ }).count(),
    ).toBe(0);
    expect(await savedFields(contractId)).toEqual(saved);
    expect(await proposedChanges(run.id)).toHaveLength(2);
  });

  it("lists the researchers in a task's details at 320 px in both themes, opened and steered by keyboard, with one live line", async () => {
    const text = comparison.turns[0]!.user;
    const phone = await device(320, "light");
    await mode(phone).selectOption("30");
    await input(phone).fill(text);
    await button(phone, "Send message").click();
    await button(phone, "Pause").waitFor();
    const run = await accepted();
    // A listed host has no spaces to wrap at, and may be 80 characters long.
    const host =
      "pricing-for-small-teams-and-growing-companies.cadencehub-scheduling.example.net";
    const childIds = [randomUUID(), randomUUID()];
    // A delegation mid-research. The snapshot reads only its state and the receipt's owner part.
    await db().query(
      `INSERT INTO chat_run_actions(run_id, goal_version, batch, ordinal, call_id, tool, input_json,
         digest, effect, state, receipt_json)
       VALUES ($1, 1, 1, 1, 'call-delegate', 'delegate_research', '{}', 'digest-delegate', 'read', 'pending', $2)`,
      [
        run.id,
        {
          kind: "research-v1",
          goalVersion: 1,
          children: childIds.map((id, index) => ({
            id,
            ordinal: index + 1,
            sites: [index ? "slotwise.example" : host],
            pending: [
              `https://${index ? "slotwise.example" : host}/private-follow-up`,
            ],
          })),
          owner: [
            {
              label: "Researcher 1",
              status: "working",
              products: 4,
              pagesRead: 3,
              unreadable: [host],
            },
            {
              label: "Researcher 2",
              status: "working",
              products: 4,
              pagesRead: 4,
              unreadable: [],
            },
          ],
        },
      ],
    );
    const researchers = (page: Page) =>
      card(page).getByRole("list").filter({ hasText: "Researcher 1 ·" });
    const lines = (page: Page) =>
      researchers(page).getByRole("listitem").allTextContents();
    // The list adds no control and no live region: the task's own line announces progress, and
    // Tab goes from the details toggle straight to the task's controls.
    async function listOnly(page: Page) {
      expect(
        await researchers(page)
          .locator("a, button, input, select, textarea, [tabindex]")
          .count(),
      ).toBe(0);
      expect(
        await card(page)
          .locator('[role="status"], [role="alert"], [role="log"], [aria-live]')
          .count(),
      ).toBe(1);
      expect(await card(page).getByRole("status").textContent()).not.toContain(
        "Researcher",
      );
      await button(page, /Task details/).focus();
      await page.keyboard.press("Tab");
      expect(
        await button(page, "Pause").evaluate(
          (node) => node === document.activeElement,
        ),
      ).toBe(true);
      // The long host breaks inside the card rather than widening it.
      for (const item of await researchers(page).getByRole("listitem").all())
        expect(
          await item.evaluate((node) => node.scrollWidth <= node.clientWidth),
        ).toBe(true);
      await fitsWidth(page);
      const shown = (await card(page).textContent()) ?? "";
      for (const value of [...childIds, "private-follow-up"])
        expect(shown).not.toContain(value);
    }

    await button(phone, /Task details/).press("Enter");
    await expect
      .poll(() => lines(phone), { timeout: 7000 })
      .toEqual([
        `Researcher 1 · 4 products · 3 pages read · 1 unreadable (${host}) · Working · provisional until the final check`,
        "Researcher 2 · 4 products · 4 pages read · Working · provisional until the final check",
      ]);
    await listOnly(phone);
    await expectNoA11yViolations(phone, { theme: "light" });
    await phone.context().close();

    const dark = await device(320, "dark");
    // The details toggle is disabled until the first snapshot arrives, and a key press won't wait.
    await button(dark, "Pause").waitFor();
    await button(dark, /Task details/).press("Enter");
    await researchers(dark).waitFor();
    // A change of direction sets the delegation aside, with its researchers.
    await button(dark, "Change direction").press("Enter");
    const editor = dark.getByRole("textbox", {
      name: "Update the current task",
    });
    await editor.fill("Only recommend products with a confirmed free trial.");
    await button(dark, "Apply change").press("Enter");
    await editor.waitFor({ state: "hidden" });
    await expect
      .poll(() => lines(dark), { timeout: 7000 })
      .toEqual([
        `Researcher 1 · 4 products · 3 pages read · 1 unreadable (${host}) · Before your update`,
        "Researcher 2 · 4 products · 4 pages read · Before your update",
      ]);
    const steered = await getRunSnapshot(owner.userId, run.id);
    expect(steered?.goalVersion).toBe(2);
    expect(steered?.researchers?.map((r) => r.status)).toEqual([
      "superseded",
      "superseded",
    ]);
    await listOnly(dark);
    await expectNoA11yViolations(dark, { theme: "dark" });
  });

  it("moves a paused reply to the background by keyboard at 320 px, follows it on a second device and replaces the reply in place", async () => {
    vi.stubEnv("CHAT_TASK_ESCALATION", "1");
    const page = sourceSet.pages.find((item) => item.id === "slotwise")!;
    const question = `What does ${page.url} say Slotwise costs per user each month? Cite the page.`;
    const interim = "I read the pricing page and was still checking the plans.";
    const answer = "Slotwise costs $8 per user per month on monthly billing [1].";
    const turnId = randomUUID();
    const [asked, paused] = await appendChatMessagesToThread({
      ...owner,
      turnId,
      messages: [
        { role: "user", content: question },
        {
          role: "assistant",
          content: interim,
          metadata: {
            model: "short-model",
            provider: "short-provider",
            contractEvidence: [],
            webSources: [{ title: page.title, url: page.url }],
            toolActivity: [
              { id: "r1", tool: "read_url", query: page.url, status: "complete" },
            ],
            agentMessages: [
              {
                role: "assistant",
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "r1",
                    toolName: "read_url",
                    input: { url: page.url },
                  },
                ],
              },
              {
                role: "tool",
                content: [
                  {
                    type: "tool-result",
                    toolCallId: "r1",
                    toolName: "read_url",
                    output: {
                      type: "json",
                      value: {
                        number: 1,
                        title: page.title,
                        url: page.url,
                        truncated: false,
                        content: "Monthly billing: $8 per user per month.",
                      },
                    },
                  },
                ],
              },
            ],
            paused: "out_of_time",
          },
        },
      ],
    });
    const used = (await getInferenceQuota(owner.userId)).account.used;
    const focused = (target: Locator) =>
      target.evaluate((node) => node === document.activeElement);
    const within = async (page: Page, target: Locator, gap = 0) => {
      const box = (await boxOf(target))!;
      expect(box.x).toBeGreaterThanOrEqual(gap);
      expect(box.x + box.width).toBeLessThanOrEqual(
        page.viewportSize()!.width - gap,
      );
    };
    const moved = (page: Page) =>
      page.getByText("Moved to a background task. Follow its progress below.");

    const phone = await device(320, "light");
    const notice = phone.getByRole("status").filter({ hasText: "Paused: out of time." });
    await notice.waitFor();
    const trigger = button(phone, "Continue in background");
    for (const control of [button(phone, "Continue"), trigger])
      await within(phone, control);
    expect(
      await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    ).toBe(true);
    await expectNoA11yViolations(phone, { theme: "light" });

    // Keyboard only: open the dialog, leave it with Escape, open it again.
    await trigger.focus();
    await phone.keyboard.press("Enter");
    const dialog = phone.getByRole("dialog", { name: "Continue in the background?" });
    await dialog.waitFor();
    await phone.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    // Focus returns to the trigger a moment after the dialog hides.
    await expect.poll(() => focused(trigger)).toBe(true);
    expect(requests).not.toContain("escalate");
    await phone.keyboard.press("Enter");
    await dialog.waitFor();
    // The dialog keeps a 16 px gap from the phone's edges and stacks its actions.
    await within(phone, dialog, 16);
    const [cancel, start] = [
      dialog.getByRole("button", { name: "Cancel" }),
      dialog.getByRole("button", { name: "Continue in background" }),
    ];
    const [cancelBox, startBox] = [
      (await boxOf(cancel))!,
      (await boxOf(start))!,
    ];
    expect(startBox.y + startBox.height).toBeLessThanOrEqual(cancelBox.y);
    expect(startBox.height).toBeGreaterThanOrEqual(40);
    await expectNoA11yViolations(phone, { theme: "light" });
    await retheme(phone, "dark");
    await expectNoA11yViolations(phone, { theme: "dark" });
    await retheme(phone, "light");

    const limits = dialog.getByRole("group", { name: "Time limit" });
    const thirty = limits.getByRole("radio", { name: "30 minutes" });
    const sixty = limits.getByRole("radio", { name: "60 minutes" });
    expect(await thirty.isChecked()).toBe(true);
    await thirty.focus();
    await phone.keyboard.press("ArrowRight");
    expect(await sixty.isChecked()).toBe(true);
    await phone.keyboard.press("Tab");
    await phone.keyboard.press("Tab");
    expect(await focused(start)).toBe(true);
    await phone.keyboard.press("Enter");

    // The card takes the place of the composer, and focus lands on its progress line.
    await card(phone).waitFor();
    await dialog.waitFor({ state: "hidden" });
    const progress = card(phone).getByRole("status");
    await expect.poll(() => focused(progress), { timeout: 7000 }).toBe(true);
    await moved(phone).waitFor();
    await button(phone, "Pause").waitFor();
    expect(await notice.count()).toBe(0);
    expect(await button(phone, "Continue").count()).toBe(0);
    expect(await trigger.count()).toBe(0);
    await phone.getByText(interim).waitFor();
    await visibleControls(phone);
    expect(requests.filter((name) => name === "escalate")).toHaveLength(1);
    const run = await accepted();
    expect(run.turnId).toBe(turnId);
    const started = (await getRunSnapshot(owner.userId, run.id))!;
    expect(started.input).toMatchObject({
      text: question,
      budgetMinutes: 60,
      escalation: { messageId: paused!.id },
    });
    // The quick reply's request is the turn's only charge.
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(used);
    await expectNoA11yViolations(phone, { theme: "light" });

    // A second device opens the same chat and follows the same task.
    const desktop = await device(1024, "dark");
    await card(desktop).waitFor();
    await button(desktop, "Pause").waitFor();
    await moved(desktop).waitFor();
    await desktop.getByText(interim).waitFor();
    expect(await button(desktop, "Continue").count()).toBe(0);
    expect(await focused(card(desktop).getByRole("status"))).toBe(false);
    await expectNoA11yViolations(desktop, { theme: "dark" });

    const t = await task(
      question,
      (i) => (i ? answer : [{ name: "read_url", input: { url: page.url } }]),
      { accepted: run },
    );
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");

    // The answer takes the reply's place on both devices: one question, one answer.
    for (const [view, theme] of [
      [phone, "light"],
      [desktop, "dark"],
    ] as const) {
      await view.getByText("Slotwise costs $8 per user per month").waitFor();
      await card(view).waitFor({ state: "hidden" });
      await input(view).waitFor();
      expect(await view.getByText(interim).count()).toBe(0);
      expect(await moved(view).count()).toBe(0);
      expect(await view.getByText("Paused: out of time.").count()).toBe(0);
      expect(await button(view, "Continue in background").count()).toBe(0);
      expect(await view.getByText(question).count()).toBe(1);
      expect(
        await view.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await expectNoA11yViolations(view, { theme });
    }
    const rows = await db().query<{ id: string; role: string }>(
      "SELECT id, role FROM chat_messages WHERE thread_id=$1 ORDER BY position",
      [owner.threadId],
    );
    expect(rows.rows).toEqual([
      { id: asked!.id, role: "user" },
      { id: paused!.id, role: "assistant" },
    ]);
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(used);
  });
});
