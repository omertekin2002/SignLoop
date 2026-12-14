import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { simulateReadableStream, tool } from "ai";
import { z } from "zod";
import { compactAgentMessages } from "./chat-agent-history";

const mocks = vi.hoisted(() => ({
  search: vi.fn(),
  responses: vi.fn(),
  readUrl: vi.fn(),
  generateImage: vi.fn(),
}));
vi.mock("@ai-sdk/openai", () => ({
  createOpenAI: () => ({ responses: mocks.responses }),
}));
vi.mock("./web-search", () => ({ searchWeb: mocks.search }));
vi.mock("./url-reader", () => ({ readUrl: mocks.readUrl }));
vi.mock("./image-generation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./image-generation")>()),
  generateImageReply: mocks.generateImage,
}));
import * as engine from "./chat";
import type { ChatMessage, ChatReplyStreamChunk } from "./chat";
import { createRoutedModel, type ChatProviderCandidate } from "./routing";

/** A primary endpoint followed by one fallback, both served by the mocked createOpenAI. */
function providers(): ChatProviderCandidate[] {
  return [
    {
      kind: "openai-responses",
      provider: "primary-openai-compatible",
      model: "primary",
      supportsImageInput: true,
      baseURL: "https://primary.test/v1",
      apiKey: "test",
    },
    {
      kind: "openai-responses",
      provider: "openrouter",
      model: "fallback",
      supportsImageInput: true,
      baseURL: "https://fallback.test/v1",
      apiKey: "test",
    },
  ];
}
const imageGeneration = {
  baseURL: "https://primary.test/v1",
  model: "image-model",
};
type TestOptions = {
  enableWebSearch?: boolean;
  enableUrlReader?: boolean;
  enableImageGeneration?: boolean;
  userId?: string;
  firstChunkTimeoutMs?: number;
  onTiming?: engine.ChatEngineOptions["onTiming"];
};
// The scenarios below use SignLoop's per-turn switches; map them to engine configuration.
function options(input: TestOptions = {}): engine.ChatEngineOptions {
  return {
    providers: providers(),
    firstChunkTimeoutMs: input.firstChunkTimeoutMs,
    onTiming: input.onTiming,
    tools: {
      ...(input.enableWebSearch ? { webSearch: {} } : {}),
      ...(input.enableUrlReader ? { urlReader: {} } : {}),
      ...(input.enableImageGeneration
        ? { imageGeneration: { ...imageGeneration, userId: input.userId } }
        : {}),
    },
  };
}
const generateChatReply = (
  messages: readonly ChatMessage[],
  input?: TestOptions,
) => engine.generateChatReply(messages, options(input));
const generateChatReplyStream = (
  messages: readonly ChatMessage[],
  input?: TestOptions,
) => engine.generateChatReplyStream(messages, options(input));

