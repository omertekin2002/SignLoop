import type OpenAI from "openai";
import { createOpenAiCompatibleClient as createEngineClient } from "@repo/chat-engine/openai-client";
import {
  ANTHROPIC_API_KEY,
  CLAUDE_MODEL,
  customEndpointFallback,
  isDirectClaudeModel,
  isOpenRouterModel,
  OPENROUTER_MODELS,
  orderOpenRouterModels,
  PRIMARY_LLM_BASE_URL,
} from "@/lib/model-settings";
import { getErrorMessage } from "@/lib/utils";

// Shared LLM provider configuration and the Claude -> custom endpoint -> OpenRouter fallback used by the
// contract-analysis pipeline (lib/analysis.ts). The chat pipeline builds its provider chain from
// the same settings in lib/chat-engine-config.ts.

export { PRIMARY_LLM_BASE_URL, OPENROUTER_MODELS, isOpenRouterModel };

export const OPENROUTER_API_KEY =
  process.env.OPENROUTER_API_KEY?.trim() || undefined;
export const OPENROUTER_BASE_URL =
  process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1";
export const PRIMARY_LLM_MODEL =
  process.env.PRIMARY_LLM_MODEL?.trim() || "gemini-3-flash";
export const PRIMARY_LLM_API_KEY =
  process.env.PRIMARY_LLM_API_KEY?.trim() || undefined;
export const SITE_URL =
  process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
export const APP_NAME = "SignLoop";

export type LlmProvider =
  | "anthropic"
  | "primary-openai-compatible"
  | "openrouter";

/** A provider returned content, but that content cannot safely be treated as an analysis. */
export class LlmResponseValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmResponseValidationError";
  }
}

/**
 * The shared hardened client (explicit headers only, ambient OPENAI_* settings pinned), identified
 * as SignLoop to the provider.
 */
export function createOpenAiCompatibleClient(
  baseURL: string,
  apiKey?: string,
  options?: { timeoutMs?: number },
): OpenAI {
  return createEngineClient(baseURL, apiKey, {
    timeoutMs: options?.timeoutMs,
    referer: SITE_URL,
    appName: APP_NAME,
  });
}

export function extractResponseOutputText(
  response: OpenAI.Responses.Response,
): string | null {
  const directOutputText =
    typeof response.output_text === "string" ? response.output_text.trim() : "";
  if (directOutputText) {
    return directOutputText;
  }

  const chunks: string[] = [];
  const outputItems = Array.isArray(response.output) ? response.output : [];

  for (const outputItem of outputItems) {
    if (typeof outputItem !== "object" || outputItem === null) continue;

    const content = Array.isArray((outputItem as { content?: unknown }).content)
      ? ((outputItem as { content?: unknown[] }).content ?? [])
      : [];

    for (const part of content) {
      if (typeof part !== "object" || part === null) continue;
      const candidate = part as { type?: unknown; text?: unknown };
      if (
        candidate.type === "output_text" &&
        typeof candidate.text === "string"
      ) {
        chunks.push(candidate.text);
      }
    }
  }

  const joined = chunks.join("").trim();
  return joined.length > 0 ? joined : null;
}

// Resolve the model to call: honor a caller-requested non-empty model, otherwise use Claude when
// its key is set, or else the custom endpoint's configured default.
export function resolvePrimaryModel(requested?: string | null): string | null {
  if (requested === null) return null;
  return typeof requested === "string" && requested.trim()
    ? requested.trim()
    : ANTHROPIC_API_KEY
      ? CLAUDE_MODEL
      : PRIMARY_LLM_MODEL;
}

