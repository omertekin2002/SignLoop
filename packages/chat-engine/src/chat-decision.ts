import {
  generateText,
  InvalidToolInputError,
  isStepCount,
  NoSuchToolError,
  ToolChoiceViolationError,
  type LanguageModelUsage,
  type ModelMessage,
  type TelemetryOptions,
  type ToolContent,
  type ToolLoopAgentSettings,
  type ToolResultPart,
  type ToolSet,
} from "ai";
import { verifyToolApprovalSignature } from "ai/internal";
import { withAbort } from "./bounded-response";
import { CHAT_MAX_OUTPUT_TOKENS, chatStepProviderOptions } from "./chat";
import {
  safeProviderFailureMetadata,
  type SafeProviderFailure,
} from "./provider-failure";
import { providerRetryHint } from "./retry-hint";
import {
  createLanguageModel,
  createRoutedModel,
  type ChatLanguageModel,
  type ChatProviderCandidate,
} from "./routing";

// One model decision for callers that run tools themselves, such as a durable task that saves
// every proposal before dispatching it. The engine sends tool schemas only: it never calls a tool's
// execute or input hooks, never runs an approved call restored from history, and makes at most one
// non-streamed request per provider candidate, with no SDK retries.

/** How long one candidate may take to answer unless ChatDecisionOptions.attemptTimeoutMs is set. */
export const CHAT_DECISION_ATTEMPT_TIMEOUT_MS = 120_000;