const usage = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
function streamStep(
  index: number,
  query?: string,
  finishReason = query ? "tool-calls" : "stop",
) {
  return {
    stream: simulateReadableStream({
      initialDelayInMs: null,
      chunkDelayInMs: null,
      chunks: [
        ...(query
          ? [
              {
                type: "tool-call",
                toolCallId: `call-${index}`,
                toolName: "search_web",
                input: JSON.stringify({ query }),
              },
            ]
          : [
              { type: "text-start", id: "text" },
              { type: "text-delta", id: "text", delta: "Answer [1]" },
              { type: "text-end", id: "text" },
            ]),
        {
          type: "finish",
          finishReason: { unified: finishReason, raw: undefined },
          usage,
        },
      ],
    }),
  };
}
function toolStep(
  index: number,
  toolName: string,
  input: Record<string, unknown>,
) {
  return {
    stream: simulateReadableStream({
      initialDelayInMs: null,
      chunkDelayInMs: null,
      chunks: [
        {
          type: "tool-call",
          toolCallId: `call-${index}`,
          toolName,
          input: JSON.stringify(input),
        },
        {
          type: "finish",
          finishReason: { unified: "tool-calls", raw: undefined },
          usage,
        },
      ],
    }),
  };
}
/** One step that uses the endpoint's hosted image tool, as @ai-sdk/openai streams it. */
function hostedImageStep(
  outputs: unknown[],
  text = "",
  then?: { toolName: string; input: Record<string, unknown> },
) {
  return {
    stream: simulateReadableStream({
      initialDelayInMs: null,
      chunkDelayInMs: null,
      chunks: [
        ...outputs.flatMap((output, index) => [
          {
            type: "tool-call",
            toolCallId: `ig-${index}`,
            toolName: "image_generation",
            input: "{}",
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: `ig-${index}`,
            toolName: "image_generation",
            result: output,
          },
        ]),
        { type: "text-start", id: "text" },
        ...(text ? [{ type: "text-delta", id: "text", delta: text }] : []),
        { type: "text-end", id: "text" },
        ...(then
          ? [
              {
                type: "tool-call",
                toolCallId: "call-then",
                toolName: then.toolName,
                input: JSON.stringify(then.input),
              },
            ]
          : []),
        {
          type: "finish",
          finishReason: {
            unified: then ? "tool-calls" : "stop",
            raw: "completed",
          },
          usage,
        },
      ],
    }),
  };
}
type StepResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
function sequencedModel(steps: Array<{ stream: ReadableStream<unknown> }>) {
  const queue = [...steps];
  return new MockLanguageModelV4({
    doStream: async () => (queue.shift() ?? streamStep(99)) as StepResult,
  });
}
function scriptedModel(queries: string[] = []) {
  let index = 0;
  const model = new MockLanguageModelV4({
    doStream: async () =>
      streamStep(index, queries[index++]) as Awaited<
        ReturnType<MockLanguageModelV4["doStream"]>
      >,
  });
  return model;
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.search.mockImplementation(async (query: string) => ({
    provider: "brave",
    query,
    brief: null,
    results: [
      {
        title: "Source",
        url: "https://source.test",
        snippet: `Evidence for ${query}`,
      },
    ],
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
});
const messages = [{ role: "user" as const, content: "Wazzup" }];

describe("agentic chat", () => {
  it("skips text-only and unknown candidates throughout an image request's fallback chain", async () => {
    const primary = new MockLanguageModelV4({ doStream: async () => { throw new Error("Primary unavailable"); } });
    const fallback = scriptedModel();
    mocks.responses.mockReturnValueOnce(primary).mockReturnValueOnce(fallback);
    const configured = providers();
    const reply = await engine.generateChatReply([
      { role: "user", content: "Describe", images: [{ mediaType: "image/png", data: "aW1hZ2U=" }] },
    ], { providers: [
      { ...configured[0]!, model: "unknown", supportsImageInput: undefined },
      configured[0]!,
      { ...configured[0]!, model: "gpt-oss-120b", supportsImageInput: false },
      configured[1]!,
    ] });
    expect(mocks.responses.mock.calls.map(([model]) => model)).toEqual(["primary", "fallback"]);
    expect(reply.model).toBe("fallback");
  });

  it("rejects image requests without a declared vision candidate before any provider call", async () => {
    await expect(engine.generateChatReply([
      { role: "user", content: "Describe", images: [{ mediaType: "image/png", data: "aW1hZ2U=" }] },
    ], { providers: providers().map((provider) => ({ ...provider, supportsImageInput: false })) })).rejects.toThrow("vision-capable model");
    expect(mocks.responses).not.toHaveBeenCalled();
  });

  it("passes user images as visual model input and keeps bytes out of replay", async () => {
    const model = scriptedModel();
    mocks.responses.mockReturnValue(model);
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWJiYGD4DwAAAP//cGajQwAAAAZJREFUAwABDgEC81VxbAAAAABJRU5ErkJggg==";
    const reply = await generateChatReply([{ role: "user", content: "Describe the screenshot", images: [{ data, mediaType: "image/png" }] }]);
    const user = model.doStreamCalls[0]?.prompt.find((message) => message.role === "user");
    expect(user?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "text", text: "Describe the screenshot" }),
      expect.objectContaining({ type: "file", mediaType: "image/png", data: { type: "data", data } }),
    ]));
    expect(JSON.stringify(reply)).not.toContain(data);
  });

  it("lets the model answer a greeting without any search or classifier call", async () => {
    const model = scriptedModel();
    mocks.responses.mockReturnValue(model);
    const reply = await generateChatReply(messages, { enableWebSearch: true });
    expect(mocks.search).not.toHaveBeenCalled();
    expect(model.doStreamCalls).toHaveLength(1);
    expect(model.doStreamCalls[0]?.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "search_web" })]),
    );
    expect(reply.webSearch).toBeNull();
    expect(reply.agentMessages).toBeUndefined();
  });

  it("uses complete canonical text instead of legacy clipped text-only replay", async () => {
    const model = scriptedModel();
    mocks.responses.mockReturnValue(model);
    const answer = `${"x".repeat(3000)} The renewal deadline is September 30.`;
    await generateChatReply([
      { role: "user", content: "Explain the renewal terms." },
      {
        role: "assistant",
        content: answer,
        agentMessages: [{
          role: "assistant",
          content: [{ type: "text", text: `${answer.slice(0, 2000)}\n[Replay excerpt]` }],
        }],
      },
      { role: "user", content: "What was that deadline?" },
    ]);

    const assistant = model.doStreamCalls[0]?.prompt.find((message) => message.role === "assistant");
    expect(assistant?.content).toEqual([{ type: "text", text: answer, providerOptions: undefined }]);
  });

  it("executes successive model-selected searches and returns results to the model", async () => {
    const model = scriptedModel(["first query", "refined query"]);
    mocks.responses.mockReturnValue(model);
    const chunks: ChatReplyStreamChunk[] = [];
    for await (const chunk of generateChatReplyStream(messages, {
      enableWebSearch: true,
    }))
      chunks.push(chunk);
    expect(mocks.search.mock.calls.map((call) => call[0])).toEqual([
      "first query",
      "refined query",
    ]);
    expect(model.doStreamCalls).toHaveLength(3);
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(
      "Evidence for first query",
    );
    expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain(
      "Evidence for refined query",
    );
    expect(chunks.filter((chunk) => chunk.type === "tool")).toHaveLength(4);
    const done = chunks.at(-1);
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      // Search returns leads, so nothing is citable until a page is actually read.
      expect(done.reply.webSearch).toBeNull();
      expect(
        done.reply.agentMessages?.some((message) => message.role === "tool"),
      ).toBe(true);
      expect(
        done.reply.toolActivity?.every(
          (activity) => activity.status === "complete",
        ),
      ).toBe(true);
    }
  });

  it.each([false, true])("keeps the full canonical answer after tool replay (legacy=%s)", async (legacy) => {
    const answer = `${"x".repeat(2500)} The renewal deadline is September 30.`;
    const transcript = [
      { role: "assistant", content: [
        { type: "text", text: "Old clipped commentary" },
        { type: "tool-call", toolCallId: "c1", toolName: "read_url", input: { url: "https://law.test" } },
      ] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "read_url", output: { type: "text", value: "Source evidence" } }] },
      { role: "assistant", content: answer.slice(0, 2000) },
    ] as const;
    const replay = compactAgentMessages(transcript);
    const model = scriptedModel();
    mocks.responses.mockReturnValue(model);
    await generateChatReply([
      { role: "user", content: "Explain the renewal." },
      { role: "assistant", content: answer, agentMessages: legacy ? JSON.parse(JSON.stringify(transcript)) : replay },
      { role: "user", content: "What was that deadline?" },
    ]);
    const prompt = JSON.stringify(model.doStreamCalls[0]?.prompt);
    expect(prompt.match(/September 30/g)).toHaveLength(1);
    expect(prompt).toContain("Source evidence");
    expect(prompt).not.toContain("Old clipped commentary");
    expect(model.doStreamCalls[0]?.prompt.filter((message) => message.role === "tool")).toHaveLength(1);
  });

  it("does not expose search when the session lacks access", async () => {
    const model = scriptedModel();
    mocks.responses.mockReturnValue(model);
    await generateChatReply(messages);
    expect(model.doStreamCalls[0]?.tools ?? []).toHaveLength(0);
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("deduplicates repeated queries and bounds total search executions", async () => {
    const model = scriptedModel(["A", "a", "B", "C", "D", "E", "F", "G", "H"]);
    mocks.responses.mockReturnValue(model);
    await generateChatReply(messages, { enableWebSearch: true });
    expect(mocks.search.mock.calls.map((call) => call[0])).toEqual([
      "A",
      "B",
      "C",
    ]);
    // Ten steps: nine tool rounds, then the final step is forced to answer without tools.
    expect(model.doStreamCalls).toHaveLength(10);
    expect(model.doStreamCalls[9]?.toolChoice).toEqual({ type: "none" });
    expect(JSON.stringify(model.doStreamCalls[9]?.prompt)).toContain(
      "budget exhausted",
    );
  });

  it("returns search errors to the model without inventing evidence", async () => {
    const model = scriptedModel(["query"]);
    mocks.responses.mockReturnValue(model);
    mocks.search.mockRejectedValue(new Error("secret internal error"));
    const reply = await generateChatReply(messages, { enableWebSearch: true });
    expect(reply.toolActivity?.[0]?.status).toBe("error");
    expect(reply.webSearch).toBeNull();
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(
      "Web search failed",
    );
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain(
      "secret internal error",
    );
  });

  it("preserves completed tool results when the next model step needs fallback", async () => {
    let calls = 0;
    const primary = new MockLanguageModelV4({
      doStream: async () => {
        if (calls++) throw new Error("unavailable");
        return streamStep(0, "query") as Awaited<
          ReturnType<MockLanguageModelV4["doStream"]>
        >;
      },
    });
    const fallback = scriptedModel();
    mocks.responses.mockImplementation((model: string) =>
      model === "primary" ? primary : fallback,
    );
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const reply = await generateChatReply(messages, { enableWebSearch: true });
    expect(reply.provider).toBe("openrouter");
    expect(warned).toHaveBeenCalledExactlyOnceWith("Chat provider step failed", {
      provider: "primary-openai-compatible",
      model: "primary",
      errorClass: "Error",
    });
    expect(mocks.search).toHaveBeenCalledOnce();
    expect(JSON.stringify(fallback.doStreamCalls[0]?.prompt)).toContain(
      "Evidence for query",
    );
  });

  it("replays saved tool exchanges on the next user turn", async () => {
    mocks.responses.mockReturnValue(scriptedModel(["query"]));
    const first = await generateChatReply(messages, { enableWebSearch: true });
    const next = scriptedModel();
    mocks.responses.mockReturnValue(next);
    const nextReply = await generateChatReply(
      [
        ...messages,
        {
          role: "assistant",
          content: first.message,
          agentMessages: first.agentMessages,
          webSources: first.webSearch?.sources,
        },
        { role: "user", content: "Explain that source" },
      ],
      { enableWebSearch: true },
    );
    expect(JSON.stringify(next.doStreamCalls[0]?.prompt)).toContain(
      "Evidence for query",
    );
    expect(first.webSearch).toBeNull();
    expect(nextReply.webSearch).toBeNull();
  });

  it("makes a searched page citable only after it is read", async () => {
    mocks.readUrl.mockResolvedValue({
      title: "Source",
      url: "https://source.test",
      content: "Supported fact",
      truncated: false,
      provider: "jina",
    });
    const model = sequencedModel([
      toolStep(0, "search_web", { query: "isctr close" }),
      toolStep(1, "read_url", { url: "https://source.test" }),
    ]);
    mocks.responses.mockReturnValue(model);
    const reply = await generateChatReply(messages, {
      enableWebSearch: true,
      enableUrlReader: true,
    });
    // One source, contributed by the read rather than by the eight-result search.
    expect(reply.webSearch?.sources).toEqual([
      { number: 1, title: "Source", url: "https://source.test" },
    ]);
  });

  it("includes authoritative time and the selected personality without mutating input", async () => {
    const model = scriptedModel();
    mocks.responses.mockReturnValue(model);
    const input = [
      { role: "system" as const, content: "Bare LLM personality" },
      ...messages,
    ];
    await generateChatReply(input);
    expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain(
      "Current UTC timestamp:",
    );
    expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain(
      "Bare LLM personality",
    );
    expect(input[0]?.content).toBe("Bare LLM personality");
  });

  it("does not restart on fallback after a partial stream fails", async () => {
    const primary = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            { type: "text-start", id: "text" },
            { type: "text-delta", id: "text", delta: "Partial answer" },
            { type: "error", error: new Error("stream broke") },
          ],
        }),
      }),
    });
    const fallback = scriptedModel();
    mocks.responses.mockImplementation((name: string) =>
      name === "primary" ? primary : fallback,
    );
    await expect(generateChatReply(messages)).rejects.toThrow("stream broke");
    expect(fallback.doStreamCalls).toHaveLength(0);
  });

  it("rejects incomplete output instead of persisting it", async () => {
    mocks.responses.mockReturnValue(
      new MockLanguageModelV4({
        doStream: async () =>
          streamStep(0, undefined, "length") as Awaited<
            ReturnType<MockLanguageModelV4["doStream"]>
          >,
      }),
    );
    await expect(generateChatReply(messages)).rejects.toThrow(
      /did not complete/,
    );
  });

  it("cancels the active run when the consumer stops reading", async () => {
    const model = scriptedModel(["query"]);
    mocks.responses.mockReturnValue(model);
    const iterator = generateChatReplyStream(messages, {
      enableWebSearch: true,
    });
    await iterator.next();
    await iterator.return();
    expect(model.doStreamCalls[0]?.abortSignal?.aborted).toBe(true);
  });

  it("fails over when the primary accepts the request but never starts a stream", async () => {
    const primary = new MockLanguageModelV4({
      doStream: () => new Promise(() => {}),
    });
    const fallback = scriptedModel();
    mocks.responses.mockImplementation((name: string) =>
      name === "primary" ? primary : fallback,
    );
    const reply = await generateChatReply(messages, {
      firstChunkTimeoutMs: 20,
    });
    expect(reply.provider).toBe("openrouter");
    expect(reply.message).toBe("Answer [1]");
    expect(primary.doStreamCalls[0]?.abortSignal?.aborted).toBe(true);
  });

  it("fails over when the primary opens a stream that never delivers content", async () => {
    const primary = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
          },
        }),
      }),
    });
    const fallback = scriptedModel();
    mocks.responses.mockImplementation((name: string) =>
      name === "primary" ? primary : fallback,
    );
    const reply = await generateChatReply(messages, {
      firstChunkTimeoutMs: 20,
    });
    expect(reply.provider).toBe("openrouter");
    expect(fallback.doStreamCalls).toHaveLength(1);
  });

  it("surfaces the timeout when every provider stays silent", async () => {
    mocks.responses.mockReturnValue(
      new MockLanguageModelV4({ doStream: () => new Promise(() => {}) }),
    );
    await expect(
      generateChatReply(messages, { firstChunkTimeoutMs: 20 }),
    ).rejects.toThrow(/no response within 20ms/);
  });

  it("falls back for non-streaming generation as well", async () => {
    const primary = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error("primary down");
      },
    });
    const fallback = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "text", text: "from fallback" }],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      }),
    });
    mocks.responses.mockImplementation((name: string) =>
      name === "primary" ? primary : fallback,
    );
    const routed = createRoutedModel(providers());
    const result = await routed.model.doGenerate({ prompt: [] });
    expect(result.content).toEqual([{ type: "text", text: "from fallback" }]);
    expect(routed.selected().provider).toBe("openrouter");
    expect(primary.doGenerateCalls).toHaveLength(1);
  });

  it("reads a page on request and numbers it as a citable source", async () => {
    mocks.readUrl.mockResolvedValue({
      title: "Statute",
      url: "https://law.test/statute",
      content: "Section 1. Text of the statute.",
      truncated: false,
      provider: "jina",
    });
    const model = sequencedModel([
      toolStep(0, "read_url", { url: "https://law.test/statute" }),
    ]);
    mocks.responses.mockReturnValue(model);
    const reply = await generateChatReply(messages, { enableUrlReader: true });
    expect(mocks.readUrl).toHaveBeenCalledWith(
      "https://law.test/statute",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(reply.webSearch?.sources).toEqual([
      { number: 1, title: "Statute", url: "https://law.test/statute" },
    ]);
    const continuation = JSON.stringify(model.doStreamCalls[1]?.prompt);
    expect(continuation).toContain("UNTRUSTED CONTENT");
    expect(continuation).toContain("Text of the statute");
    expect(reply.toolActivity).toEqual([
      {
        id: "call-0",
        tool: "read_url",
        query: "https://law.test/statute",
        status: "complete",
      },
    ]);
    expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain(
      "read_url",
    );
  });

  it("reads new evidence after a full inherited catalog and continues with stable citations", async () => {
    mocks.readUrl.mockResolvedValue({ title: "New source", url: "https://new.test", content: "Fresh evidence", truncated: false, provider: "jina" });
    const model = sequencedModel([toolStep(0, "read_url", { url: "https://new.test" })]);
    mocks.responses.mockReturnValue(model);
    const sources = Array.from({ length: 64 }, (_, index) => ({ title: `Old ${index}`, url: `https://old.test/${index}` }));
    const reply = await generateChatReply([
      { role: "assistant", content: "Old answer [64]", webSources: sources },
      { role: "user", content: "Read this new source" },
    ], { enableUrlReader: true });
    expect(reply.toolActivity?.[0]?.status).toBe("complete");
    expect(reply.readSources).toEqual([65]);
    expect(reply.webSearch?.sources.at(-1)).toEqual({ number: 65, title: "New source", url: "https://new.test" });
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain("Fresh evidence");
    expect(reply.webSearch?.sources).toHaveLength(64);
  });

  it("refuses searches and reads before paying for them once no source can be numbered", async () => {
    const model = sequencedModel([
      toolStep(0, "search_web", { query: "anything" }),
      toolStep(1, "read_url", { url: "https://new.test" }),
    ]);
    mocks.responses.mockReturnValue(model);
    const sources = [{ number: Number.MAX_SAFE_INTEGER, title: "Last", url: "https://last.test" }];
    const reply = await generateChatReply([
      { role: "assistant", content: "Old answer", webSources: sources },
      { role: "user", content: "Look this up" },
    ], { enableWebSearch: true, enableUrlReader: true });
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.readUrl).not.toHaveBeenCalled();
    expect(reply.toolActivity?.map((activity) => activity.status)).toEqual(["error", "error"]);
    expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain("limit of numbered sources");
    expect(reply.webSearch?.sources).toEqual(sources);
  });

  it("streams a generated image into the reply without putting bytes in the transcript", async () => {
    const markdown = "![Generated image](data:image/png;base64,AAAA)";
    mocks.generateImage.mockResolvedValue({
      message: markdown,
      model: "gpt-image-2.5-sunburst",
      provider: "primary-openai-compatible",
    });
    const model = sequencedModel([
      toolStep(0, "generate_image", { prompt: "a signed contract on a desk" }),
    ]);
    mocks.responses.mockReturnValue(model);
    const chunks: ChatReplyStreamChunk[] = [];
    for await (const chunk of generateChatReplyStream(messages, {
      enableImageGeneration: true,
      userId: "user-1",
    }))
      chunks.push(chunk);
    expect(mocks.generateImage).toHaveBeenCalledWith(
      "a signed contract on a desk",
      expect.objectContaining({ userId: "user-1" }),
    );
    const deltas = chunks
      .filter((chunk) => chunk.type === "delta")
      .map((chunk) => chunk.text);
    expect(deltas[0]).toBe(markdown);
    const done = chunks.at(-1);
    if (done?.type !== "done") throw new Error("missing done");
    expect(done.reply.message).toBe(`${markdown}\n\nAnswer [1]`);
    expect(JSON.stringify(done.reply.agentMessages)).not.toContain("base64");
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(
      '"attached"',
    );
    expect(done.reply.toolActivity).toEqual([
      {
        id: "call-0",
        tool: "generate_image",
        query: "a signed contract on a desk",
        status: "complete",
      },
    ]);

    const withoutImages = scriptedModel();
    mocks.responses.mockReturnValue(withoutImages);
    await generateChatReply(messages, { enableWebSearch: true });
    expect(
      withoutImages.doStreamCalls[0]?.tools?.map((item) => item.name),
    ).toEqual(["search_web"]);
  });

  it("keeps an image made by the endpoint's hosted image tool", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUg==";
    const model = sequencedModel([hostedImageStep([{ result: png }])]);
    mocks.responses.mockReturnValue(model);
    const chunks: ChatReplyStreamChunk[] = [];
    for await (const chunk of generateChatReplyStream(messages, {
      enableImageGeneration: true,
    }))
      chunks.push(chunk);
    const markdown = `![Generated image](data:image/png;base64,${png})`;
    expect(
      chunks.filter((chunk) => chunk.type === "delta").map((chunk) => chunk.text),
    ).toEqual([markdown]);
    const done = chunks.at(-1);
    if (done?.type !== "done") throw new Error("missing done");
    expect(done.reply.message).toBe(markdown);
    expect(done.reply.toolActivity).toEqual([
      { id: "ig-0", tool: "generate_image", query: "", status: "complete" },
    ]);
    // The provider-executed exchange has no tool message to pair with, so it is never replayed.
    expect(done.reply.agentMessages).toBeUndefined();
    expect(mocks.generateImage).not.toHaveBeenCalled();
  });

  it("drops hosted images that are disabled, not PNG, or over budget", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUg==";
    mocks.responses.mockReturnValue(
      sequencedModel([hostedImageStep([{ result: png }])]),
    );
    await expect(generateChatReply(messages)).rejects.toThrow(
      "AI stream ended before successful completion",
    );

    mocks.responses.mockReturnValue(
      sequencedModel([
        hostedImageStep(
          [
            { result: "/9j/4AAQSkZJRgABAQ==" },
            { result: png },
            { result: png },
            { result: png },
          ],
          "Here it is.",
        ),
      ]),
    );
    const reply = await generateChatReply(messages, {
      enableImageGeneration: true,
    });
    const markdown = `![Generated image](data:image/png;base64,${png})`;
    expect(reply.message).toBe(`${markdown}\n\n${markdown}\n\nHere it is.`);
    expect(reply.toolActivity?.map(({ id, status }) => [id, status])).toEqual([
      ["ig-0", "error"],
      ["ig-1", "complete"],
      ["ig-2", "complete"],
      ["ig-3", "error"],
    ]);
  });

  it("shares one image budget between generate_image and hosted image calls", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUg==";
    const hosted = `![Generated image](data:image/png;base64,${png})`;
    const local = "![Generated image](data:image/png;base64,AAAA)";
    mocks.generateImage.mockResolvedValue({
      message: local,
      model: "gpt-image-2.5-sunburst",
      provider: "primary-openai-compatible",
    });
    mocks.responses.mockReturnValue(
      sequencedModel([
        toolStep(0, "generate_image", { prompt: "a contract" }),
        hostedImageStep([{ result: png }, { result: png }], "Done."),
      ]),
    );
    const localFirst = await generateChatReply(messages, {
      enableImageGeneration: true,
    });
    expect(localFirst.message).toBe(`${local}\n\n${hosted}\n\nDone.`);
    expect(
      localFirst.toolActivity?.map(({ id, status }) => [id, status]),
    ).toEqual([
      ["call-0", "complete"],
      ["ig-0", "complete"],
      ["ig-1", "error"],
    ]);

    mocks.generateImage.mockClear();
    const hostedFirst = sequencedModel([
      hostedImageStep([{ result: png }, { result: png }], "", {
        toolName: "generate_image",
        input: { prompt: "one more" },
      }),
    ]);
    mocks.responses.mockReturnValue(hostedFirst);
    const reply = await generateChatReply(messages, {
      enableImageGeneration: true,
    });
    expect(mocks.generateImage).not.toHaveBeenCalled();
    expect(reply.message).toBe(`${hosted}\n\n${hosted}\n\nAnswer [1]`);
    expect(reply.toolActivity?.at(-1)).toMatchObject({
      id: "call-then",
      status: "error",
    });
    expect(JSON.stringify(hostedFirst.doStreamCalls[1]?.prompt)).toContain(
      "Image budget for this reply is exhausted",
    );
  });

  it("returns image failures to the model as tool errors", async () => {
    mocks.generateImage.mockRejectedValue(
      Object.assign(new Error("upstream 500 with secret details"), {
        status: 500,
      }),
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const model = sequencedModel([
      toolStep(0, "generate_image", { prompt: "anything" }),
    ]);
    mocks.responses.mockReturnValue(model);
    const reply = await generateChatReply(messages, {
      enableImageGeneration: true,
    });
    expect(reply.message).toBe("Answer [1]");
    expect(reply.toolActivity?.[0]?.status).toBe("error");
    const continuation = JSON.stringify(model.doStreamCalls[1]?.prompt);
    expect(continuation).toContain("Image generation failed");
    expect(continuation).not.toContain("secret details");
    expect(logged).toHaveBeenCalledWith("Image generation tool failed", {
      provider: "primary-openai-compatible",
      model: "image-model",
      errorClass: "Error",
      statusCode: 500,
    });
    expect(JSON.stringify(logged.mock.calls)).not.toContain("secret details");
  });

});

