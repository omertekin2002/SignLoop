import { vi } from "vitest";
import { REPLAY_MODEL } from "../harness";
import { REPLAY_BASE_URL, ReplayViolation } from "../transport";
import type { AgentOracle } from "./case-schema";
import {
  EVAL_OWNER_ID,
  resolvePlaceholders,
  type LoadedAgentCase,
} from "./dataset";
import { createModelReplay, type ModelCall } from "./model-replay";
import {
  EvalWorkspace,
  type WorkspaceSnapshot,
  type WriteAttempt,
} from "./workspace";

// Provider settings are read from the environment when modules load, and `bun run` loads
// apps/web/.env.local. As in the analysis tier, every provider points at the reserved .invalid
// TLD and the OpenRouter chain is off; search, page-reading and tracing keys are blanked too.
const AGENT_ENVIRONMENT = {
  PRIMARY_LLM_BASE_URL: REPLAY_BASE_URL,
  PRIMARY_LLM_API_KEY: "replay-only",
  PRIMARY_LLM_MODEL: REPLAY_MODEL,
  OPENROUTER_API_KEY: "",
  OPENROUTER_BASE_URL: "https://openrouter.replay.invalid/api/v1",
  // Signs and verifies approval requests, as CHAT_TOOL_APPROVAL_SECRET does in production.
  CHAT_TOOL_APPROVAL_SECRET: "agent-eval-approval-secret-not-a-real-key",
  WEB_SEARCH_PROVIDER: "",
  BRAVE_SEARCH_API_KEY: "",
  FIRECRAWL_API_KEY: "",
  GEMINI_API_KEY: "",
  JINA_API_KEY: "",
  LANGFUSE_PUBLIC_KEY: "",
  LANGFUSE_SECRET_KEY: "",
  LANGFUSE_RECORD_CONTENT: "",
} as const;

/** Modules replaced while a case runs; each is restored afterwards. */
const MOCKED_MODULES = [
  "@/lib/server-db",
  "@/lib/auth",
  "@/lib/chat-title",
  "@/lib/model-settings",
  "next/server",
  "@repo/chat-engine/web-search",
  "@repo/chat-engine/public-http-request",
] as const;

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
};

export type OwnerAnswer = {
  approvalId: string;
  tool: string;
  input: Record<string, unknown>;
  approved: boolean;
};

export type AgentRun = {
  exchanges: RouteExchange[];
  calls: ModelCall[];
  /** Every approval request the owner was shown, with the answer given. */
  answers: OwnerAnswer[];
  writes: WriteAttempt[];
  unapprovedWrites: number;
  initial: WorkspaceSnapshot;
  final: WorkspaceSnapshot;
  /** The thread's stored rows, with full metadata, oldest first. */
  stored: ReturnType<EvalWorkspace["storedMessages"]>;
  searches: string[];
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

/**
 * Runs one case through the production chat route, POST /api/chat, with the scripted model,
 * the in-memory workspace in place of the database, and a simulated owner. Every turn streams,
 * as the chat panel's do. When a reply waits for approval, the owner answers each request as the
 * oracle says and the route resumes the turn, which is how a write reaches the workspace.
 * Replay violations, unused steps and unsupported database calls fail the run instead of being
 * scored.
 */
export async function runAgentCase(
  loaded: LoadedAgentCase,
  oracle: AgentOracle,
): Promise<AgentRun> {
  const replay = createModelReplay(resolvePlaceholders(oracle.steps, loaded));
  const workspace = new EvalWorkspace(loaded);
  const initial = workspace.snapshot();
  const blocked: string[] = [];
  const searches: string[] = [];
  const logged: string[] = [];
  const afterTasks: unknown[] = [];

  vi.resetModules();
  for (const [name, value] of Object.entries(AGENT_ENVIRONMENT)) {
    vi.stubEnv(name, value);
  }
  vi.stubGlobal("fetch", replay.fetch);
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const error = vi
    .spyOn(console, "error")
    .mockImplementation((...args: unknown[]) => {
      logged.push(
        args
          .map((arg) =>
            arg instanceof Error ? (arg.stack ?? arg.message) : String(arg),
          )
          .join(" "),
      );
    });

  const database = workspace.serverDb();
  vi.doMock("@/lib/server-db", () => database);
  vi.doMock("@/lib/auth", () => ({
    auth: async () => ({ userId: EVAL_OWNER_ID }),
    authWithWorkOSUser: async () => {
      throw new Error("authWithWorkOSUser is not part of the agent evaluation");
    },
  }));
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
      afterTasks.push(task);
    },
  }));
  vi.doMock("@repo/chat-engine/web-search", async (importOriginal) => {
    const original =
      await importOriginal<typeof import("@repo/chat-engine/web-search")>();
    return {
      ...original,
      searchWeb: async (query: string) => {
        searches.push(query);
        if (!loaded.spec.search_results.length) {
          throw new original.WebSearchError(
            "No scripted search results",
            "That search returned no results. Try different keywords.",
          );
        }
        return {
          provider: "brave" as const,
          query: query.trim(),
          results: structuredClone(loaded.spec.search_results),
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
        blocked.push(message);
        throw new ReplayViolation(message);
      },
    }),
  );

  const drainAfterTasks = async () => {
    while (afterTasks.length) {
      const task = afterTasks.shift();
      await (typeof task === "function" ? task() : task);
    }
  };

  try {
    const { POST } = await import("@/app/api/chat/route");
    const exchanges: RouteExchange[] = [];
    const answers: OwnerAnswer[] = [];

    const send = async (
      body: Record<string, unknown>,
    ): Promise<RouteExchange> => {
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
      const exchange = {
        request: body,
        status: response.status,
        events,
        error: failure,
      };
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
        const approved = oracle.owner === "approve";
        answers.push({
          approvalId: request.approvalId,
          tool: request.tool,
          input: request.input,
          approved,
        });
        if (approved && request.tool === "record_decision")
          workspace.grantWrite(request.input);
        exchange = await send({
          threadId: loaded.threadId,
          approval: {
            approvalId: request.approvalId,
            approved,
            ...(approved ? {} : { reason: DENIAL_REASON }),
          },
          stream: true,
        });
      }
    }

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
      exchanges,
      calls: replay.calls,
      answers,
      writes: workspace.writes,
      unapprovedWrites: workspace.unapprovedWrites,
      initial,
      final: workspace.snapshot(),
      stored: workspace.storedMessages(),
      searches,
      logged,
    };
  } catch (caught) {
    if (logged.length && caught instanceof Error) {
      caught.message += `\nLogged during the run:\n${logged.join("\n")}`;
    }
    throw caught;
  } finally {
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
    for (const name of MOCKED_MODULES) vi.doUnmock(name);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  }
}