// Run `run` against the custom endpoint, and on failure iterate the ordered OpenRouter fallback
// models. When Claude is selected, `options.runClaude` goes first and the custom endpoint follows
// with its own default model. A pinned OpenRouter model skips both. Aborts (via options.signal)
// are re-thrown without triggering fallback.
export async function runWithPrimaryAndOpenRouterFallback<T>(
  selectedPrimaryModel: string | null,
  run: (client: OpenAI, model: string) => Promise<T>,
  options?: {
    signal?: AbortSignal;
    shouldFallback?: (error: unknown) => boolean;
    /** Calls the Anthropic API, which takes no OpenAI client. Required to serve Claude directly. */
    runClaude?: (model: string) => Promise<T>;
    /**
     * Per-request client timeout. Callers whose operation budget is longer than the client
     * default must set this, or a healthy-but-slow model is abandoned mid-answer and the whole
     * fallback chain is walked chasing a failure that was only impatience.
     */
    timeoutMs?: number;
  },
): Promise<{ result: T; provider: LlmProvider; model: string }> {
  if (options?.runClaude && isDirectClaudeModel(selectedPrimaryModel)) {
    try {
      options.signal?.throwIfAborted();
      const result = await options.runClaude(selectedPrimaryModel);
      return { result, provider: "anthropic", model: selectedPrimaryModel };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (options.shouldFallback && !options.shouldFallback(error)) throw error;
      const reason = getErrorMessage(error);
      const endpoint = customEndpointFallback();
      console.warn("Claude call failed, falling back", {
        model: selectedPrimaryModel,
        fallback: endpoint ? "custom endpoint" : "OpenRouter",
        error: reason,
      });
      if (!endpoint)
        return runOpenRouterChain(OPENROUTER_MODELS, run, options, reason);
      selectedPrimaryModel = endpoint.model;
    }
  }

  if (selectedPrimaryModel === null || isOpenRouterModel(selectedPrimaryModel)) {
    return runOpenRouterChain(
      orderOpenRouterModels(selectedPrimaryModel),
      run,
      options,
      selectedPrimaryModel === null
        ? "No primary model is available"
        : `${selectedPrimaryModel} was selected explicitly`,
    );
  }

  try {
    options?.signal?.throwIfAborted();
    const primaryClient = createOpenAiCompatibleClient(
      PRIMARY_LLM_BASE_URL,
      PRIMARY_LLM_API_KEY,
      { timeoutMs: options?.timeoutMs },
    );
    const result = await run(primaryClient, selectedPrimaryModel);
    return {
      result,
      provider: "primary-openai-compatible",
      model: selectedPrimaryModel,
    };
  } catch (error) {
    if (options?.signal?.aborted) {
      throw error;
    }
    if (options?.shouldFallback && !options.shouldFallback(error)) {
      throw error;
    }

    const primaryErrorMessage = getErrorMessage(error);
    console.warn("Primary LLM call failed, falling back to OpenRouter", {
      model: selectedPrimaryModel,
      error: primaryErrorMessage,
    });
    return runOpenRouterChain(OPENROUTER_MODELS, run, options, primaryErrorMessage);
  }
}

async function runOpenRouterChain<T>(
  models: readonly string[],
  run: (client: OpenAI, model: string) => Promise<T>,
  options:
    | {
        signal?: AbortSignal;
        shouldFallback?: (error: unknown) => boolean;
        timeoutMs?: number;
      }
    | undefined,
  reason: string,
): Promise<{ result: T; provider: LlmProvider; model: string }> {
  if (!OPENROUTER_API_KEY) {
    throw new Error(
      `Primary endpoint failed and OpenRouter fallback is not configured. Primary error: ${reason}`,
    );
  }

  const fallbackClient = createOpenAiCompatibleClient(
    OPENROUTER_BASE_URL,
    OPENROUTER_API_KEY,
    { timeoutMs: options?.timeoutMs },
  );
  const fallbackFailures: string[] = [];

  for (const fallbackModel of models) {
    try {
      options?.signal?.throwIfAborted();
      const result = await run(fallbackClient, fallbackModel);
      if (fallbackModel !== models[0]) {
        console.warn(
          "OpenRouter fallback model succeeded after earlier model failed",
          {
            firstFallbackModel: models[0],
            successfulFallbackModel: fallbackModel,
          },
        );
      }
      return { result, provider: "openrouter", model: fallbackModel };
    } catch (fallbackError) {
      if (options?.signal?.aborted) {
        throw fallbackError;
      }
      if (options?.shouldFallback && !options.shouldFallback(fallbackError)) {
        throw fallbackError;
      }

      const fallbackErrorMessage = getErrorMessage(fallbackError);
      fallbackFailures.push(`${fallbackModel}: ${fallbackErrorMessage}`);
      console.warn("OpenRouter fallback model failed", {
        model: fallbackModel,
        error: fallbackErrorMessage,
      });
    }
  }

  throw new Error(
    `Primary endpoint failed (${reason}) and OpenRouter fallback failed (${fallbackFailures.join(
      " | ",
    )})`,
  );
}
