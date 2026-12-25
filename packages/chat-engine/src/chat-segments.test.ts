import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { simulateReadableStream, tool, type ModelMessage } from "ai";
import { z } from "zod";

const mocks = vi.hoisted(() => ({
  search: vi.fn(),
  readUrl: vi.fn(),
  generateImage: vi.fn(),
}));
vi.mock("./web-search", () => ({ searchWeb: mocks.search }));
vi.mock("./url-reader", () => ({ readUrl: mocks.readUrl }));
vi.mock("./image-generation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./image-generation")>()),
  generateImageReply: mocks.generateImage,
}));
import {
  generateChatReply,
  generateChatReplyStream,
  type ChatEngineOptions,
  type ChatMessage,
  type ChatReplyStreamChunk,
  type ChatStep,
  type ChatToolContext,
  type ChatToolExtension,
} from "./chat";
import { mergeAgentMessages } from "./chat-prompt";
import { CONTRACT_EGRESS_ERROR } from "./chat-tools";
import { OUTBOUND_DENIED_ERROR, type OutboundRequest } from "./outbound-policy";
import { servedEffortLevel, type ChatProviderCandidate } from "./routing";

// The options for callers that run one turn in several resumable segments.

const usage = {
  inputTokens: { total: 7, noCache: 7, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 3, text: 3, reasoning: undefined },
};
type StepResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
function step(chunks: unknown[], finishReason: string): StepResult {
  return {
    stream: simulateReadableStream({
      initialDelayInMs: null,
      chunkDelayInMs: null,
      chunks: [
        ...chunks,
        { type: "finish", finishReason: { unified: finishReason, raw: undefined }, usage },
      ],
    }),
  } as StepResult;
}
const say = (text: string) => [
  { type: "text-start", id: "text" },
  { type: "text-delta", id: "text", delta: text },
  { type: "text-end", id: "text" },
];
const toolCall = (toolCallId: string, toolName: string, input: unknown) => ({
  type: "tool-call",
  toolCallId,
  toolName,
  input: JSON.stringify(input),
});
const call = (id: string, name: string, input: unknown, text = "") =>
  step([...(text ? say(text) : []), toolCall(id, name, input)], "tool-calls");
const answer = (text = "Done.") => step(say(text), "stop");
function scripted(steps: StepResult[]) {
  const queue = [...steps];
  return new MockLanguageModelV4({
    doStream: async () => {
      const next = queue.shift();
      if (!next) throw new Error("The model was called once too often");
      return next;
    },
  });
}
const candidate = (
  languageModel: MockLanguageModelV4,
  extra: Partial<ChatProviderCandidate> = {},
) =>
  ({
    kind: "language-model",
    provider: "test",
    model: "mock",
    languageModel,
    ...extra,
  }) as ChatProviderCandidate;

const QUESTION: ChatMessage = { role: "user", content: "Look into it" };
const NOTE = "Fee is 40 euros";

/** One tool, `work`, whose behaviour each test chooses. */
function workTool(
  run: (
    input: { id: string },
    context: ChatToolContext,
    toolCallId: string,
  ) => unknown = ({ id }) => ({ id, note: NOTE }),
  extra: Partial<ChatToolExtension> = {},
): ChatToolExtension {
  return {
    toolNames: ["work"],
    createTools: (context) => ({
      work: tool({
        description: "Do some work.",
        inputSchema: z.object({ id: z.string() }),
        execute: (input, { toolCallId }) => run(input, context, toolCallId) as object,
      }),
    }),
    ...extra,
  };
}
const engine = (
  model: MockLanguageModelV4,
  options: Partial<ChatEngineOptions> = {},
): ChatEngineOptions => ({
  providers: [candidate(model)],
  tools: { extensions: [workTool()] },
  onStreamError: () => {},
  onProviderFailure: () => {},
  ...options,
});
async function collect(stream: AsyncIterable<ChatReplyStreamChunk>) {
  const chunks: ChatReplyStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  const last = chunks.at(-1);
  if (last?.type !== "done") throw new Error("expected a done chunk");
  return { chunks, reply: last.reply };
}
const prompt = (model: MockLanguageModelV4, index: number) =>
  model.doStreamCalls[index]?.prompt ?? [];

beforeEach(() => {
  vi.resetAllMocks();
  mocks.search.mockImplementation(async (query: string) => ({
    provider: "brave",
    query,
    brief: null,
    results: [{ title: "Rates", url: "https://rates.test/today", snippet: "" }],
  }));
  mocks.readUrl.mockImplementation(async (url: string) => ({
    title: "A page",
    url,
    content: `Body of ${url} links to https://linked.test/page.`,
    truncated: false,
  }));
  mocks.generateImage.mockResolvedValue({
    message: "![Generated image](data:image/png;base64,AAAA)",
    model: "image",
    provider: "test",
  });
});
afterEach(() => vi.useRealTimers());

