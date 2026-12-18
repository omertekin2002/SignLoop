import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { APICallError, tool, type ModelMessage, type ToolSet } from "ai";
import { z } from "zod";
import { compactAgentMessages } from "./chat-agent-history";
import {
  ChatDecisionPairingError,
  generateChatDecision,
  pairChatDecisionResults,
  validateChatDecisionHistory,
  verifyChatDecisionApproval,
  type ChatDecisionOptions,
  type ChatDecisionProposal,
  type ChatDecisionSuccess,
} from "./chat-decision";
import type { ChatProviderCandidate } from "./routing";

type GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;
type Content = GenerateResult["content"];

const SECRET = "decision-test-secret-0123456789";

const usage = {
  inputTokens: {
    total: 120,
    noCache: 100,
    cacheRead: 20,
    cacheWrite: undefined,
  },
  outputTokens: { total: 30, text: 10, reasoning: 20 },
};

function response(
  content: Content,
  unified: GenerateResult["finishReason"]["unified"] = "tool-calls",
): GenerateResult {
  return {
    content,
    finishReason: { unified, raw: undefined },
    usage,
    warnings: [],
  };
}

const call = (toolCallId: string, toolName: string, input: unknown) => ({
  type: "tool-call" as const,
  toolCallId,
  toolName,
  input: typeof input === "string" ? input : JSON.stringify(input),
});

const answer = (text: string) => response([{ type: "text", text }], "stop");

function candidate(
  provider: string,
  doGenerate: MockLanguageModelV4["doGenerate"] | GenerateResult,
  extra: Partial<ChatProviderCandidate> = {},
) {
  const languageModel = new MockLanguageModelV4({
    provider,
    modelId: `${provider}-model`,
    doGenerate,
  });
  return {
    languageModel,
    candidate: {
      kind: "language-model",
      provider,
      model: `${provider}-model`,
      languageModel,
      ...extra,
    } as ChatProviderCandidate,
  };
}

/** Real tool definitions with every local hook spied, so a test can prove none of them ran. */
function spiedTools() {
  const spies = {
    readExecute: vi.fn(async () => ({ text: "page" })),
    sendExecute: vi.fn(async () => ({ sent: true })),
    onInputStart: vi.fn(),
    onInputDelta: vi.fn(),
    onInputAvailable: vi.fn(),
    toModelOutput: vi.fn(() => ({ type: "text" as const, value: "converted" })),
  };
  const hooks = {
    onInputStart: spies.onInputStart,
    onInputDelta: spies.onInputDelta,
    onInputAvailable: spies.onInputAvailable,
    toModelOutput: spies.toModelOutput,
  };
  const tools = {
    read_page: tool({
      description: "Read a public page.",
      inputSchema: z.object({ url: z.string().url() }),
      execute: spies.readExecute,
      ...hooks,
    }),
    send_email: tool({
      description: "Send an email.",
      inputSchema: z.object({ to: z.string().min(1), body: z.string() }),
      needsApproval: true,
      execute: spies.sendExecute,
      ...hooks,
    }),
  } satisfies ToolSet;
  const noneRan = () => {
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
  };
  return { tools, spies, noneRan };
}

function decide(
  providers: ChatProviderCandidate[],
  tools: ToolSet,
  extra: Partial<ChatDecisionOptions> = {},
) {
  return generateChatDecision({
    providers,
    instructions: "You are a careful assistant.",
    messages: [{ role: "user", content: "Read the page and email Ana." }],
    tools,
    onProviderFailure: () => {},
    ...extra,
  });
}

function expectSuccess(
  result: Awaited<ReturnType<typeof generateChatDecision>>,
) {
  if (!result.ok)
    throw new Error(`Decision failed: ${JSON.stringify(result.failure)}`);
  return result;
}

function proposals(result: ChatDecisionSuccess): ChatDecisionProposal[] {
  if (result.decision.type !== "tool-calls")
    throw new Error("Expected tool calls");
  return result.decision.proposals;
}

