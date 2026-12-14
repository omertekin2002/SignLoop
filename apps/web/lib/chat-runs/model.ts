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
import { TASK_LIMITS, type TaskUsage } from "./budget";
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

/** Reserve each possible provider attempt, including a conservative UTF-8/token
 * bound and schema overhead. A failure with no usage never gets a refund. */
export function prepareModel(
  run: RunRow,
  providers: TaskProviders,
  request: ModelRequest | { reviewBytes: number },
) {
  const review = "reviewBytes" in request;
  const input = review ? request.reviewBytes : modelInputBytes(request);
  if (!Number.isSafeInteger(input) || input <= 0)
    throw new RunError("unverified");
  const output = review ? 8192 : CHAT_MAX_OUTPUT_TOKENS;
  // Start with quick fallback. On a new checkpoint give one candidate the
  // whole operation window so slower drafts and reviews can still finish.
  const attempts = Math.min(
    run.work.retries ? 1 : 2,
    providers.length,
    TASK_LIMITS.modelCalls - run.usage.modelCalls,
    Math.floor((TASK_LIMITS.inputTokens - run.usage.inputTokens) / input),
    Math.floor((TASK_LIMITS.outputTokens - run.usage.outputTokens) / output),
  );
  if (attempts <= 0)
    throw new RunError(providers.length ? "budget" : "unverified");
  // Rotate on retries of either a decision or its independent review.
  const offset = (run.work.retries ?? 0) % providers.length;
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
        promptCacheKey: "task-" + run.id + (review ? "-review" : ""),
        attemptTimeoutMs: Math.max(
          1,
          Math.floor(
            (Math.min(OPERATION_MS, run.remainingMs) - 10_000) / attempts,
          ),
        ),
        maxOutputTokens: output,
        onProviderFailure: () => {}, // The ledger records attempted calls. No prompt or provider body in logs.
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