/** A candidate that sent no complete response within its attempt deadline; the chain moves on. */
export class ChatDecisionAttemptTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Provider sent no decision within ${timeoutMs}ms`);
    this.name = "ChatDecisionAttemptTimeoutError";
  }
}

export type ChatDecisionToolApproval = ToolLoopAgentSettings<
  never,
  ToolSet
>["toolApproval"];

export type ChatDecisionOptions = {
  /** Ordered provider chain, as for the agent loop. Each candidate is tried at most once. */
  providers: readonly ChatProviderCandidate[];
  /** The complete system prompt. The engine adds nothing to it, not even the time. */
  instructions: string;
  /**
   * The complete history without system messages. Every tool call in it must already be paired
   * with its result (see validateChatDecisionHistory); the decision is refused otherwise.
   */
  messages: readonly ModelMessage[];
  /**
   * Function tools whose schemas the model may call. Only `description` (a string), `inputSchema`,
   * `strict`, `inputExamples`, `providerOptions`, `metadata` and a boolean `needsApproval` are sent
   * on; `execute`, input hooks and `toModelOutput` are dropped. Provider-defined tools, function
   * descriptions and function `needsApproval` are refused with a TypeError.
   */
  tools: ToolSet;
  /** The names the model may call this decision; defaults to every tool. Others are not sent. */
  activeTools?: readonly string[];
  /** Defaults to the provider's own ("auto"). With "none", any tool call fails the decision. */
  toolChoice?: "auto" | "none" | "required";
  signal?: AbortSignal;
  /** Defaults to CHAT_MAX_OUTPUT_TOKENS. null applies each provider's own limit. */
  maxOutputTokens?: number | null;
  /** Deadline for each candidate's request; defaults to CHAT_DECISION_ATTEMPT_TIMEOUT_MS. null disables it. */
  attemptTimeoutMs?: number | null;
  /** Try at most this many candidates (from the start of the chain). Defaults to all of them. */
  maxProviderAttempts?: number;
  /** Approval policy applied to the proposed calls, as ChatEngineOptions.toolApproval. */
  toolApproval?: ChatDecisionToolApproval;
  /** HMAC secret that signs each approval request (see verifyChatDecisionApproval). */
  toolApprovalSecret?: string | Uint8Array;
  /** Sent as the Responses API's prompt_cache_key. A candidate's own `openai` options replace it. */
  promptCacheKey?: string;
  /**
   * AI SDK telemetry settings, passed through unchanged. Unset is not off: the SDK then reports the
   * call, prompt and response included, to every integration registered with registerTelemetry.
   * `{ isEnabled: false }` reports it to none.
   */
  telemetry?: TelemetryOptions;
  /** Allowlisted metadata for each failed attempt; defaults to a console warning. */
  onProviderFailure?: (failure: SafeProviderFailure) => void;
  /** Add the provider's delay hint to a failed attempt as retryAfterMs. Unset leaves attempts unchanged. */
  reportRetryHints?: boolean;
};

/** Token counts of the candidate that answered. Failed attempts report none. */
export type ChatDecisionUsage = {
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  totalTokens: number | undefined;
  cacheReadTokens: number | undefined;
  cacheWriteTokens: number | undefined;
  reasoningTokens: number | undefined;
};

/** One request to one candidate, in the order they were made. */
export type ChatDecisionAttempt = {
  provider: string;
  model: string;
  outcome: "responded" | "failed" | "aborted";
  /** Present when the outcome is "failed". */
  failure?: SafeProviderFailure;
  /**
   * With reportRetryHints, on a failed attempt whose response asked for a delay (`retry-after-ms`
   * or `Retry-After`): that delay in whole milliseconds, at most 600,000 (see providerRetryHint).
   */
  retryAfterMs?: number;
};

/** Why a call was rejected before reaching the caller. The SDK has already answered it. */
export type ChatDecisionInvalidCall =
  "unknown_tool" | "invalid_input" | "invalid_call";

type ProposedCall = { toolCallId: string; toolName: string; input: unknown };

/**
 * One tool call from the response. "tool-call" and "approval-request" need a result from the
 * caller (see pairChatDecisionResults). "denied" and "invalid" are already answered in
 * responseMessages and must not be run.
 */
export type ChatDecisionProposal =
  | (ProposedCall & {
      type: "tool-call";
      /** Present when the approval policy approved the call automatically. */
      approval?: {
        approvalId: string;
        automatic: true;
        reason?: string;
        signature?: string;
      };
    })
  | (ProposedCall & {
      type: "approval-request";
      approvalId: string;
      /** Present when toolApprovalSecret was set. */
      signature?: string;
      reason?: string;
    })
  | (ProposedCall & {
      type: "denied";
      approvalId: string;
      signature?: string;
      reason?: string;
    })
  | (ProposedCall & { type: "invalid"; error: ChatDecisionInvalidCall });

export type ChatDecision =
  /** A candidate answer. Only the caller can accept it. */
  | { type: "answer"; text: string }
  /** Proposed calls, in response order, with any text the model wrote before them. */
  | { type: "tool-calls"; text: string; proposals: ChatDecisionProposal[] };

export type ChatDecisionHistoryIssue = {
  code:
    | "empty"
    | "unsupported_role"
    | "orphan_tool_message"
    | "provider_executed_call"
    | "duplicate_call_id"
    | "approval_without_call"
    | "duplicate_approval_id"
    | "orphan_result"
    | "duplicate_result"
    | "orphan_approval_response"
    | "duplicate_approval_response"
    | "unpaired_call"
    | "denied_with_output"
    | "unapproved_output";
  /** Index in the history of the message the issue concerns. */
  index: number;
};

export type ChatDecisionFailure =
  | { kind: "aborted" }
  /** Every attempted candidate failed, or one refused fallback. */
  | { kind: "provider_failed"; failures: readonly SafeProviderFailure[] }
  | { kind: "image_input_unavailable" }
  | { kind: "invalid_history"; issue: ChatDecisionHistoryIssue }
  /** The provider ran a hosted tool itself; its effects cannot be authorized or reconciled. */
  | { kind: "provider_executed_tool"; toolNames: string[] }
  | { kind: "tool_choice_violation" }
  /** The response ended for another reason, such as the output limit. */
  | { kind: "incomplete"; finishReason: string }
  /** The model stopped with neither text nor a tool call. */
  | { kind: "empty" }
  | { kind: "error"; errorClass: string };

export type ChatDecisionSuccess = {
  ok: true;
  decision: ChatDecision;
  /**
   * The SDK's assistant message for this response (reasoning, text, tool calls and approval
   * requests with their signatures), followed by a tool message when the SDK answered calls
   * itself (automatic approvals and denials, invalid calls). Persist it with the proposals.
   */
  responseMessages: ModelMessage[];
  finishReason: "stop" | "tool-calls";
  /** The candidate that answered. */
  provider: string;
  model: string;
  usage: ChatDecisionUsage;
  attempts: ChatDecisionAttempt[];
};

export type ChatDecisionFailed = {
  ok: false;
  failure: ChatDecisionFailure;
  /** Present when a candidate answered before the decision failed. */
  provider?: string;
  model?: string;
  usage?: ChatDecisionUsage;
  attempts: ChatDecisionAttempt[];
};

export type ChatDecisionResult = ChatDecisionSuccess | ChatDecisionFailed;

/** The caller's answer to one "tool-call" or "approval-request" proposal. */
export type ChatDecisionToolResolution = {
  toolCallId: string;
  /** Required for an "approval-request" proposal, and refused for any other. */
  approval?: { approved: boolean; reason?: string };
  /** The model-facing result. Required unless the owner denied the call, which records execution-denied. */
  output?: ToolResultPart["output"];
};

export class ChatDecisionPairingError extends Error {
  constructor(
    readonly code:
      | "no_proposals"
      | "duplicate_resolution"
      | "unknown_call"
      | "already_resolved"
      | "missing_resolution"
      | "approval_required"
      | "unexpected_approval"
      | "output_required"
      | "unexpected_output",
    readonly toolCallId?: string,
  ) {
    super(`Cannot pair the decision's tool results (${code})`);
    this.name = "ChatDecisionPairingError";
  }
}

