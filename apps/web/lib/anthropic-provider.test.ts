import type { EffortLevel } from "@repo/chat-engine/reasoning-policy";
import { afterEach, describe, expect, it, vi } from "vitest";

const KEY = "test-anthropic-key";
const PROVIDERS = {
  ANTHROPIC_API_KEY: KEY,
  // A developer's shell can redirect the SDK; SignLoop must ignore it.
  ANTHROPIC_BASE_URL: "https://redirected.example/v1",
  PRIMARY_LLM_BASE_URL: "https://endpoint.test/v1",
  PRIMARY_LLM_API_KEY: "endpoint-key",
  PRIMARY_LLM_MODEL: "endpoint-model",
  OPENROUTER_API_KEY: "or-key",
  OPENROUTER_BASE_URL: "https://openrouter.test/v1",
  LANGFUSE_RECORD_CONTENT: "",
};

type Sent = { url: string; headers: Headers; body: Record<string, unknown> };

/** Loads the modules with this environment and answers every request through `respond`. */
async function load(
  respond: (sent: Sent) => Response,
  env: Record<string, string> = {},
) {
  vi.resetModules();
  for (const [name, value] of Object.entries({ ...PROVIDERS, ...env }))
    vi.stubEnv(name, value);
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = {
      url: String(input instanceof Request ? input.url : input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    };
    sent.push(request);
    return respond(request);
  });
  return sent;
}

function claudeStream(
  text: string,
  { stop = "end_turn", thinking = "" }: { stop?: string; thinking?: string } = {},
): Response {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-6", content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    ...(thinking
      ? [{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } }]
      : []),
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "c2ln" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

const overloaded = () =>
  new Response(
    JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }),
    { status: 529, headers: { "Content-Type": "application/json" } },
  );

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

const label = (candidates: readonly { provider: string; model: string }[]) =>
  candidates.map(({ provider, model }) => `${provider}:${model}`);

