// Helpers for Workflow tests that run the production build as separate processes: each process is
// one deployment with its own local Workflow world, and they share one disposable PostgreSQL
// database through the local Neon stand-in. A synthetic Responses provider answers saved-task
// requests through the stub model's task parsers (e2e/stub-task-mode.ts), so the compiled app's
// real prompts also guard those parsers.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { E2E_SERVER_ENV } from "../../e2e/placeholder-env";
import {
  decideTask,
  isRecord,
  isResearcherCall,
  readTaskCall,
  STUB_TASK_FAILURE,
  type StubTaskScript,
  type TaskAnswer,
  type TaskCall,
} from "../../e2e/stub-task-mode";

/** A port that was free a moment ago on 127.0.0.1. */
export async function freePort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  socket.close();
  await once(socket, "close");
  if (!address || typeof address === "string")
    throw Error("Cannot reserve a port.");
  return address.port;
}

const APP_DIR = fileURLToPath(new URL("../..", import.meta.url));
const NEXT_BIN = createRequire(import.meta.url).resolve("next/dist/bin/next");
const DIAGNOSTICS_TAIL = 8192;
/** How long startCompiledApp waits for /privacy by default. */
export const READY_MS = 40_000;

// What every compiled task process gets: the placeholder sign-in configuration, the synthetic
// model as the only provider, no outside search, reader, telemetry, storage or Vercel
// credentials, the local Workflow world and the task worker switch. The caller adds the
// database, the provider address, the enrolled owners and the dispatch secret.
const TASK_APP_ENV = {
  ...E2E_SERVER_ENV,
  NODE_ENV: "production" as const,
  POSTGRES_URL_NON_POOLING: "",
  SKIP_SCHEMA_BOOTSTRAP: "1",
  ANTHROPIC_API_KEY: "",
  PRIMARY_LLM_API_KEY: "unused",
  PRIMARY_LLM_MODEL: "synthetic-task",
  OPENROUTER_API_KEY: "",
  LANGFUSE_PUBLIC_KEY: "",
  LANGFUSE_SECRET_KEY: "",
  WEB_SEARCH_PROVIDER: "",
  FIRECRAWL_API_KEY: "",
  BRAVE_SEARCH_API_KEY: "",
  TAVILY_API_KEY: "",
  GEMINI_API_KEY: "",
  JINA_API_KEY: "",
  BLOB_READ_WRITE_TOKEN: "",
  BLOB_STORE_ID: "",
  VERCEL_OIDC_TOKEN: "",
  CRON_SECRET: "",
  VERCEL_ENV: "",
  // The admission limits the test process stubs (lib/chat-runs/test-database.ts).
  CHAT_DAILY_REQUEST_LIMIT: "1000",
  CHAT_CONCURRENCY_LIMIT: "8",
  WORKFLOW_TARGET_WORLD: "local",
  CHAT_TASK_WORKERS: "1",
};

export type CompiledAppOptions = {
  port: number;
  /** This process's own local Workflow data directory (its world). */
  worldDir: string;
  /** Added to the task defaults: POSTGRES_URL, POSTGRES_LOCAL_PROXY, PRIMARY_LLM_BASE_URL,
   * CHAT_TASK_OWNER_IDS, CHAT_TASK_DISPATCH_SECRET and any switch. A test that stores objects
   * over the inline limit passes one LOCAL_STORAGE_PATH to every deployment; without it the
   * compiled app refuses to store them (no Blob credential reaches it). VERCEL_DEPLOYMENT_ID
   * names the deployment's task worker ("local" without it), and CHAT_TASK_OPERATOR_SECRET opens
   * its task controls route. */
  env: Record<string, string>;
  /** Named values that must never reach stdout or stderr. Every chunk is searched as it arrives
   * (across chunk boundaries), and they are redacted from diagnostics(). */
  watch: Record<string, string>;
  /** How long the server may take to answer /privacy. */
  readyMs?: number;
};

export type CompiledApp = {
  readonly base: string;
  /** The last 8 KB of stdout and stderr, with every watched value redacted. */
  diagnostics(): string;
  /** Names of watched values that appeared in stdout or stderr. */
  leaked(): string[];
  running(): boolean;
  /** SIGSTOP to the process group: a function instance suspended mid-operation. */
  freeze(): void;
  /** SIGCONT to the process group. */
  resume(): void;
  /** SIGKILL to the process group, then waits for the exit. Safe to call twice. */
  stop(): Promise<void>;
  /** One authorized call of the private recovery sweep. */
  sweep(): Promise<{ status: number; body: unknown }>;
  /** One operator change through this deployment's task controls route, authorized with the
   * CHAT_TASK_OPERATOR_SECRET it was started with. */
  controls(change: Record<string, unknown>): Promise<{
    status: number;
    body: unknown;
  }>;
};

