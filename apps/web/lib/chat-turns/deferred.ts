import { tool, type ModelMessage, type ToolSet } from "ai";
import type { z } from "zod";
import type { ChatToolExtension } from "@repo/chat-engine/chat";
import { NOT_PERMITTED_ERROR } from "@/lib/turn-tools/grants";
import { MAX_DEFERRED_MS } from "./limits";
import type { DeferredCall } from "./types";

// Tool calls that need more time than their host has left. Such a call does not start: the turn is
// saved after the step that made it, and a fresh host runs it before the next model call, so the model
// only ever sees the real result.

export type DeferrableTool = {
  name: string;
  description: string;
  inputSchema: z.ZodType;
  /** The most time this call can take, with everything it does before and after the work itself. */
  needsMs: (input: unknown) => number;
  /** Must have stopped by `deadlineAt`. A call may run again if its host is lost. */
  run: (
    input: unknown,
    context: { callId: string; signal: AbortSignal; deadlineAt: number },
  ) => Promise<unknown>;
};

export const TOO_LONG_ERROR =
  "This call needs more time than one call may take. Split the work into shorter calls.";
/** Stands in the saved step until the call has run. No model call sees it. */
export const DEFERRED_RESULT = { deferred: true } as const;

const fits = (needsMs: number, deadlineAt: number) =>
  Date.now() + needsMs <= deadlineAt;

export function deferrableExtension(
  tools: readonly DeferrableTool[],
  onDefer: (call: DeferredCall) => void,
): ChatToolExtension {
  return {
    toolNames: tools.map(({ name }) => name),
    createTools: ({ signal, deadlineAt = Infinity, requestPause }) =>
      Object.fromEntries(
        tools.map((item) => [
          item.name,
          tool({
            description: item.description,
            inputSchema: item.inputSchema,
            execute: async (input: unknown, { toolCallId: callId }) => {
              const needsMs = item.needsMs(input);
              if (needsMs > MAX_DEFERRED_MS) return { error: TOO_LONG_ERROR };
              if (fits(needsMs, deadlineAt))
                return item.run(input, { callId, signal, deadlineAt });
              if (!requestPause?.("defer")) return { error: TOO_LONG_ERROR };
              onDefer({ callId, tool: item.name, input });
              return DEFERRED_RESULT;
            },
          }),
        ]),
      ) as ToolSet,
  };
}

/**
 * Run one deferred call on its new host. `later` means that it does not fit because this host already
 * ran another one, so it needs a host of its own. A call that a fresh host has no room for either is
 * answered with an error instead of being deferred forever.
 */
export async function runDeferred(
  tools: readonly DeferrableTool[],
  call: DeferredCall,
  host: {
    signal: AbortSignal;
    deadlineAt: number;
    /** This host has already run a deferred call. */
    used: boolean;
    mayDispatch: () => Promise<boolean>;
  },
): Promise<{ result: unknown } | "later"> {
  const item = tools.find(({ name }) => name === call.tool);
  if (!item || !(await host.mayDispatch()))
    return { result: { error: NOT_PERMITTED_ERROR } };
  if (!fits(item.needsMs(call.input), host.deadlineAt))
    return host.used ? "later" : { result: { error: TOO_LONG_ERROR } };
  try {
    const { signal, deadlineAt } = host;
    return { result: await item.run(call.input, {
        callId: call.callId,
        signal,
        deadlineAt,
      }) };
  } catch (error) {
    // The host was stopped or ran out of time; that is not the call's own failure.
    host.signal.throwIfAborted();
    console.error("Deferred call failed", {
      name: error instanceof Error ? error.name : "unknown",
    });
    return { result: { error: "This call failed." } };
  }
}

/** The calls of one step start together, so they defer in any order. Run them as the model wrote them. */
export function inCallOrder(
  calls: readonly DeferredCall[],
  messages: readonly ModelMessage[],
): DeferredCall[] {
  const order = messages.flatMap(({ role, content }) =>
    role === "assistant" && Array.isArray(content)
      ? content.flatMap((part) => (part.type === "tool-call" ? [part.toolCallId] : []))
      : [],
  );
  return [...calls].sort(
    (a, b) => order.indexOf(a.callId) - order.indexOf(b.callId),
  );
}

/** `messages` with the call's result in place of its placeholder. */
export const withResult = (
  messages: readonly ModelMessage[],
  callId: string,
  result: unknown,
): ModelMessage[] =>
  messages.map((message) =>
    message.role === "tool"
      ? {
          ...message,
          content: message.content.map((part) =>
            part.type === "tool-result" && part.toolCallId === callId
              ? { ...part, output: { type: "json" as const, value: (result ?? null) as never } }
              : part,
          ),
        }
      : message,
  );