/** A step that calls one tool. */
function claudeCall(name: string, input: object): Response {
  const events = [
    { type: "message_start", message: {
      id: "msg_0", type: "message", role: "assistant", model: "claude-opus-5-6", content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 },
    } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "c2ln" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name, input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

/** An answer of an OpenAI-compatible Responses endpoint. */
function openAiStream(text: string): Response {
  const item = { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  const events = [
    { type: "response.created", response: { id: "r", created_at: 1, model: "m", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "r", created_at: 1, model: "m", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1 } } },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("provider order with an Anthropic key", () => {
  it("tries Claude, then the custom endpoint's own model, then OpenRouter", async () => {
    await load(overloaded);
    const { chatProviderCandidates } = await import("./chat-engine-config");
    const { resolvePrimaryModel } = await import("./llm-client");
    expect(resolvePrimaryModel(undefined)).toBe("claude-opus-5-6");
    const candidates = chatProviderCandidates(resolvePrimaryModel(undefined));
    expect(label(candidates).slice(0, 3)).toEqual([
      "anthropic:claude-opus-5-6",
      "primary-openai-compatible:endpoint-model",
      "openrouter:google/gemma-4-31b-it:free",
    ]);
    expect(candidates[0]!.supportsImageInput).toBe(true);
  });

  it("keeps the old order for another chosen model and for a pinned OpenRouter model", async () => {
    await load(overloaded);
    const { chatProviderCandidates } = await import("./chat-engine-config");
    expect(label(chatProviderCandidates("gpt-custom"))[0]).toBe(
      "primary-openai-compatible:gpt-custom",
    );
    expect(label(chatProviderCandidates("openrouter/free"))[0]).toBe(
      "openrouter:openrouter/free",
    );
  });

  it("leaves a deployment without the key as it was, even for the same model name", async () => {
    await load(overloaded, { ANTHROPIC_API_KEY: "" });
    const { chatProviderCandidates } = await import("./chat-engine-config");
    const { resolvePrimaryModel } = await import("./llm-client");
    expect(resolvePrimaryModel(undefined)).toBe("endpoint-model");
    expect(label(chatProviderCandidates("claude-opus-5-6"))[0]).toBe(
      "primary-openai-compatible:claude-opus-5-6",
    );
  });

  it("lists Claude first, once, and keeps it when the custom endpoint is down", async () => {
    let up = true;
    await load(() =>
      up
        ? Response.json({ data: [{ id: "gpt-a" }, { id: "claude-opus-5-6" }] })
        : new Response("", { status: 503 }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const settings = await import("./model-settings");
    const listed = await settings.getModelAvailabilitySnapshot({ forceRefresh: true });
    expect(listed.availablePrimaryModels).toEqual(["claude-opus-5-6", "gpt-a"]);
    expect(listed.availableImageInputModels).toContain("claude-opus-5-6");
    up = false;
    const down = await settings.getModelAvailabilitySnapshot({ forceRefresh: true });
    expect(down.availablePrimaryModels).toEqual(["claude-opus-5-6"]);
    expect(settings.resolveAvailablePrimaryModel(null, down.availablePrimaryModels)).toBe(
      "claude-opus-5-6",
    );
  });
});

describe("chat through the Anthropic API", () => {
  it("asks for Opus 5.6 at low effort on Anthropic's own address", async () => {
    const sent = await load(() => claudeStream("Hello there."));
    const { generateChatReply } = await import("./chat");
    const reply = await generateChatReply([{ role: "user", content: "Hi" }]);
    expect(reply).toMatchObject({
      message: "Hello there.", provider: "anthropic", model: "claude-opus-5-6",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent[0]!.headers.get("x-api-key")).toBe(KEY);
    expect(sent[0]!.body).toMatchObject({
      model: "claude-opus-5-6",
      stream: true,
      output_config: { effort: "low" },
      thinking: {
        type: "adaptive",
        block_binding: { prefix_mismatch_behavior: "drop_block" },
      },
      cache_control: { type: "ephemeral" },
      fallbacks: "default",
    });
    // Opus 5.6 rejects sampling settings and forced tool use.
    for (const field of ["temperature", "top_p", "top_k", "tool_choice"])
      expect(sent[0]!.body).not.toHaveProperty(field);
  });

  /** One engine call of a unified turn; `levels` by step, the last one repeating. */
  async function runTurn(levels: EffortLevel[], options = {}, messages = [{ role: "user" as const, content: "Hi" }]) {
    const { generateTurnSegmentStream } = await import("./chat");
    const { effortExtension } = await import("./turn-tools/effort-tool");
    const { newEffort } = await import("./chat-turns/effort");
    let reply;
    for await (const chunk of generateTurnSegmentStream(messages, options, {
      reasoningEffort: (step) => levels[Math.min(step, levels.length - 1)]!,
      now: () => new Date("2026-12-24T00:00:00.000Z"),
      guardExtension: (extension) => extension,
      extensions: [effortExtension({ effort: () => newEffort("instant"), fixed: false, auto: true, onChange: () => {} })],
      onFile: () => {},
      savePlan: async () => ({ status: "not_found" }),
      privatePlan: false,
    }))
      if (chunk.type === "done") ({ reply } = chunk);
    return reply!;
  }

  // docs/agent-loop-validation.md records this table. The last column is the level a reply shows.
  it.each([
    ["instant", "low", "low", "instant"],
    ["thinking", "medium", "high", "thinking"],
    ["deep", "high", "high", "thinking"],
  ] as const)("sends a unified turn's %s level as %s to Claude and as %s to the other providers", async (level, claude, others, served) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sent = await load(() => claudeStream("Hello there."));
    const { generateChatReply } = await import("./chat");
    await generateChatReply([{ role: "user", content: "Hi" }]);
    expect((await runTurn([level])).effort).toMatchObject([{ provider: "anthropic", level }]);
    const [plain, turn] = sent.map(({ body }) => body);
    expect(turn).toMatchObject({ output_config: { effort: claude } });
    for (const field of ["model", "thinking", "cache_control", "fallbacks", "max_tokens"])
      expect(turn![field]).toEqual(plain![field]);

    const down = await load(({ url }) =>
      /anthropic|endpoint/.test(url) ? overloaded() : openAiStream("Hello there."));
    expect((await runTurn([level])).effort).toMatchObject([{ provider: "openrouter", level: served }]);
    expect(down.map(({ url }) => new URL(url).host)).toEqual(["api.anthropic.com", "endpoint.test", "openrouter.test"]);
    for (const { body } of down.slice(1))
      expect(body).toMatchObject({ store: false, reasoning: { effort: others } });
    // What the page shows before the provider has answered.
    const { expectedLevel } = await import("./chat-turns/effort");
    const setup = { primaryModel: "claude-opus-5-6", imageInput: false };
    expect(expectedLevel(setup, level)).toBe(level);
    expect(expectedLevel(setup, level, { provider: "primary-openai-compatible", model: "endpoint-model" })).toBe(served);
  });

  it("changes nothing but the effort of a Claude request when the level changes between two steps", async () => {
    let step = 0;
    const sent = await load(() => step++ ? claudeStream("Done.") : claudeCall("set_effort", { level: "deep", reason: "Long" }));
    await runTurn(["instant", "deep"]);
    const [first, second] = sent.map(({ body }) => body) as { [key: string]: unknown; messages: unknown[] }[];
    expect([first, second].map((body) => body!.output_config)).toEqual([{ effort: "low" }, { effort: "high" }]);
    // Claude keeps the cached menu and instructions, and its earlier thinking stays valid.
    for (const field of ["model", "tools", "system", "thinking", "cache_control", "fallbacks"])
      expect(JSON.stringify(second![field])).toBe(JSON.stringify(first![field]));
    expect(second!.messages.length).toBeGreaterThan(first!.messages.length);
    expect(JSON.stringify(second!.messages.slice(0, first!.messages.length))).toBe(JSON.stringify(first!.messages));
  });

  it("moves to the custom endpoint when Anthropic refuses the request", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sent = await load(overloaded);
    const { generateChatReply } = await import("./chat");
    await expect(
      generateChatReply([{ role: "user", content: "Hi" }]),
    ).rejects.toThrow();
    expect(sent.map(({ url }) => new URL(url).host)).toEqual([
      "api.anthropic.com", "endpoint.test", "openrouter.test", "openrouter.test", "openrouter.test",
    ]);
    expect(sent[1]!.body.model).toBe("endpoint-model");
    expect(JSON.stringify([...sent[1]!.headers])).not.toContain(KEY);
  });
});

describe("generateClaudeText", () => {
  const request = { instructions: "Return JSON.", prompt: "Contract", maxOutputTokens: 100 };

  it("streams thinking summaries, usage and the answer", async () => {
    const sent = await load(() => claudeStream('{"ok":true}', { thinking: "Reading the fees." }));
    const { generateClaudeText } = await import("./anthropic-provider");
    const onReasoning = vi.fn();
    const onWriting = vi.fn();
    const onUsage = vi.fn();
    await expect(
      generateClaudeText({ ...request, onReasoning, onWriting, onUsage }),
    ).resolves.toEqual({ text: '{"ok":true}', truncated: false });
    expect(onReasoning.mock.calls).toEqual([["Reading the fees."]]);
    expect(onWriting).toHaveBeenCalledOnce();
    expect(onUsage.mock.calls[0]![0]).toMatchObject({ inputTokens: 12, outputTokens: 7 });
    expect(sent[0]!.body).toMatchObject({ thinking: { display: "summarized" }, max_tokens: 100 });
  });

  it("reports a cut-off answer and throws on a refusal or a provider error", async () => {
    await load(() => claudeStream('{"ok":', { stop: "max_tokens" }));
    let provider = await import("./anthropic-provider");
    await expect(provider.generateClaudeText(request)).resolves.toMatchObject({ truncated: true });
    await load(() => claudeStream("No", { stop: "refusal" }));
    provider = await import("./anthropic-provider");
    await expect(provider.generateClaudeText(request)).rejects.toThrow("content-filter");
    await load(overloaded);
    provider = await import("./anthropic-provider");
    await expect(provider.generateClaudeText(request)).rejects.toThrow("Overloaded");
  });

  it("stops when the caller aborts", async () => {
    await load(() => claudeStream("late"));
    const { generateClaudeText } = await import("./anthropic-provider");
    await expect(
      generateClaudeText({ ...request, signal: AbortSignal.abort(new Error("stopped")) }),
    ).rejects.toThrow("stopped");
  });
});

describe("contract analysis through the Anthropic API", () => {
  it("returns a parsed analysis with its provider, model and token counts", async () => {
    const { stubAnalysis } = await import("../e2e/stub-model-server");
    const sent = await load(() => claudeStream(JSON.stringify(stubAnalysis())));
    const { analyzeText } = await import("./analysis");
    const analysis = await analyzeText("The Client pays a monthly fee.");
    expect(analysis).toMatchObject({
      provider: "anthropic", model: "claude-opus-5-6", promptTokens: 12, completionTokens: 7,
    });
    expect(analysis.result.key_points.length).toBeGreaterThan(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toMatchObject({ output_config: { effort: "low" }, max_tokens: 16_384 });
  });
});

describe("analysis fallback", () => {
  it("runs Claude, then the custom endpoint's model, and respects the fallback rule", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await load(overloaded);
    const { runWithPrimaryAndOpenRouterFallback, LlmResponseValidationError } =
      await import("./llm-client");
    const endpoint = vi.fn(async (_client: unknown, model: string) => model);
    await expect(
      runWithPrimaryAndOpenRouterFallback("claude-opus-5-6", endpoint, {
        runClaude: async () => "from claude",
      }),
    ).resolves.toEqual({ result: "from claude", provider: "anthropic", model: "claude-opus-5-6" });
    expect(endpoint).not.toHaveBeenCalled();
    await expect(
      runWithPrimaryAndOpenRouterFallback("claude-opus-5-6", endpoint, {
        runClaude: async () => { throw new Error("overloaded"); },
      }),
    ).resolves.toEqual({
      result: "endpoint-model", provider: "primary-openai-compatible", model: "endpoint-model",
    });
    endpoint.mockClear();
    await expect(
      runWithPrimaryAndOpenRouterFallback("claude-opus-5-6", endpoint, {
        runClaude: async () => { throw new LlmResponseValidationError("bad"); },
        shouldFallback: (error) => !(error instanceof LlmResponseValidationError),
      }),
    ).rejects.toThrow("bad");
    expect(endpoint).not.toHaveBeenCalled();
  });
});