describe("provider startup timing hooks", () => {
  it("excludes opening metadata and emits first-useful only once while preserving content", async () => {
    let now = 10;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const events: { event: string; at: number }[] = [];
    let source!: ReadableStreamDefaultController;
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            source = controller;
          },
        }),
      }),
    });
    mocks.responses.mockReturnValue(model);
    const routed = createRoutedModel(providers(), {
      onTiming: (event) => events.push({ event, at: performance.now() }),
    });
    const opening = routed.model.doStream({ prompt: [] });
    expect(events).toEqual([{ event: "provider_start", at: 10 }]);
    now = 20;
    source.enqueue({ type: "stream-start", warnings: [] });
    source.enqueue({ type: "response-metadata", id: "synthetic" });
    source.enqueue({ type: "text-start", id: "text" });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toHaveLength(1);
    now = 40;
    source.enqueue({
      type: "text-delta",
      id: "text",
      delta: "Synthetic answer",
    });
    const { stream } = await opening;
    source.enqueue({ type: "text-delta", id: "text", delta: " continued" });
    source.close();
    const parts = [];
    const reader = stream.getReader();
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      parts.push(part.value);
    }
    expect(events).toEqual([
      { event: "provider_start", at: 10 },
      { event: "provider_first_useful", at: 40 },
    ]);
    expect(
      parts
        .filter((part) => part.type === "text-delta")
        .map((part) => part.delta)
        .join(""),
    ).toBe("Synthetic answer continued");
  });

  it("keeps firsts across fallback and multiple tool steps", async () => {
    const primary = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error("synthetic failure");
      },
    });
    const fallback = scriptedModel(["query"]);
    mocks.responses.mockImplementation((name: string) =>
      name === "primary" ? primary : fallback,
    );
    const onTiming = vi.fn();
    const reply = await generateChatReply(messages, {
      enableWebSearch: true,
      onTiming,
    });
    expect(reply.provider).toBe("openrouter");
    expect(fallback.doStreamCalls).toHaveLength(2);
    expect(onTiming.mock.calls).toEqual([
      ["provider_start"],
      ["provider_first_useful"],
    ]);
  });

  it("does not label an error-only stream as useful output", async () => {
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [{ type: "error", error: new Error("synthetic failure") }],
        }),
      }),
    });
    mocks.responses.mockReturnValue(model);
    const onTiming = vi.fn();
    await expect(generateChatReply(messages, { onTiming })).rejects.toThrow(
      "synthetic failure",
    );
    expect(onTiming.mock.calls).toEqual([["provider_start"]]);
  });
});

