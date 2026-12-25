import {
  ToolLoopAgent,
  tool,
  type ModelMessage,
  type StepResult,
  type TelemetryOptions,
  type ToolLoopAgentSettings,
  type ToolSet,
} from "ai";
import { z } from "zod";
import { TEXT_REASONING_EFFORT, type EffortLevel } from "./reasoning-policy";
import {
  createShownUrls,
  isOutboundTool,
  opensAddress,
  OUTBOUND_DENIED_ERROR,
  OUTBOUND_TOOL_NAMES,
  outboundText,
  type OutboundPolicy,
  type OutboundToolName,
} from "./outbound-policy";
import type { SafeProviderFailure } from "./provider-failure";
import type { WebSearchMetadata, WebSearchSource } from "./gemini-search";
import { searchWeb, type WebSearchConfig } from "./web-search";
import type { UrlReaderConfig } from "./url-reader";
import type { HttpFetchConfig } from "./http-fetch";
import {
  hostedImageMarkdown,
  type ImageGenerationConfig,
} from "./image-generation";
import {
  allToolNotes,
  chatInstructionPreamble,
  composeChatInstructions,
  mergeAgentMessages,
  planStepTools,
  toModelMessages,
  toolNotesFor,
  type ToolNoteEntry,
} from "./chat-prompt";
import {
  createContractEgressGuard,
  createHttpGetTool,
  createImageBudget,
  createImageTool,
  createUrlReaderTool,
  fenceUntrusted,
  type ContractEgressGuard,
} from "./chat-tools";
import { verifyFigures, type FigureVerification } from "./web-citations";
import { isRecord } from "./utils";
import { withAbort } from "./bounded-response";
import { compactAgentMessages, type ReplayLimits } from "./chat-agent-history";
import {
  createChatSourceCatalog,
  SOURCE_CATALOG_FULL_MESSAGE,
} from "./chat-source-catalog";
import {
  createRoutedModel,
  IMAGE_INPUT_UNAVAILABLE,
  type ChatProviderCandidate,
  type ProviderMilestone,
} from "./routing";
import { ResearchUnavailableError, type ResearchMode } from "./research-policy";

// Search now returns leads rather than a brief, so a normal run is search -> several reads ->
// answer. That needs more steps than a loop whose search already came back answer-shaped.
/** Steps one turn may take unless its caller sets ChatEngineOptions.maxSteps. */
export const CHAT_MAX_STEPS = 10;
/** The larger budget a caller may grant a turn that is working through a multi-step task. */
export const CHAT_TASK_MAX_STEPS = 24;
const MAX_SEARCHES = 3;
// Budget chain in SignLoop: route maxDuration 300s > route abort 275s > this deadline > per-step
// first-chunk guard.
const GENERATION_TIMEOUT_MS = 260_000;
/**
 * For callers that can resume a turn (ChatEngineOptions.pauseAfterMs): a turn still working this
 * long after it started stops at its next step boundary and ends paused, instead of running into
 * GENERATION_TIMEOUT_MS. It leaves the step in flight 90 seconds to finish.
 */
export const CHAT_PAUSE_AFTER_MS = 170_000;
// High reasoning counts against each step's output budget, so the cap leaves room for it
// alongside a long answer.
export const CHAT_MAX_OUTPUT_TOKENS = 16_384;
const TOOL_NOTES = {
  search_web:
    "Use search_web to find pages about a topic. It returns a ranked list of titles, addresses, and snippets — leads, not evidence. Open the promising ones with read_url (or http_get for an API) and answer from what you read; a snippet alone is not enough to state a fact. Refine the keywords and search again when the results are off-target.",
  read_url:
    "Use read_url to read a specific page or PDF when you know its address, including links the user shares and results from search_web. Each page read becomes a numbered source.",
  http_get:
    "Use http_get to call a public API or data endpoint directly and read its raw response. Prefer it over search_web and read_url for any question with one correct value — prices, rates, counts, dates, record fields — since search returns a summary you would have to paraphrase, and this returns the source data itself. Report values exactly as the response gives them, and if the response lacks a field, say so rather than supplying it from memory.",
  generate_image:
    "Use generate_image when the user asks for a picture, illustration, diagram, or other visual. Write a detailed prompt. The image is inserted into your reply automatically, so never embed or link it yourself; briefly describe what you generated.",
};
const RESEARCH_TOOL_NAMES = ["search_web", "read_url", "http_get"];
// A step can select any subset. Each note and schema stands on its own, including
// when discovery, policy, or a provider removes one of the other readers.
const SELECTED_RESEARCH_NOTES = {
  search_web: "Use search_web to find pages. Snippets are leads only. Check a primary source before making factual claims. Refine the keywords if the results miss the point.",
  read_url: "Use read_url to read a specific page or PDF, including a link the user shares. Each page becomes a numbered source.",
  http_get: "Use http_get to read a public API. Prefer structured data for exact values. Report values exactly as returned and flag missing fields.",
};
// The Responses API's hosted image tool. Some OpenAI-compatible endpoints (CLIProxyAPI by default)
// add it to every request, and the model may then use it instead of generate_image.
const HOSTED_IMAGE_TOOL = "image_generation";
/**
 * The tool error a call gets when ChatEngineOptions.selectTools did not offer its tool on the step
 * that dispatches it, including an owner-approved call restored from history.
 */
export const TOOL_NOT_OFFERED_ERROR =
  "This tool is not available at this step. Use only the tools you were offered.";

/**
 * Provider options every chat model step sends, as a fresh object. A candidate's own
 * providerOptions merge over them by provider key (see ChatProviderCandidate.providerOptions).
 */
export function chatStepProviderOptions() {
  return {
    openai: {
      store: false,
      reasoningEffort: TEXT_REASONING_EFFORT,
      // Compatible gateways and OpenRouter use aliases the SDK cannot classify itself.
      forceReasoning: true,
      reasoningSummary: null,
    },
  };
}

/** A document revision an answer depends on, carried through follow-up turns. */
export type ContractEvidence = { id: string; revision: string };

/** A gated tool call awaiting owner approval before execution. */
export type ChatToolApprovalRequest<TTool extends string = string> = {
  approvalId: string;
  tool: TTool;
  input: unknown;
};

/** The owner's approve/deny decision sent to resume a paused turn. */
export type ChatToolApprovalResponse = {
  approvalId: string;
  approved: boolean;
  reason?: string;
};

export type ChatRole = "system" | "user" | "assistant";
export type ChatMessage = {
  role: ChatRole;
  content: string;
  /** Optional visual inputs supplied by a caller; only user messages accept them. */
  images?: Array<{ data: string; mediaType: string }>;
  /** Compacted tool exchanges from an earlier reply, replayed before its content. */
  agentMessages?: ModelMessage[];
  /** True when this assistant message paused awaiting tool approval (no trailing prose yet). */
  awaitingApproval?: boolean;
  /** Owner approval responses appended when resuming this paused assistant turn. */
  approvalResponses?: ChatToolApprovalResponse[];
  /**
   * True when this assistant message ended paused because its turn ran out of time
   * (ChatReply.paused). As the last message it resumes: its tool exchanges are replayed without its
   * partial text, and the model carries on from them.
   */
  pausedForTime?: boolean;
  contractEvidence?: ContractEvidence[];
  /** The source catalog of an earlier reply; the latest one is inherited. */
  webSources?: WebSearchSource[];
};

/** Tools the engine itself provides. Extensions add their own names. */
export type CoreChatToolName =
  | "search_web"
  | "read_url"
  | "http_get"
  | "generate_image";
const CORE_TOOL_NAMES: readonly CoreChatToolName[] = [
  "search_web",
  "read_url",
  "http_get",
  "generate_image",
];

export type ChatToolActivity<TTool extends string = string> = {
  id: string;
  /** Absent on rows persisted before tools other than search existed. */
  tool?: TTool;
  query: string;
  status: "running" | "complete" | "error";
};

/** Short human-readable detail for the activity line shown under an assistant reply. */
export function describeToolInput(
  tool: CoreChatToolName | OutboundToolName,
  input: unknown,
): string {
  const record = isRecord(input) ? input : {};
  switch (tool) {
    case "search_web":
      return typeof record.query === "string" ? record.query : "";
    case "read_url":
    case "http_get":
    case "download_to_workspace":
      return typeof record.url === "string" ? record.url : "";
    case "generate_image": {
      const prompt =
        typeof record.prompt === "string" ? record.prompt.trim() : "";
      return prompt.length > 80 ? `${prompt.slice(0, 79)}…` : prompt;
    }
  }
}

/** Why a caller that can resume a turn stopped it between steps. */
export type ChatPauseReason =
  | "host_deadline"
  | "detached"
  | "defer"
  | "owner"
  | "ceiling";

