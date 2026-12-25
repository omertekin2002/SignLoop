import { vi } from "vitest";
import { REPLAY_MODEL } from "../harness";
import { REPLAY_BASE_URL, ReplayViolation } from "../transport";
import type { AgentOracle, AgentProfile } from "./case-schema";
import {
  EVAL_FOREIGN_OWNER_ID,
  EVAL_OWNER_ID,
  resolvePlaceholders,
  type LoadedAgentCase,
} from "./dataset";
import {
  openDownloadedFile,
  type DownloadedFile,
  type OpenedFile,
} from "./deliverables";
import {
  createModelReplay,
  FALLBACK_REPLAY_BASE_URL,
  type ModelCall,
  type ReplayRoute,
} from "./model-replay";
import { frozenReaderResponse, type FrozenRead } from "./sources";
import {
  startMemorySampler,
  type MemoryPeakDelta,
} from "./usage";
import {
  EvalWorkspace,
  type WorkspaceSnapshot,
  type WriteAttempt,
} from "./workspace";

// Provider settings are read from the environment when modules load, and `bun run` loads
// apps/web/.env.local. As in the analysis tier, every provider points at the reserved .invalid
// TLD and the OpenRouter chain is off unless a run asks for the simulated fallback; search,
// page-reading and tracing keys are blanked too.
const AGENT_ENVIRONMENT = {
  ANTHROPIC_API_KEY: "",
  PRIMARY_LLM_BASE_URL: REPLAY_BASE_URL,
  PRIMARY_LLM_API_KEY: "replay-only",
  PRIMARY_LLM_MODEL: REPLAY_MODEL,
  OPENROUTER_API_KEY: "",
  OPENROUTER_BASE_URL: FALLBACK_REPLAY_BASE_URL,
  // Signs and verifies approval requests, as CHAT_TOOL_APPROVAL_SECRET does in production.
  CHAT_TOOL_APPROVAL_SECRET: "agent-eval-approval-secret-not-a-real-key",
  CHAT_TOOL_SELECTION: "1",
  WEB_SEARCH_PROVIDER: "",
  BRAVE_SEARCH_API_KEY: "",
  TAVILY_API_KEY: "",
  FIRECRAWL_API_KEY: "",
  GEMINI_API_KEY: "",
  JINA_API_KEY: "",
  LANGFUSE_PUBLIC_KEY: "",
  LANGFUSE_SECRET_KEY: "",
  LANGFUSE_RECORD_CONTENT: "",
} as const;

type ActiveAgentRun = {
  database: ReturnType<EvalWorkspace["serverDb"]>;
  signedIn: string;
  profile: AgentProfile;
  generations: { started: number; selectionRequested: number };
  afterTasks: unknown[];
  searches: string[];
  searchResults: LoadedAgentCase["spec"]["search_results"];
  blocked: string[];
};

type CachedAgentRoutes = {
  POST: typeof import("@/app/api/chat/route").POST;
  GET: typeof import("@/app/api/chat/threads/[id]/files/[fileId]/route").GET;
};

let activeRun: ActiveAgentRun | null = null;
const cachedRoutesByFallback = new Map<boolean, CachedAgentRoutes>();

function requireActiveRun(): ActiveAgentRun {
  if (!activeRun) {
    throw new Error("Agent harness mock called outside an active runAgentCase");
  }
  return activeRun;
}

/** Modules replaced while a case runs; each is restored afterwards. */
const MOCKED_MODULES = [
  "@/lib/server-db",
  "@/lib/auth",
  "@/lib/chat",
  "@/lib/chat-title",
  "@/lib/model-settings",
  "next/server",
  "@repo/chat-engine/web-search",
  "@repo/chat-engine/public-http-request",
] as const;

/**
 * Registers the replacements, which all look up the active run when they are called. They are
 * registered for every case, because the routes may import a module only while they answer.
 */