describe("generateChatDecision", () => {
  it("proposes one read from one request without running the tool or its hooks", async () => {
    const { tools, noneRan } = spiedTools();
    const primary = candidate(
      "primary",
      response([
        { type: "reasoning", text: "Need the page." },
        call("call-read", "read_page", { url: "https://example.com/pricing" }),
      ]),
    );

    const result = expectSuccess(
      await decide([primary.candidate], tools, { promptCacheKey: "run-7" }),
    );

    expect(result.decision).toEqual({
      type: "tool-calls",
      text: "",
      proposals: [
        {
          type: "tool-call",
          toolCallId: "call-read",
          toolName: "read_page",
          input: { url: "https://example.com/pricing" },
        },
      ],
    });
    expect(result.finishReason).toBe("tool-calls");
    expect(result.responseMessages).toHaveLength(1);
    expect(result.responseMessages[0]).toMatchObject({
      role: "assistant",
      content: [
        { type: "reasoning", text: "Need the page." },
        { type: "tool-call", toolCallId: "call-read", toolName: "read_page" },
      ],
    });
    expect(result).toMatchObject({
      provider: "primary",
      model: "primary-model",
      attempts: [
        { provider: "primary", model: "primary-model", outcome: "responded" },
      ],
      usage: {
        inputTokens: 120,
        outputTokens: 30,
        cacheReadTokens: 20,
        reasoningTokens: 20,
      },
    });
    noneRan();
    expect(primary.languageModel.doGenerateCalls).toHaveLength(1);
    const request = primary.languageModel.doGenerateCalls[0]!;
    expect(request.prompt[0]).toEqual({
      role: "system",
      content: "You are a careful assistant.",
    });
    expect(
      request.tools?.map((definition) => [definition.type, definition.name]),
    ).toEqual([
      ["function", "read_page"],
      ["function", "send_email"],
    ]);
    expect(request.maxOutputTokens).toBe(16_384);
    expect(request.providerOptions?.openai).toEqual({
      store: false,
      reasoningEffort: "high",
      forceReasoning: true,
      reasoningSummary: null,
      promptCacheKey: "run-7",
    });
  });

  it("returns a signed approval request whose signature binds the exact call", async () => {
    const { tools, noneRan } = spiedTools();
    const input = { to: "ana@example.com", body: "Hello" };
    const primary = candidate(
      "primary",
      response([call("call-send", "send_email", input)]),
    );

    const result = expectSuccess(
      await decide([primary.candidate], tools, { toolApprovalSecret: SECRET }),
    );

    const [proposal] = proposals(result);
    expect(proposal).toMatchObject({
      type: "approval-request",
      toolCallId: "call-send",
      toolName: "send_email",
      input,
    });
    if (proposal?.type !== "approval-request")
      throw new Error("Expected an approval");
    expect(proposal.signature).toEqual(expect.any(String));
    expect(result.responseMessages).toEqual([
      {
        role: "assistant",
        content: [
          expect.objectContaining({
            type: "tool-call",
            toolCallId: "call-send",
          }),
          expect.objectContaining({
            type: "tool-approval-request",
            approvalId: proposal.approvalId,
            toolCallId: "call-send",
            signature: proposal.signature,
          }),
        ],
      },
    ]);
    await expect(verifyChatDecisionApproval(SECRET, proposal)).resolves.toBe(
      true,
    );
    await expect(
      verifyChatDecisionApproval("another-secret-0123456789", proposal),
    ).resolves.toBe(false);
    await expect(
      verifyChatDecisionApproval(SECRET, {
        ...proposal,
        input: { ...input, to: "eve@example.com" },
      }),
    ).resolves.toBe(false);
    await expect(
      verifyChatDecisionApproval(SECRET, { ...proposal, signature: undefined }),
    ).resolves.toBe(false);
    noneRan();
  });

  it("keeps a mixed read and approval together and pairs them into replayable history", async () => {
    const { tools, noneRan } = spiedTools();
    const primary = candidate(
      "primary",
      response([
        { type: "text", text: "Reading first." },
        call("call-read", "read_page", { url: "https://example.com" }),
        call("call-send", "send_email", {
          to: "ana@example.com",
          body: "Summary",
        }),
      ]),
    );

    const result = expectSuccess(
      await decide([primary.candidate], tools, { toolApprovalSecret: SECRET }),
    );
    const [read, send] = proposals(result);
    expect(result.decision).toMatchObject({
      type: "tool-calls",
      text: "Reading first.",
    });
    expect(read).toMatchObject({ type: "tool-call", toolCallId: "call-read" });
    expect(send).toMatchObject({
      type: "approval-request",
      toolCallId: "call-send",
    });
    if (send?.type !== "approval-request")
      throw new Error("Expected an approval");

    // Before pairing, the compactor drops the whole group because the read has no result, so a
    // crash checkpoint must keep the proposals and these messages itself.
    expect(compactAgentMessages(result.responseMessages)).toBeUndefined();

    const paired = pairChatDecisionResults(result, [
      {
        toolCallId: "call-read",
        output: { type: "json", value: { text: "Prices" } },
      },
      {
        toolCallId: "call-send",
        approval: { approved: true },
        output: { type: "json", value: { sent: true } },
      },
    ]);
    expect(paired[1]).toEqual({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-read",
          toolName: "read_page",
          output: { type: "json", value: { text: "Prices" } },
        },
        {
          type: "tool-approval-response",
          approvalId: send.approvalId,
          approved: true,
        },
        {
          type: "tool-result",
          toolCallId: "call-send",
          toolName: "send_email",
          output: { type: "json", value: { sent: true } },
        },
      ],
    });
    expect(validateChatDecisionHistory(paired)).toBeNull();

    // After pairing, the compactor keeps both calls, the signed request, the response and results.
    const compacted = compactAgentMessages(paired);
    expect(compacted).toHaveLength(2);
    expect(compacted?.[0]).toMatchObject({
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "call-read" },
        { type: "tool-call", toolCallId: "call-send" },
        {
          type: "tool-approval-request",
          approvalId: send.approvalId,
          signature: send.signature,
        },
      ],
    });
    expect(compacted?.[1]?.content).toHaveLength(3);

    // The next decision replays the approved call's history without executing it again.
    const next = candidate("primary", answer("Done."));
    const replayed = expectSuccess(
      await generateChatDecision({
        providers: [next.candidate],
        instructions: "You are a careful assistant.",
        messages: [{ role: "user", content: "Read and email." }, ...compacted!],
        tools,
        toolApprovalSecret: SECRET,
      }),
    );
    expect(replayed.decision).toEqual({ type: "answer", text: "Done." });
    const prompt = next.languageModel.doGenerateCalls[0]!.prompt;
    expect(prompt.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
    ]);
    expect(prompt[3]).toMatchObject({
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "call-read" },
        { type: "tool-result", toolCallId: "call-send" },
      ],
    });
    noneRan();
  });

  it("records an owner denial as execution-denied", async () => {
    const { tools } = spiedTools();
    const primary = candidate(
      "primary",
      response([
        call("call-send", "send_email", { to: "ana@example.com", body: "Hi" }),
      ]),
    );
    const result = expectSuccess(await decide([primary.candidate], tools));

    const paired = pairChatDecisionResults(result, [
      {
        toolCallId: "call-send",
        approval: { approved: false, reason: "Not now" },
      },
    ]);
    expect(paired.at(-1)?.content).toEqual([
      expect.objectContaining({
        type: "tool-approval-response",
        approved: false,
        reason: "Not now",
      }),
      {
        type: "tool-result",
        toolCallId: "call-send",
        toolName: "send_email",
        output: { type: "execution-denied", reason: "Not now" },
      },
    ]);
    expect(validateChatDecisionHistory(paired)).toBeNull();
    expect(compactAgentMessages(paired)).toHaveLength(2);
  });

  it("refuses incomplete or inconsistent pairings", async () => {
    const { tools } = spiedTools();
    const primary = candidate(
      "primary",
      response([
        call("call-read", "read_page", { url: "https://example.com" }),
        call("call-send", "send_email", { to: "ana@example.com", body: "Hi" }),
      ]),
    );
    const result = expectSuccess(await decide([primary.candidate], tools));
    const output = { type: "text" as const, value: "ok" };
    const code = (
      resolutions: Parameters<typeof pairChatDecisionResults>[1],
    ) => {
      try {
        pairChatDecisionResults(result, resolutions);
      } catch (error) {
        return error instanceof ChatDecisionPairingError ? error.code : "other";
      }
      return "paired";
    };
    const approved = {
      toolCallId: "call-send",
      approval: { approved: true },
      output,
    };
    expect(code([{ toolCallId: "call-read", output }])).toBe(
      "missing_resolution",
    );
    expect(
      code([
        { toolCallId: "call-read", output },
        { toolCallId: "call-send", output },
      ]),
    ).toBe("approval_required");
    expect(
      code([
        { toolCallId: "call-read", approval: { approved: true }, output },
        approved,
      ]),
    ).toBe("unexpected_approval");
    expect(code([{ toolCallId: "call-read" }, approved])).toBe(
      "output_required",
    );
    expect(
      code([
        { toolCallId: "call-read", output },
        { ...approved, approval: { approved: false } },
      ]),
    ).toBe("unexpected_output");
    expect(
      code([
        { toolCallId: "call-read", output },
        approved,
        { toolCallId: "call-read", output },
      ]),
    ).toBe("duplicate_resolution");
    expect(code([{ toolCallId: "call-other", output }])).toBe("unknown_call");
    expect(code([{ toolCallId: "call-read", output }, approved])).toBe(
      "paired",
    );
  });

  it("applies the approval policy automatically without running the approved call", async () => {
    const { tools, noneRan } = spiedTools();
    const primary = candidate(
      "primary",
      response([
        call("call-read", "read_page", { url: "https://example.com" }),
        call("call-send", "send_email", { to: "ana@example.com", body: "Hi" }),
      ]),
    );
    const result = expectSuccess(
      await decide([primary.candidate], tools, {
        toolApprovalSecret: SECRET,
        toolApproval: {
          read_page: { type: "approved", reason: "Public read" },
          send_email: { type: "denied", reason: "Sending is off" },
        },
      }),
    );
    const [read, send] = proposals(result);
    expect(read).toMatchObject({
      type: "tool-call",
      toolCallId: "call-read",
      approval: {
        automatic: true,
        reason: "Public read",
        signature: expect.any(String),
      },
    });
    expect(send).toMatchObject({
      type: "denied",
      toolCallId: "call-send",
      reason: "Sending is off",
    });
    // The SDK answered the denial itself; only the read still needs a result.
    expect(result.responseMessages[1]).toMatchObject({
      role: "tool",
      content: expect.arrayContaining([
        expect.objectContaining({
          type: "tool-result",
          toolCallId: "call-send",
          output: expect.objectContaining({ type: "execution-denied" }),
        }),
      ]),
    });
    const paired = pairChatDecisionResults(result, [
      { toolCallId: "call-read", output: { type: "text", value: "Prices" } },
    ]);
    expect(paired).toHaveLength(2);
    expect(validateChatDecisionHistory(paired)).toBeNull();
    noneRan();
  });

  it("reports unknown, hidden and malformed calls without asking the caller to run them", async () => {
    const { tools, noneRan } = spiedTools();
    const primary = candidate(
      "primary",
      response([
        call("call-unknown", "delete_everything", {}),
        call("call-hidden", "send_email", {
          to: "ana@example.com",
          body: "Hi",
        }),
        call("call-bad", "read_page", { url: "not a url" }),
        call("call-broken", "read_page", "{not json"),
      ]),
    );

    const result = expectSuccess(
      await decide([primary.candidate], tools, {
        activeTools: ["read_page"],
        toolApprovalSecret: SECRET,
      }),
    );

    expect(
      proposals(result).map((proposal) => [
        proposal.type,
        proposal.toolCallId,
        proposal.type === "invalid" ? proposal.error : null,
      ]),
    ).toEqual([
      ["invalid", "call-unknown", "unknown_tool"],
      ["invalid", "call-hidden", "unknown_tool"],
      ["invalid", "call-bad", "invalid_input"],
      ["invalid", "call-broken", "invalid_input"],
    ]);
    expect(
      primary.languageModel.doGenerateCalls[0]!.tools?.map(
        (definition) => definition.name,
      ),
    ).toEqual(["read_page"]);
    // Each one already has an error result, so the exchange is complete as it stands.
    expect(result.responseMessages[1]?.role).toBe("tool");
    expect(validateChatDecisionHistory(result.responseMessages)).toBeNull();
    expect(() =>
      pairChatDecisionResults(result, [
        { toolCallId: "call-bad", output: { type: "text", value: "x" } },
      ]),
    ).toThrow(ChatDecisionPairingError);
    expect(pairChatDecisionResults(result, [])).toEqual(
      result.responseMessages,
    );
    noneRan();
  });

  it("refuses history with an unanswered approved call instead of executing it", async () => {
    const { tools, noneRan } = spiedTools();
    const primary = candidate("primary", answer("Should not run"));
    const history: ModelMessage[] = [
      { role: "user", content: "Email Ana." },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-send",
            toolName: "send_email",
            input: { to: "ana@example.com", body: "Hi" },
          },
          {
            type: "tool-approval-request",
            approvalId: "approval-1",
            toolCallId: "call-send",
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "approval-1",
            approved: true,
          },
        ],
      },
    ];

    const result = await decide([primary.candidate], tools, {
      messages: history,
      toolApprovalSecret: SECRET,
    });

    expect(result).toEqual({
      ok: false,
      failure: {
        kind: "invalid_history",
        issue: { code: "unpaired_call", index: 1 },
      },
      attempts: [],
    });
    expect(primary.languageModel.doGenerateCalls).toHaveLength(0);
    noneRan();
  });

  it("falls back once without SDK retries and reports every attempt", async () => {
    const { tools } = spiedTools();
    const failures: unknown[] = [];
    const primary = candidate("primary", async () => {
      throw new APICallError({
        message: "Service unavailable: private upstream detail",
        url: "https://primary.test/v1/responses",
        requestBodyValues: {},
        statusCode: 503,
        isRetryable: true,
      });
    });
    const fallback = candidate("fallback", answer("From the fallback."));

    const result = expectSuccess(
      await decide([primary.candidate, fallback.candidate], tools, {
        onProviderFailure: (failure) => failures.push(failure),
      }),
    );

    expect(result.decision).toEqual({
      type: "answer",
      text: "From the fallback.",
    });
    expect(primary.languageModel.doGenerateCalls).toHaveLength(1);
    expect(fallback.languageModel.doGenerateCalls).toHaveLength(1);
    expect(result).toMatchObject({
      provider: "fallback",
      model: "fallback-model",
    });
    expect(result.attempts).toEqual([
      {
        provider: "primary",
        model: "primary-model",
        outcome: "failed",
        failure: {
          provider: "primary",
          model: "primary-model",
          errorClass: "AI_APICallError",
          statusCode: 503,
        },
      },
      { provider: "fallback", model: "fallback-model", outcome: "responded" },
    ]);
    expect(failures).toEqual([result.attempts[0]!.failure]);
    expect(JSON.stringify(result)).not.toContain("private upstream detail");
  });

  describe("provider delay hints", () => {
    const limited = (headers?: Record<string, string>) => async () => {
      throw new APICallError({
        message: "Rate limited: private upstream detail",
        url: "https://primary.test/v1/responses",
        requestBodyValues: {},
        statusCode: 429,
        isRetryable: true,
        ...(headers ? { responseHeaders: headers } : {}),
      });
    };
    const failure = (provider: string, statusCode: number) => ({
      provider,
      model: `${provider}-model`,
      errorClass: "AI_APICallError",
      statusCode,
    });
    /** Today's attempts for a hinted 429, an unhinted 429 and an answer. */
    const today = [
      {
        provider: "primary",
        model: "primary-model",
        outcome: "failed",
        failure: failure("primary", 429),
      },
      {
        provider: "second",
        model: "second-model",
        outcome: "failed",
        failure: failure("second", 429),
      },
      { provider: "fallback", model: "fallback-model", outcome: "responded" },
    ];
    const chain = () => [
      candidate("primary", limited({ "retry-after": "7" })).candidate,
      candidate("second", limited({ "x-request-id": "req_1" })).candidate,
      candidate("fallback", answer("From the fallback.")).candidate,
    ];

    it("adds a failed attempt's delay hint only with reportRetryHints", async () => {
      const { tools } = spiedTools();
      const reported = expectSuccess(
        await decide(chain(), tools, { reportRetryHints: true }),
      );
      expect(reported.attempts).toStrictEqual([
        { ...today[0], retryAfterMs: 7000 },
        today[1],
        today[2],
      ]);
      // The hint never reaches the failure metadata callers log.
      expect(reported.attempts[0]!.failure).toStrictEqual(
        failure("primary", 429),
      );

      // Without the option the attempts are exactly today's.
      for (const extra of [{}, { reportRetryHints: false }]) {
        const plain = expectSuccess(await decide(chain(), tools, extra));
        expect(plain.attempts).toStrictEqual(today);
      }
    });

    it("reports a hint on a failed decision and none for a deadline", async () => {
      const { tools } = spiedTools();
      const failed = await decide(
        [
          candidate("primary", limited({ "retry-after-ms": "2500" })).candidate,
          candidate("slow", () => new Promise<never>(() => {})).candidate,
        ],
        tools,
        { reportRetryHints: true, attemptTimeoutMs: 20 },
      );
      expect(failed).toMatchObject({
        ok: false,
        failure: { kind: "provider_failed" },
      });
      expect(failed.attempts).toHaveLength(2);
      expect(failed.attempts[0]).toMatchObject({
        provider: "primary",
        outcome: "failed",
        retryAfterMs: 2500,
      });
      expect(failed.attempts[1]).toMatchObject({
        provider: "slow",
        outcome: "failed",
        failure: { errorClass: "ChatDecisionAttemptTimeoutError" },
      });
      expect(failed.attempts[1]).not.toHaveProperty("retryAfterMs");
      expect(JSON.stringify(failed)).not.toContain("private upstream detail");
    });
  });

  describe("circuit limits", () => {
    const unavailable = async () => {
      throw new APICallError({
        message: "down",
        url: "https://provider.test",
        requestBodyValues: {},
        statusCode: 500,
        isRetryable: true,
      });
    };

    it("tries a single retryable candidate once", async () => {
      const { tools } = spiedTools();
      const primary = candidate("primary", unavailable);
      const result = await decide([primary.candidate], tools);
      expect(result).toMatchObject({
        ok: false,
        failure: {
          kind: "provider_failed",
          failures: [{ provider: "primary", statusCode: 500 }],
        },
      });
      expect(primary.languageModel.doGenerateCalls).toHaveLength(1);
    });

    it("stops at a candidate that refuses fallback", async () => {
      const { tools } = spiedTools();
      const primary = candidate("primary", unavailable, {
        shouldFallback: () => false,
      });
      const fallback = candidate("fallback", answer("unused"));
      const result = await decide(
        [primary.candidate, fallback.candidate],
        tools,
      );
      expect(result).toMatchObject({
        ok: false,
        failure: { kind: "provider_failed" },
      });
      expect(result.attempts).toHaveLength(1);
      expect(fallback.languageModel.doGenerateCalls).toHaveLength(0);
    });

    it("tries no more than maxProviderAttempts candidates", async () => {
      const { tools } = spiedTools();
      const primary = candidate("primary", unavailable);
      const fallback = candidate("fallback", answer("unused"));
      const result = await decide(
        [primary.candidate, fallback.candidate],
        tools,
        { maxProviderAttempts: 1 },
      );
      expect(result).toMatchObject({
        ok: false,
        failure: {
          kind: "provider_failed",
          failures: [{ provider: "primary" }],
        },
      });
      expect(fallback.languageModel.doGenerateCalls).toHaveLength(0);
      await expect(
        decide([primary.candidate], tools, { maxProviderAttempts: 0 }),
      ).rejects.toThrow(TypeError);
    });

    it("moves past a candidate that exceeds its attempt deadline, even one ignoring the signal", async () => {
      const { tools } = spiedTools();
      const primary = candidate("primary", () => new Promise<never>(() => {}));
      const fallback = candidate("fallback", answer("In time."));
      const result = expectSuccess(
        await decide([primary.candidate, fallback.candidate], tools, {
          attemptTimeoutMs: 20,
        }),
      );
      expect(result.decision).toEqual({ type: "answer", text: "In time." });
      expect(result.attempts[0]).toMatchObject({
        outcome: "failed",
        failure: { errorClass: "ChatDecisionAttemptTimeoutError" },
      });
    });
  });

  it("returns aborted for a cancelled signal before or during the request", async () => {
    const { tools } = spiedTools();
    const idle = candidate("primary", answer("unused"));
    const cancelled = await decide([idle.candidate], tools, {
      signal: AbortSignal.abort(),
    });
    expect(cancelled).toEqual({
      ok: false,
      failure: { kind: "aborted" },
      attempts: [],
    });
    expect(idle.languageModel.doGenerateCalls).toHaveLength(0);

    const controller = new AbortController();
    const hanging = candidate("primary", () => new Promise<never>(() => {}));
    const fallback = candidate("fallback", answer("unused"));
    setTimeout(() => controller.abort(new Error("Stop pressed")), 10);
    const result = await decide(
      [hanging.candidate, fallback.candidate],
      tools,
      {
        signal: controller.signal,
        attemptTimeoutMs: null,
      },
    );
    expect(result).toEqual({
      ok: false,
      failure: { kind: "aborted" },
      attempts: [
        { provider: "primary", model: "primary-model", outcome: "aborted" },
      ],
    });
    expect(fallback.languageModel.doGenerateCalls).toHaveLength(0);
  });

  it("refuses a response in which the provider ran a hosted tool, keeping its usage", async () => {
    const { tools, noneRan } = spiedTools();
    const primary = candidate(
      "primary",
      response(
        [
          {
            type: "tool-call",
            toolCallId: "ig-1",
            toolName: "image_generation",
            input: "{}",
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "ig-1",
            toolName: "image_generation",
            result: { result: "base64" },
          },
          { type: "text", text: "Here is a picture." },
        ],
        "stop",
      ),
    );

    const result = await decide([primary.candidate], tools);

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: "provider_executed_tool",
        toolNames: ["image_generation"],
      },
      provider: "primary",
      usage: { inputTokens: 120, outputTokens: 30 },
    });
    noneRan();
  });

  it("returns typed failures for truncated, empty and disallowed responses", async () => {
    const { tools } = spiedTools();
    const truncated = candidate(
      "primary",
      response([{ type: "text", text: "Half an ans" }], "length"),
    );
    expect(await decide([truncated.candidate], tools)).toMatchObject({
      ok: false,
      failure: { kind: "incomplete", finishReason: "length" },
      usage: { outputTokens: 30 },
    });
    const empty = candidate(
      "primary",
      response([{ type: "text", text: "  " }], "stop"),
    );
    expect(await decide([empty.candidate], tools)).toMatchObject({
      ok: false,
      failure: { kind: "empty" },
    });
    const called = candidate(
      "primary",
      response([
        call("call-read", "read_page", { url: "https://example.com" }),
      ]),
    );
    expect(
      await decide([called.candidate], tools, { toolChoice: "none" }),
    ).toMatchObject({
      ok: false,
      failure: { kind: "tool_choice_violation" },
    });
    const unanswered = candidate("primary", answer("No tools needed."));
    expect(
      await decide([unanswered.candidate], tools, { toolChoice: "required" }),
    ).toMatchObject({
      ok: false,
      failure: { kind: "tool_choice_violation" },
      usage: { inputTokens: 120 },
    });
  });

  it("returns a trimmed candidate answer", async () => {
    const { tools } = spiedTools();
    const primary = candidate("primary", answer("  The answer.  "));
    const result = expectSuccess(
      await decide([primary.candidate], tools, { maxOutputTokens: null }),
    );
    expect(result.decision).toEqual({ type: "answer", text: "The answer." });
    expect(result.finishReason).toBe("stop");
    expect(
      primary.languageModel.doGenerateCalls[0]!.maxOutputTokens,
    ).toBeUndefined();
  });

  it("routes image input only to candidates that declare support", async () => {
    const { tools } = spiedTools();
    const messages: ModelMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          { type: "file", data: "aGVsbG8=", mediaType: "image/png" },
        ],
      },
    ];
    const textOnly = candidate("primary", answer("unused"));
    const vision = candidate("vision", answer("A picture."), {
      supportsImageInput: true,
    });
    const result = expectSuccess(
      await decide([textOnly.candidate, vision.candidate], tools, { messages }),
    );
    expect(result.provider).toBe("vision");
    expect(textOnly.languageModel.doGenerateCalls).toHaveLength(0);
    expect(
      await decide([textOnly.candidate], tools, { messages }),
    ).toMatchObject({
      ok: false,
      failure: { kind: "image_input_unavailable" },
    });
  });

  it("refuses tools that would run application code or the provider", async () => {
    const primary = candidate("primary", answer("unused"));
    const withFunctionApproval = {
      write: tool({
        description: "Write.",
        inputSchema: z.object({}),
        needsApproval: async () => true,
      }),
    } as ToolSet;
    await expect(
      decide([primary.candidate], withFunctionApproval),
    ).rejects.toThrow(/toolApproval/);
    const hosted = {
      web_search: {
        type: "provider",
        id: "openai.web_search",
        args: {},
        inputSchema: z.object({}),
      },
    } as unknown as ToolSet;
    await expect(decide([primary.candidate], hosted)).rejects.toThrow(
      /provider-defined/,
    );
    expect(primary.languageModel.doGenerateCalls).toHaveLength(0);
  });
});

