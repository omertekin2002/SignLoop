import { tracingChannel } from "node:diagnostics_channel";
import { registerTelemetry, type Telemetry } from "ai";

// A probe for tests: what an AI SDK telemetry integration and the SDK's tracing channel receive.

/** Every lifecycle hook ai@7 calls on an integration (`Telemetry` in its types). */
const HOOKS = [
  "onStart",
  "onStepStart",
  "onLanguageModelCallStart",
  "onLanguageModelCallEnd",
  "onToolExecutionStart",
  "onToolExecutionEnd",
  "onStepEnd",
  "onStepFinish",
  "onObjectStepStart",
  "onObjectStepEnd",
  "onEmbedStart",
  "onEmbedEnd",
  "onRerankStart",
  "onRerankEnd",
  "onEnd",
  "onAbort",
  "onError",
] as const satisfies readonly (keyof Telemetry)[];

/** Where ai@7 publishes a traced call's events to diagnostics subscribers. */
const TRACING_CHANNEL = "ai:telemetry";

export type TelemetryRecord = { hook: string; event: unknown };

/** An event as JSON, with error text, typed arrays, maps and sets kept and cycles dropped. */
function serialize(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(value, (_key, item: unknown) => {
        if (typeof item === "bigint") return String(item);
        if (typeof item === "function" || typeof item === "symbol")
          return undefined;
        if (item instanceof Error)
          return { name: item.name, message: item.message, stack: item.stack };
        if (ArrayBuffer.isView(item))
          return Buffer.from(
            item.buffer,
            item.byteOffset,
            item.byteLength,
          ).toString("utf8");
        if (item instanceof Map) return [...item];
        if (item instanceof Set) return [...item];
        if (item && typeof item === "object") {
          if (seen.has(item)) return undefined;
          seen.add(item);
        }
        return item;
      }) ?? ""
    );
  } catch (error) {
    return String(error);
  }
}

/**
 * Register a global integration that records every event the SDK hands it, as instrumentation.ts
 * registers Langfuse's when its keys are set, and subscribe to the SDK's tracing channel. Call
 * `restore` afterwards: it removes both and leaves the global integrations as they were.
 */
export function recordTelemetry() {
  const records: TelemetryRecord[] = [];
  const record = (hook: string) => (event: unknown) => {
    records.push({ hook, event });
  };
  const integration = {
    ...Object.fromEntries(HOOKS.map((hook) => [hook, record(hook)])),
    executeLanguageModelCall: <T>(options: {
      execute: () => PromiseLike<T>;
    }) => {
      record("executeLanguageModelCall")(options);
      return options.execute();
    },
    executeTool: <T>(options: { execute: () => PromiseLike<T> }) => {
      record("executeTool")(options);
      return options.execute();
    },
  } as Telemetry;
  const channel = tracingChannel(TRACING_CHANNEL);
  const subscribers = {
    start: record("channel.start"),
    end: record("channel.end"),
    asyncStart: record("channel.asyncStart"),
    asyncEnd: record("channel.asyncEnd"),
    error: record("channel.error"),
  };
  const registered = globalThis.AI_SDK_TELEMETRY_INTEGRATIONS !== undefined;
  registerTelemetry(integration);
  channel.subscribe(subscribers);
  return {
    records,
    /** The hooks and channel events that ran, in order. */
    hooks: () => records.map((r) => r.hook),
    /** Those of `texts` that appear in any recorded event. */
    leaked: (texts: readonly string[]) => {
      const recorded = records.map((r) => serialize(r.event));
      return texts.filter((text) => recorded.some((r) => r.includes(text)));
    },
    restore() {
      channel.unsubscribe(subscribers);
      const integrations = globalThis.AI_SDK_TELEMETRY_INTEGRATIONS ?? [];
      const index = integrations.indexOf(integration);
      if (index >= 0) integrations.splice(index, 1);
      if (!registered) globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = undefined;
    },
  };
}