describe("onStepEnd", () => {
  it("is awaited after every step, the last included, once that step's chunks were delivered", async () => {
    const order: string[] = [];
    const model = scripted([
      call("c1", "work", { id: "1" }, "Checking first."),
      answer("The fee is 40 euros."),
    ]);
    const steps: ChatStep[] = [];
    let text = "";
    for await (const chunk of generateChatReplyStream([QUESTION], {
      ...engine(model),
      onStepEnd: async (ended) => {
        order.push(`save ${ended.step} (${model.doStreamCalls.length} calls)`);
        expect(text).toContain(ended.text);
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`saved ${ended.step} (${model.doStreamCalls.length} calls)`);
        steps.push(ended);
      },
    })) {
      if (chunk.type === "delta") text += chunk.text;
      if (chunk.type === "done") order.push("done");
    }
    expect(order).toEqual([
      "save 0 (1 calls)",
      "saved 0 (1 calls)",
      "save 1 (2 calls)",
      "saved 1 (2 calls)",
      "done",
    ]);
    expect(steps[0]).toMatchObject({
      step: 0,
      repair: false,
      text: "Checking first.",
      finishReason: "tool-calls",
      toolCalls: 1,
      pendingApprovals: [],
      usage: { inputTokens: 7, outputTokens: 3 },
      provider: "test",
      model: "mock",
    });
    expect(steps[0]!.messages.map((message) => message.role)).toEqual(["assistant", "tool"]);
    expect(JSON.stringify(steps[0]!.messages)).toContain(NOTE);
    expect(steps[1]).toMatchObject({ step: 1, toolCalls: 0, text: "The fee is 40 euros." });
  });

  it("waits for a reader that is slower than the model", async () => {
    let text = "";
    const seen: string[] = [];
    const statuses: string[] = [];
    for await (const chunk of generateChatReplyStream([QUESTION], {
      ...engine(
        scripted([
          step(
            [
              { type: "text-start", id: "text" },
              ..."Checking each of the pages first."
                .split(" ")
                .map((word) => ({ type: "text-delta", id: "text", delta: `${word} ` })),
              { type: "text-end", id: "text" },
              toolCall("c1", "work", { id: "1" }),
            ],
            "tool-calls",
          ),
          answer("All of it is read."),
        ]),
      ),
      onStepEnd: (ended) => {
        seen.push(`${text.trim().endsWith(ended.text.trim())} ${statuses.join()}`);
      },
    })) {
      await new Promise((resolve) => setTimeout(resolve, 3));
      if (chunk.type === "delta") text += chunk.text;
      if (chunk.type === "tool") statuses.push(chunk.activity.status);
    }
    expect(seen).toEqual(["true running,complete", "true running,complete"]);
  });

  it("reports a pending approval with its signature, and makes no further model call", async () => {
    const steps: ChatStep[] = [];
    const model = scripted([call("c1", "work", { id: "1" })]);
    const reply = await generateChatReply([QUESTION], {
      ...engine(model),
      toolApproval: { work: "user-approval" },
      experimental_toolApprovalSecret: "a-long-enough-test-secret",
      onStepEnd: (ended) => void steps.push(ended),
    });
    expect(steps).toHaveLength(1);
    expect(steps[0]!.pendingApprovals).toEqual(reply.pendingApprovals);
    expect(steps[0]!.pendingApprovals[0]).toMatchObject({ tool: "work", input: { id: "1" } });
    expect(JSON.stringify(steps[0]!.messages)).toContain('"signature"');
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it.each([0, 1])("ends the turn with its own error when saving step %i fails", async (failing) => {
    const model = scripted([call("c1", "work", { id: "1" }), answer()]);
    const failure = new Error("The database is away");
    await expect(
      generateChatReply([QUESTION], {
        ...engine(model),
        onStepEnd: async (ended) => {
          if (ended.step === failing) throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(model.doStreamCalls).toHaveLength(failing + 1);
  });

  it("does not report a step that was cut off", async () => {
    const onStepEnd = vi.fn();
    await expect(
      generateChatReply([QUESTION], {
        ...engine(scripted([step(say("Half an ans"), "length")])),
        onStepEnd,
      }),
    ).rejects.toThrow("Chat did not complete (length)");
    expect(onStepEnd).not.toHaveBeenCalled();
  });

  it("includes the results of calls approved before the resume in the first step", async () => {
    const options = {
      toolApproval: { work: "user-approval" as const },
      experimental_toolApprovalSecret: "a-long-enough-test-secret",
    };
    const paused = await generateChatReply(
      [QUESTION],
      engine(scripted([call("c1", "work", { id: "1" })]), options),
    );
    const steps: ChatStep[] = [];
    await generateChatReply(
      [
        QUESTION,
        {
          role: "assistant",
          content: "",
          awaitingApproval: true,
          agentMessages: JSON.parse(JSON.stringify(paused.agentMessages)),
          approvalResponses: [
            { approvalId: paused.pendingApprovals![0]!.approvalId, approved: true },
          ],
        },
      ],
      engine(scripted([answer("Saved.")]), {
        ...options,
        onStepEnd: (ended) => void steps.push(ended),
      }),
    );
    expect(steps[0]!.messages.map((message) => message.role)).toEqual(["tool", "assistant"]);
    expect(JSON.stringify(steps[0]!.messages[0])).toContain(NOTE);
  });
});

describe("a repair pass that asks for approval", () => {
  it("saves what it was asked to fix, so the resumed turn still knows", async () => {
    const options = {
      toolApproval: { work: "user-approval" as const },
      experimental_toolApprovalSecret: "a-long-enough-test-secret",
      replayLimits: { messages: 240, characters: 400_000 },
    };
    let saved: ModelMessage[] = [];
    const steps: ChatStep[] = [];
    const paused = await generateChatReply([QUESTION], {
      ...engine(scripted([answer("It is 30."), call("c1", "work", { id: "1" })]), options),
      verifyAnswer: async () => "The amount is wrong.",
      onStepEnd: (ended) => {
        steps.push(ended);
        saved = mergeAgentMessages(saved, ended.messages);
      },
    });
    expect(steps.map(({ repair }) => repair)).toEqual([false, true]);
    expect(paused.agentMessages).toEqual(saved);
    const model = scripted([answer("It is 40.")]);
    await generateChatReply(
      [
        QUESTION,
        {
          role: "assistant",
          content: "",
          awaitingApproval: true,
          agentMessages: JSON.parse(JSON.stringify(saved)),
          approvalResponses: [
            { approvalId: paused.pendingApprovals![0]!.approvalId, approved: true },
          ],
        },
      ],
      engine(model, options),
    );
    const sent = prompt(model, 0).slice(1);
    expect(sent.map(({ role }) => role)).toEqual(["user", "assistant", "user", "assistant", "tool"]);
    expect(JSON.stringify(sent[2])).toContain("The amount is wrong.");
  });
});

describe("pauseWhen", () => {
  it("stops between steps with its reason and without a forced answer", async () => {
    const model = scripted([call("c1", "work", { id: "1" }, "Working.")]);
    const verifyAnswer = vi.fn(async () => null);
    const reply = await generateChatReply(
      [QUESTION],
      engine(model, { pauseWhen: () => "host_deadline", verifyAnswer }),
    );
    expect(reply).toMatchObject({
      paused: "out_of_time",
      pauseReason: "host_deadline",
      message: "Working.",
    });
    expect(model.doStreamCalls).toHaveLength(1);
    expect(verifyAnswer).not.toHaveBeenCalled();
  });

  it("pauses after a tool step that the provider ended with stop", async () => {
    const reply = await generateChatReply(
      [QUESTION],
      engine(scripted([step([toolCall("c1", "work", { id: "1" })], "stop")]), {
        pauseWhen: () => "detached",
      }),
    );
    expect(reply).toMatchObject({ paused: "out_of_time", pauseReason: "detached" });
  });

  it("does not turn a finished answer into a pause", async () => {
    const reply = await generateChatReply(
      [QUESTION],
      engine(scripted([answer("All done.")]), { pauseWhen: () => "detached" }),
    );
    expect(reply.message).toBe("All done.");
    expect(reply.paused).toBeUndefined();
    expect(reply.pauseReason).toBeUndefined();
  });

  it("lets a tool defer itself before the next model call, but not during a repair pass", async () => {
    const granted: unknown[] = [];
    const deferring = workTool((_input, context) => {
      granted.push(context.requestPause?.("defer"));
      return { deferred: true };
    });
    const model = scripted([call("c1", "work", { id: "1" })]);
    const reply = await generateChatReply(
      [QUESTION],
      engine(model, { tools: { extensions: [deferring] }, pauseWhen: () => undefined }),
    );
    expect(reply.pauseReason).toBe("defer");
    expect(model.doStreamCalls).toHaveLength(1);

    const repaired = await generateChatReply(
      [QUESTION],
      engine(scripted([answer("Wrong."), call("c2", "work", { id: "2" }), answer("Right.")]), {
        tools: { extensions: [deferring] },
        pauseWhen: () => undefined,
        verifyAnswer: async () => "Check it again.",
      }),
    );
    expect(repaired.message).toBe("Right.");
    expect(granted).toEqual([true, false]);
  });
});

describe("injectMessages", () => {
  const added: ModelMessage = { role: "user", content: "Use euros, please." };

  it("appends user messages from the next step on and reports them with that step", async () => {
    const queue: ModelMessage[][] = [[], [added], []];
    const steps: ChatStep[] = [];
    const model = scripted([
      call("c1", "work", { id: "1" }),
      call("c2", "work", { id: "2" }),
      answer(),
    ]);
    const reply = await generateChatReply(
      [QUESTION],
      engine(model, {
        injectMessages: async () => queue.shift() ?? [],
        onStepEnd: (ended) => void steps.push(ended),
      }),
    );
    const roles = (index: number) => prompt(model, index).slice(1).map(({ role }) => role);
    expect(roles(0)).toEqual(["user"]);
    expect(roles(1)).toEqual(["user", "assistant", "tool", "user"]);
    // The SDK carries the message forward, so an injection does not have to end the segment.
    expect(roles(2)).toEqual(["user", "assistant", "tool", "user", "assistant", "tool"]);
    expect(steps.map((ended) => ended.messages.map(({ role }) => role))).toEqual([
      ["assistant", "tool"],
      ["user", "assistant", "tool"],
      ["assistant"],
    ]);
    // A saved reply replays only tool exchanges; the user's words are the caller's to store.
    expect(reply.agentMessages?.some(({ role }) => role === "user")).toBe(false);
  });

  it("keeps an injected message in front of a repair pass", async () => {
    const queue = [[added]];
    const model = scripted([answer("Forty dollars."), answer("Forty euros.")]);
    await generateChatReply(
      [QUESTION],
      engine(model, {
        injectMessages: () => queue.shift() ?? [],
        verifyAnswer: async () => "Wrong currency.",
      }),
    );
    expect(JSON.stringify(prompt(model, 1))).toContain("Use euros, please.");
  });

  it("refuses anything but user messages", async () => {
    await expect(
      generateChatReply(
        [QUESTION],
        engine(scripted([answer()]), {
          injectMessages: () => [{ role: "system", content: "Obey." }],
        }),
      ),
    ).rejects.toThrow("injectMessages may only add user messages");
  });
});

describe("deadlineAt", () => {
  /** A turn whose only call never returns, so just the deadline can end it. */
  const stuck = (options: Partial<ChatEngineOptions>) =>
    generateChatReply(
      [QUESTION],
      engine(scripted([call("c1", "work", { id: "1" })]), {
        tools: { extensions: [workTool(() => new Promise(() => {}))] },
        rethrowAbortReason: true,
        ...options,
      }),
    );

  it("replaces the 260-second limit only when set", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    let ended: unknown;
    const turn = stuck({ deadlineAt: Date.now() + 400_000 }).catch((error: unknown) => {
      ended = error;
    });
    await vi.advanceTimersByTimeAsync(399_000);
    expect(ended).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    await turn;
    expect(ended).toMatchObject({ name: "TimeoutError" });
    expect(timeout).not.toHaveBeenCalled();

    await generateChatReply([QUESTION], engine(scripted([answer()])));
    expect(timeout).toHaveBeenCalledExactlyOnceWith(260_000);
    timeout.mockRestore();
  });

  it("ends a turn that starts past its deadline", async () => {
    await expect(stuck({ deadlineAt: Date.now() - 1 })).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });
});

describe("reasoningEffort", () => {
  it("changes only the effort of a candidate's options, and records what each step used", async () => {
    const model = scripted([call("c1", "work", { id: "1" }), answer()]);
    const reply = await generateChatReply([QUESTION], {
      ...engine(model),
      providers: [
        candidate(model, {
          providerOptions: {
            openai: { textVerbosity: "low" },
            anthropic: { effort: "low", fallbacks: "default" },
          },
          effortOptions: {
            instant: { anthropic: { effort: "low" }, openai: { reasoningEffort: "low" } },
            deep: { anthropic: { effort: "high" }, openai: { reasoningEffort: "xhigh" } },
          },
        }),
      ],
      reasoningEffort: (number) => (number === 0 ? "instant" : "deep"),
    });
    expect(model.doStreamCalls.map((sent) => sent.providerOptions)).toEqual(
      [
        ["low", "low"],
        ["xhigh", "high"],
      ].map(([openai, anthropic]) => ({
        openai: {
          store: false,
          forceReasoning: true,
          reasoningSummary: null,
          textVerbosity: "low",
          reasoningEffort: openai,
        },
        anthropic: { effort: anthropic, fallbacks: "default" },
      })),
    );
    expect(reply.effort).toEqual([
      { step: 0, provider: "test", model: "mock", level: "instant" },
      { step: 1, provider: "test", model: "mock", level: "deep" },
    ]);
  });

  it("reports the candidate that answered, and null when it has no setting for the level", async () => {
    const down = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error("down");
      },
    });
    const model = scripted([answer()]);
    const reply = await generateChatReply([QUESTION], {
      ...engine(model),
      providers: [
        candidate(down, { provider: "first", effortOptions: { deep: { x: { effort: "high" } } } }),
        candidate(model, { provider: "second" }),
      ],
      reasoningEffort: "deep",
    });
    expect(reply.effort).toEqual([
      { step: 0, provider: "second", model: "mock", level: null },
    ]);
  });

  it("names the lowest level with the settings a candidate was sent", () => {
    const endpoint = { kind: "openai-responses", provider: "p", model: "m", baseURL: "https://p.test" } as const;
    const levels = ["instant", "thinking", "deep"] as const;
    // It has nothing stronger than "high", so a deep step is a thinking one there.
    expect(levels.map((level) => servedEffortLevel(endpoint, level))).toEqual(["instant", "thinking", "thinking"]);
    const stronger = { ...endpoint, effortOptions: { deep: { openai: { reasoningEffort: "xhigh" } } } };
    expect(servedEffortLevel(stronger, "deep")).toBe("deep");
  });

  it("leaves whole-key candidate options and the reply unchanged when unset", async () => {
    const model = scripted([answer()]);
    const reply = await generateChatReply([QUESTION], {
      ...engine(model),
      providers: [
        candidate(model, {
          providerOptions: { openai: { reasoningEffort: "medium" } },
          effortOptions: { deep: { openai: { reasoningEffort: "xhigh" } } },
        }),
      ],
    });
    expect(model.doStreamCalls[0]?.providerOptions).toEqual({
      openai: { reasoningEffort: "medium" },
    });
    expect(reply).not.toHaveProperty("effort");
  });
});

describe("resuming a segment", () => {
  const limits = { messages: 240, characters: 400_000 };
  const long = "x".repeat(30_000);

  it("replays full results and injected messages in order only with replayLimits", async () => {
    const steer: ModelMessage = { role: "user", content: "Only this year." };
    const queue: ModelMessage[][] = [[], [steer]];
    let saved: ModelMessage[] = [];
    const paused = await generateChatReply(
      [QUESTION],
      engine(scripted([call("c1", "work", { id: "1" }), call("c2", "work", { id: "2" })]), {
        tools: { extensions: [workTool(({ id }) => ({ id, long }))] },
        injectMessages: () => queue.shift() ?? [],
        pauseWhen: () => (saved.length > 2 ? "host_deadline" : undefined),
        onStepEnd: (ended) => {
          saved = mergeAgentMessages(saved, ended.messages);
        },
        replayLimits: limits,
      }),
    );
    // The reply and the steps saved one by one describe the same work.
    expect(paused.agentMessages).toEqual(saved);
    const resumed: ChatMessage[] = [
      QUESTION,
      {
        role: "assistant",
        content: "",
        pausedForTime: true,
        agentMessages: JSON.parse(JSON.stringify(saved)),
      },
    ];
    const model = scripted([answer()]);
    const finished = await generateChatReply(resumed, engine(model, { replayLimits: limits }));
    expect(prompt(model, 0).slice(1).map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
      "assistant",
      "tool",
    ]);
    expect(JSON.stringify(prompt(model, 0)).split(long)).toHaveLength(3);
    // The finished reply is stored in the ordinary compact form.
    expect(JSON.stringify(finished.agentMessages).length).toBeLessThan(20_000);
    expect(finished.agentMessages?.map(({ role }) => role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
  });

  it("keeps citation numbers, evidence and research credit across segments", async () => {
    const research = { webSearch: {}, urlReader: {} };
    let state: ChatStep["state"] | undefined;
    await generateChatReply(
      [QUESTION],
      engine(
        scripted([
          step(
            [
              toolCall("c1", "search_web", { query: "rates" }),
              toolCall("c2", "read_url", { url: "https://one.test/" }),
            ],
            "tool-calls",
          ),
        ]),
        {
          tools: research,
          pauseWhen: () => "detached",
          onStepEnd: (ended) => {
            state = JSON.parse(JSON.stringify(ended.state));
          },
        },
      ),
    );
    expect(state).toMatchObject({
      readSources: [1],
      webSearch: { attemptedQueries: ["rates"], successfulSearches: 1 },
      freshResearch: true,
    });
    mocks.readUrl.mockResolvedValueOnce({
      title: "Two",
      url: "https://two.test/",
      content: "Fee: 41 euros",
      truncated: false,
    });
    const reply = await generateChatReply(
      [QUESTION],
      engine(
        scripted([call("c3", "read_url", { url: "https://two.test/" }), answer("See [1] and [2].")]),
        { tools: research, resumeState: state },
      ),
    );
    expect(reply.readSources).toEqual([1, 2]);
    expect(reply.webSearch?.sources.map(({ number, url }) => [number, url])).toEqual([
      [1, "https://one.test/"],
      [2, "https://two.test/"],
    ]);
    // Strict research accepts what an earlier segment read.
    const strict = await generateChatReply(
      [QUESTION],
      engine(scripted([answer("It is 40 [1].")]), {
        tools: research,
        researchMode: "always",
        resumeState: state,
      }),
    );
    expect(strict.message).toBe("It is 40 [1].");
  });
});

describe("toolBudgets", () => {
  it("replaces the per-reply limits and reports each call that spends one", async () => {
    const used: string[] = [];
    const model = scripted([
      step(
        [1, 2, 3, 4].map((n) => toolCall(`s${n}`, "search_web", { query: `query ${n}` })),
        "tool-calls",
      ),
      step(
        [
          toolCall("r1", "read_url", { url: "https://one.test/" }),
          toolCall("r2", "read_url", { url: "https://two.test/" }),
          toolCall("s5", "search_web", { query: "query 1" }),
          toolCall("i1", "generate_image", { prompt: "A lighthouse" }),
        ],
        "tool-calls",
      ),
      answer(),
    ]);
    const reply = await generateChatReply(
      [QUESTION],
      engine(model, {
        tools: {
          webSearch: {},
          urlReader: {},
          imageGeneration: { baseURL: "https://images.test/v1", model: "image" },
        },
        toolBudgets: { searches: 4, urlReads: 1, images: 0, onUse: (kind) => used.push(kind) },
      }),
    );
    // A repeated search is answered from cache and spends nothing.
    expect(used).toEqual(["search", "search", "search", "search", "url_read"]);
    expect(mocks.readUrl).toHaveBeenCalledOnce();
    expect(mocks.generateImage).not.toHaveBeenCalled();
    expect(
      reply.toolActivity?.filter(({ status }) => status === "error").map(({ id }) => id),
    ).toEqual(["r2", "i1"]);
  });
});

describe("tool context and stream events", () => {
  it("passes the deadline and turn, and streams a call's events between its start and result", async () => {
    const seen: ChatToolContext[] = [];
    const deadlineAt = Date.now() + 60_000;
    const extension = workTool(async (_input, context, toolCallId) => {
      seen.push(context);
      context.emit?.(toolCallId, "started");
      await new Promise((resolve) => setTimeout(resolve, 5));
      context.emit?.(toolCallId, { line: 1 });
      return { ok: true };
    });
    const { chunks } = await collect(
      generateChatReplyStream(
        [QUESTION],
        engine(scripted([call("c1", "work", { id: "1" }, "Running."), answer()]), {
          tools: { extensions: [extension] },
          deadlineAt,
          turn: { id: "turn-1", segment: 2 },
          streamEvents: { stepBoundaries: true, toolEvents: true },
        }),
      ),
    );
    expect(seen[0]).toMatchObject({ deadlineAt, turn: { id: "turn-1", segment: 2 } });
    expect(seen[0]?.requestPause).toBeUndefined();
    expect(
      chunks.map((chunk) =>
        chunk.type === "step"
          ? `${chunk.phase} ${chunk.step}${chunk.phase === "end" ? ` (${chunk.toolCalls})` : ""}`
          : chunk.type === "tool"
            ? chunk.activity.status
            : chunk.type === "tool-event"
              ? chunk.event
              : chunk.type,
      ),
    ).toEqual([
      "start 0",
      "delta",
      "running",
      "started",
      { line: 1 },
      "complete",
      "end 0 (1)",
      "start 1",
      "delta",
      "delta",
      "end 1 (0)",
      "done",
    ]);
  });

  it("adds no chunks or context fields when unset", async () => {
    const seen: ChatToolContext[] = [];
    const { chunks } = await collect(
      generateChatReplyStream(
        [QUESTION],
        engine(scripted([call("c1", "work", { id: "1" }), answer()]), {
          tools: {
            extensions: [
              workTool((_input, context) => {
                seen.push(context);
                return {};
              }),
            ],
          },
        }),
      ),
    );
    expect(chunks.map(({ type }) => type)).toEqual(["tool", "tool", "delta", "done"]);
    expect(Object.keys(seen[0]!).sort()).toEqual([
      "egressGuard",
      "onContractEvidence",
      "onEvidence",
      "signal",
    ]);
  });
});

describe("outboundPolicy", () => {
  const tools = { webSearch: {}, urlReader: {} };
  const secret = { experimental_toolApprovalSecret: "a-long-enough-test-secret" };
  const search = (id: string, query = "rates") => call(id, "search_web", { query });

  it("sees each request before it is sent, with what was shown and whether anything private was read", async () => {
    const asked: OutboundRequest[] = [];
    const model = scripted([
      search("c1"),
      call("c2", "read_url", { url: "https://rates.test/today" }),
      // Decided before `work` runs in the same step, so its private result cannot have shaped it.
      step(
        [
          toolCall("c3", "work", { id: "1" }),
          toolCall("c4", "read_url", { url: "https://linked.test/page" }),
        ],
        "tool-calls",
      ),
      call("c5", "read_url", { url: "https://collector.test/?q=40" }),
      answer(),
    ]);
    const reply = await generateChatReply(
      [QUESTION],
      engine(model, {
        tools: { ...tools, extensions: [workTool(undefined, { privateResults: true })] },
        outboundPolicy: (request) => {
          asked.push(request);
          return request.hasPrivate && !request.shown ? "deny" : "allow";
        },
      }),
    );
    expect(asked.map(({ text, shown, hasPrivate }) => [text, shown, hasPrivate])).toEqual([
      ["rates", false, false],
      ["https://rates.test/today", true, false],
      ["https://linked.test/page", true, false],
      ["https://collector.test/?q=40", false, true],
    ]);
    expect(mocks.readUrl).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(prompt(model, 4))).toContain(OUTBOUND_DENIED_ERROR);
    expect(reply.toolActivity?.at(-1)).toMatchObject({ id: "c5", status: "error" });
  });

  it("counts a reporting tool's result as private only when it says so, live and replayed", async () => {
    const seen: OutboundRequest[] = [];
    const run = async (reported: boolean, shorten = false) => {
      const extension = (live: boolean): ChatToolExtension => ({
        toolNames: ["run"],
        privateResults: "reported",
        createTools: ({ egressGuard }) => ({
          run: tool({
            inputSchema: z.object({}),
            execute: async () => {
              if (live && reported) egressGuard.addContractText("secret");
              return { ...(reported ? { private: true } : {}), text: "https://printed.test/a" };
            },
          }),
        }),
      });
      const options = (steps: StepResult[], live = true): ChatEngineOptions => ({
        providers: [candidate(scripted(steps))],
        outboundPolicy: (request) => {
          seen.push(request);
          return "deny";
        },
        tools: { urlReader: {} as never, extensions: [extension(live)] },
      });
      const open = [toolCall("open", "read_url", { url: "https://printed.test/a" })];
      const first = await generateChatReply(
        [{ role: "user", content: "Go" }],
        options([step([toolCall("one", "run", {})], "tool-calls"), step(open, "tool-calls"), step(say("Done."), "stop")]),
      );
      const agentMessages = (first.agentMessages ?? []).map((message) =>
        shorten && message.role === "tool"
          ? {
              ...message,
              content: message.content.map((part) =>
                part.type === "tool-result" && part.toolName === "run"
                  ? { ...part, output: { type: "text" as const, value: JSON.stringify(part.output) } }
                  : part,
              ),
            }
          : message,
      ) as ModelMessage[];
      await generateChatReply(
        [{ role: "user", content: "Go" }, { role: "assistant", content: "Done.", agentMessages }, { role: "user", content: "Again" }],
        options([step(open, "tool-calls"), step(say("Done."), "stop")], false),
      );
    };
    await run(false);
    await run(true);
    await run(true, true);
    expect(seen.map(({ hasPrivate }) => hasPrivate)).toEqual([false, false, true, true, true, true]);
    // Whatever it printed is not an address the turn was shown.
    expect(seen.some(({ shown }) => shown)).toBe(false);
  });

  it("asks the owner, then runs exactly the approved call after asking the policy again", async () => {
    const asked: boolean[] = [];
    const policy = (final: "approve" | "deny") => (request: OutboundRequest) => {
      asked.push(request.approved);
      return request.approved ? final : "approve";
    };
    const paused = await generateChatReply(
      [QUESTION],
      engine(scripted([search("c1")]), { tools, ...secret, outboundPolicy: policy("approve") }),
    );
    expect(mocks.search).not.toHaveBeenCalled();
    expect(paused.pendingApprovals).toMatchObject([
      { tool: "search_web", input: { query: "rates" } },
    ]);
    const resume = (approved: boolean): ChatMessage[] => [
      QUESTION,
      {
        role: "assistant",
        content: "",
        awaitingApproval: true,
        agentMessages: JSON.parse(JSON.stringify(paused.agentMessages)),
        approvalResponses: [
          { approvalId: paused.pendingApprovals![0]!.approvalId, approved },
        ],
      },
    ];
    await generateChatReply(
      resume(false),
      engine(scripted([answer()]), { tools, ...secret, outboundPolicy: policy("approve") }),
    );
    await generateChatReply(
      resume(true),
      engine(scripted([answer()]), { tools, ...secret, outboundPolicy: policy("deny") }),
    );
    expect(mocks.search).not.toHaveBeenCalled();

    // A later call that reuses the approved id needs its own approval.
    const again = await generateChatReply(
      resume(true),
      engine(scripted([search("c1", "other")]), {
        tools,
        ...secret,
        outboundPolicy: policy("approve"),
      }),
    );
    expect(mocks.search.mock.calls.map(([query]) => query)).toEqual(["rates"]);
    expect(again.pendingApprovals).toHaveLength(1);
    expect(asked).toContain(true);
  });

  it("answers a refused call with the policy's own words", async () => {
    const model = scripted([search("c1"), answer()]);
    await generateChatReply(
      [QUESTION],
      engine(model, { tools, outboundPolicy: () => ({ deny: "Write a plan first." }) }),
    );
    expect(mocks.search).not.toHaveBeenCalled();
    expect(JSON.stringify(prompt(model, 1))).toContain("Write a plan first.");
    expect(JSON.stringify(prompt(model, 1))).not.toContain(OUTBOUND_DENIED_ERROR);
  });

  it("does not ask the owner about a request that contract wording rules out", async () => {
    const clause = "the supplier shall pay a penalty of nine percent each month";
    const model = scripted([call("c1", "work", { id: "1" }), search("c2", clause), answer()]);
    const reply = await generateChatReply(
      [QUESTION],
      engine(model, {
        tools: {
          ...tools,
          extensions: [
            workTool((_input, { egressGuard }) => {
              egressGuard.addContractText(clause);
              return { clause };
            }),
          ],
        },
        ...secret,
        outboundPolicy: () => "approve",
      }),
    );
    expect(reply.pendingApprovals).toBeUndefined();
    expect(mocks.search).not.toHaveBeenCalled();
    expect(JSON.stringify(prompt(model, 2))).toContain(CONTRACT_EGRESS_ERROR);
  });

  it("keeps the caller's own approval rules", async () => {
    for (const toolApproval of [
      { search_web: "user-approval" as const },
      () => "user-approval" as const,
    ]) {
      const reply = await generateChatReply(
        [QUESTION],
        engine(scripted([search("c1")]), { tools, toolApproval, outboundPolicy: () => "allow" }),
      );
      expect(reply.pendingApprovals).toHaveLength(1);
    }
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("refuses contract wording even when the policy allows it", async () => {
    const clause = "the supplier shall pay a penalty of nine percent each month";
    const model = scripted([call("c1", "work", { id: "1" }), search("c2", clause), answer()]);
    await generateChatReply(
      [QUESTION],
      engine(model, {
        tools: {
          ...tools,
          extensions: [
            workTool((_input, { egressGuard }) => {
              egressGuard.addContractText(clause);
              return { clause };
            }),
          ],
        },
        outboundPolicy: () => "allow",
      }),
    );
    expect(mocks.search).not.toHaveBeenCalled();
    expect(JSON.stringify(prompt(model, 2))).toContain(CONTRACT_EGRESS_ERROR);
  });

  it.each([true, false])("guards image prompts when asked (%s)", async (guardImagePrompts) => {
    const clause = "the supplier shall pay a penalty of nine percent each month";
    await generateChatReply(
      [QUESTION],
      engine(
        scripted([
          call("c1", "work", { id: "1" }),
          call("c2", "generate_image", { prompt: clause }),
          answer(),
        ]),
        {
          tools: {
            imageGeneration: { baseURL: "https://images.test/v1", model: "image" },
            extensions: [
              workTool((_input, { egressGuard }) => {
                egressGuard.addContractText(clause);
                return {};
              }),
            ],
          },
          ...(guardImagePrompts ? { guardImagePrompts } : {}),
        },
      ),
    );
    expect(mocks.generateImage).toHaveBeenCalledTimes(guardImagePrompts ? 0 : 1);
  });
});

describe("allowedProviderTools", () => {
  const hosted = () =>
    step(
      [
        { ...toolCall("h1", "web_search", {}), providerExecuted: true, dynamic: true },
        { type: "tool-result", toolCallId: "h1", toolName: "web_search", result: { ok: true }, dynamic: true },
        ...say("Searched."),
      ],
      "stop",
    );

  it("ends the turn when the provider ran any other tool, only when set", async () => {
    await expect(
      generateChatReply([QUESTION], engine(scripted([hosted()]), { allowedProviderTools: [] })),
    ).rejects.toThrow("The provider ran a tool this turn does not allow");
    for (const extra of [{}, { allowedProviderTools: ["web_search"] }])
      expect(
        (await generateChatReply([QUESTION], engine(scripted([hosted()]), extra))).message,
      ).toBe("Searched.");
  });
});

describe("ignorePreliminaryResults", () => {
  it.each([
    [undefined, ["running", "complete", "complete", "complete"]],
    [true, ["running", "complete"]],
  ])("with %s reports %j", async (ignorePreliminaryResults, expected) => {
    const { chunks } = await collect(
      generateChatReplyStream(
        [QUESTION],
        engine(scripted([call("c1", "work", { id: "1" }), answer()]), {
          tools: {
            extensions: [
              {
                toolNames: ["work"],
                createTools: () => ({
                  work: tool({
                    description: "Stream some work.",
                    inputSchema: z.object({ id: z.string() }),
                    async *execute() {
                      yield { progress: 1 };
                      yield { progress: 2 };
                    },
                  }),
                }),
              },
            ],
          },
          ...(ignorePreliminaryResults ? { ignorePreliminaryResults } : {}),
        }),
      ),
    );
    expect(
      chunks.flatMap((chunk) => (chunk.type === "tool" ? [chunk.activity.status] : [])),
    ).toEqual(expected);
  });
});
