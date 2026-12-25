// Public entry point of the chat engine: the agent loop, its tools, provider routing, and the
// helpers applications use around a turn (replay, citations, failure metadata). The package never
// reads the environment; callers pass every endpoint, key and model explicitly.
//
// Narrow subpath imports (`@repo/chat-engine/<module>`) load only one module and its imports.
// Use them from browser bundles (chat-history-shared, bounded-response) and wherever a module
// should not pull in the AI SDK.

export {
  CHAT_MAX_OUTPUT_TOKENS,
  CHAT_MAX_STEPS,
  CHAT_PAUSE_AFTER_MS,
  CHAT_TASK_MAX_STEPS,
  TOOL_NOT_OFFERED_ERROR,
  describeToolInput,
  generateChatReply,
  generateChatReplyStream,
  type ChatEngineOptions,
  type BudgetedCall,
  type ChatMessage,
  type ChatPauseReason,
  type ChatReply,
  type ChatReplyStreamChunk,
  type ChatResumeState,
  type ChatRole,
  type ChatStep,
  type ChatStepEffort,
  type ChatToolActivity,
  type ChatToolApprovalRequest,
  type ChatToolApprovalResponse,
  type ChatToolContext,
  type ChatToolExtension,
  type ChatToolsConfig,
  type ChatTurnRef,
  type ContractEvidence,
  type CoreChatToolName,
  type WebSearchToolConfig,
} from "./chat";
export {
  allToolNotes,
  buildToolInstructions,
  chatInstructionPreamble,
  composeChatInstructions,
  mergeAgentMessages,
  NO_TOOLS_INSTRUCTIONS,
  planStepTools,
  SELECTED_STRICT_RESEARCH_INSTRUCTIONS,
  STRICT_RESEARCH_INSTRUCTIONS,
  toModelMessages,
  toolNotesFor,
  type ToolNoteEntry,
} from "./chat-prompt";
export {
  createRoutedModel,
  DEFAULT_FIRST_CHUNK_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  FirstChunkTimeoutError,
  servedEffortLevel,
  StreamStallTimeoutError,
  type ChatLanguageModel,
  type ChatProviderCandidate,
  type ChatProviderOptions,
  type ChatRoutingOptions,
  type ProviderMilestone,
} from "./routing";
export {
  CONTRACT_EGRESS_ERROR,
  CONTRACT_WINDOW_CHARACTERS,
  createContractEgressGuard,
  createHttpGetTool,
  createImageTool,
  createUrlReaderTool,
  excerptContract,
  fenceUntrusted,
  MAX_HTTP_FETCHES,
  MAX_IMAGE_GENERATIONS,
  MAX_URL_READS,
  type ContractEgressGuard,
  type ContractExcerpt,
} from "./chat-tools";
export {
  resolveWebSearchProvider,
  searchWeb,
  WebSearchError,
  type WebSearchConfig,
  type WebSearchResponse,
} from "./web-search";
export {
  GeminiWebSearchError,
  type GeminiSearchConfig,
  type WebSearchMetadata,
  type WebSearchSource,
} from "./gemini-search";
export { readUrl, UrlReadError, type UrlReaderConfig } from "./url-reader";
export { httpGet, HttpFetchError, type HttpFetchConfig } from "./http-fetch";
export {
  generateImageReply,
  type GeneratedImageReply,
  type ImageGenerationConfig,
} from "./image-generation";
export {
  createOpenAiCompatibleClient,
  type OpenAiCompatibleClientOptions,
} from "./openai-client";
export {
  compactAgentMessages,
  parseAgentMessages,
  parseWebSources,
  reduceAgentMessages,
  ReplayLimitError,
  type ReplayLimits,
  MAX_AGENT_STATE_CHARACTERS,
  MAX_SOURCE_CATALOG_CHARACTERS,
  MAX_SOURCE_COUNT,
} from "./chat-agent-history";
export {
  createChatSourceCatalog,
  SOURCE_CATALOG_FULL_MESSAGE,
  SourceCatalogFullError,
} from "./chat-source-catalog";
export {
  appendWebSourcesToMessage,
  normalizeCitationMarkers,
  verifyFigures,
  type FigureVerification,
} from "./web-citations";
export {
  safeProviderFailureMetadata,
  type SafeProviderFailure,
} from "./provider-failure";
export {
  MAX_RETRY_HINT_MS,
  parseRetryAfter,
  providerRetryHint,
} from "./retry-hint";
export {
  parseResearchMode,
  RESEARCH_MODES,
  ResearchUnavailableError,
  type ResearchMode,
} from "./research-policy";
export {
  DEFAULT_OPENAI_EFFORTS,
  EFFORT_LEVELS,
  TEXT_REASONING_EFFORT,
  type EffortLevel,
} from "./reasoning-policy";
export {
  OUTBOUND_DENIED_ERROR,
  opensAddress,
  OUTBOUND_TOOL_NAMES,
  type OutboundDecision,
  type OutboundPolicy,
  type OutboundRequest,
  type OutboundToolName,
} from "./outbound-policy";
export { buildAuthoritativeUtcTimeContext } from "./chat-time";
