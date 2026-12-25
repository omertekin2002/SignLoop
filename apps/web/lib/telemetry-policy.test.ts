import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateText, type TelemetryOptions } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { recordTelemetry } from "./test-telemetry";
import { chatTelemetryOptions, taskTelemetryOptions } from "./telemetry-policy";

afterEach(() => vi.unstubAllEnvs());
it.each([undefined, "false", "1", "TRUE", ""])(
  "disables AI content tracing without explicit true (%s)",
  (value) => {
    vi.stubEnv("LANGFUSE_RECORD_CONTENT", value);
    expect(chatTelemetryOptions()).toMatchObject({
      isEnabled: false,
      recordInputs: false,
      recordOutputs: false,
    });
  },
);
it("permits opted-in saved chat, but never temporary chat", () => {
  vi.stubEnv("LANGFUSE_RECORD_CONTENT", "true");
  expect(chatTelemetryOptions()).toMatchObject({
    isEnabled: true,
    recordInputs: true,
    recordOutputs: true,
  });
  expect(chatTelemetryOptions(false)).toMatchObject({
    isEnabled: false,
    recordInputs: false,
    recordOutputs: false,
  });
});

describe("taskTelemetryOptions", () => {
  it.each([undefined, "false", "true", "TRUE", ""])(
    "turns telemetry off for every task call, whatever LANGFUSE_RECORD_CONTENT says (%s)",
    (value) => {
      vi.stubEnv("LANGFUSE_RECORD_CONTENT", value);
      expect(taskTelemetryOptions()).toEqual({
        functionId: "task",
        isEnabled: false,
        recordInputs: false,
        recordOutputs: false,
        integrations: [],
      });
    },
  );

  it("returns a new object each time, so a caller cannot change the next call's", () => {
    const first = taskTelemetryOptions();
    first.isEnabled = true;
    (first.integrations as unknown[]).push({});
    expect(taskTelemetryOptions()).toMatchObject({
      isEnabled: false,
      integrations: [],
    });
  });
});

// Why tasks pass an explicit option: under ai@7 a call without one reports to every integration
// registered globally, as instrumentation.ts registers Langfuse's when its keys are set.
describe("the installed AI SDK with a global integration", () => {
  const PROMPT = "PRIVATE-PROMPT-71B3";
  const ANSWER = "PRIVATE-ANSWER-0E9A";
  let probe: ReturnType<typeof recordTelemetry>;
  beforeEach(() => {
    probe = recordTelemetry();
  });
  afterEach(() => probe.restore());
  const call = (telemetry?: TelemetryOptions) =>
    generateText({
      model: new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: "text", text: ANSWER }],
          finishReason: { unified: "stop", raw: undefined },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        }),
      }),
      prompt: PROMPT,
      maxRetries: 0,
      ...(telemetry ? { telemetry } : {}),
    });

  it("records a call without a telemetry option, prompt and answer included", async () => {
    await call();
    expect(probe.leaked([PROMPT, ANSWER])).toEqual([PROMPT, ANSWER]);
  });

  it("gives a task call to no integration, even with content recording opted in", async () => {
    vi.stubEnv("LANGFUSE_RECORD_CONTENT", "true");
    await call(taskTelemetryOptions());
    expect(probe.hooks()).toEqual([]);
  });

  it("gives chat to no integration unless content recording is opted in for a saved chat", async () => {
    await call(chatTelemetryOptions());
    vi.stubEnv("LANGFUSE_RECORD_CONTENT", "true");
    await call(chatTelemetryOptions(false));
    expect(probe.hooks()).toEqual([]);
    await call(chatTelemetryOptions());
    expect(probe.leaked([PROMPT, ANSWER])).toEqual([PROMPT, ANSWER]);
  });
});