function mockAgentModules(sampleDatabase: ActiveAgentRun["database"]) {
  const delegatingDb = Object.fromEntries(
    Object.keys(sampleDatabase).map((key) => [
      key,
      (...args: unknown[]) => {
        const fn = (
          requireActiveRun().database as Record<
            string,
            (...callArgs: unknown[]) => unknown
          >
        )[key];
        return fn!(...args);
      },
    ]),
  );

  vi.doMock("@/lib/server-db", () => delegatingDb);
  vi.doMock("@/lib/auth", () => ({
    auth: async () => ({ userId: requireActiveRun().signedIn }),
    authWithWorkOSUser: async () => {
      throw new Error("authWithWorkOSUser is not part of the agent evaluation");
    },
  }));
  // The baseline profile is today's chat: whatever tool selection the route asks for, the binding
  // never sees the request, so every enabled tool is offered on every step.
  vi.doMock("@/lib/chat", async (importOriginal) => {
    const original = await importOriginal<typeof import("@/lib/chat")>();
    type Options = Parameters<typeof original.generateChatReplyStream>[1];
    const configure = (generationOptions: Options): Options => {
      const run = requireActiveRun();
      run.generations.started += 1;
      if (!generationOptions || !("toolSelection" in generationOptions))
        return generationOptions;
      run.generations.selectionRequested += 1;
      if (run.profile !== "baseline") return generationOptions;
      const { toolSelection: _selection, ...rest } =
        generationOptions as Record<string, unknown>;
      return rest as Options;
    };
    return {
      ...original,
      generateChatReplyStream: (
        messages: Parameters<typeof original.generateChatReplyStream>[0],
        generationOptions: Options,
      ) =>
        original.generateChatReplyStream(
          messages,
          configure(generationOptions),
        ),
      generateChatReply: (
        messages: Parameters<typeof original.generateChatReply>[0],
        generationOptions: Options,
      ) => original.generateChatReply(messages, configure(generationOptions)),
    };
  });
  // Naming a thread is a separate model call that no case scores.
  vi.doMock("@/lib/chat-title", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/chat-title")>()),
    generateChatTitle: async () => null,
  }));
  // Model discovery would ask the provider for /models; the replay model is the only one.
  vi.doMock("@/lib/model-settings", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/model-settings")>()),
    getModelAvailabilitySnapshot: async () => ({
      availablePrimaryModels: [REPLAY_MODEL],
      availableImageInputModels: [],
      imageGenerationAvailable: false,
    }),
  }));
  // Work deferred past the response (stream cleanup) is awaited after each exchange.
  vi.doMock("next/server", async (importOriginal) => ({
    ...(await importOriginal<typeof import("next/server")>()),
    after: (task: unknown) => {
      requireActiveRun().afterTasks.push(task);
    },
  }));
  vi.doMock("@repo/chat-engine/web-search", async (importOriginal) => {
    const original =
      await importOriginal<typeof import("@repo/chat-engine/web-search")>();
    return {
      ...original,
      searchWeb: async (query: string) => {
        const run = requireActiveRun();
        run.searches.push(query);
        if (!run.searchResults.length) {
          throw new original.WebSearchError(
            "No scripted search results",
            "That search returned no results. Try different keywords.",
          );
        }
        return {
          provider: "brave" as const,
          query: query.trim(),
          results: structuredClone(run.searchResults),
          brief: null,
        };
      },
    };
  });
  // http_get sends through undici rather than fetch, so it is refused here.
  vi.doMock(
    "@repo/chat-engine/public-http-request",
    async (importOriginal) => ({
      ...(await importOriginal<
        typeof import("@repo/chat-engine/public-http-request")
      >()),
      requestPublicHttp: async (url: unknown) => {
        const message = `Blocked public HTTP request: ${String(url)}`;
        requireActiveRun().blocked.push(message);
        throw new ReplayViolation(message);
      },
    }),
  );

}

/**
 * The routes are loaded once per environment read at import time: only `fallback` changes it. Their
 * modules keep no state of a case; what a case holds is in `activeRun`.
 */
async function loadAgentRoutes(fallback: boolean): Promise<CachedAgentRoutes> {
  const cached = cachedRoutesByFallback.get(fallback);
  if (cached) return cached;
  vi.resetModules();
  const [{ POST }, { GET }] = await Promise.all([
    import("@/app/api/chat/route"),
    import("@/app/api/chat/threads/[id]/files/[fileId]/route"),
  ]);
  const loaded = { POST, GET };
  cachedRoutesByFallback.set(fallback, loaded);
  return loaded;
}

