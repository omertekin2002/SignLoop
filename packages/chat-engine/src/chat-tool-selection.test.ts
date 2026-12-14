import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { simulateReadableStream, tool } from "ai";
import { z } from "zod";

const mocks = vi.hoisted(() => ({ search: vi.fn(), readUrl: vi.fn() }));
vi.mock("./web-search", () => ({ searchWeb: mocks.search }));
vi.mock("./url-reader", () => ({ readUrl: mocks.readUrl }));
import {
  generateChatReply,
  generateChatReplyStream,
  TOOL_NOT_OFFERED_ERROR,
  type ChatEngineOptions,
  type ChatMessage,
  type ChatReply,
  type ChatReplyStreamChunk,
  type ChatToolExtension,
} from "./chat";
import { CONTRACT_EGRESS_ERROR } from "./chat-tools";
import { ResearchUnavailableError } from "./research-policy";

const usage = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
type StepResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
function step(chunks: unknown[], finishReason: string): StepResult {
  return {
    stream: simulateReadableStream({
      initialDelayInMs: null,
      chunkDelayInMs: null,
      chunks: [
        ...chunks,
        {
          type: "finish",
          finishReason: { unified: finishReason, raw: undefined },
          usage,
        },
      ],
    }),
  } as StepResult;
}
const callPart = (id: string, toolName: string, input: unknown) => ({
  type: "tool-call",
  toolCallId: id,
  toolName,
  input: JSON.stringify(input),
});
const call = (id: string, toolName: string, input: unknown) =>
  step([callPart(id, toolName, input)], "tool-calls");
const text = (value = "Done") =>
  step(
    [
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: value },
      { type: "text-end", id: "text" },
    ],
    "stop",
  );
function scripted(steps: StepResult[] = []) {
  const queue = [...steps];
  return new MockLanguageModelV4({
    doStream: async () => queue.shift() ?? text(),
  });
}
const offered = (model: MockLanguageModelV4, index: number) =>
  (model.doStreamCalls[index]?.tools ?? []).map((item) => item.name);
const prompt = (model: MockLanguageModelV4, index: number) =>
  JSON.stringify(model.doStreamCalls[index]?.prompt);

const SEARCH_NOTE = "Use search_web to find pages";
const READ_URL_NOTE = "Use read_url to read a specific page";
const NOTE_NOTE = "Use read_note to read the user's private notes.";
const secret =
  "Private note: the launch code phrase is purple monkey dishwasher at nine tonight.";
const leak =
  "what does launch code phrase is purple monkey dishwasher at nine mean";

/** A private reader, like SignLoop's read_contract, and a write that needs the owner's approval. */
function notesExtension(
  spies: {
    read?: () => void;
    write?: (input: { title: string }) => void;
  } = {},
): ChatToolExtension {
  return {
    toolNames: ["read_note", "write_note"],
    privateResults: true,
    note: NOTE_NOTE,
    describeInput: (name, input) =>
      `${name} ${(input as { id?: string; title?: string }).id ?? (input as { title?: string }).title ?? ""}`.trim(),
    createTools: ({ egressGuard, onEvidence }) => ({
      read_note: tool({
        description: "Read one of the user's notes.",
        inputSchema: z.object({ id: z.string() }),
        execute: async ({ id }) => {
          spies.read?.();
          egressGuard.addContractText(secret);
          onEvidence(secret);
          return { id, content: secret };
        },
      }),
      write_note: tool({
        description: "Save a note.",
        inputSchema: z.object({ title: z.string() }),
        execute: async (input) => {
          spies.write?.(input);
          return { saved: true };
        },
      }),
    }),
  };
}

function run(
  model: MockLanguageModelV4,
  extra: Partial<ChatEngineOptions> & { messages?: ChatMessage[] } = {},
) {
  const { messages, ...rest } = extra;
  return generateChatReply(messages ?? [{ role: "user", content: "Hi" }], {
    providers: [
      {
        kind: "language-model",
        provider: "test",
        model: "mock",
        languageModel: model,
      },
    ],
    tools: { webSearch: {}, urlReader: {}, extensions: [notesExtension()] },
    ...rest,
  });
}

