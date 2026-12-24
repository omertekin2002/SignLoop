import {
  createAnthropic,
  type AnthropicLanguageModelOptions,
} from "@ai-sdk/anthropic";
import { streamText } from "ai";
import type {
  ChatLanguageModel,
  ChatProviderCandidate,
} from "@repo/chat-engine/routing";
import { ANTHROPIC_API_KEY, CLAUDE_MODEL } from "@/lib/model-settings";
import { taskTelemetryOptions } from "@/lib/telemetry-policy";

// SignLoop's direct path to Claude, the first provider whenever ANTHROPIC_API_KEY is set. The
// custom endpoint and OpenRouter stay behind it as fallbacks (lib/chat-engine-config.ts for chat
// and tasks, lib/llm-client.ts for analysis).

/** Label stored with replies and analyses that Claude answered through the Anthropic API. */
export const CLAUDE_PROVIDER = "anthropic";
/** How hard Claude thinks. Its thinking can't be turned off, and its own default is "medium". */
export const CLAUDE_EFFORT = "low" as const;

// The SDK would otherwise read ANTHROPIC_BASE_URL, which a developer's shell can point elsewhere.
const ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";

function claudeModel(apiKey: string): ChatLanguageModel {
  // Same v4 model interface. The provider's newer copy of its types only adds `readonly`, which
  // the copy that this AI SDK release uses rejects.
  return createAnthropic({ apiKey, baseURL: ANTHROPIC_BASE_URL })(
    CLAUDE_MODEL,
  ) as unknown as ChatLanguageModel;
}

function claudeOptions(options: { summaries?: boolean } = {}) {
  return {
    anthropic: {
      effort: CLAUDE_EFFORT,
      thinking: {
        type: "adaptive",
        ...(options.summaries ? { display: "summarized" as const } : {}),
        // SignLoop shortens tool results and changes its instructions between requests. Claude
        // accepts its earlier thinking only after an unchanged history, so drop it, don't fail.
        blockBinding: { prefixMismatchBehavior: "drop_block" },
      },
      // Reuse the unchanged start of the prompt between the steps of one turn.
      cacheControl: { type: "ephemeral" },
      // When a safety classifier stops a request, Anthropic retries it on another Claude model.
      fallbacks: "default",
    } satisfies AnthropicLanguageModelOptions,
  };
}

/** Claude as the first candidate of the chat engine's provider chain, or null without a key. */
export function claudeCandidate(): ChatProviderCandidate | null {
  if (!ANTHROPIC_API_KEY) return null;
  return {
    kind: "language-model",
    provider: CLAUDE_PROVIDER,
    model: CLAUDE_MODEL,
    supportsImageInput: true,
    languageModel: claudeModel(ANTHROPIC_API_KEY),
    providerOptions: claudeOptions(),
    // Read only by callers that choose a level (unified turns); others keep CLAUDE_EFFORT.
    effortOptions: {
      instant: { anthropic: { effort: "low" } },
      thinking: { anthropic: { effort: "medium" } },
      deep: { anthropic: { effort: "high" } },
    },
  };
}

export type ClaudeTextRequest = {
  instructions: string;
  prompt: string;
  maxOutputTokens: number;
  signal?: AbortSignal;
  /** Bounds the whole response. */
  timeoutMs?: number;
  onUsage?: (usage: { inputTokens?: number; outputTokens?: number }) => void;
  /** Asks for summaries of Claude's thinking and receives each one, separated by a blank line. */
  onReasoning?: (text: string) => void;
  /** Called once, when the answer starts to arrive. */
  onWriting?: () => void;
};

/**
 * One Claude answer without tools. `truncated` means it reached the output limit; a refusal, a
 * provider error or a timeout throws, so the caller can try its next provider.
 */
export async function generateClaudeText(
  request: ClaudeTextRequest,
): Promise<{ text: string; truncated: boolean }> {
  if (!ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not configured");
  const signals = [
    ...(request.signal ? [request.signal] : []),
    ...(request.timeoutMs ? [AbortSignal.timeout(request.timeoutMs)] : []),
  ];
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  const result = streamText({
    model: claudeModel(ANTHROPIC_API_KEY),
    instructions: request.instructions,
    prompt: request.prompt,
    maxOutputTokens: request.maxOutputTokens,
    maxRetries: 0,
    providerOptions: claudeOptions({ summaries: Boolean(request.onReasoning) }),
    abortSignal: signal,
    // Contract text is never traced, as with the other analysis providers.
    telemetry: { ...taskTelemetryOptions(), functionId: "analysis" },
    // Errors are thrown from the stream below. The SDK's default would log them with their content.
    onError: () => {},
  });
  let text = "";
  let summaries = 0;
  let summaryOpen = false;
  let finishReason: string | undefined;
  for await (const part of result.fullStream) {
    switch (part.type) {
      case "reasoning-start":
        summaryOpen = false;
        break;
      case "reasoning-delta":
        if (!part.text) break;
        if (!summaryOpen && summaries++ > 0) request.onReasoning?.("\n\n");
        summaryOpen = true;
        request.onReasoning?.(part.text);
        break;
      case "text-delta":
        if (!text && part.text) request.onWriting?.();
        text += part.text;
        break;
      case "error":
        throw part.error;
      case "abort":
        signal?.throwIfAborted();
        throw new Error("Claude's answer was aborted");
      case "finish":
        finishReason = part.finishReason;
        request.onUsage?.(part.totalUsage);
        break;
    }
  }
  signal?.throwIfAborted();
  if (finishReason !== "stop" && finishReason !== "length")
    throw new Error(`Claude did not complete (${finishReason ?? "no finish"})`);
  return { text: text.trim(), truncated: finishReason === "length" };
}