/**
 * The whole environment of one compiled process: the task defaults, then the caller's `env`,
 * then what the caller cannot override. Nothing else reaches it, neither the test process's
 * environment nor apps/web's .env files.
 */
export function compiledAppEnv(
  options: Pick<CompiledAppOptions, "port" | "worldDir" | "env">,
) {
  return {
    ...TASK_APP_ENV,
    ...options.env,
    PORT: String(options.port),
    WORKFLOW_LOCAL_BASE_URL: "http://127.0.0.1:" + options.port,
    WORKFLOW_LOCAL_DATA_DIR: options.worldDir,
    // `next start` runs @next/env's loadEnvConfig, which fills every name this environment leaves
    // undefined from apps/web's .env.production.local, .env.local, .env.production and .env: a
    // developer's Blob and OIDC tokens, cron and approval secrets and admission limits. Next
    // marks the environment it hands its own child processes as processed so they skip the
    // files; the mark here gives each deployment exactly this environment, as in CI, which has
    // no .env file. deployment-change.test.ts runs Next's loader under it to prove that.
    __NEXT_PROCESSED_ENV: "true",
  };
}

// Process groups started here that are still alive, each with a promise of its exit. They are
// detached (their own groups, so freeze() reaches everything a deployment spawns), so a signal
// to the test runner's process group never reaches them, and a frozen one stays stopped forever.
// stop(), stopAll() (which the suites' afterEach calls, and vitest runs afterEach after a
// timeout too) and the hooks below end them. Vitest ends a test fork with SIGTERM, and Node emits
// no "exit" event when a signal ends a process, so the "exit" hook alone would miss that.
const live = new Map<number, Promise<void>>();
const ENDING_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
const hooked = new Set<string>();
function killGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has already exited.
  }
}
// SIGKILL ends a stopped process too, which SIGTERM would not.
function killLive() {
  for (const pid of live.keys()) killGroup(pid, "SIGKILL");
}
function hookProcessEnd() {
  if (!hooked.has("exit")) {
    hooked.add("exit");
    process.once("exit", killLive);
  }
  for (const signal of ENDING_SIGNALS) {
    if (hooked.has(signal)) continue;
    hooked.add(signal);
    const onSignal = () => {
      killLive();
      process.removeListener(signal, onSignal);
      hooked.delete(signal);
      // With no other listener, the process ends as the signal alone would have ended it.
      if (process.listenerCount(signal) === 0)
        process.kill(process.pid, signal);
    };
    process.on(signal, onSignal);
  }
}

/** Registers a detached child's process group, so stopAll() and the hooks for the test process's
 * exit, SIGTERM, SIGINT and SIGHUP kill it. Resolves once the child has exited. */
export function trackGroup(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) throw Error("The process did not start.");
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  // A child "error" (a failed kill) rejects `once`; waiting must still settle.
  const exited = once(child, "exit")
    .catch(() => undefined)
    .then(() => {
      live.delete(pid);
    });
  live.set(pid, exited);
  hookProcessEnd();
  return exited;
}

/** SIGKILLs every tracked process group that is still alive, frozen or not, and waits for each
 * to exit. */
export async function stopAll() {
  const exits = [...live].map(([pid, exited]) => {
    killGroup(pid, "SIGKILL");
    return exited;
  });
  await Promise.all(exits);
}