async function collect(stream: AsyncIterable<ChatReplyStreamChunk>) {
  const chunks: ChatReplyStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  const done = chunks.at(-1);
  if (done?.type !== "done") throw new Error("missing done");
  return { chunks, reply: done.reply };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.search.mockImplementation(async (query: string) => ({
    provider: "brave",
    query,
    brief: null,
    results: [
      { title: "Lead", url: "https://source.test/", snippet: "A lead" },
    ],
  }));
  mocks.readUrl.mockImplementation(async (url: string) => ({
    title: "Fresh page",
    url,
    content: "Fresh source text",
    truncated: false,
    provider: "jina",
  }));
});

describe("per-step tool selection", () => {
  it("offers only the selected schemas and notes, choosing before every step", async () => {
    const selectTools = vi.fn((_available: readonly string[]) => [
      "search_web",
      "ghost",
    ]);
    const model = scripted([
      call("c1", "search_web", { query: "rates" }),
      text(),
    ]);
    await run(model, { selectTools });

    expect(offered(model, 0)).toEqual(["search_web"]);
    expect(offered(model, 1)).toEqual(["search_web"]);
    expect(prompt(model, 0)).toContain(SEARCH_NOTE);
    expect(prompt(model, 0)).not.toContain(READ_URL_NOTE);
    expect(prompt(model, 0)).not.toMatch(/read_url|http_get/);
    expect(prompt(model, 0)).not.toContain(NOTE_NOTE);
    // Steps 0 and 1, plus the search call's dispatch check.
    expect(selectTools).toHaveBeenCalledTimes(3);
    expect(selectTools.mock.calls[0]?.[0]).toEqual([
      "search_web",
      "read_url",
      "read_note",
      "write_note",
    ]);
    expect(mocks.search).toHaveBeenCalledOnce();
  });

  it("answers a plain request with nothing offered and no extra model call", async () => {
    const model = scripted([text("Autumn leaves fall")]);
    const reply = await run(model, { selectTools: () => [] });

    expect(model.doStreamCalls).toHaveLength(1);
    expect(offered(model, 0)).toEqual([]);
    expect(prompt(model, 0)).toContain(
      "No tools are available in this session.",
    );
    expect(prompt(model, 0)).not.toContain(NOTE_NOTE);
    expect(reply.message).toBe("Autumn leaves fall");
  });

  it("describes an extension's offered subset through noteForTools", async () => {
    const noteForTools = vi.fn(
      (active: readonly string[]) => `Notes tools: ${active.join(", ")}.`,
    );
    const model = scripted([text()]);
    await run(model, {
      selectTools: () => ["write_note"],
      tools: { extensions: [{ ...notesExtension(), noteForTools }] },
    });
    expect(offered(model, 0)).toEqual(["write_note"]);
    expect(noteForTools).toHaveBeenCalledWith(["write_note"]);
    expect(prompt(model, 0)).toContain("Notes tools: write_note.");
    expect(prompt(model, 0)).not.toContain(NOTE_NOTE);

    // An extension with nothing offered adds no note, and noteForTools is not asked.
    noteForTools.mockClear();
    const hidden = scripted([text()]);
    await run(hidden, {
      selectTools: () => ["search_web"],
      tools: {
        webSearch: {},
        extensions: [{ ...notesExtension(), noteForTools }],
      },
    });
    expect(noteForTools).not.toHaveBeenCalled();
    expect(prompt(hidden, 0)).not.toContain("Notes tools");

    // Without selectTools, `note` applies as before and noteForTools is ignored.
    const unselected = scripted([text()]);
    await run(unselected, {
      tools: { extensions: [{ ...notesExtension(), noteForTools }] },
    });
    expect(noteForTools).not.toHaveBeenCalled();
    expect(prompt(unselected, 0)).toContain(NOTE_NOTE);
    expect(offered(unselected, 0)).toEqual(["read_note", "write_note"]);
  });

  it("never runs a tool the model calls without it being offered", async () => {
    const read = vi.fn();
    const model = scripted([call("c1", "read_note", { id: "n1" }), text()]);
    const reply = await run(model, {
      selectTools: () => ["search_web"],
      tools: { webSearch: {}, extensions: [notesExtension({ read })] },
    });
    expect(read).not.toHaveBeenCalled();
    // The SDK never parses it; the error names only the offered tools.
    expect(prompt(model, 1)).toContain(
      "Model tried to call unavailable tool 'read_note'. Available tools: search_web.",
    );
    expect(
      reply.toolActivity?.map(({ tool, status }) => [tool, status]),
    ).toEqual([["read_note", "error"]]);
  });

  it("never asks the owner to approve an unoffered write", async () => {
    const write = vi.fn();
    const model = scripted([call("c1", "write_note", { title: "T" }), text()]);
    const { chunks, reply } = await collect(
      generateChatReplyStream([{ role: "user", content: "Save it" }], {
        providers: [
          {
            kind: "language-model",
            provider: "test",
            model: "mock",
            languageModel: model,
          },
        ],
        selectTools: () => ["read_note"],
        toolApproval: { write_note: "user-approval" },
        experimental_toolApprovalSecret: "selection-test-secret-123456",
        tools: { extensions: [notesExtension({ write })] },
      }),
    );
    expect(chunks.some((chunk) => chunk.type === "approval")).toBe(false);
    expect(reply.pendingApprovals).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    expect(reply.message).toBe("Done");
  });

  it("lets a lookup widen the selection only from the next step", async () => {
    const read = vi.fn();
    const permitted = new Set(["find_tools"]);
    const finder: ChatToolExtension = {
      toolNames: ["find_tools"],
      note: "Use find_tools to load more tools.",
      createTools: () => ({
        find_tools: tool({
          description: "Find tools for a capability.",
          inputSchema: z.object({ need: z.string() }),
          execute: async () => {
            permitted.add("read_note");
            return { loaded: ["read_note"] };
          },
        }),
      }),
    };
    const model = scripted([
      // The same step that finds read_note also calls it; that call must not run.
      step(
        [
          callPart("f1", "find_tools", { need: "notes" }),
          callPart("r1", "read_note", { id: "early" }),
        ],
        "tool-calls",
      ),
      call("r2", "read_note", { id: "later" }),
      text(),
    ]);
    const reply = await run(model, {
      selectTools: () => [...permitted],
      tools: { extensions: [finder, notesExtension({ read })] },
    });

    expect(offered(model, 0)).toEqual(["find_tools"]);
    expect(offered(model, 1)).toEqual(["find_tools", "read_note"]);
    expect(read).toHaveBeenCalledOnce();
    expect(reply.toolActivity?.map(({ id, status }) => [id, status])).toEqual([
      ["f1", "complete"],
      ["r1", "error"],
      ["r2", "complete"],
    ]);
    expect(reply.contractEvidence).toEqual([]);
  });

  it("revalidates the selection when a call is about to run", async () => {
    const read = vi.fn();
    let calls = 0;
    const model = scripted([call("c1", "read_note", { id: "n1" }), text()]);
    const reply = await run(model, {
      // Offered when the step starts, withdrawn before the call runs.
      selectTools: () => (calls++ === 0 ? ["read_note"] : []),
      tools: { extensions: [notesExtension({ read })] },
    });
    expect(offered(model, 0)).toEqual(["read_note"]);
    expect(read).not.toHaveBeenCalled();
    expect(prompt(model, 1)).toContain(TOOL_NOT_OFFERED_ERROR);
    expect(reply.toolActivity?.[0]?.status).toBe("error");
  });

  it("keeps an endpoint's hosted image only on a step that offers generate_image", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUg==";
    const hostedImage = () =>
      step(
        [
          {
            type: "tool-call",
            toolCallId: "ig-0",
            toolName: "image_generation",
            input: "{}",
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "ig-0",
            toolName: "image_generation",
            result: { result: png },
          },
          { type: "text-start", id: "text" },
          { type: "text-delta", id: "text", delta: "Here it is." },
          { type: "text-end", id: "text" },
        ],
        "stop",
      );
    const imageGeneration = {
      baseURL: "https://images.test/v1",
      model: "image-model",
    };
    const hidden = await run(scripted([hostedImage()]), {
      selectTools: () => ["search_web"],
      tools: { webSearch: {}, imageGeneration },
    });
    expect(hidden.message).toBe("Here it is.");
    expect(hidden.toolActivity).toEqual([]);

    const shown = await run(scripted([hostedImage()]), {
      selectTools: () => ["generate_image"],
      tools: { webSearch: {}, imageGeneration },
    });
    expect(shown.message).toBe(
      `![Generated image](data:image/png;base64,${png})\n\nHere it is.`,
    );
    expect(
      shown.toolActivity?.map(({ tool, status }) => [tool, status]),
    ).toEqual([["generate_image", "complete"]]);
  });

  it("rejects a selection that is not an array", async () => {
    const model = scripted([text()]);
    await expect(
      run(model, {
        selectTools: (() => Promise.resolve(["search_web"])) as unknown as (
          available: readonly string[],
        ) => readonly string[],
      }),
    ).rejects.toThrow("selectTools must return an array of tool names");
    expect(model.doStreamCalls).toHaveLength(0);
  });
});

