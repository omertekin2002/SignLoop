// Explicit opt-in only (SIGNLOOP_LIVE_SANDBOX_TRIAL=browser-session). WP4 T-L1: one browser
// session on the synthetic two-site fixtures, run by the real session tools, worker, session
// program and pass schedule on real Vercel Sandboxes (at most four). It opens the team plan
// (a probe fill), selects Monthly (a step fill), follows the FAQ link, then, after every VM was
// removed and the worker replaced, replays from observation 1. The public transport and the
// model are synthetic; the VMs, PostgreSQL, frozen copies and cleanup intents are real.
import { database, db, setupTaskDatabase } from "@/lib/chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { APIError, Sandbox } from "@vercel/sandbox";
import { afterAll, expect, it, vi } from "vitest";
import { task, type Output } from "@/lib/chat-runs/test-worker";
import { getActions, readSources } from "@/lib/chat-runs/artifacts";
import {
  getChatRunScreenshotForUser,
  isVerifiedChatRunScreenshot,
} from "@/lib/server-db";
import { removeSandbox } from "@/lib/chat-runs/compute/sandbox";
import {
  PUBLIC_FAQ_PAGE as faq,
  PUBLIC_TEAM_PAGE as team,
  SESSION_SITE,
  TEAM_CHUNK,
  TEAM_MONTHLY_PRICES,
  TEAM_PRICES,
  TEAM_SCRIPT,
  TEAM_STYLESHEET,
} from "@/lib/chat-runs/browser/fixtures";
import { isSessionTool } from "@/lib/chat-runs/browser/session";
import {
  browserReceipt,
  type BrowserReceipt,
  type RunSession,
  type Step,
} from "@/lib/chat-runs/browser/session-types";
import type { RunAction, RunRow } from "@/lib/chat-runs/types";

// The launch guard sits in front of the real runSession: a fifth VM, a VM after one that was not
// removed, or a reused name is refused even after an accidental retry.
const live = vi.hoisted(() => ({
  limit: 4,
  names: [] as string[],
  removed: [] as string[],
  calls: [] as {
    seconds: number;
    wallMs: number;
    removed: boolean;
    outcome: string;
  }[],
  get: vi.fn(),
}));
vi.mock("@repo/chat-engine/public-http-request", async (original) => ({
  ...(await original<typeof import("@repo/chat-engine/public-http-request")>()),
  requestPublicHttp: live.get,
}));
vi.mock("@/lib/chat-runs/browser/session-sandbox", async (original) => {
  const adapter =
    await original<typeof import("@/lib/chat-runs/browser/session-sandbox")>();
  const runSession: RunSession = async (name, input, hooks, abort) => {
    if (
      live.names.length >= live.limit ||
      live.removed.length !== live.names.length ||
      live.names.includes(name)
    )
      throw Error("Browser session trial launch limit reached");
    live.names.push(name);
    const started = Date.now();
    const run = await adapter.runSession(name, input, hooks, abort);
    if (run.removed) live.removed.push(name);
    live.calls.push({
      seconds: run.seconds,
      wallMs: Date.now() - started,
      removed: run.removed,
      outcome: !run.result
        ? "no result"
        : "error" in run.result
          ? run.result.error
          : "observation",
    });
    return run;
  };
  return { ...adapter, runSession };
});

/** Each VM as the provider created it: how long creation and each command took. */
const machines: {
  name: string;
  createMs: number;
  commands: { command: string; ms: number; exitCode: number | null }[];
}[] = [];
const failures: string[] = [];
const report: Record<string, unknown> = {};
/** Machines a lookup confirmed absent after their removal. */
const gone = new Set<string>();

/** One lookup by name without resuming: the provider's status, 200 when found, 0 for a response
 * the SDK could not read. Nothing else of the request or response is reported. */
