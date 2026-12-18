import { afterEach, describe, expect, it, vi } from "vitest";
import { tool } from "ai";
import { z } from "zod";
import type {
  ChatDecisionOptions,
  ChatDecisionResult,
} from "@repo/chat-engine/chat-decision";
import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import { CHAT_MAX_OUTPUT_TOKENS } from "@repo/chat-engine/chat";
import { EMPTY_USAGE, TASK_LIMITS, type TaskUsage } from "./budget";
import {
  modelInputBytes,
  prepareModel,
  retryCandidate,
  type ModelPolicy,
  type ModelRequest,
} from "./model";
import { OPERATION_MS } from "./operations";
import { RunError } from "./store";
import type { RunRow } from "./types";

// The engine's decision call is replaced; these tests read the options a prepared model sends.
const engine = vi.hoisted(() => ({
  calls: [] as ChatDecisionOptions[],
}));
vi.mock("@repo/chat-engine/chat-decision", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@repo/chat-engine/chat-decision")>()),
  generateChatDecision: async (
    options: ChatDecisionOptions,
  ): Promise<ChatDecisionResult> => {
    engine.calls.push(options);
    return {
      ok: true,
      decision: { type: "answer", text: "Done." },
      responseMessages: [],
      finishReason: "stop",
      provider: options.providers[0]!.provider,
      model: options.providers[0]!.model,
      usage: {
        inputTokens: 1_000,
        outputTokens: 200,
        totalTokens: 1_200,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
        reasoningTokens: undefined,
      },
      attempts: [
        {
          provider: options.providers[0]!.provider,
          model: options.providers[0]!.model,
          outcome: "responded",
        },
      ],
    };
  },
}));

afterEach(() => {
  engine.calls = [];
});

const RUN_ID = "3f2c1b0a-9e8d-4c7b-8a69-5d4e3f2a1b0c";
const PROVIDERS = ["primary", "fallback-a", "fallback-b"].map((model) => ({
  provider: "test",
  model,
  kind: "openai-responses",
  baseURL: "https://models.example.com/v1",
})) as ChatProviderCandidate[];

function run(
  options: {
    retries?: number;
    remainingMs?: number;
    usage?: Partial<TaskUsage>;
  } = {},
): RunRow {
  return {
    id: RUN_ID,
    work: { retries: options.retries },
    usage: { ...EMPTY_USAGE, ...options.usage },
    remainingMs: options.remainingMs ?? 25 * 60_000,
  } as RunRow;
}

const REQUEST: ModelRequest = {
  instructions: "Decide the next step.",
  messages: [{ role: "user", content: "Compare two products." }],
  tools: {
    read_url: tool({
      description: "Read a page.",
      inputSchema: z.strictObject({ url: z.string() }),
    }),
  },
  toolChoice: "required",
};
const INPUT = modelInputBytes(REQUEST);

async function sent(
  current: RunRow,
  request: ModelRequest | { reviewBytes: number } = REQUEST,
  policy?: ModelPolicy,
) {
  const model = prepareModel(current, PROVIDERS, request, policy);
  await model.call(
    new AbortController().signal,
    "reviewBytes" in request ? REQUEST : undefined,
  );
  return { amount: model.amount, options: engine.calls.at(-1)! };
}

/** The window each candidate got before ModelPolicy existed. */
const legacyTimeout = (remainingMs: number, attempts: number) =>
  Math.max(
    1,
    Math.floor((Math.min(OPERATION_MS, remainingMs) - 10_000) / attempts),
  );