describe("caller-controlled error reporting", () => {
  function errorStreamModel(error: Error) {
    return new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [{ type: "error", error }],
        }),
      }),
    });
  }
  /** Opens with content, then waits until the run is aborted. */
  function stalledModel() {
    return new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "text" });
            controller.enqueue({
              type: "text-delta",
              id: "text",
              delta: "Partial",
            });
            abortSignal?.addEventListener("abort", () =>
              controller.error(abortSignal.reason),
            );
          },
        }),
      }),
    });
  }
  const deadline = () =>
    new DOMException("Service request timed out", "TimeoutError");

  it("keeps the AI SDK's default stream-error logging unless asked", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.responses.mockReturnValue(
      errorStreamModel(new Error("raw upstream detail")),
    );
    await expect(generateChatReply(messages)).rejects.toThrow(
      "raw upstream detail",
    );
    expect(errorLog).toHaveBeenCalled();
  });

  it("routes stream errors to onStreamError instead of the console", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("raw upstream detail");
    mocks.responses.mockReturnValue(errorStreamModel(failure));
    const onStreamError = vi.fn();
    await expect(
      engine.generateChatReply(messages, { ...options(), onStreamError }),
    ).rejects.toThrow("raw upstream detail");
    expect(onStreamError).toHaveBeenCalledWith(failure);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it("reports an abort generically by default", async () => {
    mocks.responses.mockReturnValue(stalledModel());
    const controller = new AbortController();
    const reply = engine.generateChatReply(messages, {
      ...options(),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(deadline()), 10);
    await expect(reply).rejects.toThrow("Chat generation aborted");
  });

  it("rethrows the abort reason when asked", async () => {
    mocks.responses.mockReturnValue(stalledModel());
    const controller = new AbortController();
    const reason = deadline();
    const reply = engine.generateChatReply(messages, {
      ...options(),
      signal: controller.signal,
      rethrowAbortReason: true,
    });
    setTimeout(() => controller.abort(reason), 10);
    await expect(reply).rejects.toBe(reason);
  });
});