class ProviderChainFailure extends Error {
  constructor(readonly failures: readonly SafeProviderFailure[]) {
    super("No chat provider produced a decision");
    this.name = "ProviderChainFailure";
  }
}

type ContentParts = Extract<ModelMessage["content"], unknown[]>;
type AnyPart = ContentParts[number];

function partsOf(message: ModelMessage): readonly AnyPart[] {
  return Array.isArray(message.content) ? message.content : [];
}

/**
 * Check that every tool call in a history is answered before the next generation: each call is
 * followed, before the next user or assistant message, by exactly one result; an owner's denial is
 * paired with execution-denied; and an approval request nobody answered has no real result.
 * Provider-executed calls are refused. Returns the first issue, or null.
 */
export function validateChatDecisionHistory(
  messages: readonly ModelMessage[],
): ChatDecisionHistoryIssue | null {
  if (!messages.length) return { code: "empty", index: 0 };
  const seenCalls = new Set<string>();
  const seenApprovals = new Set<string>();
  type Group = {
    index: number;
    calls: Set<string>;
    approvals: Map<string, string>;
    results: Map<string, string>;
    responses: Map<string, boolean>;
  };
  let group: Group | undefined;
  const close = (): ChatDecisionHistoryIssue | null => {
    if (!group) return null;
    const { index, calls, approvals, results, responses } = group;
    group = undefined;
    for (const id of calls)
      if (!results.has(id)) return { code: "unpaired_call", index };
    for (const [approvalId, toolCallId] of approvals) {
      const denied = results.get(toolCallId) === "execution-denied";
      const response = responses.get(approvalId);
      if (response === false && !denied)
        return { code: "denied_with_output", index };
      if (response === undefined && !denied)
        return { code: "unapproved_output", index };
    }
    return null;
  };
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === "system") return { code: "unsupported_role", index };
    if (message.role === "tool") {
      if (!group) return { code: "orphan_tool_message", index };
      for (const part of message.content) {
        if (part.type === "tool-result") {
          if (!group.calls.has(part.toolCallId))
            return { code: "orphan_result", index };
          if (group.results.has(part.toolCallId))
            return { code: "duplicate_result", index };
          group.results.set(part.toolCallId, part.output.type);
        } else if (part.type === "tool-approval-response") {
          if (!group.approvals.has(part.approvalId))
            return { code: "orphan_approval_response", index };
          if (group.responses.has(part.approvalId))
            return { code: "duplicate_approval_response", index };
          group.responses.set(part.approvalId, part.approved);
        }
      }
      continue;
    }
    const issue = close();
    if (issue) return issue;
    if (message.role !== "assistant") continue;
    const calls = new Set<string>();
    const approvals = new Map<string, string>();
    for (const part of partsOf(message)) {
      if (part.type === "tool-result")
        return { code: "provider_executed_call", index };
      if (part.type !== "tool-call") continue;
      if (part.providerExecuted)
        return { code: "provider_executed_call", index };
      if (seenCalls.has(part.toolCallId))
        return { code: "duplicate_call_id", index };
      seenCalls.add(part.toolCallId);
      calls.add(part.toolCallId);
    }
    for (const part of partsOf(message)) {
      if (part.type !== "tool-approval-request") continue;
      if (!calls.has(part.toolCallId))
        return { code: "approval_without_call", index };
      if (seenApprovals.has(part.approvalId))
        return { code: "duplicate_approval_id", index };
      seenApprovals.add(part.approvalId);
      approvals.set(part.approvalId, part.toolCallId);
    }
    if (calls.size)
      group = {
        index,
        calls,
        approvals,
        results: new Map(),
        responses: new Map(),
      };
  }
  return close();
}