describe("restored approved calls under selection", () => {
  const APPROVAL_SECRET = "selection-test-secret-123456";
  const approvalRun = (
    model: MockLanguageModelV4,
    messages: ChatMessage[],
    selectTools: (available: readonly string[]) => readonly string[],
    write: (input: { title: string }) => void,
  ) =>
    collect(
      generateChatReplyStream(messages, {
        providers: [
          {
            kind: "language-model",
            provider: "test",
            model: "mock",
            languageModel: model,
          },
        ],
        selectTools,
        toolApproval: { write_note: "user-approval" },
        experimental_toolApprovalSecret: APPROVAL_SECRET,
        tools: { extensions: [notesExtension({ write })] },
      }),
    );

  async function pausedTurn(): Promise<{
    question: ChatMessage;
    paused: ChatReply;
  }> {
    const question: ChatMessage = {
      role: "user",
      content: "Save a note titled Renewal",
    };
    const { reply } = await approvalRun(
      scripted([call("w1", "write_note", { title: "Renewal" })]),
      [question],
      () => ["write_note"],
      () => {
        throw new Error("must not run before approval");
      },
    );
    expect(reply.pendingApprovals).toHaveLength(1);
    return { question, paused: reply };
  }
  const resumed = (question: ChatMessage, paused: ChatReply): ChatMessage[] => [
    question,
    {
      role: "assistant",
      content: paused.message,
      awaitingApproval: true,
      agentMessages: paused.agentMessages,
      approvalResponses: [
        { approvalId: paused.pendingApprovals![0]!.approvalId, approved: true },
      ],
    },
  ];

  it("runs an approved call that the resumed turn still offers, after choosing step 0", async () => {
    const { question, paused } = await pausedTurn();
    const order: string[] = [];
    const model = scripted([text("Saved.")]);
    const { reply } = await approvalRun(
      model,
      resumed(question, paused),
      () => {
        order.push("select");
        return ["write_note"];
      },
      (input) => order.push(`write:${input.title}`),
    );
    expect(order.slice(0, 3)).toEqual(["select", "select", "write:Renewal"]);
    expect(reply.message).toBe("Saved.");
    expect(
      reply.toolActivity?.map(({ tool, status }) => [tool, status]),
    ).toEqual([["write_note", "complete"]]);
  });

  it("refuses an approved call whose tool the resumed turn no longer offers", async () => {
    const { question, paused } = await pausedTurn();
    const write = vi.fn();
    const model = scripted([text("I could not save it.")]);
    const { reply } = await approvalRun(
      model,
      resumed(question, paused),
      () => ["read_note"],
      write,
    );

    expect(write).not.toHaveBeenCalled();
    expect(offered(model, 0)).toEqual(["read_note"]);
    expect(prompt(model, 0)).toContain(TOOL_NOT_OFFERED_ERROR);
    expect(reply.message).toBe("I could not save it.");
    expect(
      reply.toolActivity?.map(({ tool, status }) => [tool, status]),
    ).toEqual([["write_note", "error"]]);
  });
});

