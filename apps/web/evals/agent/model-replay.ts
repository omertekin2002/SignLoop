import { OPENROUTER_MODELS } from "@/lib/model-settings";
import { REPLAY_BASE_URL, ReplayViolation } from "../transport";
import { REPLAY_MODEL } from "../harness";
import type { AgentProfile, ScriptedStep } from "./case-schema";
import { replayCallTokens, type TokenUsage } from "./usage";

/**
 * A scripted chat model behind the streaming Responses API, the protocol the chat engine's
 * `@ai-sdk/openai` provider speaks. Each request gets the next scripted step as server-sent
 * events: text, function calls, or both. Like the analysis tier's transport it performs no I/O,
 * refuses every other URL, and records violations, which fail the run instead of being scored.
 */

const RESPONSES_URL = `${REPLAY_BASE_URL}/responses`;
/** The simulated fallback provider, standing where the OpenRouter chain would. */
export const FALLBACK_REPLAY_BASE_URL = "https://openrouter.replay.invalid/api/v1";
const FALLBACK_RESPONSES_URL = `${FALLBACK_REPLAY_BASE_URL}/responses`;
const FIXED_CREATED_AT = 1_767_225_600; // 2026-01-01T00:00:00Z

export type ModelCall = {
  index: number;
  url: string;
  body: Record<string, unknown> | null;
  /** Which simulated provider the request went to; null for any other address. */
  endpoint: "primary" | "fallback" | null;
  model: string | null;
  /** Names of the function tools the request offered. */
  tools: string[];
  /** Every string in the request's input (messages, tool calls, tool outputs), in order. */
  inputStrings: string[];
  /** Characters in the request body, and in its tool definitions alone. */
  requestCharacters: number;
  toolDefinitionCharacters: number;
  /** Normalized token proxy for a completed streamed step; null for refused or failed calls. */
  tokens: TokenUsage | null;
  /** The step this call was answered with; null when the call was refused. */
  served: ScriptedStep | null;
};

/** Answers a request that is not a model call (such as the frozen page reader), or returns null. */
export type ReplayRoute = (
  url: string,
  method: string,
) => Response | null | Promise<Response | null>;

export type ModelReplayOptions = {
  /** Profile-specific tool offers in step expectations apply under this profile. */
  profile?: AgentProfile;
  /** Accept requests to the simulated fallback provider, as a configured OpenRouter chain sends. */
  fallback?: boolean;
  routes?: readonly ReplayRoute[];
};

type FetchInput = Parameters<typeof fetch>[0];

function requestUrl(input: FetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** String leaves of a JSON value, depth first. Tool outputs are JSON text inside one leaf. */
export function stringLeaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringLeaves);
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(stringLeaves);
  }
  return [];
}

function offeredTools(body: Record<string, unknown> | null): string[] {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  return tools.flatMap((tool) =>
    tool !== null &&
    typeof tool === "object" &&
    typeof (tool as { name?: unknown }).name === "string"
      ? [(tool as { name: string }).name]
      : [],
  );
}

/** The events of one streamed response: the text message first, then each function call. */
export function streamedStepEvents(
  step: ScriptedStep,
  index: number,
  tokens: TokenUsage = replayCallTokens(null, step),
): Record<string, unknown>[] {
  const id = `resp_eval_${index}`;
  const response = {
    id,
    object: "response",
    created_at: FIXED_CREATED_AT,
    model: REPLAY_MODEL,
  };
  const events: Record<string, unknown>[] = [
    {
      type: "response.created",
      response: { ...response, status: "in_progress" },
    },
  ];
  let outputIndex = 0;
  if (step.text !== undefined) {
    const itemId = `msg_eval_${index}`;
    events.push({
      type: "response.output_item.added",
      output_index: outputIndex,
      item: {
        type: "message",
        id: itemId,
        role: "assistant",
        status: "in_progress",
        content: [],
      },
    });
    // Line by line, so the pipeline streams deltas rather than one chunk.
    for (const delta of step.text.match(/[^\n]*\n?/g)!.filter(Boolean)) {
      events.push({
        type: "response.output_text.delta",
        item_id: itemId,
        output_index: outputIndex,
        content_index: 0,
        delta,
      });
    }
    events.push({
      type: "response.output_item.done",
      output_index: outputIndex,
      item: {
        type: "message",
        id: itemId,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: step.text, annotations: [] }],
      },
    });
    outputIndex += 1;
  }
  for (const [callIndex, call] of (step.tool_calls ?? []).entries()) {
    const itemId = `fc_eval_${index}_${callIndex}`;
    const callId = `call_eval_${index}_${callIndex}`;
    const args = JSON.stringify(call.input);
    events.push(
      {
        type: "response.output_item.added",
        output_index: outputIndex,
        item: {
          type: "function_call",
          id: itemId,
          call_id: callId,
          name: call.name,
          arguments: "",
        },
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: itemId,
        output_index: outputIndex,
        delta: args,
      },
      {
        type: "response.output_item.done",
        output_index: outputIndex,
        item: {
          type: "function_call",
          id: itemId,
          call_id: callId,
          name: call.name,
          arguments: args,
          status: "completed",
        },
      },
    );
    outputIndex += 1;
  }
  events.push({
    type: "response.completed",
    response: {
      ...response,
      status: "completed",
      incomplete_details: null,
      usage: {
        input_tokens: tokens.input,
        output_tokens: tokens.output,
        total_tokens: tokens.input + tokens.output,
      },
    },
  });
  return events;
}