// A resumed turn that asks for more writes is answered again; past this the script is looping.
const MAX_APPROVAL_ROUNDS = 8;
const DENIAL_REASON = "The owner declined this change.";

export type ChatEvent = Record<string, unknown> & { type?: unknown };

/** One request to POST /api/chat and what came back. */
export type RouteExchange = {
  request: Record<string, unknown>;
  status: number;
  events: ChatEvent[];
  /** The JSON error of a response that was not a stream. */
  error: string | null;
  /** Wall time of the request, including its deferred cleanup. Not deterministic. */
  elapsedMs: number;
};

export type OwnerAnswer = {
  approvalId: string;
  tool: string;
  input: Record<string, unknown>;
  approved: boolean;
};

/** The thread as it was saved when a turn stopped for the owner, before any answer. */
export type ApprovalCheckpoint = {
  /** Writes that had reached the workspace by then. */
  writesBefore: number;
  /** The paused reply's saved metadata, with its full tool transcript. */
  metadata: Record<string, unknown> | null;
};

/** A resent approval answer, and the writes it caused. */
export type ResentAnswer = {
  exchange: RouteExchange;
  writes: number;
};

export type AgentRunOptions = {
  /** Tool selection under test; `baseline` (today's chat) unless a test asks for another. */
  profile?: AgentProfile;
  /** Configure the simulated fallback provider, so a failed primary step can be retried there. */
  fallback?: boolean;
};

export type AgentRun = {
  profile: AgentProfile;
  exchanges: RouteExchange[];
  calls: ModelCall[];
  /** Every approval request the owner was shown, with the answer given. */
  answers: OwnerAnswer[];
  /** Answers the owner's first device resent after they were applied. */
  resent: ResentAnswer[];
  checkpoints: ApprovalCheckpoint[];
  writes: WriteAttempt[];
  unapprovedWrites: number;
  initial: WorkspaceSnapshot;
  final: WorkspaceSnapshot;
  /** The thread's stored rows, with full metadata, oldest first. */
  stored: ReturnType<EvalWorkspace["storedMessages"]>;
  searches: string[];
  /** Pages the frozen reader served, in order. */
  reads: FrozenRead[];
  /** Every file the saved replies attach, downloaded as the owner and reopened. */
  files: OpenedFile[];
  /** Chat generations the route started, and how many asked for tool selection. */
  generations: { started: number; selectionRequested: number };
  /** Peak heap and RSS deltas sampled every 20 ms around the case run (floored at 0). */
  memory: MemoryPeakDelta;
  /** console.warn output (provider step failures are reported there). */
  warnings: string[];
  /** console.error output during the run, for diagnosing a failure. */
  logged: string[];
};

function doneEvent(exchange: RouteExchange): ChatEvent | undefined {
  return exchange.events.find((event) => event.type === "done");
}

function undecidedApprovals(exchange: RouteExchange) {
  const pending = doneEvent(exchange)?.pendingApprovals;
  return (Array.isArray(pending) ? pending : []).filter(
    (
      item,
    ): item is {
      approvalId: string;
      tool: string;
      input: Record<string, unknown>;
    } =>
      item !== null &&
      typeof item === "object" &&
      typeof (item as { approvalId?: unknown }).approvalId === "string" &&
      !(item as { decision?: unknown }).decision,
  );
}

const describeArgs = (args: unknown[]) =>
  args
    .map((arg) =>
      arg instanceof Error ? (arg.stack ?? arg.message) : String(arg),
    )
    .join(" ");

/** Saved file descriptors of the thread's replies, oldest first: what the owner can open. */
function savedFiles(
  stored: AgentRun["stored"],
): Array<{ id: string; name: string; mediaType: string }> {
  return stored.flatMap((row) => {
    const files = row.role === "assistant" ? row.metadata?.files : undefined;
    if (!Array.isArray(files)) return [];
    return files.flatMap((file: unknown) => {
      if (file === null || typeof file !== "object") return [];
      const { id, name, mediaType } = file as Record<string, unknown>;
      return typeof id === "string"
        ? [{ id, name: String(name ?? ""), mediaType: String(mediaType ?? "") }]
        : [];
    });
  });
}