// Every model call in the web app, made through the AI SDK, the engine, or SignLoop's chat binding
// (lib/chat.ts) and title helper (lib/chat-title.ts), with the policy its module passes. A new call
// fails here until it passes a policy from this file and is listed. Tasks call models only through
// lib/chat-runs/model.ts, which always passes taskTelemetryOptions(). The chat binding traces a
// saved chat's content when LANGFUSE_RECORD_CONTENT is true unless its caller passes
// `recordTelemetry: false`, and the title helper never passes it, so a task's call through either
// would send the task's content. That is why calls are counted one by one, not only their modules.
describe("model call sites", () => {
  const WEB = fileURLToPath(new URL("..", import.meta.url));
  /** The names that start a model call, by package, or by app module path under apps/web. */
  const CALLS: Record<string, readonly string[]> = {
    ai: [
      "generateText",
      "streamText",
      "generateObject",
      "streamObject",
      "embed",
      "embedMany",
      "rerank",
      "ToolLoopAgent",
      "Experimental_Agent",
    ],
    "@repo/chat-engine": ["generateChatReply", "generateChatReplyStream"],
    "@repo/chat-engine/chat": ["generateChatReply", "generateChatReplyStream"],
    "@repo/chat-engine/chat-decision": ["generateChatDecision"],
    "lib/chat": [
      "generateChatReply",
      "generateChatReplyStream",
      "generateTurnSegmentStream",
    ],
    "lib/chat-title": ["generateChatTitle"],
  };
  const POLICIES: Record<string, readonly (string | RegExp)[]> = {
  "lib/turn-files/review.ts": ["recordTelemetry: false"],
    "lib/chat.ts": [
      "telemetry: chatTelemetryOptions(options?.recordTelemetry !== false)",
      // A unified turn's segment always replaces it.
      /segmentEngineOptions[\s\S]*\.\.\.engine,\s*telemetry: taskTelemetryOptions\(\),/,
    ],
    "lib/chat-runs/model.ts": ["telemetry: taskTelemetryOptions()"],
    // A temporary chat's turns pass false, and only a saved chat's first turn is named.
    "app/api/chat/route.ts": [
      "temporary: isTemporaryChat",
      /\bnamesThread =\s*!isTemporaryChat &&/,
    ],
    // Neither is a later reply in a chat that holds a unified turn, or that chat's title.
    "lib/chat-generation-options.ts": [
      "recordTelemetry: !temporary && !turn.restricted",
    ],
    "lib/chat-turns/request.ts": ["recordTelemetry: false"],
  };

  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      const top = dir === WEB;
      if (entry.isDirectory())
        return entry.name === "node_modules" ||
          entry.name.startsWith(".") ||
          (top && (entry.name === "e2e" || entry.name === "tests"))
          ? []
          : sources(path);
      return /\.(?:[cm]?js|tsx?)$/.test(entry.name) &&
        !/\.test\.tsx?$/.test(entry.name)
        ? [path]
        : [];
    });
  }

  /** A specifier as a CALLS key: a package as written, an app module as its path, however spelt. */
  function moduleOf(specifier: string, file: string) {
    const path = specifier.startsWith("@/")
      ? specifier.slice(2)
      : specifier.startsWith(".")
        ? relative(WEB, resolve(dirname(file), specifier))
        : null;
    return path === null
      ? specifier
      : path
          .split("\\")
          .join("/")
          .replace(/\.(?:[cm]?js|tsx?)$/, "")
          .replace(/\/index$/, "");
  }

  /**
   * A module's model calls: one entry per use of an imported model-calling name as a value (a call,
   * or the function passed on), and one per re-export, namespace import or dynamic import of a
   * module that has them. Type positions such as `typeof generateChatReply` do not count; a comment
   * naming one does, so reword the comment or list it.
   */
  function modelCalls(source: string, file: string) {
    const found: string[] = [];
    const locals = new Map<string, string>();
    let body = source;
    for (const [statement, keyword, typeOnly, names, from] of source.matchAll(
      /\b(import|export)\s+(type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g,
    )) {
      const calls = CALLS[moduleOf(from!, file)];
      if (typeOnly || !calls) continue;
      body = body.replace(statement, "");
      for (const part of names!.split(",")) {
        if (/^\s*type\s/.test(part)) continue;
        const [name = "", local = name] = part.trim().split(/\s+as\s+/);
        if (!calls.includes(name)) continue;
        if (keyword === "export") found.push(`export ${name}`);
        else locals.set(local, name);
      }
    }
    for (const [local, name] of locals) {
      const uses = new RegExp(
        `(?<![\\w$.])(?<!\\btypeof\\s+)${local.replaceAll("$", "\\$")}(?![\\w$])`,
        "g",
      );
      found.push(...Array.from(body.matchAll(uses), () => name));
    }
    for (const [, from] of source.matchAll(
      /\b(?:import|export)\s+\*\s+(?:as\s+[\w$]+\s+)?from\s*["']([^"']+)["']/g,
    ))
      if (CALLS[moduleOf(from!, file)])
        found.push(`* from ${moduleOf(from!, file)}`);
    // Leaves out types such as `import("ai").ModelMessage` and `typeof import("ai")`.
    for (const [, from] of source.matchAll(
      /(?<!typeof\s*)\bimport\(\s*["']([^"']+)["']\s*\)(?!\s*\.\s*(?!then\b)[\w$])/g,
    ))
      if (CALLS[moduleOf(from!, file)])
        found.push(`import(${moduleOf(from!, file)})`);
    return found.sort();
  }

  it("passes an explicit telemetry policy wherever a model call starts", () => {
    const found = Object.fromEntries(
      sources(WEB)
        .map((path): [string, string[]] => [
          relative(WEB, path).split("\\").join("/"),
          modelCalls(readFileSync(path, "utf8"), path),
        ])
        .filter(([, calls]) => calls.length),
    );
    expect(
      found,
      "A new model call: pass a policy from lib/telemetry-policy.ts (a task through prepareModel, a chat through recordTelemetry) and list the call here",
    ).toEqual({
      // Registers the Langfuse integration; it starts no model call.
      "instrumentation.ts": ["import(ai)"],
      // A chat turn, streamed or not, and the first turn's title.
      "app/api/chat/route.ts": [
        "generateChatReply",
        "generateChatReplyStream",
        "generateChatTitle",
      ],
      "lib/chat.ts": ["generateChatReplyStream"],
      // A development set with scripted models only, under a turn's untraced policy.
      "evals/turns/effort-dev/run.ts": ["generateTurnSegmentStream"],
      // Contract analysis on Claude, under the tasks' untraced policy.
      "lib/anthropic-provider.ts": ["streamText"],
      // Names a saved chat under lib/chat.ts's saved-chat policy (it passes no recordTelemetry).
      "lib/chat-title.ts": ["generateChatReply"],
      "lib/chat-runs/model.ts": ["generateChatDecision"],
      // A unified turn's model calls, and its chat's title.
      "lib/chat-turns/segment.ts": ["generateTurnSegmentStream"],
      "lib/chat-turns/request.ts": ["generateChatTitle"],
      // The second reader of a turn's result, never traced.
      "lib/turn-files/review.ts": ["generateChatReply"],
    });
    for (const [file, policies] of Object.entries(POLICIES)) {
      const source = readFileSync(join(WEB, file), "utf8");
      for (const policy of policies)
        if (typeof policy === "string") expect(source).toContain(policy);
        else expect(source).toMatch(policy);
    }
  });

  // What the inventory must not miss: a task naming its thread or answering through a chat helper.
  it("counts every call through the chat binding or title helper, however it is imported", () => {
    const at = (file: string) => join(WEB, file);
    expect(
      modelCalls(
        `import { generateChatTitle as nameThread } from "../chat-title";
        const title = await nameThread(row.input.text, { signal });`,
        at("lib/chat-runs/settlement.ts"),
      ),
    ).toEqual(["generateChatTitle"]);
    expect(
      modelCalls(
        `import { generateChatReply, hasImageInputProvider, type ChatMessage } from "@/lib/chat";
        type Reply = Awaited<ReturnType<typeof generateChatReply>>;
        const first = await generateChatReply(messages, saved);
        const second = await generateChatReply(task.messages);
        const fallback = hasImageInputProvider(model, false);`,
        at("app/api/chat/route.ts"),
      ),
    ).toEqual(["generateChatReply", "generateChatReply"]);
    expect(
      modelCalls(
        `import { generateChatReplyStream } from "./chat.ts";
        export { generateChatTitle } from "./chat-title";
        const later = () => import("@/lib/chat");
        steps.map(generateChatReplyStream);`,
        at("lib/chat-summary.ts"),
      ),
    ).toEqual([
      "export generateChatTitle",
      "generateChatReplyStream",
      "import(lib/chat)",
    ]);
    expect(
      modelCalls(
        `import type { ChatMessage } from "@/lib/chat";
        import { CHAT_TITLE_TIMEOUT_MS } from "@/lib/chat-title";
        // A module that never imports generateChatReply may name it in a comment.`,
        at("lib/chat-history.ts"),
      ),
    ).toEqual([]);
  });
});