async function lookup(name: string): Promise<number> {
  try {
    const found = await Sandbox.get({
      name,
      resume: false,
      signal: AbortSignal.timeout(10_000),
    });
    return found.name === name ? 200 : 0;
  } catch (error) {
    if (error instanceof APIError)
      return error.response.ok ? 0 : error.response.status;
    // Credentials that cannot be loaded: their error names no secret.
    throw Error(
      "Sandbox lookup failed: " +
        (error instanceof Error
          ? error.name + ": " + error.message.split("\n")[0]
          : "unknown"),
    );
  }
}

/** A deleted machine may take a moment to disappear: 200 while it is still found after 30 s. */
async function settled(name: string) {
  for (let i = 0; i < 15; i++) {
    const status = await lookup(name);
    if (status !== 200) return status;
    await sleep(2000);
  }
  return 200;
}

/** Counts every machine and times its setup and passes. Refuses any machine the launch guard did
 * not admit. */
function watchMachines() {
  const create = Sandbox.create.bind(Sandbox);
  vi.spyOn(Sandbox, "create").mockImplementation(async (params) => {
    const name = params?.name ?? "";
    if (
      machines.length >= live.limit ||
      !live.names.includes(name) ||
      machines.some((machine) => machine.name === name)
    )
      throw Error("Browser session trial refused to allocate another machine");
    const machine: (typeof machines)[number] = {
      name,
      createMs: 0,
      commands: [],
    };
    machines.push(machine);
    const started = Date.now();
    let created: Awaited<ReturnType<typeof create>>;
    try {
      created = await create(params);
    } catch (error) {
      failures.push(
        "create: " +
          (error instanceof APIError
            ? "HTTP " + error.response.status
            : error instanceof Error
              ? error.name + ": " + error.message.split("\n")[0]
              : "unknown"),
      );
      throw error;
    }
    machine.createMs = Date.now() - started;
    const run = created.runCommand.bind(created) as (
      ...args: unknown[]
    ) => ReturnType<Sandbox["runCommand"]>;
    const { commands } = machine;
    return Object.assign(created, {
      runCommand: (async (...args: unknown[]) => {
        const command = args[0] as { cmd?: string; args?: string[] };
        // The session launcher's pass name, or the setup command's program.
        const label =
          command.cmd === "/usr/bin/unshare"
            ? (command.args?.[7] ?? "pass")
            : (command.cmd?.split("/").at(-1) ?? "command");
        const began = Date.now();
        try {
          const finished = await run(...args);
          commands.push({
            command: label,
            ms: Date.now() - began,
            exitCode: finished.exitCode,
          });
          return finished;
        } catch (error) {
          commands.push({
            command: label,
            ms: Date.now() - began,
            exitCode: null,
          });
          throw error;
        }
      }) as Sandbox["runCommand"],
    });
  });
}

const request =
  "Use the browser to open " +
  team +
  ", switch to monthly billing, then follow its link to the billing FAQ.";
const answer =
  "Monthly billing shows USD 9 per user, paid monthly [2]. The billing FAQ says invoices are emailed on the first day of each month [3].";
const opened = { label: "Opened the page", url: team };
const selected = { label: "Selected “Monthly”" };

const sessionCalls = (actions: readonly RunAction[]) =>
  actions.filter((action) => isSessionTool(action.tool));
/** The receipt of each succeeded call, by observation number. */
function observations(calls: readonly RunAction[]) {
  const found = new Map<number, BrowserReceipt>();
  for (const call of calls) {
    const receipt = browserReceipt.safeParse(call.receipt).data;
    if (call.state === "succeeded" && receipt)
      found.set(receipt.observation, receipt);
  }
  return found;
}
const act = (session: string, from: number, step: Step): Output => [
  { name: "browser_act", input: { session, from, steps: [step] } },
];

/** The scripted model: each call names refs from the receipt of the observation it continues,
 * as a model reads them from the menu. A missing observation ends the task with the answer. */