describe("restrictions that still narrow a selection", () => {
  it("keeps protecting private text whose tools are now hidden", async () => {
    // Replayed results of a hidden private tool still seed the guard.
    const history: ChatMessage[] = [
      { role: "user", content: "Read my note" },
      {
        role: "assistant",
        content: "Read it.",
        agentMessages: [
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: "old",
                toolName: "read_note",
                input: { id: "n1" },
              },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "old",
                toolName: "read_note",
                output: { type: "json", value: { content: secret } },
              },
            ],
          },
        ],
      },
      { role: "user", content: "Search for that phrase" },
    ];
    const replayed = scripted([call("s1", "search_web", { query: leak })]);
    await run(replayed, {
      messages: history,
      selectTools: () => ["search_web"],
    });
    expect(offered(replayed, 0)).toEqual(["search_web"]);
    expect(mocks.search).not.toHaveBeenCalled();
    expect(prompt(replayed, 1)).toContain(CONTRACT_EGRESS_ERROR);

    // Text a private tool read earlier in this turn stays protected after it is hidden.
    let step = 0;
    const inTurn = scripted([
      call("r1", "read_note", { id: "n1" }),
      call("s1", "search_web", { query: leak }),
      text(),
    ]);
    await run(inTurn, {
      selectTools: () => {
        step += 1;
        // Steps 0 and the read's dispatch see read_note; later steps only search.
        return step <= 2 ? ["read_note"] : ["search_web"];
      },
    });
    expect(offered(inTurn, 0)).toEqual(["read_note"]);
    expect(offered(inTurn, 1)).toEqual(["search_web"]);
    expect(mocks.search).not.toHaveBeenCalled();
    expect(prompt(inTurn, 2)).toContain(CONTRACT_EGRESS_ERROR);
  });

  it("still asks the last step to answer without tools", async () => {
    const model = scripted([call("s1", "search_web", { query: "A" }), text()]);
    await run(model, {
      maxSteps: 2,
      selectTools: () => ["search_web", "read_note"],
    });
    expect(model.doStreamCalls).toHaveLength(2);
    expect(model.doStreamCalls[0]?.toolChoice).not.toEqual({ type: "none" });
    expect(model.doStreamCalls[1]?.toolChoice).toEqual({ type: "none" });
    expect(offered(model, 1)).toEqual(["search_web", "read_note"]);
  });

  it("blocks a provider that sends a tool call even when the last step forbids it", async () => {
    const model = scripted([call("s1", "search_web", { query: "A" })]);
    await expect(
      run(model, { maxSteps: 1, selectTools: () => ["search_web"] }),
    ).rejects.toThrow();
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("removes approval schemas as well as disabling dispatch on the final step", async () => {
    const model = scripted([text()]);
    await run(model, {
      maxSteps: 1,
      selectTools: () => ["read_note", "write_note"],
      toolApproval: { write_note: "user-approval" },
      experimental_toolApprovalSecret: "selection-test-secret-123456",
    });
    expect(offered(model, 0)).toEqual(["read_note"]);
    expect(model.doStreamCalls[0]?.toolChoice).toEqual({ type: "none" });
  });

  it("limits strict research to the selected research tools until evidence arrives", async () => {
    const model = scripted([
      call("u1", "read_url", { url: "https://source.test/" }),
      text("Grounded answer [1]"),
    ]);
    const reply = await run(model, {
      researchMode: "always",
      selectTools: () => ["read_url", "read_note"],
    });
    expect(offered(model, 0)).toEqual(["read_url"]);
    expect(model.doStreamCalls[0]?.toolChoice).toEqual({ type: "required" });
    expect(offered(model, 1)).toEqual(["read_url", "read_note"]);
    expect(model.doStreamCalls[1]?.toolChoice).toEqual({ type: "auto" });
    expect(prompt(model, 0)).toContain("Fresh research is required.");
    expect(prompt(model, 0)).not.toMatch(/read_note|search_web/);
    expect(reply.message).toBe("Grounded answer [1]");

    // Without a selected fetch tool strict research cannot succeed, so no model call is made.
    const unreachable = scripted();
    await expect(
      run(unreachable, {
        researchMode: "always",
        selectTools: () => ["search_web"],
      }),
    ).rejects.toBeInstanceOf(ResearchUnavailableError);
    expect(unreachable.doStreamCalls).toHaveLength(0);
  });

  it("offers the repair pass only selected repair tools", async () => {
    const read = vi.fn();
    const write = vi.fn();
    const selectTools = vi.fn((available: readonly string[]) =>
      available.filter((name) => name !== "write_note"),
    );
    const model = scripted([
      text("Draft."),
      call("w1", "write_note", { title: "T" }),
      text("Repaired."),
    ]);
    const reply = await run(model, {
      selectTools,
      verifyAnswer: async () => "Fix the quotation.",
      repairTools: ["read_note", "write_note"],
      tools: { webSearch: {}, extensions: [notesExtension({ read, write })] },
    });
    expect(offered(model, 0)).toEqual(["search_web", "read_note"]);
    // The repair pass can offer only its repair tools, and the selection narrows them further.
    expect(selectTools.mock.calls.at(-1)?.[0]).toEqual([
      "read_note",
      "write_note",
    ]);
    expect(offered(model, 1)).toEqual(["read_note"]);
    expect(write).not.toHaveBeenCalled();
    expect(reply.message).toBe("Repaired.");
  });
});