describe("prepareModel's default policy", () => {
  it("reproduces the parent's attempts, timeout, cache key and output cap", async () => {
    const fresh = await sent(run());
    expect(fresh.amount).toEqual({
      modelCalls: 2,
      inputTokens: 2 * INPUT,
      outputTokens: 2 * CHAT_MAX_OUTPUT_TOKENS,
    });
    expect(fresh.options).toMatchObject({
      maxProviderAttempts: 2,
      promptCacheKey: `task-${RUN_ID}`,
      maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
      attemptTimeoutMs: legacyTimeout(25 * 60_000, 2),
    });
    expect(fresh.options.attemptTimeoutMs).toBe(40_000);
    expect(fresh.options.providers.map((p) => p.model)).toEqual([
      "primary",
      "fallback-a",
      "fallback-b",
    ]);

    // A retry gets one candidate, the whole window and the next provider in the chain.
    const retry = await sent(run({ retries: 1 }));
    expect(retry.amount).toEqual({
      modelCalls: 1,
      inputTokens: INPUT,
      outputTokens: CHAT_MAX_OUTPUT_TOKENS,
    });
    expect(retry.options).toMatchObject({
      maxProviderAttempts: 1,
      attemptTimeoutMs: 80_000,
    });
    expect(retry.options.providers.map((p) => p.model)).toEqual([
      "fallback-a",
      "fallback-b",
      "primary",
    ]);
    const wrapped = await sent(run({ retries: 4 }));
    expect(wrapped.options.providers[0]!.model).toBe("fallback-a");

    // Near the end of the run the window shrinks, but never below 1 ms.
    const late = await sent(run({ remainingMs: 30_000 }));
    expect(late.options.attemptTimeoutMs).toBe(legacyTimeout(30_000, 2));
    expect(late.options.attemptTimeoutMs).toBe(10_000);
    const expired = await sent(run({ remainingMs: 5_000 }));
    expect(expired.options.attemptTimeoutMs).toBe(1);
  });

  it("reproduces the reviewer's output cap and cache key", async () => {
    const review = await sent(run(), { reviewBytes: INPUT });
    expect(review.amount).toEqual({
      modelCalls: 2,
      inputTokens: 2 * INPUT,
      outputTokens: 2 * 8192,
    });
    expect(review.options).toMatchObject({
      promptCacheKey: `task-${RUN_ID}-review`,
      maxOutputTokens: 8192,
    });
  });

  it("still sizes attempts by the run's remaining limits", () => {
    const tight = run({
      usage: {
        modelCalls: TASK_LIMITS.modelCalls - 1,
        outputTokens: TASK_LIMITS.outputTokens - CHAT_MAX_OUTPUT_TOKENS,
      },
    });
    expect(prepareModel(tight, PROVIDERS, REQUEST).amount.modelCalls).toBe(1);
    const spent = run({ usage: { modelCalls: TASK_LIMITS.modelCalls } });
    expect(() => prepareModel(spent, PROVIDERS, REQUEST)).toThrow(
      expect.objectContaining({ code: "budget" }),
    );
    expect(() => prepareModel(run(), [], REQUEST)).toThrow(
      expect.objectContaining({ code: "unverified" }),
    );
    expect(() => prepareModel(run(), PROVIDERS, { reviewBytes: 0 })).toThrow(
      RunError,
    );
  });
});

describe("retryCandidate", () => {
  it("names the candidate the next retry calls first, as prepareModel rotates the chain", async () => {
    expect(retryCandidate(run(), PROVIDERS)?.model).toBe("fallback-a");
    expect(retryCandidate(run({ retries: 0 }), PROVIDERS)?.model).toBe(
      "fallback-a",
    );
    expect(retryCandidate(run({ retries: 1 }), PROVIDERS)?.model).toBe(
      "fallback-b",
    );
    expect(retryCandidate(run({ retries: 2 }), PROVIDERS)?.model).toBe(
      "primary",
    );
    expect(retryCandidate(run({ retries: 4 }), PROVIDERS)?.model).toBe(
      "fallback-b",
    );
    // One provider retries itself; none has no candidate.
    expect(retryCandidate(run({ retries: 1 }), PROVIDERS.slice(0, 1))).toBe(
      PROVIDERS[0],
    );
    expect(retryCandidate(run(), [])).toBeUndefined();
    // The retry's own request starts with exactly that candidate.
    for (const retries of [0, 1, 2, 3]) {
      const next = await sent(run({ retries: retries + 1 }));
      expect(next.options.providers[0]).toBe(
        retryCandidate(run({ retries }), PROVIDERS),
      );
    }
  });

  it("asks the engine for every failed attempt's delay hint, with telemetry still last", async () => {
    for (const request of [REQUEST, { reviewBytes: INPUT }]) {
      const { options } = await sent(run(), request);
      expect(options.reportRetryHints).toBe(true);
      expect(Object.keys(options).at(-1)).toBe("telemetry");
    }
  });
});