/** The caller's identity for a turn that may run in several segments. */
export type ChatTurnRef = { id: string; segment: number };

/** What the engine hands an extension's tools for one turn. */
export type ChatToolContext = {
  signal: AbortSignal;
  /** Learn private text with addContractText; outbound search, read_url and http_get are checked. */
  egressGuard: ContractEgressGuard;
  /** Raw text a tool read; the answer's figures are verified against it. */
  onEvidence: (text: string) => void;
  /** A document revision the answer depends on; returned as ChatReply.contractEvidence. */
  onContractEvidence: (reference: ContractEvidence) => void;
  /** The reply's numbered sources, with outboundPolicy. A tool that brings in outside data adds where
   * it came from. */
  sources?: {
    hasRoom: (url: string) => boolean;
    /** The number to cite it by. Throws once the catalog is full. */
    add: (source: WebSearchSource) => number;
  };
  /** ChatEngineOptions.deadlineAt, when set: start nothing that cannot finish before it. */
  deadlineAt?: number;
  /** ChatEngineOptions.turn, when set. */
  turn?: ChatTurnRef;
  /**
   * Reports progress of a running call as a `tool-event` chunk, always after the call's own `tool`
   * chunk and before its result. Present only with streamEvents.toolEvents.
   */
  emit?: (toolCallId: string, event: unknown) => void;
  /**
   * Asks for the turn to pause once this step's results are in, before the next model call. Returns
   * false when this pass cannot pause, so the tool must answer the call itself. Present only with
   * pauseWhen.
   */
  requestPause?: (reason: ChatPauseReason) => boolean;
};

/** Application tools added to the engine's own, such as SignLoop's contract tools. */
export type ChatToolExtension = {
  /** Every tool name this extension can register. Calls to them are reported as tool activity. */
  toolNames: readonly string[];
  /** Model-facing usage note, added when the tools are offered. */
  note?: string;
  /**
   * Used in place of `note` when ChatEngineOptions.selectTools is set: the note for the tools of
   * this extension offered on a step, in registration order. It is called only when at least one is
   * offered, and an empty string adds no note. Without selectTools, `note` applies unchanged.
   */
  noteForTools?: (active: readonly string[]) => string;
  /** Builds this turn's tools. Leave unset to offer none while still describing and guarding replay. */
  createTools?: (context: ChatToolContext) => ToolSet;
  /** Activity detail for a call to one of `toolNames`. */
  describeInput?: (toolName: string, input: unknown) => string;
  /**
   * Replayed arguments and results of these tools seed the egress guard, and a call makes the turn
   * private. "reported" is for tools whose results are only sometimes private: a result says so with
   * `private: true` as its first field, and a running call tells the guard itself. In both cases
   * addresses in the results never count as shown.
   */
  privateResults?: boolean | "reported";
};

/** search_web's provider settings, and how its results reach the model. */
export type WebSearchToolConfig = WebSearchConfig & {
  /**
   * Wrap the results (titles, addresses, snippets) and any grounding brief in the
   * untrusted-content fence that read_url and http_get put around page text, so an instruction
   * planted in a result reads as data. Unset leaves the tool's output unchanged.
   */
  fenceResults?: boolean;
};

/**
 * Each entry enables its tool; leave one out to disable it. The research tools (webSearch,
 * urlReader, httpFetch) are further governed by ChatEngineOptions.researchMode.
 */
export type ChatToolsConfig = {
  webSearch?: WebSearchToolConfig;
  urlReader?: UrlReaderConfig;
  httpFetch?: HttpFetchConfig;
  imageGeneration?: ImageGenerationConfig & {
    /** Passed through to the image endpoint's `user` field for abuse attribution. */
    userId?: string | null;
  };
  extensions?: readonly ChatToolExtension[];
};

export type ChatReply<TTool extends string = string> = {
  message: string;
  /** Label of the provider candidate that produced the final step. */
  provider: string;
  model: string;
  webSearch: WebSearchMetadata | null;
  agentMessages?: ModelMessage[];
  contractEvidence?: ContractEvidence[];
  toolActivity?: ChatToolActivity<TTool>[];
  /** Stable citation numbers of the pages fetched during this turn. */
  readSources?: number[];
  /** Whether the answer's measured figures trace back to the text that was fetched. */
  figures?: FigureVerification;
  /** Present only when the loop paused for owner tool approval before completing. */
  pendingApprovals?: ChatToolApprovalRequest<TTool>[];
  /**
   * Present only when ChatEngineOptions.pauseAfterMs stopped the loop between steps. `message` is
   * then whatever text came before the pause, and agentMessages holds the finished tool exchanges a
   * later request resumes from (see ChatMessage.pausedForTime).
   */
  paused?: "out_of_time";
  /** With `paused`, why ChatEngineOptions.pauseWhen or a tool stopped the turn. */
  pauseReason?: ChatPauseReason;
  /** The effort of every step, with ChatEngineOptions.reasoningEffort. */
  effort?: ChatStepEffort[];
};

/** Who answered a step, and at which level: the lowest one with the settings that were sent, or null
 * when that candidate has no setting for it. */
export type ChatStepEffort = {
  step: number;
  provider: string;
  model: string;
  level: EffortLevel | null;
};

/**
 * What a later segment of the same turn needs besides its messages: stable citation numbers and the
 * evidence its answer is checked against. Plain JSON.
 */
export type ChatResumeState = {
  webSearch: WebSearchMetadata | null;
  readSources: number[];
  figureEvidence: string[];
  contractEvidence: ContractEvidence[];
  /** Fresh source text was read, which strict research needs before an answer. */
  freshResearch: boolean;
  /** With outboundPolicy: private material reached the turn, and the addresses it was shown. */
  hasPrivate?: boolean;
  shownUrls?: string[];
};

/** One finished step, as ChatEngineOptions.onStepEnd receives it. */
export type ChatStep<TTool extends string = string> = {
  /** Counted from 0 within this call, across the answer and any repair pass. */
  step: number;
  /** This step belongs to the repair pass that verifyAnswer started. */
  repair: boolean;
  /**
   * What this step added to the turn, in order: verifyAnswer's feedback (a repair pass's first step),
   * results of calls approved before a resume, messages from injectMessages, the model's message and
   * its tool results. Append with mergeAgentMessages.
   */
  messages: ModelMessage[];
  /** The step's own text: narration when it called tools, otherwise the answer. */
  text: string;
  finishReason: string;
  toolCalls: number;
  pendingApprovals: ChatToolApprovalRequest<TTool>[];
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
  };
  provider: string;
  model: string;
  effort?: ChatStepEffort;
  /** The turn's state after this step, for ChatEngineOptions.resumeState. */
  state: ChatResumeState;
};

/** A tool call that spends one of ChatEngineOptions.toolBudgets. */
export type BudgetedCall = "search" | "url_read" | "http_fetch" | "image";

export type ChatReplyStreamChunk<TTool extends string = string> =
  | { type: "delta"; text: string }
  | { type: "revision"; text: string }
  | { type: "tool"; activity: ChatToolActivity<TTool> }
  | { type: "approval"; request: ChatToolApprovalRequest<TTool> }
  /** Only with ChatEngineOptions.streamEvents.stepBoundaries. */
  | { type: "step"; step: number; phase: "start" }
  | { type: "step"; step: number; phase: "end"; toolCalls: number }
  /** Only with ChatEngineOptions.streamEvents.toolEvents; see ChatToolContext.emit. */
  | { type: "tool-event"; toolCallId: string; event: unknown }
  | { type: "done"; reply: ChatReply<TTool> };