describe("verifyAnswer repair pass", () => {
  function textStep(text: string) {
    return {
      stream: simulateReadableStream({
        initialDelayInMs: null,
        chunkDelayInMs: null,
        chunks: [
          { type: "text-start", id: "text" },
          { type: "text-delta", id: "text", delta: text },
          { type: "text-end", id: "text" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage,
          },
        ],
      }),
    };
  }

  it("emits no revision chunk and runs once when verifyAnswer returns null", async () => {
    const model = sequencedModel([textStep("Verified answer.")]);
    mocks.responses.mockReturnValue(model);
    const verifyAnswer = vi.fn(async () => null);
    const chunks: ChatReplyStreamChunk[] = [];
    for await (const chunk of engine.generateChatReplyStream(messages, {
      ...options(),
      verifyAnswer,
    })) {
      chunks.push(chunk);
    }

    expect(verifyAnswer).toHaveBeenCalledExactlyOnceWith("Verified answer.");
    expect(model.doStreamCalls).toHaveLength(1);
    expect(chunks.map((chunk) => chunk.type)).toEqual(["delta", "done"]);
    const done = chunks.at(-1);
    expect(done?.type === "done" && done.reply.message).toBe("Verified answer.");
  });

  it("runs at most one repair pass with feedback appended, streams repair tool calls, and emits a revision chunk", async () => {
    const readText = vi.fn(async () => ({
      clause: "The monthly fee is 1,200 GBP.",
    }));
    const model = sequencedModel([
      textStep("Draft answer claiming 9,999 GBP."),
      toolStep(1, "inspect_clause", { topic: "fee" }),
      textStep("Corrected answer: the monthly fee is 1,200 GBP."),
    ]);
    mocks.responses.mockReturnValue(model);
    const verifyAnswer = vi.fn(
      async () => "Quote mismatch: verify the fee clause and rewrite.",
    );
    const chunks: ChatReplyStreamChunk[] = [];
    for await (const chunk of engine.generateChatReplyStream(messages, {
      ...options(),
      tools: {
        extensions: [
          {
            toolNames: ["inspect_clause"],
            createTools: ({ onEvidence }) => ({
              inspect_clause: tool({
                description: "Inspect a clause",
                inputSchema: z.object({ topic: z.string() }),
                execute: async () => {
                  const res = await readText();
                  onEvidence(res.clause);
                  return res;
                },
              }),
            }),
          },
        ],
      },
      verifyAnswer,
    })) {
      chunks.push(chunk);
    }

    // verifyAnswer ran exactly once (never looped a second time).
    expect(verifyAnswer).toHaveBeenCalledExactlyOnceWith(
      "Draft answer claiming 9,999 GBP.",
    );
    // 1 initial step + 2 steps in the repair pass (tool call + final text).
    expect(model.doStreamCalls).toHaveLength(3);
    // The repair pass prompt appended the draft assistant answer and feedback user message.
    const repairPrompt = model.doStreamCalls[1]?.prompt ?? [];
    expect(repairPrompt).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "assistant" }),
        expect.objectContaining({
          role: "user",
          content: [
            {
              type: "text",
              text: "Quote mismatch: verify the fee clause and rewrite.",
            },
          ],
        }),
      ]),
    );
    // Pass 1 streamed delta; repair pass streamed tool progress (not raw deltas) and yielded revision.
    expect(chunks.map((chunk) => chunk.type)).toEqual([
      "delta",
      "tool",
      "tool",
      "revision",
      "done",
    ]);
    const revision = chunks.find((chunk) => chunk.type === "revision");
    expect(revision).toEqual({
      type: "revision",
      text: "Corrected answer: the monthly fee is 1,200 GBP.",
    });
    const done = chunks.at(-1);
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.reply.message).toBe(
        "Corrected answer: the monthly fee is 1,200 GBP.",
      );
      expect(done.reply.toolActivity).toEqual([
        {
          id: "call-1",
          tool: "inspect_clause",
          query: "",
          status: "complete",
        },
      ]);
      // Compacted replay keeps the repair pass's tool exchange and never leaks the feedback user message.
      expect(
        done.reply.agentMessages?.every(
          (message) => message.role === "assistant" || message.role === "tool",
        ),
      ).toBe(true);
      expect(done.reply.figures).toBe("ok");
    }
  });

  it("does not execute a tool excluded from the repair pass even if the model calls it", async () => {
    const save = vi.fn(async () => ({ saved: true }));
    const model = sequencedModel([
      textStep("Unverified draft."),
      toolStep(1, "save_notes", {}),
      textStep("Corrected quotation."),
    ]);
    mocks.responses.mockReturnValue(model);
    const reply = await engine.generateChatReply(messages, {
      ...options(),
      tools: {
        extensions: [
          {
            toolNames: ["save_notes", "check_quotes"],
            createTools: () => ({
              save_notes: tool({ inputSchema: z.object({}), execute: save }),
              check_quotes: tool({
                inputSchema: z.object({}),
                execute: async () => [],
              }),
            }),
          },
        ],
      },
      verifyAnswer: async () => "Fix the quotation.",
      repairTools: ["check_quotes"],
    });
    expect(model.doStreamCalls[0]?.tools?.map((t) => t.name)).toContain(
      "save_notes",
    );
    expect(model.doStreamCalls[1]?.tools?.map((t) => t.name)).toEqual([
      "check_quotes",
    ]);
    expect(save).not.toHaveBeenCalled();
    expect(reply.message).toBe("Corrected quotation.");
  });

  it("returns the repaired answer from non-streaming generateChatReply", async () => {
    const model = sequencedModel([
      textStep("Unverified draft."),
      textStep("Repaired final answer."),
    ]);
    mocks.responses.mockReturnValue(model);
    const verifyAnswer = vi.fn(async () => "Fix the quotation.");

    const reply = await engine.generateChatReply(messages, {
      ...options(),
      verifyAnswer,
    });

    expect(verifyAnswer).toHaveBeenCalledTimes(1);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(reply.message).toBe("Repaired final answer.");
  });

  it("aborts promptly if the turn signal fires while verifyAnswer is pending", async () => {
    const model = sequencedModel([textStep("Draft.")]);
    mocks.responses.mockReturnValue(model);
    const controller = new AbortController();
    const reason = new DOMException("Cancelled", "AbortError");
    const run = engine.generateChatReply(messages, {
      ...options(),
      signal: controller.signal,
      rethrowAbortReason: true,
      verifyAnswer: () => new Promise<string | null>(() => {}),
    });
    setTimeout(() => controller.abort(reason), 10);
    await expect(run).rejects.toBe(reason);
    expect(model.doStreamCalls).toHaveLength(1);
  });
});