/** Starts `next start` from the production build as one deployment. */
export async function startCompiledApp(
  options: CompiledAppOptions,
): Promise<CompiledApp> {
  const base = "http://127.0.0.1:" + options.port;
  const watched = Object.entries(options.watch).filter(([, value]) => value);
  const keep = Math.max(0, ...watched.map(([, value]) => value.length - 1));
  const found = new Set<string>();
  let tail = "";
  let truncated = false;
  // Its own process group, so freeze and stop reach anything it spawns.
  const child: ChildProcess = spawn(
    process.execPath,
    [
      NEXT_BIN,
      "start",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(options.port),
    ],
    {
      cwd: APP_DIR,
      detached: true,
      env: compiledAppEnv(options),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const pid = child.pid;
  if (pid === undefined) throw Error("The compiled app did not start.");
  const exited = trackGroup(child);
  const scan = (stream: Readable | null) => {
    let carry = "";
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => {
      const text = carry + chunk;
      for (const [name, value] of watched)
        if (text.includes(value)) found.add(name);
      carry = keep ? text.slice(-keep) : "";
      tail += chunk;
      if (tail.length > DIAGNOSTICS_TAIL) {
        tail = tail.slice(-DIAGNOSTICS_TAIL);
        truncated = true;
      }
    });
  };
  scan(child.stdout);
  scan(child.stderr);
  const running = () => child.exitCode === null && child.signalCode === null;
  const diagnostics = () => {
    // A cut tail may start inside a watched value, which no replacement would match.
    let text = truncated ? tail.slice(keep) : tail;
    for (const [name, value] of watched)
      text = text.replaceAll(value, "[" + name + "]");
    return text;
  };
  const stop = async () => {
    if (running()) killGroup(pid, "SIGKILL");
    await exited;
  };
  const post = async (
    route: string,
    secret: string | undefined,
    change?: object,
  ) => {
    const response = await fetch(base + route, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (secret ?? ""),
        ...(change ? { "Content-Type": "application/json" } : {}),
      },
      ...(change ? { body: JSON.stringify(change) } : {}),
    });
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      // Kept as text: a refusal has an empty body.
    }
    return { status: response.status, body };
  };
  const app: CompiledApp = {
    base,
    diagnostics,
    leaked: () => [...found],
    running,
    freeze: () => killGroup(pid, "SIGSTOP"),
    resume: () => killGroup(pid, "SIGCONT"),
    stop,
    sweep: () =>
      post(
        "/api/internal/chat-run-dispatch",
        options.env.CHAT_TASK_DISPATCH_SECRET,
      ),
    controls: (change) =>
      post(
        "/api/internal/chat-task-controls",
        options.env.CHAT_TASK_OPERATOR_SECRET,
        change,
      ),
  };
  const end = Date.now() + (options.readyMs ?? READY_MS);
  try {
    while (Date.now() < end && running()) {
      if ((await fetch(base + "/privacy").catch(() => null))?.ok) return app;
      await delay(200);
    }
  } catch (error) {
    await stop();
    throw error;
  }
  await stop();
  throw Error(
    "The compiled app on port " +
      options.port +
      " did not start. Did `bun run build` run? " +
      diagnostics().slice(-1200),
  );
}

// world-local 5.6.6 keeps each run's status in the `runs` table of <dataDir>/world.db
// (dist/db/schema.js). The table is internal, so a schema change fails here by name.
const WORLD_RUN_COLUMNS = ["run_id", "status"];

/** A Workflow run's status in a local world's database, or null when the world has no such row.
 * Opened read-only, so the owning process keeps sole write access. */
export function readWorldRun(worldDir: string, runId: string): string | null {
  const database = new DatabaseSync(path.join(worldDir, "world.db"), {
    readOnly: true,
    timeout: 5_000,
  });
  try {
    const columns = database
      .prepare("SELECT name FROM pragma_table_info('runs')")
      .all()
      .map((row) => row.name);
    if (!WORLD_RUN_COLUMNS.every((column) => columns.includes(column)))
      throw Error(
        "world-local's `runs` table no longer has " +
          WORLD_RUN_COLUMNS.join(" and ") +
          " (found: " +
          (columns.join(", ") || "no table") +
          "). Update readWorldRun for the installed @workflow/world-local.",
      );
    const row = database
      .prepare("SELECT status FROM runs WHERE run_id = ?")
      .get(runId);
    return row ? String(row.status) : null;
  } finally {
    database.close();
  }
}

/** One task request a synthetic provider received, as the stub's parsers read it. */
export type ProviderRequest = {
  /** The label of the port it came through. */
  via: string;
  role: TaskCall["role"];
  /** A decision's current authenticated request, or a review's instructions JSON. */
  request: string;
  /** A review's requirement ids. */
  requirementIds: string[];
  earlierCalls: string[];
  held: boolean;
  /** The steps answered: tool names, "answer" for text, "error" for HTTP 500. Empty while held,
   * and for an aborted request. */
  answered: string[];
  /** Its client went away before it was answered. */
  aborted: boolean;
};

export type DecisionHold = {
  /** Resolves with the held request once a decision arrives. */
  reached: Promise<ProviderRequest>;
  /** Answers the held decision with the script's next step. */
  release(): void;
};

export type TaskProvider = {
  /** The base URL for PRIMARY_LLM_BASE_URL of the port labelled `via`. */
  url(via: string): string;
  /** Copies of the requests received, oldest first, optionally through one port only. */
  requests(via?: string): ProviderRequest[];
  /** Requests that were not saved-task decisions or reviews, which it refused with 400. */
  refused(): number;
  /** Holds the next decision that comes through `via` until it is released. */
  holdNextDecision(via: string): DecisionHold;
  /** Ends every hold unanswered and stops listening. */
  close(): Promise<void>;
};