describe("prepareModel with a policy", () => {
  it("applies a child's attempts, output cap, cache key, timeout and chain start", async () => {
    const child = await sent(run({ retries: 1 }), REQUEST, {
      maxAttempts: 1,
      outputTokens: 8192,
      cacheKey: `task-${RUN_ID}-child-1`,
      timeoutMs: 40_000,
      offset: 0,
    });
    expect(child.amount).toEqual({
      modelCalls: 1,
      inputTokens: INPUT,
      outputTokens: 8192,
    });
    expect(child.options).toMatchObject({
      maxProviderAttempts: 1,
      maxOutputTokens: 8192,
      promptCacheKey: `task-${RUN_ID}-child-1`,
      // One candidate alone would get 80 s of the window; the policy caps it.
      attemptTimeoutMs: 40_000,
    });
    expect(child.options.providers[0]!.model).toBe("primary");

    // The cap never extends the shared window.
    const late = await sent(run({ remainingMs: 30_000 }), REQUEST, {
      maxAttempts: 1,
      timeoutMs: 40_000,
    });
    expect(late.options.attemptTimeoutMs).toBe(20_000);
  });

  it("caps attempts by the allowance's model calls, input and output", () => {
    const attempts = (allowance: Partial<TaskUsage>) =>
      prepareModel(run(), PROVIDERS, REQUEST, { allowance }).amount.modelCalls;
    expect(attempts({})).toBe(2);
    expect(attempts({ modelCalls: 5 })).toBe(2);
    expect(attempts({ modelCalls: 1 })).toBe(1);
    expect(attempts({ inputTokens: 2 * INPUT - 1 })).toBe(1);
    expect(attempts({ outputTokens: 2 * CHAT_MAX_OUTPUT_TOKENS - 1 })).toBe(1);
    // Dimensions a decision does not reserve add no cap.
    expect(attempts({ pageReads: 0, attempts: 0 })).toBe(2);
    for (const allowance of [
      { modelCalls: 0 },
      { inputTokens: INPUT - 1 },
      { outputTokens: CHAT_MAX_OUTPUT_TOKENS - 1 },
      { modelCalls: -2 },
    ])
      expect(() =>
        prepareModel(run(), PROVIDERS, REQUEST, { allowance }),
      ).toThrow(expect.objectContaining({ code: "budget" }));
    // A smaller output cap lets a tighter allowance cover the call.
    expect(
      prepareModel(run(), PROVIDERS, REQUEST, {
        maxAttempts: 1,
        outputTokens: 8192,
        allowance: { modelCalls: 2, inputTokens: INPUT, outputTokens: 8192 },
      }).amount,
    ).toEqual({ modelCalls: 1, inputTokens: INPUT, outputTokens: 8192 });
  });

  it("refuses a policy outside the engine's limits", () => {
    for (const policy of [
      { maxAttempts: 0 },
      { maxAttempts: 1.5 },
      { outputTokens: CHAT_MAX_OUTPUT_TOKENS + 1 },
      { outputTokens: 0 },
      { timeoutMs: 0 },
      { timeoutMs: Number.NaN },
      { cacheKey: " " },
      { allowance: { modelCalls: 0.5 } },
    ] as ModelPolicy[])
      expect(() => prepareModel(run(), PROVIDERS, REQUEST, policy)).toThrow(
        RangeError,
      );
  });
});