/**
 * Append the caller's results to a decision's response messages, in proposal order, as one tool
 * message: each approval response followed by its result, and execution-denied for a denial. Every
 * "tool-call" and "approval-request" proposal needs exactly one resolution. The returned messages
 * are a complete exchange that the next decision and compactAgentMessages both accept.
 */
export function pairChatDecisionResults(
  decision: Pick<ChatDecisionSuccess, "decision" | "responseMessages">,
  resolutions: readonly ChatDecisionToolResolution[],
): ModelMessage[] {
  const proposals =
    decision.decision.type === "tool-calls" ? decision.decision.proposals : [];
  if (!proposals.length) throw new ChatDecisionPairingError("no_proposals");
  const proposalFor = new Map(
    proposals.map((proposal) => [proposal.toolCallId, proposal]),
  );
  const resolutionFor = new Map<string, ChatDecisionToolResolution>();
  for (const resolution of resolutions) {
    const id = resolution.toolCallId;
    if (resolutionFor.has(id))
      throw new ChatDecisionPairingError("duplicate_resolution", id);
    const proposal = proposalFor.get(id);
    if (!proposal) throw new ChatDecisionPairingError("unknown_call", id);
    if (proposal.type === "denied" || proposal.type === "invalid")
      throw new ChatDecisionPairingError("already_resolved", id);
    resolutionFor.set(id, resolution);
  }
  const parts: ToolContent = [];
  for (const proposal of proposals) {
    if (proposal.type === "denied" || proposal.type === "invalid") continue;
    const { toolCallId, toolName } = proposal;
    const resolution = resolutionFor.get(toolCallId);
    if (!resolution)
      throw new ChatDecisionPairingError("missing_resolution", toolCallId);
    if (proposal.type === "approval-request") {
      const approval = resolution.approval;
      if (!approval)
        throw new ChatDecisionPairingError("approval_required", toolCallId);
      parts.push({
        type: "tool-approval-response",
        approvalId: proposal.approvalId,
        approved: approval.approved,
        ...(approval.reason ? { reason: approval.reason } : {}),
      });
      if (!approval.approved) {
        if (resolution.output)
          throw new ChatDecisionPairingError("unexpected_output", toolCallId);
        parts.push({
          type: "tool-result",
          toolCallId,
          toolName,
          output: {
            type: "execution-denied",
            ...(approval.reason ? { reason: approval.reason } : {}),
          },
        });
        continue;
      }
    } else if (resolution.approval) {
      throw new ChatDecisionPairingError("unexpected_approval", toolCallId);
    }
    if (!resolution.output)
      throw new ChatDecisionPairingError("output_required", toolCallId);
    parts.push({
      type: "tool-result",
      toolCallId,
      toolName,
      output: resolution.output,
    });
  }
  const messages = [...decision.responseMessages];
  const last = messages.at(-1);
  if (!parts.length) return messages;
  if (last?.role === "tool")
    messages[messages.length - 1] = {
      ...last,
      content: [...last.content, ...parts],
    };
  else messages.push({ role: "tool", content: parts });
  return messages;
}

/**
 * Check an "approval-request" proposal's signature with the secret that signed it, before the
 * caller runs the call it approves. Returns false for a missing or wrong signature.
 */
export async function verifyChatDecisionApproval(
  secret: string | Uint8Array,
  proposal: Pick<
    Extract<ChatDecisionProposal, { type: "approval-request" }>,
    "approvalId" | "toolCallId" | "toolName" | "input" | "signature"
  >,
): Promise<boolean> {
  if (!proposal.signature) return false;
  try {
    return await verifyToolApprovalSignature({
      secret,
      signature: proposal.signature,
      approvalId: proposal.approvalId,
      toolCallId: proposal.toolCallId,
      toolName: proposal.toolName,
      input: proposal.input,
    });
  } catch {
    return false;
  }
}