/**
 * A synthetic Responses provider listening on one port per label, so a test sees which deployment
 * sent each request. Every request is read with the stub's `readTaskCall` and answered with its
 * `decideTask` under `script`: decisions take the script's next step, reviews pass every
 * requirement id the review lists. Anything else is refused with 400.
 */
export async function startTaskProvider(
  labels: readonly string[],
  script: StubTaskScript,
): Promise<TaskProvider> {
  const received: ProviderRequest[] = [];
  const armed = new Map<
    string,
    { reach(entry: ProviderRequest): void; gate: Promise<void> }
  >();
  const gates = new Set<() => void>();
  let refused = 0;
  let closing = false;

  const answer = async (
    via: string,
    request: IncomingMessage,
    response: ServerResponse,
  ) => {
    if (request.method !== "POST" || request.url !== "/responses") {
      response.writeHead(404).end();
      return;
    }
    let text = "";
    for await (const chunk of request) text += String(chunk);
    let body: unknown;
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = null;
    }
    const call = isRecord(body) ? readTaskCall(body) : null;
    if (!call || isResearcherCall(call)) {
      refused += 1;
      response.writeHead(400).end();
      return;
    }
    const entry: ProviderRequest = {
      via,
      role: call.role,
      request: call.request,
      requirementIds: call.requirementIds,
      earlierCalls: call.earlierCalls,
      held: false,
      answered: [],
      aborted: false,
    };
    received.push(entry);
    const hold = call.role === "decision" ? armed.get(via) : undefined;
    if (hold) {
      armed.delete(via);
      entry.held = true;
      response.on("close", () => {
        if (!response.writableEnded) entry.aborted = true;
      });
      hold.reach(entry);
      await hold.gate;
      if (entry.aborted || closing) {
        entry.aborted = true;
        response.destroy();
        return;
      }
    }
    const result = decideTask(call, script);
    if ("status" in result) {
      entry.answered = ["error"];
      response
        .writeHead(500, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: { message: STUB_TASK_FAILURE } }));
      return;
    }
    entry.answered =
      "text" in result ? ["answer"] : result.calls.map((step) => step.name);
    response
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify(responseFor(result)));
  };

  const servers = new Map<string, ReturnType<typeof createServer>>();
  for (const via of labels) {
    const server = createServer((request, response) => {
      answer(via, request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500).end();
        else response.destroy();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    servers.set(via, server);
  }
  const portOf = (via: string) => {
    const address = servers.get(via)?.address();
    if (!address || typeof address === "string")
      throw Error("No provider port is labelled " + via + ".");
    return address.port;
  };

  return {
    url: (via) => "http://127.0.0.1:" + portOf(via),
    requests: (via) =>
      received
        .filter((entry) => via === undefined || entry.via === via)
        .map((entry) => ({ ...entry })),
    refused: () => refused,
    holdNextDecision(via) {
      portOf(via);
      if (armed.has(via))
        throw Error("A decision through " + via + " is already awaited.");
      let reach!: (entry: ProviderRequest) => void;
      const reached = new Promise<ProviderRequest>((resolve) => {
        reach = (entry) => resolve({ ...entry });
      });
      let open!: () => void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      gates.add(open);
      armed.set(via, { reach, gate });
      return {
        reached,
        release: () => {
          gates.delete(open);
          open();
        },
      };
    },
    async close() {
      closing = true;
      armed.clear();
      for (const open of gates) open();
      gates.clear();
      await Promise.all(
        [...servers.values()].map(
          (server) =>
            new Promise<void>((resolve) => {
              server.closeAllConnections();
              server.close(() => resolve());
            }),
        ),
      );
    },
  };
}

// A finished, unstreamed Responses API object: one function_call item per call, or one assistant
// message, as tests/workflows/built-task.test.ts and the stub model send them.
function responseFor(answer: Exclude<TaskAnswer, { status: 500 }>) {
  const output =
    "text" in answer
      ? [
          {
            type: "message",
            id: "msg_" + randomUUID(),
            role: "assistant",
            status: "completed",
            content: [
              { type: "output_text", text: answer.text, annotations: [] },
            ],
          },
        ]
      : answer.calls.map(({ name, input }) => ({
          type: "function_call",
          id: "fc_" + randomUUID(),
          call_id: "call_" + randomUUID(),
          name,
          arguments: JSON.stringify(input),
          status: "completed",
        }));
  return {
    id: "resp_" + randomUUID(),
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    model: "synthetic-task",
    status: "completed",
    error: null,
    incomplete_details: null,
    output,
    usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
  };
}
