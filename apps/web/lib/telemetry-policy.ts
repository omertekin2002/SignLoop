import type { TelemetryOptions } from "ai";

// Every AI SDK model call passes one of these. An unset option is not "off": ai@7 then reports the
// call to every integration registered with registerTelemetry, such as the Langfuse one that
// instrumentation.ts registers when its keys are set, which records inputs and outputs by default.

/** AI traces can contain tool arguments as well as prompts. Require explicit content opt-in. */
export function chatTelemetryOptions(allowed = true) {
  const enabled = allowed && process.env.LANGFUSE_RECORD_CONTENT === "true";
  return {
    functionId: "chat",
    isEnabled: enabled,
    recordInputs: enabled,
    recordOutputs: enabled,
  };
}

/**
 * Every durable-task model call (decisions, the independent review, researchers) is traced
 * nowhere, whatever LANGFUSE_RECORD_CONTENT says. Its prompt holds the owner's request, selected
 * documents, captured pages, contract text and tool results, and its response can carry signed
 * approval requests. A finished task's request, answer and kept tool results become chat history,
 * so a later saved-chat turn that replays them is traced under chatTelemetryOptions instead.
 *
 * Telemetry is disabled rather than reduced to spans without inputs and outputs, because ai@7
 * still hands each integration the call's full events (instructions, messages, tool definitions
 * and the response) and leaves those flags to the integration, @ai-sdk/otel still records error
 * messages and stacks, and the SDK publishes the events to subscribers of its "ai:telemetry"
 * tracing channel. `isEnabled: false` is the only setting under which none of that happens, and
 * the empty `integrations` would still keep the global ones away from the call if a later SDK
 * ignored it. The run's ledger (chat_run_attempts) still records each operation's model calls,
 * tokens, outcome and duration, without content.
 */
export function taskTelemetryOptions(): TelemetryOptions {
  return {
    functionId: "task",
    isEnabled: false,
    recordInputs: false,
    recordOutputs: false,
    integrations: [],
  };
}