// Schemas only: the SDK finds nothing to execute or notify, so no call reaches application code.
function schemaOnlyTools(
  tools: ToolSet,
  activeTools: readonly string[] | undefined,
): ToolSet {
  const allowed = activeTools ? new Set(activeTools) : undefined;
  const offered: ToolSet = {};
  for (const [name, definition] of Object.entries(tools)) {
    if (allowed && !allowed.has(name)) continue;
    const source = definition as Record<string, unknown>;
    const type = source.type;
    if (type !== undefined && type !== "function" && type !== "dynamic")
      throw new TypeError(
        `Chat decisions accept only function tools; "${name}" is provider-defined`,
      );
    if (
      source.description !== undefined &&
      typeof source.description !== "string"
    )
      throw new TypeError(
        `Chat decision tool "${name}" needs a string description`,
      );
    if (typeof source.needsApproval === "function")
      throw new TypeError(
        `Chat decision tool "${name}" decides approval in a function; use toolApproval instead`,
      );
    const copy: Record<string, unknown> = { inputSchema: source.inputSchema };
    for (const key of [
      "type",
      "description",
      "strict",
      "inputExamples",
      "providerOptions",
      "metadata",
      "needsApproval",
    ])
      if (source[key] !== undefined) copy[key] = source[key];
    offered[name] = copy as ToolSet[string];
  }
  return offered;
}

// The SDK reads approval responses and results from the last message only.
function mergeToolMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  const merged: ModelMessage[] = [];
  for (const message of messages) {
    const last = merged.at(-1);
    if (message.role === "tool" && last?.role === "tool")
      merged[merged.length - 1] = {
        ...last,
        content: [...last.content, ...message.content],
      };
    else merged.push(message);
  }
  return merged;
}

function hasImageInput(messages: readonly ModelMessage[]): boolean {
  return messages.some(
    (message) =>
      message.role === "user" &&
      partsOf(message).some(
        (part) =>
          part.type === "image" ||
          (part.type === "file" && part.mediaType.startsWith("image/")),
      ),
  );
}

// Each candidate gets its own deadline and records its outcome; routing still decides fallback.
function boundedCandidate(
  candidate: ChatProviderCandidate,
  timeoutMs: number | null,
  attempts: ChatDecisionAttempt[],
  hints: boolean,
): ChatProviderCandidate {
  const model = createLanguageModel(candidate);
  const record = (attempt: Omit<ChatDecisionAttempt, "provider" | "model">) =>
    attempts.push({
      provider: candidate.provider,
      model: candidate.model,
      ...attempt,
    });
  const languageModel: ChatLanguageModel = {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doStream: () => Promise.reject(new Error("Chat decisions do not stream")),
    doGenerate: async (callOptions) => {
      const outer = callOptions.abortSignal;
      const deadline = new AbortController();
      const signal = outer
        ? AbortSignal.any([outer, deadline.signal])
        : deadline.signal;
      const timer =
        timeoutMs && timeoutMs > 0
          ? setTimeout(
              () =>
                deadline.abort(new ChatDecisionAttemptTimeoutError(timeoutMs)),
              timeoutMs,
            )
          : undefined;
      try {
        // A model that ignores the signal still releases the decision at its deadline.
        const result = await withAbort(
          model.doGenerate({ ...callOptions, abortSignal: signal }),
          signal,
        );
        record({ outcome: "responded" });
        return result;
      } catch (error) {
        if (outer?.aborted) {
          record({ outcome: "aborted" });
          throw error;
        }
        const reported: unknown = deadline.signal.aborted
          ? deadline.signal.reason
          : error;
        const retryAfterMs = hints ? providerRetryHint(reported) : undefined;
        record({
          outcome: "failed",
          failure: safeProviderFailureMetadata(
            candidate.provider,
            candidate.model,
            reported,
          ),
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
        throw reported;
      } finally {
        clearTimeout(timer);
      }
    },
  };
  return {
    provider: candidate.provider,
    model: candidate.model,
    ...(candidate.supportsImageInput !== undefined
      ? { supportsImageInput: candidate.supportsImageInput }
      : {}),
    ...(candidate.providerOptions
      ? { providerOptions: candidate.providerOptions }
      : {}),
    ...(candidate.shouldFallback
      ? { shouldFallback: candidate.shouldFallback }
      : {}),
    kind: "language-model",
    languageModel,
  };
}

function decisionUsage(usage: LanguageModelUsage): ChatDecisionUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    cacheReadTokens: usage.inputTokenDetails?.cacheReadTokens,
    cacheWriteTokens: usage.inputTokenDetails?.cacheWriteTokens,
    reasoningTokens: usage.outputTokenDetails?.reasoningTokens,
  };
}