export type ChatEngineOptions = {
  /** Ordered provider chain; see ChatProviderCandidate. */
  providers: readonly ChatProviderCandidate[];
  signal?: AbortSignal;
  /** Per-step output cap; defaults to CHAT_MAX_OUTPUT_TOKENS. null applies each provider's own limit. */
  maxOutputTokens?: number | null;
  /** Opening deadline for candidates without their own; defaults to 20 seconds. */
  firstChunkTimeoutMs?: number;
  /**
   * Longest silence between stream parts once a step is answering, for candidates without their
   * own; defaults to DEFAULT_STREAM_IDLE_TIMEOUT_MS (90 seconds). null disables it.
   */
  streamIdleTimeoutMs?: number | null;
  tools?: ChatToolsConfig;
  /** Defaults to "auto"; see ResearchMode. */
  researchMode?: ResearchMode;
  /** AI SDK telemetry settings, passed to the agent unchanged. */
  telemetry?: TelemetryOptions;
  /** Content-free lifecycle hooks; no per-token telemetry. */
  onTiming?: (event: ProviderMilestone) => void;
  /** Allowlisted metadata for each failed provider step; defaults to a console warning. */
  onProviderFailure?: (failure: SafeProviderFailure) => void;
  /** Error to throw when the provider chain is exhausted; defaults to the last failure. */
  createExhaustedError?: (
    failures: readonly SafeProviderFailure[],
    lastError: unknown,
  ) => unknown;
  /** Clock for the authoritative time context. */
  now?: () => Date;
  /**
   * Receives errors the AI SDK reports while streaming, in place of its default console.error,
   * which can print raw upstream details. The error still ends the turn. Unset keeps the default.
   */
  onStreamError?: (error: unknown) => void;
  /**
   * On abort, throw the signal's reason (such as a deadline's TimeoutError) instead of a generic
   * "Chat generation aborted" error, so callers can tell a timeout from a cancellation.
   */
  rethrowAbortReason?: boolean;
  /**
   * Optional post-answer verifier run before finishing. Return null when the answer passes, or
   * feedback text to trigger at most one repair pass with that feedback appended. When the repair
   * pass finishes, a `revision` chunk replaces the streamed answer. Unset leaves behavior unchanged.
   */
  verifyAnswer?: (answer: string) => Promise<string | null>;
  /** Restrict the repair pass to these tools. By default it has the original tool set. */
  repairTools?: readonly string[];
  /**
   * Opt-in tool approval policy forwarded to AI SDK's ToolLoopAgent. Unset leaves behavior unchanged.
   */
  toolApproval?: ToolLoopAgentSettings<never, ToolSet>["toolApproval"];
  /**
   * Opt-in HMAC secret for signing and verifying tool approval requests (`experimental_toolApprovalSecret`).
   * Unset leaves behavior unchanged.
   */
  experimental_toolApprovalSecret?: string | Uint8Array;
  /**
   * The most steps this turn may take; defaults to CHAT_MAX_STEPS. A function is read before every
   * step, so a turn can earn a larger budget once it turns out to be a task; the budget never
   * shrinks within a turn. The last step is always asked to answer without tools.
   */
  maxSteps?: number | (() => number);
  /**
   * Opt-in for callers that can resume a turn: once this many milliseconds have passed since the
   * turn started, the loop stops at the next step boundary and the reply ends with
   * `paused: "out_of_time"` instead of running on into the deadline. The answer check
   * (verifyAnswer) is skipped once this time has passed. Unset leaves behavior unchanged.
   */
  pauseAfterMs?: number;
  /**
   * Opt-in tool selection. Called synchronously with the names of every tool the current pass can
   * offer (in registration order; for a repair pass, the repairTools subset): once before each
   * step, step 0's call coming before the SDK runs owner-approved calls restored from history, and
   * again whenever a tool call is about to run. Return the names to offer; unknown names are
   * ignored. A step's schemas, usage notes (see ChatToolExtension.noteForTools) and executable
   * tools are filtered together, and the last-step, strict-research and repair restrictions still
   * narrow the result. A call runs only if its tool was offered on its step and the fresh call still
   * returns it; any other call, approved or not, fails with TOOL_NOT_OFFERED_ERROR or is never
   * parsed. A tool whose result widens the selection (such as a `find_tools` lookup) therefore
   * takes effect from the next step. Replayed private results seed the egress guard whether or not
   * their tools are offered. Unset leaves behavior unchanged.
   */
  selectTools?: (available: readonly string[]) => readonly string[];
  /** Treat contract clause references such as Section 4.1 as identifiers. */
  ignoreContractSectionNumbers?: boolean;

  // Everything below is for callers that run one turn in several resumable segments. Each option is
  // opt-in, and unset leaves behavior unchanged.

  /**
   * Awaited after every finished step and before the next model call, including the last step and
   * one that asks for approval: the point to save the turn. A step that failed, was cut off or was
   * aborted is not reported. The caller has taken every chunk before it. Throwing ends the turn with
   * that error, and no further model call is made.
   */
  onStepEnd?: (step: ChatStep) => Promise<void> | void;
  /**
   * Checked between steps that would continue. A reason stops the loop there: the reply ends with
   * `paused: "out_of_time"` and `pauseReason`. A repair pass never pauses.
   */
  pauseWhen?: () => ChatPauseReason | undefined;
  /** User messages to append before a step's model call. They stay for every later step. */
  injectMessages?: () => Promise<ModelMessage[]> | ModelMessage[];
  /** Ends the turn at this time (milliseconds since the epoch) in place of the 260-second limit. */
  deadlineAt?: number;
  /**
   * The effort level, or a function called with each step's number (see ChatStep.step). Each
   * candidate maps it to its own setting (ChatProviderCandidate.effortOptions), merged setting by
   * setting over the engine's and the candidate's other options.
   */
  reasoningEffort?: EffortLevel | ((step: number) => EffortLevel);
  /**
   * Replays a resumed reply's work in full within these limits, instead of the compacted excerpts
   * (see reduceAgentMessages); its agentMessages may then hold injected user messages. Results of
   * privateResults extensions are never shortened. A reply that pauses again returns its full work.
   */
  replayLimits?: Pick<ReplayLimits, "messages" | "characters">;
  /** State of the turn's earlier segments, from ChatStep.state. */
  resumeState?: ChatResumeState;
  /** Calls this segment may still make, in place of the per-reply limits. */
  toolBudgets?: {
    searches?: number;
    urlReads?: number;
    httpFetches?: number;
    images?: number;
    /** Called as each call spends its budget, before the request is made. */
    onUse?: (call: BudgetedCall) => void;
  };
  /** Extra chunk kinds; a caller that asks for one must handle it. */
  streamEvents?: { stepBoundaries?: boolean; toolEvents?: boolean };
  /** Passed to extension tools. */
  turn?: ChatTurnRef;
  /**
   * Decides every search, page read, HTTP request and image prompt before it is sent. "deny"
   * answers the call with an error; "approve" asks the owner through the tool approval flow, and
   * the policy is asked again, with `approved` set, before the approved call runs. The contract
   * wording check still applies to whatever it allows, and the owner is not asked about a request
   * that check would refuse. Set experimental_toolApprovalSecret too, so
   * an approval read back from storage is verified.
   */
  outboundPolicy?: OutboundPolicy;
  /** Check image prompts for contract wording, as selectTools already does. */
  guardImagePrompts?: boolean;
  /**
   * The provider-run tools the turn accepts. A call to any other ends the turn with an error. This
   * is an alarm: by the time it is seen the provider has already run the tool.
   */
  allowedProviderTools?: readonly string[];
  /** Skip the interim results of a tool that streams its output, so only the final one counts. */
  ignorePreliminaryResults?: boolean;
};

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/** Calls of "reported" tools whose replayed result says that it is private, also once it was shortened. */
function reportedPrivateCalls(
  messages: readonly ChatMessage[],
  reportedToolNames: ReadonlySet<string>,
): ReadonlySet<string> {
  const calls = new Set<string>();
  if (!reportedToolNames.size) return calls;
  for (const message of messages)
    for (const replayed of message.agentMessages ?? []) {
      if (replayed.role !== "tool") continue;
      for (const part of replayed.content) {
        if (part.type !== "tool-result" || !reportedToolNames.has(part.toolName)) continue;
        const { output } = part;
        const isPrivate =
          output.type === "json"
            ? isRecord(output.value) && output.value.private === true
            : output.type === "text"
              ? output.value.includes('"private":true')
              : output.type === "content" &&
                output.value.some((item) => item.type === "text" && item.text.includes('"private":true'));
        if (isPrivate) calls.add(part.toolCallId);
      }
    }
  return calls;
}

function collectStrings(value: unknown, into: string[]): string[] {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value))
    for (const item of value) collectStrings(item, into);
  else if (isRecord(value))
    for (const item of Object.values(value)) collectStrings(item, into);
  return into;
}

/** A write may carry private text in its arguments even if its result is just a receipt. */
export function* replayedPrivateText(
  messages: readonly ChatMessage[],
  privateToolNames: ReadonlySet<string>,
  /** Further calls that count as private, by id. */
  privateCalls: ReadonlySet<string> = new Set(),
): Generator<string> {
  for (const message of messages)
    for (const replayed of message.agentMessages ?? []) {
      if (replayed.role === "assistant" && Array.isArray(replayed.content)) {
        for (const part of replayed.content)
          if (
            part.type === "tool-call" &&
            (privateToolNames.has(part.toolName) || privateCalls.has(part.toolCallId))
          )
            yield* collectStrings(part.input, []);
      }
      if (replayed.role !== "tool") continue;
      for (const part of replayed.content) {
        if (
          part.type !== "tool-result" ||
          !(privateToolNames.has(part.toolName) || privateCalls.has(part.toolCallId))
        )
          continue;
        const output = part.output;
        if (output.type === "json" || output.type === "error-json")
          yield* collectStrings(output.value, []);
        else if (output.type === "text" || output.type === "error-text")
          // Compacted replay stores clipped serialized JSON; drop its escapes so words stay separate.
          yield output.value.replace(/\\(?:u[0-9a-fA-F]{4}|.)/g, " ");
        else if (output.type === "content")
          for (const item of output.value)
            if (item.type === "text") yield item.text;
      }
    }
}

