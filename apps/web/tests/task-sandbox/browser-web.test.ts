// Explicit opt-in only (SIGNLOOP_LIVE_SANDBOX_TRIAL=browser-web). WP4 T-L2: browser sessions on
// real public pages, fetched over the public internet by the real prefetch and fills (no reader,
// so no reader credits) and replayed in real Vercel Sandboxes (at most three). The model is
// scripted. Real pages change, so the checks are structural: captures saved with valid
// screenshots, public locations, step labels, documents and files fetched, and every VM removed.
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
import { publicUrl } from "@/lib/chat-runs/research";
import { messages } from "@/lib/chat-runs/browser/messages";
import { isSessionTool } from "@/lib/chat-runs/browser/session";
import {
  browserReceipt,
  openInput,
  type BrowserReceipt,
  type RunSession,
  type Step,
} from "@/lib/chat-runs/browser/session-types";
import type { RunAction, RunRow, SourceCapture } from "@/lib/chat-runs/types";

// The launch guard sits in front of the real runSession: a fourth VM, a VM after one that was not
// removed, or a reused name is refused even after an accidental retry. Public requests pass
// through unchanged and are only counted.
const live = vi.hoisted(() => ({
  limit: 3,
  names: [] as string[],
  removed: [] as string[],
  calls: [] as {
    seconds: number;
    wallMs: number;
    removed: boolean;
    outcome: string;
  }[],
  requests: [] as { url: string; status: number | null }[],
}));
vi.mock("@repo/chat-engine/public-http-request", async (original) => {
  const transport =
    await original<typeof import("@repo/chat-engine/public-http-request")>();
  const requestPublicHttp: typeof transport.requestPublicHttp = async (
    url,
    options,
  ) => {
    const entry = { url: url.href, status: null as number | null };
    live.requests.push(entry);
    const response = await transport.requestPublicHttp(url, options);
    entry.status = response.status;
    return response;
  };
  return { ...transport, requestPublicHttp };
});
vi.mock("@/lib/chat-runs/browser/session-sandbox", async (original) => {
  const adapter =
    await original<typeof import("@/lib/chat-runs/browser/session-sandbox")>();
  const runSession: RunSession = async (name, input, hooks, abort) => {
    if (
      live.names.length >= live.limit ||
      live.removed.length !== live.names.length ||
      live.names.includes(name)
    )
      throw Error("Browser web trial launch limit reached");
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

/** IANA's page on example domains, where example.com's "More information" link used to lead.
 * example.com itself no longer links anywhere (checked 16 December 2026), so the trial starts
 * here. (That link's own address, iana.org/domains/example, now redirects to plain http.) */
const START = "https://www.iana.org/help/example-domains";
/** That page's footer link "Privacy Policy", to ICANN's site, which redirects it to the policy's
 * current address: the follow crosses sites through a redirect. (Its RFC links lead to the RFC
 * Editor's single-page app, which reloads itself when a file it loads late is missing.) */
const FOLLOW = "https://www.icann.org/privacy/policy";
/** The real pricing page with a monthly / annual toggle, chosen when the trial ran (16 December
 * 2026) and recorded with the result. Real pages change; a later run may need another page whose
 * Monthly control is a radio, tab or pressed button. */
const PRICING = {
  url: "https://buffer.com/pricing",
  step: { action: "click", role: "radio", name: "Monthly" } as Step,
  label: "Selected “Monthly”",
};

const request =
  "Use the browser to open IANA's page about example domains, follow its link to the privacy policy, then open " +
  PRICING.url +
  " and switch to monthly billing.";
const answer =
  "IANA's page on example domains links to ICANN's privacy policy [2]. The pricing page lists its plans with monthly billing selected [3].";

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
      throw Error("Browser web trial refused to allocate another machine");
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

const sessionCalls = (actions: readonly RunAction[]) =>
  actions.filter((action) => isSessionTool(action.tool));
const receiptOf = (action: RunAction | undefined) =>
  action?.state === "succeeded"
    ? browserReceipt.safeParse(action.receipt).data
    : undefined;
/** A failed call's message key, such as `forbidden` or `challenge`. */
const failureOf = (action: RunAction) => {
  const error = (action.result as { error?: unknown } | null)?.error;
  return (
    Object.entries(messages).find(([, text]) => text === error)?.[0] ??
    "unknown failure"
  );
};

/** The scripted model, driven by what the run holds: open the start page; follow the link by its
 * ref when the observation offered it (else by its address); open the pricing page and select
 * Monthly; then answer. A failed call moves on to the next page. */
async function decide(run: RunRow): Promise<Output> {
  const calls = sessionCalls(await getActions(run));
  const [first] = calls;
  if (!first) return [{ name: "browser_open", input: { url: START } }];
  if (calls.length === 1 && first.state === "succeeded") {
    const link = receiptOf(first)?.menu.links.find((l) => l.url === FOLLOW);
    return [
      {
        name: "browser_act",
        input: {
          session: first.id,
          from: 1,
          steps: [
            link
              ? { action: "follow", ref: link.ref }
              : { action: "follow", url: FOLLOW },
          ],
        },
      },
    ];
  }
  if (
    !calls.some(
      (call) =>
        call.tool === "browser_open" &&
        openInput.safeParse(call.input).data?.url === PRICING.url,
    )
  )
    return [
      {
        name: "browser_open",
        input: { url: PRICING.url, steps: [PRICING.step] },
      },
    ];
  return answer;
}

const count = (keys: readonly string[]) =>
  Object.fromEntries(
    [...new Set(keys)].map((key) => [
      key,
      keys.filter((other) => other === key).length,
    ]),
  );

/** What the record keeps of one call: public addresses, labels and sizes, never page text. */
function summary(
  call: RunAction,
  capture: SourceCapture | undefined,
  receipt: BrowserReceipt | undefined,
) {
  return {
    tool: call.tool,
    outcome: call.state === "succeeded" ? "succeeded" : failureOf(call),
    ...(capture
      ? {
          url: capture.url,
          location: capture.browserLocation,
          title: capture.title,
          state: capture.browserState,
          steps: capture.browserSteps,
          passageCharacters: capture.passage.length,
        }
      : {}),
    ...(receipt
      ? {
          documents: receipt.documents.map(
            ({ url, requested, hops, resources }) => ({
              url,
              requested,
              hops,
              resources,
            }),
          ),
          fetched: receipt.fetched,
          ...(receipt.stopped ? { stopped: receipt.stopped } : {}),
          controls: receipt.menu.controls.length,
          links: receipt.menu.links.length,
        }
      : {}),
  };
}

database("live browser sessions on real public pages", () => {
  setupTaskDatabase();
  afterAll(async () => {
    // Never leave a machine behind: remove any the guard admitted that no lookup confirmed gone.
    for (const name of live.names)
      if (!gone.has(name) && !(await removeSandbox(name, undefined, true)))
        console.warn("Browser web trial could not confirm removal of " + name);
    console.info(
      "Browser web trial",
      JSON.stringify({
        ...report,
        calls: live.calls,
        machines,
        failures,
        launches: live.names.length,
        requests: live.requests.length,
        // Public requests by host and by response status (redirects included).
        hosts: count(live.requests.map((r) => new URL(r.url).hostname)),
        statuses: count(live.requests.map((r) => String(r.status))),
      }),
    );
  }, 120_000);

  it("opens a real page, follows a cross-site link through a redirect, and selects monthly billing on a real pricing page", async () => {
    for (const name of ["POSTGRES_URL", "BLOB_READ_WRITE_TOKEN"])
      expect(
        process.env[name],
        "no production-style credentials in the environment",
      ).toBeUndefined();
    // No reader, search or model provider is configured: every page comes through the session's
    // own public fetches, which use no credits.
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

    report.pricing = PRICING.url;
    const t = await task(request, (_i, run) => decide(run));
    const started = Date.now();
    const settledCalls = async () =>
      sessionCalls(await getActions(t)).filter(
        (call) => call.state === "succeeded" || call.state === "failed",
      ).length;
    for (let n = 0; (await settledCalls()) < 3; n++) {
      expect(n, "advances before the third call settled").toBeLessThan(16);
      const step = await t.advance();
      if (step.state === "done") break;
      if (step.state === "sleep") await t.wake();
    }
    report.callsMs = Date.now() - started;
    const calls = sessionCalls(await getActions(t));
    const captures = await readSources(t);
    const outcomes = calls.map((call) =>
      summary(
        call,
        captures.find((capture) => capture.actionId === call.id),
        receiptOf(call),
      ),
    );
    report.outcomes = outcomes;
    // The task then answers from what it captured; its ending is recorded, not required.
    report.drain = await t.drain().then(
      () => "done",
      (error: unknown) => (error instanceof Error ? error.message : "failed"),
    );
    report.status = (await t.snapshot())?.status;

    // Whatever the pages did, every machine the trial created was removed and is gone, with no
    // intent left.
    expect(machines.map((machine) => machine.name)).toEqual(live.names);
    expect(live.removed).toEqual(live.names);
    expect(await intents()).toBe(0);
    for (const name of live.names) {
      expect(await settled(name), "the machine is deleted").toBe(404);
      gone.add(name);
    }
    report.removedAndGone = gone.size;

    expect(outcomes.map((call) => call.outcome)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
    expect(captures).toHaveLength(3);
    const [opened, followed, pricing] = captures as [
      SourceCapture,
      SourceCapture,
      SourceCapture,
    ];
    const receipts = calls.map(receiptOf) as BrowserReceipt[];
    for (const [i, capture] of captures.entries()) {
      // A public address the page itself showed, on the frozen document's origin.
      const location = publicUrl(capture.browserLocation ?? "");
      expect(location, "a public location").toBeTruthy();
      expect(location!.origin).toBe(new URL(capture.url).origin);
      expect(capture.passage.trim()).not.toBe("");
      const screenshot = await getChatRunScreenshotForUser(
        t.userId,
        t.id,
        capture.id,
      );
      expect(
        isVerifiedChatRunScreenshot(
          screenshot!.data,
          capture.screenshotDigest!,
        ),
        "a valid screenshot bound to its digest",
      ).toBe(true);
      // Each call fetched exactly its one new document over the public internet.
      expect(receipts[i]!.fetched.documents).toBe(1);
      expect(receipts[i]!.fetched.bytes).toBeGreaterThan(0);
    }
    // IANA's page on example domains was opened from the address asked for.
    expect(opened.browserSteps).toEqual([
      {
        label: expect.stringMatching(/^Opened the page/),
        url: opened.url,
      },
    ]);
    expect(receipts[0]!.documents[0]).toMatchObject({ requested: START });
    // The follow left IANA for another site, through IANA's redirect.
    expect(followed.browserSteps).toEqual([
      opened.browserSteps![0],
      { label: expect.stringMatching(/^Followed “.+”$/), url: followed.url },
    ]);
    expect(new URL(followed.url).hostname).not.toBe(
      new URL(opened.url).hostname,
    );
    expect(receipts[1]!.documents[1]).toMatchObject({
      requested: FOLLOW,
      url: followed.url,
    });
    expect(receipts[1]!.documents[1]!.hops).toBeGreaterThan(0);
    // Monthly was selected on the real pricing page and the observation confirmed it.
    expect(pricing.browserSteps).toEqual([
      { label: expect.stringMatching(/^Opened the page/), url: pricing.url },
      { label: PRICING.label },
    ]);
    expect(pricing.browserState).toBe("Monthly billing selected");
    expect(receipts[2]!.documents[0]).toMatchObject({ requested: PRICING.url });
    expect(live.names).toHaveLength(3);
  });
});