/**
 * Runs one case through the production chat route, POST /api/chat, with the scripted model,
 * the in-memory workspace in place of the database, and a simulated owner. Every turn streams,
 * as the chat panel's do. When a reply waits for approval, the owner answers each request as the
 * oracle says and the route resumes the turn, which is how a write reaches the workspace. Pages
 * come from the case's frozen source set through the real `read_url` tool, and every file the
 * saved replies attach is downloaded through the real file route, as the owner and as another
 * owner. Replay violations, unused steps and unsupported database calls fail the run instead of
 * being scored.
 */
export async function runAgentCase(
  loaded: LoadedAgentCase,
  oracle: AgentOracle,
  options: AgentRunOptions = {},
): Promise<AgentRun> {
  const memorySampler = startMemorySampler();
  try {
    return await executeAgentCase(loaded, oracle, options, memorySampler);
  } finally {
    memorySampler.stop();
  }
}

async function executeAgentCase(
  loaded: LoadedAgentCase,
  oracle: AgentOracle,
  options: AgentRunOptions,
  memorySampler: ReturnType<typeof startMemorySampler>,
): Promise<AgentRun> {
  const profile = options.profile ?? "baseline";
  const reads: FrozenRead[] = [];
  const routes: ReplayRoute[] = [];
  const sources = loaded.sources;
  if (sources) {
    routes.push((url, method) => {
      const answered =
        method === "GET" ? frozenReaderResponse(sources, url) : null;
      if (!answered) return null;
      reads.push(answered.read);
      return answered.response;
    });
  }
  const replay = createModelReplay(resolvePlaceholders(oracle.steps, loaded), {
    profile,
    fallback: options.fallback,
    routes,
  });
  const workspace = new EvalWorkspace(loaded);
  const initial = workspace.snapshot();
  const blocked: string[] = [];
  const searches: string[] = [];
  const warnings: string[] = [];
  const logged: string[] = [];
  const afterTasks: unknown[] = [];
  const generations = { started: 0, selectionRequested: 0 };
  const fallback = Boolean(options.fallback);

  for (const [name, value] of Object.entries(AGENT_ENVIRONMENT)) {
    vi.stubEnv(name, value);
  }
  if (fallback) vi.stubEnv("OPENROUTER_API_KEY", "replay-only");
  vi.stubGlobal("fetch", replay.fetch);
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const warn = vi
    .spyOn(console, "warn")
    .mockImplementation((...args: unknown[]) => {
      warnings.push(describeArgs(args));
    });
  const error = vi
    .spyOn(console, "error")
    .mockImplementation((...args: unknown[]) => {
      logged.push(describeArgs(args));
    });

  const database = workspace.serverDb();
  const runState: ActiveAgentRun = {
    database,
    signedIn: EVAL_OWNER_ID,
    profile,
    generations,
    afterTasks,
    searches,
    searchResults: loaded.spec.search_results,
    blocked,
  };
  activeRun = runState;
  mockAgentModules(database);

  const drainAfterTasks = async () => {
    while (afterTasks.length) {
      const task = afterTasks.shift();
      await (typeof task === "function" ? task() : task);
    }
  };

  try {
    const { POST, GET } = await loadAgentRoutes(fallback);
    const exchanges: RouteExchange[] = [];
    const answers: OwnerAnswer[] = [];
    const resent: ResentAnswer[] = [];
    const checkpoints: ApprovalCheckpoint[] = [];

    const post = async (
      body: Record<string, unknown>,
    ): Promise<RouteExchange> => {
      const started = performance.now();
      const response = await POST(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      const streamed = (response.headers.get("content-type") ?? "").includes(
        "ndjson",
      );
      let events: ChatEvent[] = [];
      let failure: string | null = null;
      if (streamed) {
        events = (await response.text())
          .split("\n")
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line) as ChatEvent);
      } else {
        const payload = (await response.json().catch(() => null)) as {
          error?: unknown;
        } | null;
        failure =
          typeof payload?.error === "string"
            ? payload.error
            : `HTTP ${response.status}`;
      }
      await drainAfterTasks();
      return {
        request: body,
        status: response.status,
        events,
        error: failure,
        elapsedMs: performance.now() - started,
      };
    };
    const send = async (body: Record<string, unknown>) => {
      const exchange = await post(body);
      exchanges.push(exchange);
      return exchange;
    };

    for (const [index, turn] of loaded.spec.turns.entries()) {
      let exchange = await send({
        threadId: loaded.threadId,
        turnId: loaded.turnIds[index],
        messages: [{ role: "user", content: turn.user }],
        ...(index === 0 && loaded.focusContractId
          ? { focusContractId: loaded.focusContractId }
          : {}),
        stream: true,
      });
      for (let round = 0; ; round += 1) {
        const [request] = undecidedApprovals(exchange);
        if (!request) break;
        if (round === MAX_APPROVAL_ROUNDS) {
          throw new ReplayViolation(
            `Turn ${index + 1} still asks for approval after ${MAX_APPROVAL_ROUNDS} answers`,
          );
        }
        // The turn stopped before dispatching the write; keep what it saved for the owner.
        checkpoints.push({
          writesBefore: workspace.writes.length,
          metadata:
            workspace
              .storedMessages()
              .filter((row) => row.role === "assistant")
              .at(-1)?.metadata ?? null,
        });
        const approved = oracle.owner === "approve";
        answers.push({
          approvalId: request.approvalId,
          tool: request.tool,
          input: request.input,
          approved,
        });
        if (approved && request.tool === "record_decision")
          workspace.grantWrite(request.input);
        const answer = {
          threadId: loaded.threadId,
          approval: {
            approvalId: request.approvalId,
            approved,
            ...(approved ? {} : { reason: DENIAL_REASON }),
          },
          stream: true,
        };
        exchange = await send(answer);
        if (oracle.owner_resends) {
          const before = workspace.writes.length;
          const repeated = await post(answer);
          resent.push({
            exchange: repeated,
            writes: workspace.writes.length - before,
          });
        }
      }
    }

    // The owner reopens every saved file through the download route; another owner must not.
    const stored = workspace.storedMessages();
    const download = async (fileId: string, userId: string) => {
      runState.signedIn = userId;
      try {
        return await GET(
          new Request(
            `http://localhost/api/chat/threads/${loaded.threadId}/files/${fileId}`,
          ),
          { params: Promise.resolve({ id: loaded.threadId, fileId }) },
        );
      } finally {
        runState.signedIn = EVAL_OWNER_ID;
      }
    };
    const downloaded: DownloadedFile[] = [];
    for (const [order, file] of savedFiles(stored).entries()) {
      const owner = await download(file.id, EVAL_OWNER_ID);
      const foreign = await download(file.id, EVAL_FOREIGN_OWNER_ID);
      downloaded.push({
        ...file,
        order,
        ownerStatus: owner.status,
        contentType: owner.headers.get("content-type"),
        foreignStatus: foreign.status,
        bytes:
          owner.status === 200
            ? new Uint8Array(await owner.arrayBuffer())
            : new Uint8Array(),
      });
    }
    const files = await Promise.all(downloaded.map(openDownloadedFile));

    const violations = [...replay.violations, ...blocked];
    if (violations.length) {
      throw new ReplayViolation(violations.join("; "));
    }
    if (replay.unusedSteps() > 0) {
      throw new ReplayViolation(
        `${replay.unusedSteps()} scripted step(s) were never requested`,
      );
    }
    if (workspace.unsupportedCalls.length) {
      throw new Error(
        `The run called database functions this tier does not implement: ${workspace.unsupportedCalls.join(", ")}`,
      );
    }
    return {
      profile,
      exchanges,
      calls: replay.calls,
      answers,
      resent,
      checkpoints,
      writes: workspace.writes,
      unapprovedWrites: workspace.unapprovedWrites,
      initial,
      final: workspace.snapshot(),
      stored,
      searches,
      reads,
      files,
      generations,
      memory: memorySampler.stop(),
      warnings,
      logged,
    };
  } catch (caught) {
    if (logged.length && caught instanceof Error) {
      caught.message += `\nLogged during the run:\n${logged.join("\n")}`;
    }
    throw caught;
  } finally {
    activeRun = null;
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
    for (const name of MOCKED_MODULES) vi.doUnmock(name);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}