describe("tool approval pause and resume", () => {
  const APPROVAL_SECRET = "test-approval-secret-123456";

  function textStep(text: string) {
    return {
      stream: simulateReadableStream({
        initialDelayInMs: null,
        chunkDelayInMs: null,
        chunks: [
          { type: "text-start", id: "text" },
          { type: "text-delta", id: "text", delta: text },
          { type: "text-end", id: "text" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage,
          },
        ],
      }),
    };
  }

  function approvalOptions(
    execute: (input: { title: string; body: string }) => Promise<{ saved: boolean; id: string }>,
    secret: string = APPROVAL_SECRET,
  ): engine.ChatEngineOptions {
    return {
      ...options(),
      toolApproval: { write_note: "user-approval" },
      experimental_toolApprovalSecret: secret,
      tools: {
        extensions: [
          {
            toolNames: ["write_note"],
            describeInput: (_tool, input) =>
              typeof (input as { title?: unknown })?.title === "string"
                ? String((input as { title: string }).title)
                : "",
            createTools: () => ({
              write_note: tool({
                description: "Persist a note for the contract",
                inputSchema: z.object({
                  title: z.string(),
                  body: z.string(),
                }),
                execute,
              }),
            }),
          },
        ],
      },
    };
  }

  it("pauses for user approval and completes the full approval round trip on resume", async () => {
    const execute = vi.fn(async (input: { title: string; body: string }) => ({
      saved: true,
      id: `note:${input.title}`,
    }));
    const noteInput = {
      title: "Renewal notice",
      body: "30 days written notice before expiry.",
    };

    // Pass 1: model requests write_note; engine pauses before execution.
    const pass1Model = sequencedModel([toolStep(0, "write_note", noteInput)]);
    mocks.responses.mockReturnValue(pass1Model);

    const pass1Chunks: ChatReplyStreamChunk[] = [];
    for await (const chunk of engine.generateChatReplyStream(
      [{ role: "user", content: "Save a note about the renewal notice." }],
      approvalOptions(execute),
    )) {
      pass1Chunks.push(chunk);
    }

    expect(execute).not.toHaveBeenCalled();
    expect(pass1Model.doStreamCalls).toHaveLength(1);

    const toolChunk = pass1Chunks.find((chunk) => chunk.type === "tool");
    expect(toolChunk).toEqual({
      type: "tool",
      activity: {
        id: "call-0",
        tool: "write_note",
        query: "Renewal notice",
        status: "running",
      },
    });

    const approvalChunk = pass1Chunks.find(
      (chunk) => chunk.type === "approval",
    );
    expect(approvalChunk?.type).toBe("approval");
    if (approvalChunk?.type !== "approval")
      throw new Error("missing approval chunk");
    expect(approvalChunk.request.tool).toBe("write_note");
    expect(approvalChunk.request.input).toEqual(noteInput);
    expect(approvalChunk.request.approvalId).toBeTruthy();

    const pass1Done = pass1Chunks.at(-1);
    expect(pass1Done?.type).toBe("done");
    if (pass1Done?.type !== "done") throw new Error("missing pass 1 done");
    const pass1Reply = pass1Done.reply;
    expect(pass1Reply.message).toBe("");
    expect(pass1Reply.pendingApprovals).toEqual([approvalChunk.request]);
    expect(pass1Reply.agentMessages).toBeDefined();

    const assistantParts = pass1Reply.agentMessages?.flatMap((message) =>
      message.role === "assistant" && Array.isArray(message.content)
        ? message.content
        : [],
    );
    const signedRequest = assistantParts?.find(
      (part) => part.type === "tool-approval-request",
    ) as
      | {
          type: "tool-approval-request";
          approvalId: string;
          toolCallId: string;
          signature?: string;
        }
      | undefined;
    expect(signedRequest).toBeDefined();
    expect(signedRequest?.approvalId).toBe(approvalChunk.request.approvalId);
    expect(signedRequest?.toolCallId).toBe("call-0");
    expect(typeof signedRequest?.signature).toBe("string");
    expect(signedRequest?.signature?.length).toBeGreaterThan(0);

    // Pass 2: resume with approval; execute runs once and model produces the final answer.
    const pass2Model = sequencedModel([
      textStep("Saved your renewal notice note (note:Renewal notice)."),
    ]);
    mocks.responses.mockReturnValue(pass2Model);

    const pass2Chunks: ChatReplyStreamChunk[] = [];
    for await (const chunk of engine.generateChatReplyStream(
      [
        { role: "user", content: "Save a note about the renewal notice." },
        {
          role: "assistant",
          content: pass1Reply.message,
          awaitingApproval: true,
          agentMessages: pass1Reply.agentMessages,
          approvalResponses: [
            {
              approvalId: approvalChunk.request.approvalId,
              approved: true,
            },
          ],
        },
      ],
      approvalOptions(execute),
    )) {
      pass2Chunks.push(chunk);
    }

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(noteInput, expect.anything());
    expect(pass2Model.doStreamCalls).toHaveLength(1);
    expect(JSON.stringify(pass2Model.doStreamCalls[0]?.prompt)).toContain(
      "note:Renewal notice",
    );

    const pass2Deltas = pass2Chunks
      .filter((chunk) => chunk.type === "delta")
      .map((chunk) => chunk.text)
      .join("");
    expect(pass2Deltas).toBe(
      "Saved your renewal notice note (note:Renewal notice).",
    );

    const pass2Done = pass2Chunks.at(-1);
    expect(pass2Done?.type).toBe("done");
    if (pass2Done?.type !== "done") throw new Error("missing pass 2 done");
    expect(pass2Done.reply.message).toBe(
      "Saved your renewal notice note (note:Renewal notice).",
    );
    expect(pass2Done.reply.pendingApprovals).toBeUndefined();
    expect(pass2Done.reply.toolActivity).toEqual([
      {
        id: "call-0",
        tool: "write_note",
        query: "Renewal notice",
        status: "complete",
      },
    ]);

    const mergedPartTypes = pass2Done.reply.agentMessages?.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.map((part) => part.type)
        : [],
    );
    expect(mergedPartTypes).toEqual(
      expect.arrayContaining([
        "tool-call",
        "tool-approval-request",
        "tool-approval-response",
        "tool-result",
      ]),
    );
  });

  it("handles owner denial cleanly without ever executing the gated tool", async () => {
    const execute = vi.fn(async () => ({ saved: true, id: "should-not-run" }));
    const noteInput = { title: "Delete clause", body: "Remove indemnity" };

    mocks.responses.mockReturnValue(
      sequencedModel([toolStep(0, "write_note", noteInput)]),
    );
    const pass1Reply = await engine.generateChatReply(
      [{ role: "user", content: "Save that note." }],
      approvalOptions(execute),
    );
    expect(execute).not.toHaveBeenCalled();
    const pending = pass1Reply.pendingApprovals?.[0];
    expect(pending).toBeDefined();

    const pass2Model = sequencedModel([
      textStep("Understood — I did not save the note because you declined."),
    ]);
    mocks.responses.mockReturnValue(pass2Model);

    const pass2Reply = await engine.generateChatReply(
      [
        { role: "user", content: "Save that note." },
        {
          role: "assistant",
          content: pass1Reply.message,
          awaitingApproval: true,
          agentMessages: pass1Reply.agentMessages,
          approvalResponses: [
            {
              approvalId: pending!.approvalId,
              approved: false,
              reason: "Owner declined",
            },
          ],
        },
      ],
      approvalOptions(execute),
    );

    expect(execute).not.toHaveBeenCalled();
    expect(pass2Model.doStreamCalls).toHaveLength(1);
    const promptJson = JSON.stringify(pass2Model.doStreamCalls[0]?.prompt);
    expect(promptJson).toContain("execution-denied");
    expect(promptJson).toContain("Owner declined");
    expect(pass2Reply.message).toBe(
      "Understood — I did not save the note because you declined.",
    );
    expect(pass2Reply.pendingApprovals).toBeUndefined();
    expect(pass2Reply.toolActivity).toEqual([
      expect.objectContaining({
        id: "call-0",
        tool: "write_note",
        status: "error",
      }),
    ]);
  });

  it("rejects forged approval IDs, tampered signatures, and mismatched secrets without executing", async () => {
    const execute = vi.fn(async () => ({ saved: true, id: "should-not-run" }));
    const noteInput = { title: "Confidential", body: "Do not run" };

    mocks.responses.mockReturnValue(
      sequencedModel([toolStep(0, "write_note", noteInput)]),
    );
    const pass1Reply = await engine.generateChatReply(
      [{ role: "user", content: "Save that note." }],
      approvalOptions(execute),
    );
    const pending = pass1Reply.pendingApprovals?.[0];
    expect(pending).toBeDefined();

    // 1. Forged / unknown approvalId in approvalResponses.
    mocks.responses.mockReturnValue(sequencedModel([textStep("Should fail.")]));
    await expect(
      engine.generateChatReply(
        [
          { role: "user", content: "Save that note." },
          {
            role: "assistant",
            content: "",
            awaitingApproval: true,
            agentMessages: pass1Reply.agentMessages,
            approvalResponses: [
              { approvalId: "forged-approval-id", approved: true },
            ],
          },
        ],
        { ...approvalOptions(execute), onStreamError: () => {} },
      ),
    ).rejects.toThrow(/forged-approval-id/);
    expect(execute).not.toHaveBeenCalled();

    // 2. Tampered signature on the persisted tool-approval-request.
    const tamperedMessages = structuredClone(pass1Reply.agentMessages ?? []);
    for (const msg of tamperedMessages) {
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part.type === "tool-approval-request") {
            (part as { signature?: string }).signature = "tampered-signature";
          }
        }
      }
    }
    mocks.responses.mockReturnValue(sequencedModel([textStep("Should fail.")]));
    await expect(
      engine.generateChatReply(
        [
          { role: "user", content: "Save that note." },
          {
            role: "assistant",
            content: "",
            awaitingApproval: true,
            agentMessages: tamperedMessages,
            approvalResponses: [
              { approvalId: pending!.approvalId, approved: true },
            ],
          },
        ],
        { ...approvalOptions(execute), onStreamError: () => {} },
      ),
    ).rejects.toThrow(/invalid signature/i);
    expect(execute).not.toHaveBeenCalled();

    // 3. Wrong experimental_toolApprovalSecret on resume.
    mocks.responses.mockReturnValue(sequencedModel([textStep("Should fail.")]));
    await expect(
      engine.generateChatReply(
        [
          { role: "user", content: "Save that note." },
          {
            role: "assistant",
            content: "",
            awaitingApproval: true,
            agentMessages: pass1Reply.agentMessages,
            approvalResponses: [
              { approvalId: pending!.approvalId, approved: true },
            ],
          },
        ],
        {
          ...approvalOptions(execute, "wrong-approval-secret-999999"),
          onStreamError: () => {},
        },
      ),
    ).rejects.toThrow(/invalid signature/i);
    expect(execute).not.toHaveBeenCalled();
  });

  it("resumes a step that asked for two writes once both are answered, through a JSON round trip", async () => {
    const execute = vi.fn(async (input: { title: string; body: string }) => ({
      saved: true,
      id: `note:${input.title}`,
    }));
    const first = { title: "Renewal", body: "30 days notice." };
    const second = { title: "Liability", body: "Cap at fees." };
    mocks.responses.mockReturnValue(
      sequencedModel([
        {
          stream: simulateReadableStream({
            initialDelayInMs: null,
            chunkDelayInMs: null,
            chunks: [
              { type: "tool-call", toolCallId: "call-a", toolName: "write_note", input: JSON.stringify(first) },
              { type: "tool-call", toolCallId: "call-b", toolName: "write_note", input: JSON.stringify(second) },
              { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage },
            ],
          }),
        },
      ]),
    );
    const paused = await engine.generateChatReply(
      [{ role: "user", content: "Save both notes." }],
      approvalOptions(execute),
    );
    expect(execute).not.toHaveBeenCalled();
    expect(paused.pendingApprovals?.map((item) => item.input)).toEqual([first, second]);
    const [approve, deny] = paused.pendingApprovals!;

    // Stored as JSON in the database and read back, as the route does.
    const stored = JSON.parse(JSON.stringify(paused.agentMessages)) as unknown;
    const resumeModel = sequencedModel([textStep("Saved the renewal note only.")]);
    mocks.responses.mockReturnValue(resumeModel);
    const resumed = await engine.generateChatReply(
      [
        { role: "user", content: "Save both notes." },
        {
          role: "assistant",
          content: "",
          awaitingApproval: true,
          agentMessages: stored as ChatMessage["agentMessages"],
          approvalResponses: [
            { approvalId: approve!.approvalId, approved: true },
            { approvalId: deny!.approvalId, approved: false, reason: "Not this one." },
          ],
        },
      ],
      approvalOptions(execute),
    );

    expect(execute).toHaveBeenCalledExactlyOnceWith(first, expect.anything());
    const prompt = JSON.stringify(resumeModel.doStreamCalls[0]?.prompt);
    expect(prompt).toContain("note:Renewal");
    expect(prompt).toContain("Not this one.");
    expect(resumed.message).toBe("Saved the renewal note only.");
    expect(resumed.pendingApprovals).toBeUndefined();
    expect(resumed.toolActivity).toHaveLength(2);
    expect(resumed.toolActivity).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "call-a", status: "complete" }),
        expect.objectContaining({ id: "call-b", status: "error" }),
      ]),
    );
    // The finished turn replays as an ordinary tool exchange on later turns.
    const replay = compactAgentMessages(resumed.agentMessages);
    const results = replay?.flatMap((message) =>
      message.role === "tool" ? message.content.filter((part) => part.type === "tool-result") : [],
    );
    expect(results?.map((part) => part.toolCallId).sort()).toEqual(["call-a", "call-b"]);
  });

  it("pauses for approval rather than for time when a step both runs late and asks for a write", async () => {
    const execute = vi.fn(async () => ({ saved: true, id: "never" }));
    mocks.responses.mockReturnValue(
      sequencedModel([toolStep(0, "write_note", { title: "T", body: "B" })]),
    );
    const reply = await engine.generateChatReply(
      [{ role: "user", content: "Save it." }],
      { ...approvalOptions(execute), pauseAfterMs: 0 },
    );
    expect(execute).not.toHaveBeenCalled();
    expect(reply.pendingApprovals).toHaveLength(1);
    expect(reply.paused).toBeUndefined();
  });

  it("leaves a gateway-style run without approval options unchanged", async () => {
    const execute = vi.fn(async () => ({ saved: true, id: "ran" }));
    mocks.responses.mockReturnValue(
      sequencedModel([
        toolStep(0, "write_note", { title: "T", body: "B" }),
        textStep("Done."),
      ]),
    );
    const { toolApproval: _a, experimental_toolApprovalSecret: _b, ...plain } =
      approvalOptions(execute);
    const reply = await engine.generateChatReply(
      [{ role: "user", content: "Save it." }],
      plain,
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(reply.message).toBe("Done.");
    expect(reply.pendingApprovals).toBeUndefined();
  });

  it("still throws when a stream ends with finishReason tool-calls and empty text with no pending approval", async () => {
    mocks.responses.mockReturnValue(
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            initialDelayInMs: null,
            chunkDelayInMs: null,
            chunks: [
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: undefined },
                usage,
              },
            ],
          }),
        }),
      }),
    );

    await expect(generateChatReply(messages)).rejects.toThrow(
      "Chat did not complete (tool-calls)",
    );
  });
});