async function decide(run: RunRow): Promise<Output> {
  const calls = sessionCalls(await getActions(run));
  const session = calls[0]?.id;
  if (!session) return [{ name: "browser_open", input: { url: team } }];
  const saved = observations(calls);
  const monthly = saved
    .get(1)
    ?.menu.controls.find((c) => c.role === "button" && c.name === "Monthly");
  const link = saved.get(2)?.menu.links.find((l) => l.url === faq);
  if (calls.length === 1 && monthly)
    return act(session, 1, { action: "click", ref: monthly.ref });
  if (calls.length === 2 && link)
    return act(session, 2, { action: "follow", ref: link.ref });
  if (calls.length === 3 && monthly)
    return act(session, 1, { action: "click", ref: monthly.ref });
  return answer;
}

database("live browser session on disposable Chromium machines", () => {
  setupTaskDatabase();
  afterAll(async () => {
    // Never leave a machine behind: remove any the guard admitted that no lookup confirmed gone.
    for (const name of live.names)
      if (!gone.has(name) && !(await removeSandbox(name, undefined, true)))
        console.warn(
          "Browser session trial could not confirm removal of " + name,
        );
    console.info(
      "Browser session trial",
      JSON.stringify({ ...report, calls: live.calls, machines, failures }),
    );
  }, 120_000);

  it("opens, selects monthly with a step fill, follows a link, and replays from observation 1 after the VMs were removed and the worker replaced", async () => {
    for (const name of ["POSTGRES_URL", "BLOB_READ_WRITE_TOKEN"])
      expect(
        process.env[name],
        "no production-style credentials in the environment",
      ).toBeUndefined();
    for (const key of [
      "PRIMARY_LLM_BASE_URL",
      "OPENROUTER_API_KEY",
      "GEMINI_API_KEY",
      "BRAVE_SEARCH_API_KEY",
      "JINA_API_KEY",
      "FIRECRAWL_API_KEY",
      "LANGFUSE_SECRET_KEY",
      "LANGFUSE_PUBLIC_KEY",
    ])
      vi.stubEnv(key, "");
    vi.stubEnv("CHAT_TASK_BROWSER", "1");
    vi.stubEnv("CHAT_TASK_BROWSER_SESSIONS", "1");
    const intents = async (runId?: string) =>
      (
        await db().query<{ n: number }>(
          "SELECT count(*)::int AS n FROM chat_sandbox_cleanup WHERE $1::uuid IS NULL OR run_id=$1",
          [runId ?? null],
        )
      ).rows[0]!.n;
    expect(await intents(), "an empty disposable database").toBe(0);
    // The credentials answer before any machine is created: an unknown name is simply absent.
    expect(
      await lookup("sl-c-" + randomUUID()),
      "Sandbox credentials work",
    ).toBe(404);
    watchMachines();
    live.get.mockImplementation(async (address: URL) => {
      const file = SESSION_SITE[address.href];
      if (!file) return new Response(null, { status: 404 });
      return new Response(
        typeof file.body === "string" ? file.body : new Uint8Array(file.body),
        { headers: { "content-type": file.type } },
      );
    });
    const requested = () =>
      live.get.mock.calls.map(([address]) => (address as URL).href);

    const t = await task(request, (_i, run) => decide(run));
    const started = Date.now();
    for (let n = 0; (await readSources(t)).length < 3; n++) {
      expect(n, "advances before the third observation").toBeLessThan(16);
      const step = await t.advance();
      expect(step.state).not.toBe("done");
      if (step.state === "sleep") await t.wake();
    }
    report.firstThreeMs = Date.now() - started;
    // Every VM so far is gone, with its cleanup intent.
    expect(live.names).toHaveLength(3);
    expect(live.removed).toEqual(live.names);
    expect(await intents(t.id)).toBe(0);
    const captured = await readSources(t);
    const observed = (sources: typeof captured) =>
      sources.map((source) => ({
        url: source.url,
        state: source.browserState,
        steps: source.browserSteps?.map((step) => step.label),
      }));
    report.observations = observed(captured);
    const [first, second, third] = captured;
    // Observation 1: the probe pass found the module chunk and the on-load prices; the fill
    // served them, so the annual price rendered.
    expect(first).toMatchObject({
      url: team,
      browserLocation: team,
      browserSteps: [opened],
      browserState: "Annual billing selected",
      passage: expect.stringContaining("USD 7 per user, paid annually"),
    });
    // Observation 2: Monthly fetched its own prices; the step fill served them to session-2.
    expect(second).toMatchObject({
      url: team,
      browserLocation: team,
      browserSteps: [opened, selected],
      browserState: "Monthly billing selected",
      passage: expect.stringContaining("USD 9 per user, paid monthly"),
    });
    // Observation 3: the FAQ, after replaying the open and Monthly; the team page's cookie and
    // storage were visible to the same-origin page within the one replay.
    const followed = { label: "Followed “Read the billing FAQ”", url: faq };
    expect(third).toMatchObject({
      url: faq,
      browserLocation: faq,
      browserSteps: [opened, selected, followed],
      browserState: followed.label,
      passage: expect.stringContaining("Stored currency: EUR; visited: team"),
    });
    const receipts = [
      ...observations(sessionCalls(await getActions(t))).values(),
    ];
    expect(receipts.map((r) => [r.observation, r.fetched])).toEqual([
      [1, expect.objectContaining({ documents: 1, resources: 4, fills: 2 })],
      [2, expect.objectContaining({ documents: 0, resources: 1, fills: 1 })],
      [3, expect.objectContaining({ documents: 1, resources: 0, fills: 0 })],
    ]);
    expect([...requested()].sort()).toEqual(
      [
        team,
        TEAM_STYLESHEET,
        TEAM_SCRIPT,
        TEAM_CHUNK,
        TEAM_PRICES,
        TEAM_MONTHLY_PRICES,
        faq,
      ].sort(),
    );

    // A new worker takes over; observation 1's segment replays in a fresh VM from frozen copies.
    await t.restart();
    await t.drain();
    report.totalMs = Date.now() - started;
    report.status = (await t.snapshot())!.status;
    expect(report.status).toBe("completed");
    const sources = await readSources(t);
    report.observations = observed(sources);
    expect(sources).toHaveLength(4);
    expect(sources[3]).toMatchObject({
      url: team,
      browserLocation: team,
      browserSteps: [opened, selected],
      browserState: "Monthly billing selected",
      passage: expect.stringContaining("USD 9 per user, paid monthly"),
    });
    const all = [...observations(sessionCalls(await getActions(t))).values()];
    expect(all[3]).toMatchObject({
      observation: 4,
      fetched: { documents: 0, resources: 0, fills: 0 },
    });
    // The replay fetched nothing: every file came from the run's frozen copies.
    expect(requested()).toHaveLength(7);
    for (const source of sources) {
      const screenshot = await getChatRunScreenshotForUser(
        t.userId,
        t.id,
        source.id,
      );
      expect(
        isVerifiedChatRunScreenshot(screenshot!.data, source.screenshotDigest!),
      ).toBe(true);
    }
    expect(sources[0]!.screenshotDigest).not.toBe(sources[1]!.screenshotDigest);
    report.samePassage = sources[3]!.passage === sources[1]!.passage;
    report.sameScreenshot =
      sources[3]!.screenshotDigest === sources[1]!.screenshotDigest;
    expect((await t.ledger()).usage).toMatchObject({
      pageReads: 2,
      sandboxSeconds: live.calls.reduce((sum, call) => sum + call.seconds, 0),
    });

    // Four machines, each removed by reference and gone from the provider, and no intent left.
    expect(live.names).toHaveLength(4);
    expect(machines.map((machine) => machine.name)).toEqual(live.names);
    expect(live.removed).toEqual(live.names);
    expect(live.calls.every((call) => call.outcome === "observation")).toBe(
      true,
    );
    expect(await intents()).toBe(0);
    for (const name of live.names) {
      expect(await settled(name), "the machine is deleted").toBe(404);
      gone.add(name);
    }
    report.launches = 4;
    report.removedAndGone = 4;
  });
});