/** Short identifying phrases in structured results and clipped excerpts of private tools. */
export function* replayedPrivatePhrases(
  messages: readonly ChatMessage[],
  privateToolNames: ReadonlySet<string>,
): Generator<string> {
  for (const message of messages)
    for (const replayed of message.agentMessages ?? []) {
      if (replayed.role !== "tool") continue;
      for (const part of replayed.content) {
        if (
          part.type !== "tool-result" ||
          !privateToolNames.has(part.toolName)
        )
          continue;
        const output = part.output;
        if (output.type === "json" || output.type === "error-json") {
          const value = output.value;
          if (isRecord(value)) {
            for (const phrase of [
              value.title,
              value.confirmedParty,
              value.currentParty,
              value.confirmedJurisdiction,
              value.currentJurisdiction,
            ]) {
              if (typeof phrase === "string") yield phrase;
            }
            if (isRecord(value.earlier) && typeof value.earlier.title === "string")
              yield value.earlier.title;
            if (isRecord(value.later) && typeof value.later.title === "string")
              yield value.later.title;
            if (Array.isArray(value.contracts)) {
              for (const item of value.contracts) {
                if (isRecord(item) && typeof item.title === "string") {
                  yield item.title;
                }
              }
            }
          }
        } else if (output.type === "text" || output.type === "error-text") {
          for (const match of output.value.matchAll(
            /"(?:title|(?:confirmed|current)(?:Party|Jurisdiction))"\s*:\s*"((?:[^"\\]|\\.)+)"/g,
          )) {
            if (!match[1]) continue;
            try {
              const decoded = JSON.parse(`"${match[1]}"`) as unknown;
              if (typeof decoded === "string") yield decoded;
            } catch {
              // Ignore truncated or malformed JSON fragments from compaction.
            }
          }
        }
      }
    }
}

/** Tool calls the owner approved on the reply being resumed. */
function approvedCallIds(messages: readonly ChatMessage[]): Set<string> {
  const last = messages.at(-1);
  const approved = new Set(
    (last?.approvalResponses ?? [])
      .filter((response) => response.approved)
      .map((response) => response.approvalId),
  );
  return new Set(
    (last?.agentMessages ?? []).flatMap((message) =>
      message.role === "assistant" && Array.isArray(message.content)
        ? message.content.flatMap((part) =>
            part.type === "tool-approval-request" &&
            approved.has(part.approvalId)
              ? [part.toolCallId]
              : [],
          )
        : [],
    ),
  );
}

/** Text whose links count as shown: the user's messages and the results of public tools. */
function* publicTexts(
  messages: readonly ChatMessage[],
  privateToolNames: ReadonlySet<string>,
): Generator<string> {
  for (const message of messages) {
    if (message.role === "user") yield message.content;
    for (const source of message.webSources ?? []) yield source.url;
    for (const replayed of message.agentMessages ?? []) {
      if (replayed.role === "user") yield* collectStrings(replayed.content, []);
      if (replayed.role !== "tool") continue;
      for (const part of replayed.content)
        if (part.type === "tool-result" && !privateToolNames.has(part.toolName))
          yield* collectStrings(part.output, []);
    }
  }
}

type ToolApproval = ToolLoopAgentSettings<never, ToolSet>["toolApproval"];

/** The caller's approval settings, plus the calls an outbound policy sends to the owner. */
function withOutboundApproval(
  base: ToolApproval,
  needsOwner: (
    tool: OutboundToolName,
    input: unknown,
    toolCallId: string,
  ) => boolean,
): ToolApproval {
  if (typeof base === "function")
    return (request) => {
      const { toolName, input, toolCallId } = request.toolCall;
      return isOutboundTool(toolName) && needsOwner(toolName, input, toolCallId)
        ? "user-approval"
        : base(request);
    };
  return {
    ...base,
    ...Object.fromEntries(
      OUTBOUND_TOOL_NAMES.map((tool) => {
        const own = base?.[tool];
        const decide: Extract<typeof own, (...args: never[]) => unknown> = (
          input,
          call,
        ) =>
          needsOwner(tool, input, call.toolCallId)
            ? "user-approval"
            : typeof own === "function"
              ? own(input, call)
              : own;
        return [tool, decide];
      }),
    ),
  };
}

type ToolEvent = { type: "tool-event"; toolCallId: string; event: unknown };

/** Interleaves what running tools report with the agent's stream. */
function createToolEventQueue() {
  const queued: ToolEvent[] = [];
  let wake = () => {};
  return {
    emit: (toolCallId: string, event: unknown) => {
      queued.push({ type: "tool-event", toolCallId, event });
      wake();
    },
    /** `started` says whether a call was already reported; its events wait until then. */
    async *merge<T>(
      stream: AsyncIterable<T>,
      started: (toolCallId: string) => boolean,
    ): AsyncGenerator<T | ToolEvent, void, void> {
      const ready = () => {
        const index = queued.findIndex((item) => started(item.toolCallId));
        return index < 0 ? undefined : queued.splice(index, 1)[0];
      };
      const parts = stream[Symbol.asyncIterator]();
      let next: Promise<IteratorResult<T>> | undefined;
      try {
        for (;;) {
          for (let event = ready(); event; event = ready()) yield event;
          const woken = new Promise<undefined>((resolve) => {
            wake = () => resolve(undefined);
          });
          next ??= parts.next();
          const result = await Promise.race([next, woken]);
          if (!result) continue;
          next = undefined;
          // A result must not overtake what its call reported before it.
          for (let event = ready(); event; event = ready()) yield event;
          if (result.done) return;
          yield result.value;
        }
      } finally {
        next?.catch(() => {});
        void Promise.resolve(parts.return?.()).catch(() => {});
      }
    },
  };
}

const abortAt = (deadlineAt: number) => {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException("The turn reached its deadline", "TimeoutError"),
      ),
    Math.max(0, deadlineAt - Date.now()),
  );
  timer.unref();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
};