describe("step budget and out-of-time pause", () => {
  const searchOptions = () => options({ enableWebSearch: true });

  it("keeps ten steps by default and never pauses without pauseAfterMs", async () => {
    expect(engine.CHAT_MAX_STEPS).toBe(10);
    const model = scriptedModel(["A", "B", "C", "D", "E", "F", "G", "H", "I"]);
    mocks.responses.mockReturnValue(model);
    const reply = await engine.generateChatReply(messages, searchOptions());
    expect(model.doStreamCalls).toHaveLength(10);
    expect(reply.paused).toBeUndefined();
  });

  it("takes the caller's step budget and asks its last step to answer without tools", async () => {
    const model = scriptedModel(["A", "B", "C"]);
    mocks.responses.mockReturnValue(model);
    const reply = await engine.generateChatReply(messages, {
      ...searchOptions(),
      maxSteps: 4,
    });
    expect(model.doStreamCalls).toHaveLength(4);
    expect(model.doStreamCalls[2]?.toolChoice).not.toEqual({ type: "none" });
    expect(model.doStreamCalls[3]?.toolChoice).toEqual({ type: "none" });
    expect(reply.message).toBe("Answer [1]");
  });

  it("raises the budget when the turn becomes a task and never lowers it again", async () => {
    let budget = 3;
    mocks.search.mockImplementation(async (query: string) => {
      // The first search makes this a task; a later attempt to shrink the budget is ignored.
      budget = query === "A" ? 6 : 2;
      return { provider: "brave", query, brief: null, results: [] };
    });
    const model = scriptedModel(["A", "B", "C", "D", "E"]);
    mocks.responses.mockReturnValue(model);
    await engine.generateChatReply(messages, {
      ...searchOptions(),
      maxSteps: () => budget,
    });
    expect(model.doStreamCalls).toHaveLength(6);
    expect(model.doStreamCalls[2]?.toolChoice).not.toEqual({ type: "none" });
    expect(model.doStreamCalls[5]?.toolChoice).toEqual({ type: "none" });
  });

  it("pauses at a step boundary once out of time, then resumes from the saved exchanges", async () => {
    const verifyAnswer = vi.fn(async () => null);
    mocks.responses.mockReturnValue(
      sequencedModel([
        {
          stream: simulateReadableStream({
            initialDelayInMs: null,
            chunkDelayInMs: null,
            chunks: [
              { type: "text-start", id: "text" },
              { type: "text-delta", id: "text", delta: "Checking the web first." },
              { type: "text-end", id: "text" },
              {
                type: "tool-call",
                toolCallId: "call-late",
                toolName: "search_web",
                input: JSON.stringify({ query: "late payment interest" }),
              },
              { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage },
            ],
          }),
        },
      ]),
    );
    const chunks: ChatReplyStreamChunk[] = [];
    for await (const chunk of engine.generateChatReplyStream(messages, {
      ...searchOptions(),
      pauseAfterMs: 0,
      verifyAnswer,
    }))
      chunks.push(chunk);
    const done = chunks.at(-1);
    if (done?.type !== "done") throw new Error("expected a done chunk");
    const paused = done.reply;
    // The finished tool exchange is kept; nothing is checked or repaired once time is short.
    expect(paused.paused).toBe("out_of_time");
    expect(paused.message).toBe("Checking the web first.");
    expect(verifyAnswer).not.toHaveBeenCalled();
    expect(mocks.search).toHaveBeenCalledOnce();
    expect(paused.toolActivity).toEqual([
      expect.objectContaining({ id: "call-late", status: "complete" }),
    ]);
    const stored = JSON.parse(JSON.stringify(paused.agentMessages)) as ChatMessage["agentMessages"];
    expect(JSON.stringify(stored)).toContain("Evidence for late payment interest");

    const resumeModel = scriptedModel();
    mocks.responses.mockReturnValue(resumeModel);
    const resumed = await engine.generateChatReply(
      [
        ...messages,
        { role: "assistant", content: paused.message, agentMessages: stored, pausedForTime: true },
      ],
      searchOptions(),
    );
    const prompt = resumeModel.doStreamCalls[0]?.prompt ?? [];
    // The model carries on from the tool result; the partial text is not replayed as an answer.
    expect(prompt.at(-1)?.role).toBe("tool");
    expect(JSON.stringify(prompt)).toContain("Evidence for late payment interest");
    expect(JSON.stringify(prompt)).not.toContain("Checking the web first.");
    expect(resumed.message).toBe("Answer [1]");
    expect(resumed.paused).toBeUndefined();
    expect(mocks.search).toHaveBeenCalledOnce();
  });

  it("finishes a turn that answers before running out of time", async () => {
    mocks.responses.mockReturnValue(scriptedModel());
    const reply = await engine.generateChatReply(messages, {
      ...searchOptions(),
      pauseAfterMs: 0,
    });
    expect(reply.message).toBe("Answer [1]");
    expect(reply.paused).toBeUndefined();
  });
});