const safeToolName = (name: string) =>
  /^[A-Za-z0-9_.:-]{1,64}$/u.test(name) ? name : "unnamed";

/**
 * Ask the model for one decision: a candidate answer or a list of proposed tool calls, with the
 * assistant message to pair with their results. Nothing is executed. Provider, history and response
 * problems come back as typed failures; only invalid options (no providers, unsupported tools) throw.
 */
export async function generateChatDecision(
  options: ChatDecisionOptions,
): Promise<ChatDecisionResult> {
  if (!options.providers.length)
    throw new Error("No chat provider is configured");
  const maxAttempts = options.maxProviderAttempts;
  if (
    maxAttempts !== undefined &&
    (!Number.isInteger(maxAttempts) || maxAttempts < 1)
  )
    throw new TypeError("maxProviderAttempts must be a positive integer");
  const tools = schemaOnlyTools(options.tools, options.activeTools);
  const attempts: ChatDecisionAttempt[] = [];
  let usage: ChatDecisionUsage | undefined;
  const fail = (failure: ChatDecisionFailure): ChatDecisionFailed => {
    const answered = attempts.find(
      (attempt) => attempt.outcome === "responded",
    );
    return {
      ok: false,
      failure,
      ...(answered
        ? { provider: answered.provider, model: answered.model }
        : {}),
      ...(usage ? { usage } : {}),
      attempts: [...attempts],
    };
  };
  const signal = options.signal;
  if (signal?.aborted) return fail({ kind: "aborted" });
  const issue = validateChatDecisionHistory(options.messages);
  if (issue) return fail({ kind: "invalid_history", issue });
  let candidates = hasImageInput(options.messages)
    ? options.providers.filter(
        (provider) => provider.supportsImageInput === true,
      )
    : [...options.providers];
  if (!candidates.length) return fail({ kind: "image_input_unavailable" });
  if (maxAttempts !== undefined) candidates = candidates.slice(0, maxAttempts);
  const timeoutMs =
    options.attemptTimeoutMs === undefined
      ? CHAT_DECISION_ATTEMPT_TIMEOUT_MS
      : options.attemptTimeoutMs;
  const routed = createRoutedModel(
    candidates.map((candidate) =>
      boundedCandidate(
        candidate,
        timeoutMs,
        attempts,
        options.reportRetryHints === true,
      ),
    ),
    {
      onProviderFailure: options.onProviderFailure,
      createExhaustedError: (failures) => new ProviderChainFailure(failures),
    },
  );
  const defaults = chatStepProviderOptions();
  const providerOptions = {
    ...defaults,
    openai: {
      ...defaults.openai,
      ...(options.promptCacheKey
        ? { promptCacheKey: options.promptCacheKey }
        : {}),
    },
  };
  let result: Awaited<ReturnType<typeof generateText<ToolSet>>>;
  try {
    result = await generateText({
      model: routed.model,
      instructions: options.instructions,
      messages: mergeToolMessages(options.messages),
      tools,
      ...(options.toolChoice ? { toolChoice: options.toolChoice } : {}),
      stopWhen: isStepCount(1),
      maxRetries: 0,
      maxOutputTokens:
        options.maxOutputTokens === null
          ? undefined
          : (options.maxOutputTokens ?? CHAT_MAX_OUTPUT_TOKENS),
      providerOptions,
      ...(signal ? { abortSignal: signal } : {}),
      ...(options.telemetry ? { telemetry: options.telemetry } : {}),
      ...(options.toolApproval !== undefined
        ? { toolApproval: options.toolApproval }
        : {}),
      ...(options.toolApprovalSecret !== undefined
        ? { experimental_toolApprovalSecret: options.toolApprovalSecret }
        : {}),
      // Runs before the SDK checks the response, so a refused response still reports its usage.
      onLanguageModelCallEnd: (event) => {
        usage = decisionUsage(event.usage);
      },
    });
  } catch (error) {
    if (signal?.aborted) return fail({ kind: "aborted" });
    if (error instanceof ProviderChainFailure)
      return fail({ kind: "provider_failed", failures: error.failures });
    if (ToolChoiceViolationError.isInstance(error))
      return fail({ kind: "tool_choice_violation" });
    return fail({
      kind: "error",
      errorClass: safeProviderFailureMetadata("", "", error).errorClass,
    });
  }
  if (signal?.aborted) return fail({ kind: "aborted" });
  const step = result.steps[0];
  if (result.steps.length !== 1 || !step)
    return fail({ kind: "error", errorClass: "UnexpectedStepCount" });
  usage = decisionUsage(step.usage);
  const executed = new Set<string>();
  for (const part of step.content) {
    if (
      (part.type === "tool-call" ||
        part.type === "tool-result" ||
        part.type === "tool-error") &&
      part.providerExecuted
    )
      executed.add(safeToolName(part.toolName));
    if (
      (part.type === "tool-approval-request" ||
        part.type === "tool-approval-response") &&
      part.toolCall.providerExecuted
    )
      executed.add(safeToolName(part.toolCall.toolName));
  }
  if (executed.size)
    return fail({ kind: "provider_executed_tool", toolNames: [...executed] });
  const finishReason = step.finishReason;
  if (finishReason !== "stop" && finishReason !== "tool-calls")
    return fail({ kind: "incomplete", finishReason });
  const calls = step.toolCalls;
  const answered = attempts.find((attempt) => attempt.outcome === "responded");
  const success = (decision: ChatDecision): ChatDecisionSuccess => ({
    ok: true,
    decision,
    responseMessages: step.response.messages,
    finishReason,
    provider: answered?.provider ?? routed.selected().provider,
    model: answered?.model ?? routed.selected().model,
    usage: usage!,
    attempts: [...attempts],
  });
  const text = step.text.trim();
  if (!calls.length) {
    if (finishReason !== "stop")
      return fail({ kind: "incomplete", finishReason });
    if (!text) return fail({ kind: "empty" });
    return success({ type: "answer", text });
  }
  if (options.toolChoice === "none")
    return fail({ kind: "tool_choice_violation" });
  const requests = new Map<
    string,
    Extract<(typeof step.content)[number], { type: "tool-approval-request" }>
  >();
  const responses = new Map<
    string,
    Extract<(typeof step.content)[number], { type: "tool-approval-response" }>
  >();
  for (const part of step.content) {
    if (part.type === "tool-approval-request")
      requests.set(part.toolCall.toolCallId, part);
    if (part.type === "tool-approval-response")
      responses.set(part.toolCall.toolCallId, part);
  }
  const proposals: ChatDecisionProposal[] = [];
  for (const call of calls) {
    const base = {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: call.input,
    };
    if (call.invalid) {
      proposals.push({
        type: "invalid",
        ...base,
        error: NoSuchToolError.isInstance(call.error)
          ? "unknown_tool"
          : InvalidToolInputError.isInstance(call.error)
            ? "invalid_input"
            : "invalid_call",
      });
      continue;
    }
    const request = requests.get(call.toolCallId);
    if (!request) {
      proposals.push({ type: "tool-call", ...base });
      continue;
    }
    const signature = request.signature ? { signature: request.signature } : {};
    if (!request.isAutomatic) {
      proposals.push({
        type: "approval-request",
        ...base,
        approvalId: request.approvalId,
        ...signature,
        ...(request.reason ? { reason: request.reason } : {}),
      });
      continue;
    }
    const response = responses.get(call.toolCallId);
    const reason = response?.reason ? { reason: response.reason } : {};
    if (response?.approved === true)
      proposals.push({
        type: "tool-call",
        ...base,
        approval: {
          approvalId: request.approvalId,
          automatic: true,
          ...reason,
          ...signature,
        },
      });
    else
      proposals.push({
        type: "denied",
        ...base,
        approvalId: request.approvalId,
        ...signature,
        ...reason,
      });
  }
  return success({ type: "tool-calls", text, proposals });
}