describe("validateChatDecisionHistory", () => {
  const assistantCall = (extra: object[] = []): ModelMessage => ({
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "c1",
        toolName: "send_email",
        input: {},
      },
      ...(extra as never[]),
    ],
  });
  const result = (output: object = { type: "json", value: { ok: true } }) => ({
    type: "tool-result" as const,
    toolCallId: "c1",
    toolName: "send_email",
    output: output as never,
  });
  const approval = {
    type: "tool-approval-request",
    approvalId: "a1",
    toolCallId: "c1",
  };
  const cases: Array<[string, ModelMessage[]]> = [
    ["empty", []],
    ["unsupported_role", [{ role: "system", content: "x" }]],
    [
      "orphan_tool_message",
      [
        { role: "user", content: "x" },
        { role: "tool", content: [result()] },
      ],
    ],
    ["unpaired_call", [assistantCall()]],
    [
      "unpaired_call",
      [
        assistantCall(),
        { role: "user", content: "later" },
        { role: "tool", content: [result()] },
      ],
    ],
    [
      "orphan_result",
      [
        assistantCall(),
        {
          role: "tool",
          content: [result(), { ...result(), toolCallId: "c2" }],
        },
      ],
    ],
    [
      "duplicate_result",
      [
        assistantCall(),
        { role: "tool", content: [result()] },
        { role: "tool", content: [result()] },
      ],
    ],
    [
      "duplicate_call_id",
      [
        assistantCall(),
        { role: "tool", content: [result()] },
        assistantCall(),
        { role: "tool", content: [result()] },
      ],
    ],
    [
      "approval_without_call",
      [{ role: "assistant", content: [approval as never] }],
    ],
    [
      "unapproved_output",
      [assistantCall([approval]), { role: "tool", content: [result()] }],
    ],
    [
      "denied_with_output",
      [
        assistantCall([approval]),
        {
          role: "tool",
          content: [
            {
              type: "tool-approval-response",
              approvalId: "a1",
              approved: false,
            },
            result(),
          ],
        },
      ],
    ],
    [
      "orphan_approval_response",
      [
        assistantCall(),
        {
          role: "tool",
          content: [
            {
              type: "tool-approval-response",
              approvalId: "a9",
              approved: true,
            },
            result(),
          ],
        },
      ],
    ],
    [
      "provider_executed_call",
      [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "h1",
              toolName: "image_generation",
              input: {},
              providerExecuted: true,
            },
          ],
        },
      ],
    ],
  ];

  it.each(cases)("reports %s", (code, messages) => {
    expect(validateChatDecisionHistory(messages)?.code).toBe(code);
  });

  it("accepts answered calls, including an expired approval recorded as execution-denied", () => {
    expect(
      validateChatDecisionHistory([
        { role: "user", content: "x" },
        assistantCall([approval]),
        {
          role: "tool",
          content: [result({ type: "execution-denied", reason: "Expired" })],
        },
        { role: "assistant", content: "Not sent." },
        { role: "user", content: "ok" },
      ]),
    ).toBeNull();
  });
});
