import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import type { HttpFetchConfig } from "@repo/chat-engine/http-fetch";
import type { ImageGenerationConfig } from "@repo/chat-engine/image-generation";
import type { UrlReaderConfig } from "@repo/chat-engine/url-reader";
import type { WebSearchConfig } from "@repo/chat-engine/web-search";
import {
  APP_NAME,
  isOpenRouterModel,
  OPENROUTER_API_KEY,
  OPENROUTER_BASE_URL,
  PRIMARY_LLM_API_KEY,
  PRIMARY_LLM_BASE_URL,
  SITE_URL,
} from "@/lib/llm-client";
import {
  customEndpointFallback,
  IMAGE_GENERATION_MODEL,
  isDirectClaudeModel,
  orderOpenRouterModels,
} from "@/lib/model-settings";
import { claudeCandidate } from "@/lib/anthropic-provider";
import { knownImageInputModel } from "@/lib/model-image-input";

// The chat engine never reads the environment. These builders map this deployment's variables
// to its explicit configuration. Tool settings are read on every call, as the engine modules used
// to; provider settings come from the module-level values in llm-client and model-settings.

export function webSearchConfig(): WebSearchConfig {
  return {
    provider: process.env.WEB_SEARCH_PROVIDER,
    braveApiKey: process.env.BRAVE_SEARCH_API_KEY,
    firecrawlApiKey: process.env.FIRECRAWL_API_KEY,
    tavilyApiKey: process.env.TAVILY_API_KEY,
    geminiApiKey: process.env.GEMINI_API_KEY,
    geminiModel: process.env.GEMINI_SEARCH_MODEL,
    // Only by the owner's choice: a free Gemini key lets Google use what is searched for
    // (docs/provider-data-and-plan.md).
    geminiFallback: process.env.WEB_SEARCH_FALLBACK === "gemini",
  };
}

export function urlReaderConfig(): UrlReaderConfig {
  return {
    firecrawlApiKey: process.env.FIRECRAWL_API_KEY,
    jinaApiKey: process.env.JINA_API_KEY,
    // Ask Jina Reader not to cache what SignLoop reads (the gateway does not set this).
    jinaDoNotTrack: true,
    // Treat Firecrawl origin 4xx/5xx responses as unavailable without falling back to Jina (the gateway does not set this).
    failOnOriginError: true,
  };
}

export function httpFetchConfig(): HttpFetchConfig {
  return {
    userAgent: `SignLoop/1.0 (+${process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"})`,
  };
}

/**
 * SignLoop's provider chain. Claude, the standard model, goes to the Anthropic API, then to the
 * custom endpoint with its own default model. Any other primary model goes straight to the custom
 * endpoint. The OpenRouter chain comes last; a pinned OpenRouter model skips the rest and heads it.
 */
export function chatProviderCandidates(
  primaryModel: string | null,
  primaryImageInputSupported?: boolean,
): ChatProviderCandidate[] {
  const pinnedFallback = isOpenRouterModel(primaryModel);
  const claude = isDirectClaudeModel(primaryModel) ? claudeCandidate() : null;
  const endpoint = claude
    ? customEndpointFallback()
    : primaryModel && !pinnedFallback && PRIMARY_LLM_BASE_URL
      ? {
          model: primaryModel,
          imageInput:
            primaryImageInputSupported ?? knownImageInputModel(primaryModel),
        }
      : null;
  const headers = { "HTTP-Referer": SITE_URL, "X-Title": APP_NAME };
  return [
    ...(claude ? [claude] : []),
    ...(endpoint
      ? [
          {
            kind: "openai-responses" as const,
            provider: "primary-openai-compatible",
            model: endpoint.model,
            supportsImageInput: endpoint.imageInput,
            baseURL: PRIMARY_LLM_BASE_URL,
            apiKey: PRIMARY_LLM_API_KEY,
            headers,
          },
        ]
      : []),
    ...(OPENROUTER_API_KEY
      ? orderOpenRouterModels(primaryModel).map((model) => ({
          kind: "openai-responses" as const,
          provider: "openrouter",
          model,
          supportsImageInput: knownImageInputModel(model),
          baseURL: OPENROUTER_BASE_URL,
          apiKey: OPENROUTER_API_KEY,
          headers,
        }))
      : []),
  ];
}

/** Images are generated on the custom endpoint, whichever model writes the text. */
export function imageGenerationConfig(): ImageGenerationConfig {
  return {
    baseURL: PRIMARY_LLM_BASE_URL,
    apiKey: PRIMARY_LLM_API_KEY,
    model: IMAGE_GENERATION_MODEL,
    referer: SITE_URL,
    appName: APP_NAME,
  };
}

const MIN_APPROVAL_SECRET_LENGTH = 16;

/** Deployment rollback switch for the web menu. It never changes approval policy. */
export function chatToolSelectionEnabled(): boolean {
  return process.env.CHAT_TOOL_SELECTION !== "0";
}

/**
 * HMAC secret for signing and verifying owner-approved chat write requests. Returns null when
 * unset or too short so unsigned approval requests are never issued.
 */
export function chatToolApprovalSecret(): string | null {
  const secret = process.env.CHAT_TOOL_APPROVAL_SECRET?.trim();
  return secret && secret.length >= MIN_APPROVAL_SECRET_LENGTH ? secret : null;
}