/** Stream one agentic turn: tool progress, answer deltas, then the complete reply. */
export async function* generateChatReplyStream<TTool extends string = string>(
  messages: readonly ChatMessage[],
  options: ChatEngineOptions,
): AsyncGenerator<ChatReplyStreamChunk<TTool>, void, void> {
  if (!messages.length) throw new Error("No chat messages were provided");
  const controller = new AbortController();
  options.signal?.throwIfAborted();
  const deadline =
    options.deadlineAt === undefined ? undefined : abortAt(options.deadlineAt);
  const signal = AbortSignal.any([
    controller.signal,
    deadline?.signal ?? AbortSignal.timeout(GENERATION_TIMEOUT_MS),
    ...(options.signal ? [options.signal] : []),
  ]);
  const startedAt = Date.now();
  const pauseAfterMs = options.pauseAfterMs;
  const outOfTime = () =>
    pauseAfterMs !== undefined && Date.now() - startedAt >= pauseAfterMs;
  const hasImages = messages.some((message) => message.role === "user" && message.images?.length);
  const providers = hasImages
    ? options.providers.filter((provider) => provider.supportsImageInput === true)
    : options.providers;
  if (hasImages && !providers.length) throw new Error(IMAGE_INPUT_UNAVAILABLE);
  const routed = createRoutedModel(providers, {
    firstChunkTimeoutMs: options.firstChunkTimeoutMs,
    streamIdleTimeoutMs: options.streamIdleTimeoutMs,
    onTiming: options.onTiming,
    onProviderFailure: options.onProviderFailure,
    createExhaustedError: options.createExhaustedError,
  });
  const resume = options.resumeState;
  // Carry the source catalog with saved tool exchanges so follow-up citations retain their IDs.
  // Inherited sources are retired to make room, so only this turn's own reads can fill it; once
  // they do, hasSourceRoom stops searches and reads whose results would be discarded.
  const {
    sources,
    readThisTurn,
    addSource,
    hasRoom: hasSourceRoom,
  } = createChatSourceCatalog(
    resume?.webSearch?.sources ??
      [...messages].reverse().find((message) => message.webSources?.length)
        ?.webSources ??
      [],
    resume?.readSources,
  );
  const evidence: string[] = [...(resume?.figureEvidence ?? [])];
  const queries: string[] = [...(resume?.webSearch?.attemptedQueries ?? [])];
  let successfulSearches = resume?.webSearch?.successfulSearches ?? 0;
  const budgets = options.toolBudgets;
  const maxSearches = budgets?.searches ?? MAX_SEARCHES;
  let searches = 0;
  const cache = new Map<string, Promise<unknown>>();
  const activities = new Map<string, ChatToolActivity<TTool>>();
  const agentMessages: ModelMessage[] = [];
  // Carry dependencies through follow-ups even when the model reuses earlier evidence without
  // calling a tool. Keep conflicting revisions: persistence must reject a mixed snapshot.
  const contractEvidence = new Map<string, ContractEvidence>();
  const rememberContract = (ref: ContractEvidence) => {
    contractEvidence.set(`${ref.id}:${ref.revision}`, ref);
  };
  for (const message of messages) {
    for (const ref of message.contractEvidence ?? []) rememberContract(ref);
  }
  for (const ref of resume?.contractEvidence ?? []) rememberContract(ref);
  const config = options.tools ?? {};
  const researchMode = options.researchMode ?? "auto";
  const strictResearch = researchMode === "always";
  const research = researchMode !== "never";
  // Fresh page text or 2xx API bodies from this turn; only strict research consults it.
  const researchEvidence: string[] = resume?.freshResearch ? ["resumed"] : [];
  const onResearchEvidence = (text: string) => {
    researchEvidence.push(text);
  };
  const extensions = config.extensions ?? [];
  const extensionFor = new Map<string, ChatToolExtension>();
  for (const extension of extensions)
    for (const name of extension.toolNames) extensionFor.set(name, extension);
  const activityName = (name: string): name is TTool =>
    (CORE_TOOL_NAMES as readonly string[]).includes(name) ||
    extensionFor.has(name);
  const privateToolNames = new Set(
    extensions
      .filter((extension) => extension.privateResults === true)
      .flatMap((extension) => extension.toolNames),
  );
  const reportedToolNames = new Set(
    extensions
      .filter((extension) => extension.privateResults === "reported")
      .flatMap((extension) => extension.toolNames),
  );
  const toolNoteEntries: ToolNoteEntry[] = [];
  const tools: ToolSet = {};
  const egressGuard = createContractEgressGuard(
    () =>
      replayedPrivateText(
        messages,
        privateToolNames,
        reportedPrivateCalls(messages, reportedToolNames),
      ),
    () => replayedPrivatePhrases(messages, privateToolNames),
  );
  const onEvidence = (text: string) => {
    evidence.push(text);
  };
  // Calls the owner approved before a resume. The SDK runs them before the first model step, and
  // a later call may reuse an id, so the set is emptied when that step is prepared.
  const restoredCalls = approvedCallIds(messages);
  const restoredEventCalls = new Set(restoredCalls);
  const outboundPolicy = options.outboundPolicy;
  const shownUrls = outboundPolicy ? createShownUrls(resume?.shownUrls) : null;
  let privateCalled = resume?.hasPrivate === true;
  const hasPrivate = () =>
    privateCalled || contractEvidence.size > 0 || egressGuard.hasPrivate();
  if (shownUrls)
    for (const text of publicTexts(
      messages,
      new Set([...privateToolNames, ...reportedToolNames]),
    ))
      shownUrls.learn(text);
  const onPublicEvidence = (text: string) => {
    onEvidence(text);
    shownUrls?.learn(text);
  };
  const decideOutbound = (
    tool: OutboundToolName,
    input: unknown,
    approved: boolean,
  ): "allow" | "approve" | { deny: string } => {
    const text = outboundText(tool, input);
    const decision = outboundPolicy!({
      tool,
      text,
      shown:
        opensAddress(tool) && shownUrls!.has(text),
      shownUrls: shownUrls!.urls,
      hasPrivate: hasPrivate(),
      approved,
    });
    if (typeof decision === "object") return decision;
    if (decision === "allow" || (decision === "approve" && approved))
      return "allow";
    if (decision === "deny") return { deny: OUTBOUND_DENIED_ERROR };
    const refused = egressGuard.check(text);
    return refused ? { deny: refused.error } : "approve";
  };
  // Decided when the model makes the call, before its step's other tools can add private text.
  const outboundDecisions = new Map<
    string,
    ReturnType<typeof decideOutbound>
  >();
  if (research && config.webSearch) {
    const { fenceResults, ...searchConfig } = config.webSearch;
    toolNoteEntries.push({ names: ["search_web"], note: options.selectTools ? SELECTED_RESEARCH_NOTES.search_web : TOOL_NOTES.search_web });
    tools.search_web = tool({
      description: options.selectTools
        ? "Search the web for relevant pages. Results are leads. Read the page before relying on it or citing it."
        :
        "Search the web and get back a ranked list of pages: title, address, and a short snippet for each. These are unread leads, not verified evidence and not citable on their own — open the relevant ones with read_url, or with http_get when the source is an API. You may search again with different keywords to find better pages.",
      inputSchema: z.object({ query: z.string().trim().min(1).max(2000) }),
      execute: async ({ query }) => {
        const refused = egressGuard.check(query);
        if (refused) return refused;
        const key = query.toLowerCase().replace(/\s+/g, " ").trim();
        const existing = cache.get(key);
        if (existing) return existing;
        if (!hasSourceRoom()) return { error: SOURCE_CATALOG_FULL_MESSAGE };
        if (searches >= maxSearches)
          return {
            error:
              "Search budget exhausted. Answer using existing evidence and disclose remaining uncertainty.",
          };
        searches++;
        budgets?.onUse?.("search");
        const pending = (async () => {
          try {
            const result = await searchWeb(query, {
              signal,
              config: searchConfig,
            });
            queries.push(result.query);
            successfulSearches += 1;
            shownUrls?.learn(JSON.stringify(result.results));
            if (result.brief) shownUrls?.learn(result.brief);
            // Results are not passed through addSource: a page becomes a numbered, citable source
            // only once read_url or http_get has actually fetched it.
            return {
              results: fenceResults
                ? fenceUntrusted(JSON.stringify(result.results))
                : result.results,
              ...(result.brief
                ? {
                    brief: fenceResults
                      ? fenceUntrusted(result.brief)
                      : result.brief,
                  }
                : {}),
              next: options.selectTools
                ? "These pages have not been read. Open the relevant sources before relying on or citing them."
                : "These pages have not been read. Open the relevant ones with read_url (or http_get for an API) before relying on or citing them.",
            };
          } catch (error) {
            signal.throwIfAborted();
            return {
              error:
                error instanceof Error && "publicMessage" in error
                  ? String(error.publicMessage)
                  : "Web search failed. Try a different query or disclose that verification was unavailable.",
            };
          }
        })();
        cache.set(key, pending);
        return pending;
      },
    });
  }
  if (research && config.urlReader) {
    const created = createUrlReaderTool({
      signal,
      config: config.urlReader,
      addSource,
      hasSourceRoom,
      onEvidence: onPublicEvidence,
      onResearchEvidence,
      egressGuard,
      maxCalls: () => budgets?.urlReads,
      onUse: () => budgets?.onUse?.("url_read"),
    });
    if (options.selectTools && created.read_url)
      created.read_url.description = "Read a public web page or PDF by address. The page becomes a numbered source you can cite as [n].";
    toolNoteEntries.push({ names: Object.keys(created), note: options.selectTools ? SELECTED_RESEARCH_NOTES.read_url : TOOL_NOTES.read_url });
    Object.assign(tools, created);
  }
  if (research && config.httpFetch) {
    const created = createHttpGetTool({
      signal,
      config: config.httpFetch,
      addSource,
      hasSourceRoom,
      onEvidence: onPublicEvidence,
      onResearchEvidence,
      egressGuard,
      maxCalls: budgets?.httpFetches,
      onUse: () => budgets?.onUse?.("http_fetch"),
    });
    if (options.selectTools && created.http_get)
      created.http_get.description = "Read the raw body of a public API or data endpoint with HTTP GET. Provide a full URL including query parameters. The response becomes a numbered source you can cite as [n].";
    toolNoteEntries.push({ names: Object.keys(created), note: options.selectTools ? SELECTED_RESEARCH_NOTES.http_get : TOOL_NOTES.http_get });
    Object.assign(tools, created);
  }
  // Only the first pass may pause; a repair pass is not started once time is short.
  let pauseArmed = false;
  let pauseRequested: ChatPauseReason | undefined;
  const toolEvents = options.streamEvents?.toolEvents
    ? createToolEventQueue()
    : null;
  for (const extension of extensions) {
    if (!extension.createTools) continue;
    const created = extension.createTools({
      signal,
      egressGuard,
      onEvidence,
      onContractEvidence: rememberContract,
      ...(outboundPolicy ? { sources: { hasRoom: hasSourceRoom, add: addSource } } : {}),
      ...(options.deadlineAt !== undefined
        ? { deadlineAt: options.deadlineAt }
        : {}),
      ...(options.turn ? { turn: options.turn } : {}),
      ...(toolEvents ? { emit: toolEvents.emit } : {}),
      ...(options.pauseWhen
        ? {
            requestPause: (reason: ChatPauseReason) => {
              if (!pauseArmed) return false;
              pauseRequested ??= reason;
              return true;
            },
          }
        : {}),
    });
    toolNoteEntries.push({
      names: Object.keys(created),
      note: extension.note,
      noteForTools: extension.noteForTools,
    });
    Object.assign(tools, created);
  }
  const selectTools = options.selectTools;
  // With selectTools, what the current pass can offer and what each of its steps offers. Passes run
  // one at a time, and a step's tools finish before the next step is prepared, so the dispatch
  // guard reads the latest step. The stream consumer can trail the SDK by a few parts, so it reads
  // the step whose parts it is handling (consumerOffered).
  let passAvailable: readonly string[] = [];
  let offeredOnStep: ReadonlySet<string> = new Set();
  let offeredBySteps: ReadonlySet<string>[] = [];
  let consumerOffered: ReadonlySet<string> = new Set();
  const select = (available: readonly string[]): ReadonlySet<string> => {
    const chosen: unknown = selectTools!(available);
    if (!Array.isArray(chosen))
      throw new TypeError("selectTools must return an array of tool names");
    const permitted = new Set<unknown>(chosen);
    return new Set(available.filter((name) => permitted.has(name)));
  };
  // Revalidated at dispatch, because the SDK runs restored approved calls from the full tool set.
  const mayDispatch = (name: string, offered = offeredOnStep) =>
    offered.has(name) && select(passAvailable).has(name);
  const generatedImages = new Map<string, string>();
  // Images from the endpoint's own image tool are kept only when this turn enables generation,
  // and with selectTools only on a step that offers generate_image.
  const isHostedImage = (part: {
    toolName: string;
    providerExecuted?: boolean;
  }) =>
    Boolean(config.imageGeneration) &&
    part.providerExecuted === true &&
    part.toolName === HOSTED_IMAGE_TOOL &&
    (!selectTools || consumerOffered.has("generate_image"));
  // generate_image and hosted image calls draw on one allowance per reply.
  const imageBudget = createImageBudget(budgets?.images, () =>
    budgets?.onUse?.("image"),
  );
  if (config.imageGeneration) {
    const { userId, ...imageConfig } = config.imageGeneration;
    const created = createImageTool({
      signal,
      config: imageConfig,
      egressGuard:
        selectTools || options.guardImagePrompts ? egressGuard : undefined,
      userId,
      onImage: (toolCallId, markdown) =>
        generatedImages.set(toolCallId, markdown),
      budget: imageBudget,
    });
    toolNoteEntries.push({
      names: Object.keys(created),
      note: TOOL_NOTES.generate_image,
    });
    Object.assign(tools, created);
  }
  // The agent loop awaits a tool call without watching the turn's signal, so a call that ignores
  // it would hold the turn open past its own deadline. Settle every call when the turn ends.
  for (const [name, definition] of Object.entries(tools)) {
    const execute = definition.execute;
    if (!execute) continue;
    tools[name] = {
      ...definition,
      execute: (input, executeOptions) => {
        if (selectTools && !mayDispatch(name))
          throw new Error(TOOL_NOT_OFFERED_ERROR);
        if (outboundPolicy && isOutboundTool(name)) {
          const { toolCallId } = executeOptions;
          const decision = restoredCalls.has(toolCallId)
            ? decideOutbound(name, input, true)
            : outboundDecisions.get(toolCallId);
          outboundDecisions.delete(toolCallId);
          if (decision !== "allow")
            return Promise.resolve({
              error:
                typeof decision === "object"
                  ? decision.deny
                  : OUTBOUND_DENIED_ERROR,
            });
          // The engine's own tools look for private wording themselves.
          const refused = extensionFor.has(name)
            ? egressGuard.check(outboundText(name, input))
            : null;
          if (refused) return Promise.resolve(refused);
        }
        if (privateToolNames.has(name)) privateCalled = true;
        const result = execute(input, executeOptions);
        return isPromiseLike(result) ? withAbort(result, signal) : result;
      },
    } as typeof definition;
  }
  const toolNotes = allToolNotes(toolNoteEntries);
  const notesFor = (offered: ReadonlySet<string>) =>
    toolNotesFor(toolNoteEntries, offered);
  const researchTools = RESEARCH_TOOL_NAMES.filter((name) => name in tools);
  // Strict research cannot succeed without a tool that fetches source text.
  if (strictResearch && !("read_url" in tools || "http_get" in tools))
    throw new ResearchUnavailableError();
  const describe = (name: TTool, input: unknown) =>
    extensionFor.get(name)?.describeInput?.(name, input) ??
    ((CORE_TOOL_NAMES as readonly string[]).includes(name)
      ? describeToolInput(name as CoreChatToolName, input)
      : "");
  // Read before every step and never lowered, so a turn that becomes a task keeps what it earned.
  let stepBudget = 1;
  const currentStepBudget = () => {
    const requested =
      typeof options.maxSteps === "function"
        ? options.maxSteps()
        : (options.maxSteps ?? CHAT_MAX_STEPS);
    if (Number.isFinite(requested))
      stepBudget = Math.max(stepBudget, Math.floor(requested));
    return stepBudget;
  };
  let stoppedForTime = false;
  let pauseReason: ChatPauseReason | undefined;
  const toolApproval = outboundPolicy
    ? withOutboundApproval(options.toolApproval, (tool, input, toolCallId) => {
        const decision = decideOutbound(
          tool,
          input,
          restoredCalls.has(toolCallId),
        );
        outboundDecisions.set(toolCallId, decision);
        return decision === "approve";
      })
    : options.toolApproval;

  // Steps are counted across passes, for callers that save the turn after each one.
  let stepCount = 0;
  let inRepair = false;
  let stepFailure: { error: unknown } | undefined;
  // Steps whose chunks the caller has taken. The SDK ends a step while they can still be queued.
  let stepsRead = 0;
  let onStepRead = () => {};
  const efforts: ChatStepEffort[] = [];
  // Messages the current step's prompt gained since the last step ended.
  let stepPrefix: ModelMessage[] = [];
  // What the check asked a repair pass to fix, saved with that pass's first step.
  let repairRequest: ModelMessage[] = [];
  // The turn's own work in order, including injected messages, which the SDK's record leaves out.
  let work: ModelMessage[] = [];
  let passWork: ModelMessage[] = [];
  let injectedAny = false;
  const webSearchState = (): WebSearchMetadata => ({
    query: queries[0] ?? "",
    attemptedQueries: [...queries],
    successfulSearches,
    sources: [...sources],
  });
  const resumeSnapshot = (): ChatResumeState => ({
    webSearch: queries.length || sources.length ? webSearchState() : null,
    readSources: [...readThisTurn],
    figureEvidence: [...evidence],
    contractEvidence: [...contractEvidence.values()],
    freshResearch: researchEvidence.length > 0,
    ...(shownUrls
      ? { hasPrivate: hasPrivate(), shownUrls: [...shownUrls.urls] }
      : {}),
  });
  /** Settings a step gains from the segment options, over what the step already plans. */
  const extendStep = async (step: {
    stepNumber: number;
    messages: ModelMessage[];
    responseMessages: readonly ModelMessage[];
  }): Promise<{ messages?: ModelMessage[] }> => {
    // The first step's prompt already holds the results of calls approved before the resume.
    stepPrefix =
      step.stepNumber === 0
        ? [...repairRequest, ...step.responseMessages]
        : [];
    const effort = options.reasoningEffort;
    if (effort)
      routed.setEffort(typeof effort === "function" ? effort(stepCount) : effort);
    const injected = await withAbort(
      Promise.resolve(options.injectMessages?.() ?? []),
      signal,
    );
    if (!injected.length) return {};
    if (injected.some((message) => message.role !== "user"))
      throw new TypeError("injectMessages may only add user messages");
    injectedAny = true;
    stepPrefix.push(...injected);
    if (shownUrls)
      for (const text of collectStrings(injected, [])) shownUrls.learn(text);
    return { messages: [...step.messages, ...injected] };
  };
  const extendsSteps = Boolean(
    options.onStepEnd ||
      options.injectMessages ||
      options.reasoningEffort ||
      options.replayLimits ||
      options.streamEvents?.stepBoundaries,
  );
  const finishStep = async (step: StepResult<ToolSet>) => {
    const number = stepCount++;
    // The turn ends with an error after a step like this, so there is nothing to resume from.
    if (
      signal.aborted ||
      ["error", "length", "content-filter"].includes(step.finishReason)
    )
      return;
    try {
      while (stepsRead <= number)
        await withAbort(
          new Promise<void>((resolve) => {
            onStepRead = resolve;
          }),
          signal,
        );
    } catch {
      // The turn ended while its reader was behind; the stream reports why.
      return;
    }
    const added = mergeAgentMessages(stepPrefix, step.response.messages);
    work = mergeAgentMessages(work, added);
    passWork = mergeAgentMessages(passWork, added);
    const selected = routed.selected();
    const effort = options.reasoningEffort
      ? { step: number, ...selected, level: routed.servedEffort() }
      : undefined;
    if (effort) efforts.push(effort);
    if (!options.onStepEnd) return;
    try {
      await withAbort(
        Promise.resolve(
          options.onStepEnd({
            step: number,
            repair: inRepair,
            messages: added,
            text: step.text,
            finishReason: step.finishReason,
            toolCalls: step.toolCalls.length,
            pendingApprovals: step.content.flatMap((part) =>
              part.type === "tool-approval-request" && !part.isAutomatic
                ? [
                    {
                      approvalId: part.approvalId,
                      tool: part.toolCall.toolName,
                      input: part.toolCall.input,
                    },
                  ]
                : [],
            ),
            usage: {
              inputTokens: step.usage.inputTokens,
              outputTokens: step.usage.outputTokens,
              cacheReadTokens: step.usage.inputTokenDetails?.cacheReadTokens,
            },
            ...selected,
            ...(effort ? { effort } : {}),
            state: resumeSnapshot(),
          }),
        ),
        signal,
      );
    } catch (error) {
      if (signal.aborted) return;
      // The SDK ignores errors from this callback, so end the turn here.
      stepFailure = { error };
      controller.abort(error);
    }
  };
  type SelectedStep = {
    activeTools: string[];
    toolChoice?: "none" | "required";
    instructions: string;
  };
  // One selectTools call per step; the restrictions below only narrow what it offers.
  const planSelectedStep = (
    stepNumber: number,
    instructionsFor: (notes: string[]) => string,
  ): SelectedStep => {
    const selected = select(passAvailable);
    const last = stepNumber >= currentStepBudget() - 1;
    const { active, toolChoice } = planStepTools({
      selected,
      last,
      strictResearchPending: strictResearch && !researchEvidence.length,
      researchTools,
      gated: (name) =>
        Boolean(
          tools[name]?.needsApproval ||
            typeof options.toolApproval === "function" ||
            (options.toolApproval &&
              Object.hasOwn(options.toolApproval, name)) ||
            (outboundPolicy && isOutboundTool(name)),
        ),
    });
    offeredOnStep = last ? new Set() : active;
    offeredBySteps[stepNumber] = offeredOnStep;
    return {
      ...(toolChoice ? { toolChoice } : {}),
      activeTools: [...active],
      instructions: instructionsFor(notesFor(active)),
    };
  };
  const strictInstructions = strictResearch
    ? selectTools
      ? ("selected" as const)
      : ("legacy" as const)
    : ("none" as const);
  const createAgent = (availableTools: ToolSet) => {
    const baseInstructions = chatInstructionPreamble(
      messages
        .filter((message) => message.role === "system")
        .map((message) => message.content),
      options.now?.(),
    );
    const instructionsFor = (notes: string[]) =>
      composeChatInstructions(baseInstructions, notes, strictInstructions);
    // Step 0 is planned now, so restored approved calls, which run before it, meet its selection.
    let firstStep: SelectedStep | undefined;
    if (selectTools) {
      passAvailable = Object.freeze(Object.keys(availableTools));
      offeredBySteps = [];
      firstStep = planSelectedStep(0, instructionsFor);
      // Restored approved calls stream before the first start-step and belong to step 0.
      consumerOffered = offeredOnStep;
    }
    const planStep = (stepNumber: number) => {
      if (selectTools) {
        if (stepNumber === 0 && firstStep) {
          const planned = firstStep;
          firstStep = undefined;
          return planned;
        }
        return planSelectedStep(stepNumber, instructionsFor);
      }
      if (stepNumber >= currentStepBudget() - 1)
        return { toolChoice: "none" as const };
      // Until fresh evidence arrives, strict research may only call the research tools.
      if (strictResearch && !researchEvidence.length)
        return {
          toolChoice: "required" as const,
          activeTools: researchTools,
        };
      return {};
    };
    return new ToolLoopAgent({
      model: routed.model,
      instructions: firstStep?.instructions ?? instructionsFor(toolNotes),
      tools: availableTools,
      stopWhen: [
        ({ steps }) => steps.length >= currentStepBudget(),
        () => {
          if (stepFailure) return true;
          if (!pauseArmed) return false;
          pauseReason = pauseRequested ?? options.pauseWhen?.();
          if (!pauseReason && !outOfTime()) return false;
          stoppedForTime = true;
          return true;
        },
      ],
      maxOutputTokens:
        options.maxOutputTokens === null
          ? undefined
          : (options.maxOutputTokens ?? CHAT_MAX_OUTPUT_TOKENS),
      maxRetries: 0,
      providerOptions: chatStepProviderOptions(),
      telemetry: options.telemetry,
      ...(toolApproval !== undefined ? { toolApproval } : {}),
      ...(options.experimental_toolApprovalSecret !== undefined
        ? {
            experimental_toolApprovalSecret:
              options.experimental_toolApprovalSecret,
          }
        : {}),
      ...(extendsSteps ? { onStepEnd: finishStep } : {}),
      prepareStep: (step) => {
        restoredCalls.clear();
        const planned = planStep(step.stepNumber);
        return extendsSteps
          ? extendStep(step).then((extra) => ({ ...planned, ...extra }))
          : planned;
      },
    });
  };
  try {
    const onStreamError = options.onStreamError;
    const nonSystemMessages = messages.filter(
      (message) => message.role !== "system",
    );
    const { messages: initialMessages, resumedAgentPrefix } =
      toModelMessages(
        nonSystemMessages,
        options.replayLimits
          ? {
              replayLimits: {
                messages: options.replayLimits.messages,
                characters: options.replayLimits.characters,
                protectedTools: [...privateToolNames],
              },
            }
          : {},
      );
    if (resumedAgentPrefix.length) {
      agentMessages.push(...resumedAgentPrefix);
      work.push(...resumedAgentPrefix);
    }
    const runAgentPass = async function* (
      passMessages: ModelMessage[],
      streamDeltas: boolean,
      availableTools: ToolSet = tools,
    ): AsyncGenerator<
      ChatReplyStreamChunk<TTool>,
      {
        answer: string;
        passMessages: ModelMessage[];
        pendingApprovals: ChatToolApprovalRequest<TTool>[];
        pausedForTime: boolean;
      },
      void
    > {
      let passAnswer = "";
      // Where the last spliced image ends, so text that directly follows it is set apart.
      let imageEnd = -1;
      let finished = false;
      let pausedForTime = false;
      const pendingApprovals: ChatToolApprovalRequest<TTool>[] = [];
      // AI SDK 7 forwards stream options it does not declare, such as onError, from ToolLoopAgent
      // to streamText. Only set onError when asked, so streamText keeps its default otherwise.
      const streamOptions = {
        ...(onStreamError
          ? { onError: ({ error }: { error: unknown }) => onStreamError(error) }
          : {}),
        messages: passMessages,
        abortSignal: signal,
      };
      const result = await createAgent(availableTools).stream(streamOptions);
      passWork = [];
      let consumerStep = -1;
      // The step whose parts are being handled, counted as ChatStep.step.
      let shownStep = stepCount - 1;
      let stepToolCalls = 0;
      for await (const part of toolEvents
        ? toolEvents.merge(
            result.fullStream,
            (id) => activities.has(id) || restoredEventCalls.has(id),
          )
        : result.fullStream) {
        if (part.type === "tool-event") {
          yield part;
          continue;
        }
        if (part.type === "start-step") {
          shownStep += 1;
          stepToolCalls = 0;
          if (options.streamEvents?.stepBoundaries)
            yield { type: "step", step: shownStep, phase: "start" };
        }
        if (
          part.type === "finish-step" &&
          options.streamEvents?.stepBoundaries
        )
          yield {
            type: "step",
            step: shownStep,
            phase: "end",
            toolCalls: stepToolCalls,
          };
        if (part.type === "finish-step") {
          stepsRead = shownStep + 1;
          onStepRead();
        }
        if (
          options.allowedProviderTools &&
          part.type === "tool-call" &&
          part.providerExecuted === true &&
          !options.allowedProviderTools.includes(part.toolName)
        )
          throw new Error("The provider ran a tool this turn does not allow");
        if (
          options.ignorePreliminaryResults &&
          part.type === "tool-result" &&
          part.preliminary
        )
          continue;
        if (part.type === "start-step" && selectTools) {
          consumerStep += 1;
          consumerOffered = offeredBySteps[consumerStep] ?? consumerOffered;
        }
        if (
          part.type === "start-step" &&
          passAnswer &&
          !passAnswer.endsWith("\n\n")
        ) {
          passAnswer += "\n\n";
          if (streamDeltas) yield { type: "delta", text: "\n\n" };
        }
        if (part.type === "error") throw part.error;
        if (part.type === "abort") {
          if (options.rethrowAbortReason) signal.throwIfAborted();
          throw new Error("Chat generation aborted");
        }
        if (part.type === "text-delta") {
          // Text after an image in the same step (from a hosted image call) starts a new paragraph.
          const text =
            part.text && passAnswer.length === imageEnd
              ? `\n\n${part.text}`
              : part.text;
          passAnswer += text;
          if (streamDeltas) yield { type: "delta", text };
        }
        if (part.type === "tool-call") {
          stepToolCalls += 1;
          // A hosted image call is reported as generate_image; it carries no prompt.
          const toolName = isHostedImage(part)
            ? ("generate_image" as TTool)
            : part.toolName;
          if (activityName(toolName)) {
            const activity: ChatToolActivity<TTool> = {
              id: part.toolCallId,
              tool: toolName,
              query: describe(toolName, part.input),
              status: "running",
            };
            activities.set(activity.id, activity);
            yield { type: "tool", activity };
          }
        }
        if (part.type === "tool-approval-request" && !part.isAutomatic) {
          const toolName = part.toolCall.toolName;
          // The SDK only asks about tools active on the step. Fail closed rather than ask the owner
          // to approve a call this turn may not dispatch.
          if (selectTools && !mayDispatch(toolName, consumerOffered))
            throw new Error("Chat requested approval for a tool it did not offer");
          if (activityName(toolName)) {
            const request: ChatToolApprovalRequest<TTool> = {
              approvalId: part.approvalId,
              tool: toolName,
              input: part.toolCall.input,
            };
            pendingApprovals.push(request);
            yield { type: "approval", request };
          }
        }
        if (part.type === "tool-output-denied") {
          const previous = activities.get(part.toolCallId);
          const toolName =
            previous?.tool ??
            (activityName(part.toolName) ? part.toolName : undefined);
          if (toolName) {
            const activity: ChatToolActivity<TTool> = {
              id: part.toolCallId,
              tool: toolName,
              query: previous?.query ?? "",
              status: "error",
            };
            activities.set(activity.id, activity);
            yield { type: "tool", activity };
          }
        }
        if (part.type === "tool-result" || part.type === "tool-error") {
          // A hosted image call returns the image itself rather than handing it to onImage.
          let rejected = false;
          if (part.type === "tool-result" && isHostedImage(part)) {
            const markdown = hostedImageMarkdown(part.output);
            if (markdown && imageBudget.take())
              generatedImages.set(part.toolCallId, markdown);
            else rejected = true;
          }
          // Splice a finished image into the reply as it lands; the next step's text follows it.
          const image = generatedImages.get(part.toolCallId);
          if (image) {
            generatedImages.delete(part.toolCallId);
            const text = `${passAnswer && !passAnswer.endsWith("\n\n") ? "\n\n" : ""}${image}`;
            passAnswer += text;
            imageEnd = passAnswer.length;
            if (streamDeltas) yield { type: "delta", text };
          }
          const previous = activities.get(part.toolCallId);
          const toolName =
            previous?.tool ??
            (isHostedImage(part)
              ? ("generate_image" as TTool)
              : activityName(part.toolName)
                ? part.toolName
                : undefined);
          if (toolName) {
            const failed =
              rejected ||
              part.type === "tool-error" ||
              (typeof part.output === "object" &&
                part.output !== null &&
                "error" in part.output);
            const activity: ChatToolActivity<TTool> = {
              id: part.toolCallId,
              tool: toolName,
              query:
                previous?.query ??
                ("input" in part ? describe(toolName, part.input) : ""),
              status: failed ? "error" : "complete",
            };
            activities.set(activity.id, activity);
            yield { type: "tool", activity };
          }
        }
        if (part.type === "finish") {
          const pausedForApproval =
            pendingApprovals.length > 0 && part.finishReason === "tool-calls";
          // Approval takes precedence: that step's writes wait for the owner either way.
          pausedForTime =
            !pausedForApproval &&
            stoppedForTime &&
            (part.finishReason === "tool-calls" || pauseReason !== undefined);
          if (
            part.finishReason !== "stop" &&
            !pausedForApproval &&
            !pausedForTime
          )
            throw new Error(`Chat did not complete (${part.finishReason})`);
          finished = true;
        }
      }
      signal.throwIfAborted();
      if (
        !finished ||
        (!passAnswer.trim() && !pendingApprovals.length && !pausedForTime)
      )
        throw new Error("AI stream ended before successful completion");
      // responseMessages also includes the approved or denied calls executed on resume.
      const fullPassMessages = await withAbort(result.responseMessages, signal);
      const merged = mergeAgentMessages(agentMessages, fullPassMessages);
      agentMessages.splice(0, agentMessages.length, ...merged);
      return {
        answer: passAnswer,
        // The SDK's record leaves out injected messages, which later passes still need.
        passMessages: injectedAny ? passWork : fullPassMessages,
        pendingApprovals,
        pausedForTime,
      };
    };

    pauseArmed = true;
    const firstPass = yield* runAgentPass(initialMessages, !strictResearch);
    pauseArmed = false;
    let answer = firstPass.answer;
    const pendingApprovals = firstPass.pendingApprovals;
    const paused = firstPass.pausedForTime;
    // Strict research never shows an unverified partial answer, so a paused one keeps no text.
    if (paused && strictResearch) answer = "";
    if (!pendingApprovals.length && !paused) {
      if (strictResearch) {
        if (!readThisTurn.size || !researchEvidence.length)
          throw new ResearchUnavailableError();
        // Strict mode never exposes an unverified partial answer; tool progress still streams live.
        yield { type: "delta", text: answer };
      }
      // Past the pause time a repair pass would likely run into the deadline; keep the answer.
      if (options.verifyAnswer && !outOfTime()) {
        const feedback = await withAbort(
          Promise.resolve(options.verifyAnswer(answer.trim())),
          signal,
        );
        signal.throwIfAborted();
        if (typeof feedback === "string" && feedback.trim() && !outOfTime()) {
          const repairHistory: ModelMessage[] =
            firstPass.passMessages.length &&
            firstPass.passMessages.at(-1)?.role === "assistant"
              ? firstPass.passMessages
              : [
                  ...firstPass.passMessages,
                  { role: "assistant", content: answer.trim() },
                ];
          // Filter the actual implementations as well as the schemas the model can see.
          const repairTools = options.repairTools;
          inRepair = true;
          repairRequest = [{ role: "user", content: feedback.trim() }];
          const repairPass =
            yield *
            runAgentPass(
              mergeAgentMessages(initialMessages, [
                ...repairHistory,
                ...repairRequest,
              ]),
              false,
              repairTools
                ? Object.fromEntries(
                    Object.entries(tools).filter(([name]) =>
                      repairTools.includes(name),
                    ),
                  )
                : tools,
            );
          answer = repairPass.answer;
          if (repairPass.pendingApprovals.length) {
            pendingApprovals.push(...repairPass.pendingApprovals);
          } else {
            yield { type: "revision", text: answer.trim() };
          }
        }
      }
    }
    const selected = routed.selected();
    yield {
      type: "done",
      reply: {
        message: answer.trim(),
        provider: selected.provider,
        model: selected.model,
        webSearch: sources.length ? webSearchState() : null,
        agentMessages:
          options.replayLimits && (paused || pendingApprovals.length)
            ? work
            : compactAgentMessages(
                agentMessages.filter((message) => message.role !== "user"),
              ),
        contractEvidence: [...contractEvidence.values()],
        toolActivity: [...activities.values()],
        readSources: [...readThisTurn],
        figures: verifyFigures(answer, evidence, {
          ignoreSectionNumbers: Boolean(options.ignoreContractSectionNumbers && contractEvidence.size),
        }),
        ...(pendingApprovals.length ? { pendingApprovals } : {}),
        ...(paused && !pendingApprovals.length
          ? {
              paused: "out_of_time" as const,
              ...(pauseReason ? { pauseReason } : {}),
            }
          : {}),
        ...(options.reasoningEffort ? { effort: efforts } : {}),
      },
    };
  } catch (error) {
    throw stepFailure ? stepFailure.error : error;
  } finally {
    deadline?.clear();
    controller.abort();
  }
}

/** Collect the streaming agent's complete reply for non-streaming callers. */
export async function generateChatReply<TTool extends string = string>(
  messages: readonly ChatMessage[],
  options: ChatEngineOptions,
): Promise<ChatReply<TTool>> {
  for await (const chunk of generateChatReplyStream<TTool>(messages, options)) {
    if (chunk.type === "done") return chunk.reply;
  }
  throw new Error("Chat did not complete");
}