function eventStream(events: readonly Record<string, unknown>[]): string {
  return events
    .map(
      (event, sequence) =>
        `event: ${String(event.type)}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence })}\n\n`,
    )
    .join("");
}

/** Problems with serving `step` for this request; empty when the request is the one it expects. */
function expectationProblems(
  step: ScriptedStep,
  call: ModelCall,
  profile: AgentProfile,
): string[] {
  const problems: string[] = [];
  const offered = new Set(call.tools);
  const input = call.inputStrings.join("\n");
  const profiled = step.expect?.profiles?.[profile];
  for (const name of [
    ...(step.expect?.tools_include ?? []),
    ...(profiled?.tools_include ?? []),
  ]) {
    if (!offered.has(name)) problems.push(`does not offer ${name}`);
  }
  for (const name of [
    ...(step.expect?.tools_exclude ?? []),
    ...(profiled?.tools_exclude ?? []),
  ]) {
    if (offered.has(name)) problems.push(`offers ${name}`);
  }
  for (const text of step.expect?.input_includes ?? []) {
    if (!input.includes(text))
      problems.push(`input lacks ${JSON.stringify(text)}`);
  }
  // A scripted call to a tool the request did not offer could never happen; the script is stale.
  for (const toolCall of step.tool_calls ?? []) {
    if (!offered.has(toolCall.name)) {
      problems.push(
        `step calls ${toolCall.name}, which the request does not offer`,
      );
    }
  }
  return problems;
}

export function createModelReplay(
  steps: readonly ScriptedStep[],
  options: ModelReplayOptions = {},
) {
  const profile = options.profile ?? "baseline";
  const calls: ModelCall[] = [];
  const violations: string[] = [];
  let cursor = 0;

  const refuse = (message: string): never => {
    violations.push(message);
    throw new ReplayViolation(message);
  };

  const replayFetch = async (
    input: FetchInput,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = requestUrl(input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    for (const route of options.routes ?? []) {
      const answered = await route(url, method);
      if (answered) return answered;
    }
    const rawBody =
      typeof init?.body === "string"
        ? init.body
        : input instanceof Request
          ? await input.clone().text()
          : null;
    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = rawBody ? JSON.parse(rawBody) : null;
      body =
        parsed !== null && typeof parsed === "object"
          ? (parsed as Record<string, unknown>)
          : null;
    } catch {
      body = null;
    }
    const endpoint =
      url === RESPONSES_URL
        ? "primary"
        : url === FALLBACK_RESPONSES_URL && options.fallback
          ? "fallback"
          : null;
    const call: ModelCall = {
      index: calls.length,
      url,
      body,
      endpoint,
      model: typeof body?.model === "string" ? body.model : null,
      tools: offeredTools(body),
      inputStrings: stringLeaves([
        body?.instructions ?? null,
        body?.input ?? null,
      ]),
      requestCharacters: rawBody?.length ?? 0,
      toolDefinitionCharacters: JSON.stringify(body?.tools ?? []).length,
      tokens: null,
      served: null,
    };
    calls.push(call);

    if (!endpoint || method !== "POST") {
      return refuse(`Blocked unrecorded request: ${method} ${url}`);
    }
    const models: readonly string[] =
      endpoint === "primary" ? [REPLAY_MODEL] : OPENROUTER_MODELS;
    if (!body || !models.includes(String(body.model))) {
      return refuse(
        `Call ${call.index + 1} asked ${endpoint} for model ${String(body?.model)}`,
      );
    }
    if (body.stream !== true) {
      return refuse(`Call ${call.index + 1} is not a streamed chat request`);
    }
    const step = steps[cursor];
    if (!step) {
      return refuse(
        `No scripted step for call ${call.index + 1} (${steps.length} scripted)`,
      );
    }
    const problems = expectationProblems(step, call, profile);
    if (problems.length) {
      return refuse(
        `Call ${call.index + 1} no longer matches step ${cursor + 1}: ${problems.join("; ")}`,
      );
    }
    cursor += 1;
    call.served = step;
    if (step.fail) {
      return new Response(
        JSON.stringify({
          error: {
            message: "Simulated provider failure",
            type: "server_error",
            code: null,
          },
        }),
        {
          status: step.fail.status,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    const tokens = replayCallTokens(body, step);
    call.tokens = tokens;
    return new Response(
      eventStream(streamedStepEvents(step, call.index, tokens)),
      {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      },
    );
  };

  return {
    fetch: replayFetch as typeof fetch,
    calls,
    violations,
    /** Scripted steps no request asked for. */
    unusedSteps: () => steps.length - cursor,
  };
}
