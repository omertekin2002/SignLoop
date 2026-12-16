import {
  generateChatDecision,
  type ChatDecisionOptions,
  type ChatDecisionResult,
} from "@repo/chat-engine/chat-decision";
import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import { CHAT_MAX_OUTPUT_TOKENS } from "@repo/chat-engine/chat";
import { chatProviderCandidates } from "@/lib/chat-engine-config";
import { resolvePrimaryModel } from "@/lib/llm-client";
import { getUserSettingsByUserId } from "@/lib/server-db";
import { taskTelemetryOptions } from "@/lib/telemetry-policy";
import { TASK_LIMITS, type TaskDimension, type TaskUsage } from "./budget";
import { OPERATION_MS } from "./operations";
import { RunError } from "./store";
import type { RunRow } from "./types";

export type TaskProviders = readonly ChatProviderCandidate[];
export async function taskProviders(run: RunRow, overrides?: TaskProviders) {
  if (overrides) return overrides;
  const settings = await getUserSettingsByUserId(run.userId);
  return chatProviderCandidates(
    resolvePrimaryModel(settings?.primaryModel ?? undefined),
  );
}

export type ModelRequest = Pick<
  ChatDecisionOptions,
  | "messages"
  | "instructions"
  | "tools"
  | "toolChoice"
  | "toolApproval"
  | "toolApprovalSecret"
>;

function count(value: number | undefined, fallback: number) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : fallback;
}

export const modelInputBytes = (request: ModelRequest) =>
  Buffer.byteLength(JSON.stringify([request.instructions, request.messages])) +
  8192 +
  Object.keys(request.tools).length * 2048;

/**
 * How one decision may use the provider chain. Every field is optional and the defaults are the
 * parent's and reviewer's calls: two candidates on a fresh checkpoint and one on a retry, an output
 * cap of 16,384 tokens (8,192 for a review), the cache key `task-<run>` (`-review`), the chain
 * rotated by the retry count, and the operation window shared between the candidates.
 */
export type ModelPolicy = {
  /** At most this many candidates. */
  maxAttempts?: number;
  /** Output tokens reserved and allowed per candidate; never above the engine's 16,384. */
  outputTokens?: number;
  cacheKey?: string;
  /** A share smaller than the run's: caps candidates by its model calls and the candidates
   * whose input and output reservations it covers. An omitted dimension adds no cap. */
  allowance?: Partial<TaskUsage>;
  /** Caps each candidate's timeout; never extends the shared operation window. */
  timeoutMs?: number;
  /** Where the chain starts, instead of the retry count. */
  offset?: number;
};

function positive(value: number | undefined, label: string) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1))
    throw new RangeError(`${label} must be a positive integer.`);
  return value;
}

/** An allowance dimension as a cap: none when omitted, nothing when it is spent past zero. */
function cap(allowance: Partial<TaskUsage> | undefined, key: TaskDimension) {
  const value = allowance?.[key];
  if (value === undefined) return Number.POSITIVE_INFINITY;
  if (!Number.isSafeInteger(value))
    throw new RangeError(`allowance.${key} must be an integer.`);
  return Math.max(0, value);
}

/**
 * The candidate a retry of this run's decision or review calls first: the chain rotated by the
 * retry count that retry will have, as prepareModel's default policy rotates it. Undefined with no
 * providers. Only this candidate's delay hint applies to the retry (retry-policy.ts decisionHint).
 */
export function retryCandidate(
  run: RunRow,
  providers: TaskProviders,
): ChatProviderCandidate | undefined {
  if (!providers.length) return undefined;
  return providers[(count(run.work.retries, 0) + 1) % providers.length];
}

/** Reserve each possible provider attempt, including a conservative UTF-8/token
 * bound and schema overhead. A failure with no usage never gets a refund. */
export function prepareModel(
  run: RunRow,
  providers: TaskProviders,
  request: ModelRequest | { reviewBytes: number },
  policy: ModelPolicy = {},
) {
  const review = "reviewBytes" in request;
  const input = review ? request.reviewBytes : modelInputBytes(request);
  if (!Number.isSafeInteger(input) || input <= 0)
    throw new RunError("unverified");
  const output =
    positive(policy.outputTokens, "outputTokens") ??
    (review ? 8192 : CHAT_MAX_OUTPUT_TOKENS);
  if (output > CHAT_MAX_OUTPUT_TOKENS)
    throw new RangeError("outputTokens exceeds the engine's output cap.");
  const timeoutMs = policy.timeoutMs ?? Number.POSITIVE_INFINITY;
  if (!(timeoutMs > 0)) throw new RangeError("timeoutMs must be positive.");
  if (policy.cacheKey !== undefined && !policy.cacheKey.trim())
    throw new RangeError("cacheKey must not be empty.");
  const { allowance } = policy;
  // Start with quick fallback. On a new checkpoint give one candidate the
  // whole operation window so slower drafts and reviews can still finish.
  const attempts = Math.min(
    positive(policy.maxAttempts, "maxAttempts") ?? (run.work.retries ? 1 : 2),
    providers.length,
    TASK_LIMITS.modelCalls - run.usage.modelCalls,
    Math.floor((TASK_LIMITS.inputTokens - run.usage.inputTokens) / input),
    Math.floor((TASK_LIMITS.outputTokens - run.usage.outputTokens) / output),
    cap(allowance, "modelCalls"),
    Math.floor(cap(allowance, "inputTokens") / input),
    Math.floor(cap(allowance, "outputTokens") / output),
  );
  if (attempts <= 0)
    throw new RunError(providers.length ? "budget" : "unverified");
  // Rotate on retries of either a decision or its independent review.
  const offset = count(policy.offset, run.work.retries ?? 0) % providers.length;
  const ordered = [...providers.slice(offset), ...providers.slice(0, offset)];
  return {
    amount: {
      modelCalls: attempts,
      inputTokens: attempts * input,
      outputTokens: attempts * output,
    },
    async call(
      signal: AbortSignal,
      preparedReview?: ModelRequest,
    ): Promise<{ reply: ChatDecisionResult; usage: Partial<TaskUsage> }> {
      signal.throwIfAborted();
      const payload = review ? preparedReview : request;
      if (!payload || modelInputBytes(payload) > input)
        throw new RunError("unverified");
      const reply = await generateChatDecision({
        ...payload,
        providers: ordered,
        maxProviderAttempts: attempts,
        signal,
        promptCacheKey:
          policy.cacheKey ?? "task-" + run.id + (review ? "-review" : ""),
        attemptTimeoutMs: Math.max(
          1,
          Math.floor(
            Math.min(
              timeoutMs,
              (Math.min(OPERATION_MS, run.remainingMs) - 10_000) / attempts,
            ),
          ),
        ),
        maxOutputTokens: output,
        onProviderFailure: () => {}, // The ledger records attempted calls. No prompt or provider body in logs.
        // Each failed attempt carries its provider's delay hint for the retry policy (decisionHint).
        reportRetryHints: true,
        // Last, so no request overrides it: no integration sees this call's prompt or reply.
        telemetry: taskTelemetryOptions(),
      });
      const calls = reply.attempts.length;
      const unknown = reply.attempts.filter(
        (a) => a.outcome !== "responded",
      ).length;
      const answered = calls - unknown;
      const usage = {
        modelCalls: calls,
        inputTokens:
          unknown * input + count(reply.usage?.inputTokens, answered * input),
        outputTokens:
          unknown * output +
          count(reply.usage?.outputTokens, answered * output),
      };
      return { reply, usage };
    },
  };
}
