import type { ScriptedStep } from "./case-schema";
import { normalizeRunText } from "./durable/trace";

/** Fixed reasoning allowance per call, matching `lib/chat-runs/test-worker.ts`. */
export const REASONING_TOKENS = 1024;

/** Interval for per-case memory sampling in `harness.ts`. */
export const MEMORY_SAMPLE_INTERVAL_MS = 20;

export type TokenUsage = {
  input: number;
  output: number;
};

export type MemoryPeakDelta = {
  heapPeakDeltaBytes: number;
  rssPeakDeltaBytes: number;
};

export type MemorySampler = {
  /** Takes a final sample, clears the interval, and returns peak deltas floored at 0. */
  stop: () => MemoryPeakDelta;
};

const SIZE_FIELD = /((\\*)"(?:size|bytes|byteLength)\2"\s*:\s*)\d+/g;

/**
 * Rewrites numeric `size`, `bytes` and `byteLength` JSON values to 0, both at top level and
 * inside escaped JSON strings (such as `create_file` results carrying a PDF's byte length).
 */
export function normalizeSizes(text: string): string {
  return text.replace(SIZE_FIELD, (_match, prefix: string) => `${prefix}0`);
}

/** Normalizes a serialized request so UUIDs, timestamps, their dates and file sizes stay constant. */
export function normalizeRequestText(text: string): string {
  return normalizeSizes(normalizeRunText(text));
}

function jsonBytes(value: unknown, normalize: boolean): number {
  const json = JSON.stringify(value);
  if (json === undefined) return 0;
  return Buffer.byteLength(normalize ? normalizeRequestText(json) : json);
}

/**
 * Byte-based token proxy matching `proxyTokens` (`lib/chat-runs/test-worker.ts`):
 * ⌈(prompt + tools bytes) / 4⌉ input tokens, ⌈output bytes / 4⌉ + 1,024 output tokens.
 */
export function proxyUsage(
  call: { prompt: unknown; tools?: unknown },
  output: unknown,
  options: { normalizeRequest?: boolean } = {},
): TokenUsage {
  const normalize = options.normalizeRequest ?? false;
  return {
    input: Math.ceil(
      (jsonBytes(call.prompt, normalize) + jsonBytes(call.tools, normalize)) /
        4,
    ),
    output: Math.ceil(jsonBytes(output, false) / 4) + REASONING_TOKENS,
  };
}

/**
 * Token proxy for one Responses API replay call:
 * - input: ⌈normalized bytes of `{ instructions, input, tools }` / 4⌉
 * - output: ⌈bytes of `{ text, tool_calls }` / 4⌉ + 1,024
 */
export function replayCallTokens(
  body: Record<string, unknown> | null,
  step: Pick<ScriptedStep, "text" | "tool_calls">,
): TokenUsage {
  return proxyUsage(
    {
      prompt: {
        instructions: body?.instructions,
        input: body?.input,
        tools: body?.tools,
      },
    },
    {
      text: step.text,
      tool_calls: step.tool_calls,
    },
    { normalizeRequest: true },
  );
}

/** Samples `process.memoryUsage()` on an unref'd interval and returns peak deltas floored at 0. */
export function startMemorySampler(
  intervalMs = MEMORY_SAMPLE_INTERVAL_MS,
): MemorySampler {
  const baseline = process.memoryUsage();
  let peakHeap = baseline.heapUsed;
  let peakRss = baseline.rss;
  let stopped = false;

  const sample = () => {
    const current = process.memoryUsage();
    if (current.heapUsed > peakHeap) peakHeap = current.heapUsed;
    if (current.rss > peakRss) peakRss = current.rss;
  };

  const timer = setInterval(sample, intervalMs);
  timer.unref?.();

  return {
    stop: () => {
      if (!stopped) {
        stopped = true;
        clearInterval(timer);
        sample();
      }
      return {
        heapPeakDeltaBytes: Math.max(0, peakHeap - baseline.heapUsed),
        rssPeakDeltaBytes: Math.max(0, peakRss - baseline.rss),
      };
    },
  };
}
