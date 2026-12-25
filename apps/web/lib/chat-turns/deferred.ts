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
  /** One call at a time, in the order the model made them, together with every other serial tool: a
   * step can write a file and share it. Once one is put off, so are the rest. */
  serial?: boolean;
  /** As ChatToolExtension.privateResults. */
  privateResults?: ChatToolExtension["privateResults"];
  /** What the step shows of a call. */
  describe?: (input: unknown) => string;
  /** Whether a call may run now, or its owner is asked first. Asked before every call. */
  consent?: () => Promise<"run" | "ask" | { error: string }>;
  /** The most time this call can take, with everything it does before and after the work itself. */
  needsMs: (input: unknown) => number;
  /** What two calls that do the same have in common. Then a call that is put off is saved with the
   * number of such calls before it in its step, because those may run on another host. */
  same?: (input: unknown) => string | null;
  /** Must have stopped by `deadlineAt`. A call may run again if its host is lost. */
  run: (
    input: unknown,
    context: { callId: string; signal: AbortSignal; deadlineAt: number; occurrence?: number },
  ) => Promise<unknown>;
};

export const TOO_LONG_ERROR =
  "This call needs more time than one call may take. Split the work into shorter calls.";
/** Stands in the saved step until the call has run. No model call sees it. */
export const DEFERRED_RESULT = { deferred: true } as const;

const fits = (needsMs: number, deadlineAt: number) =>
  Date.now() + needsMs <= deadlineAt;

export const CANNOT_ASK_ERROR =
  "The user would have to allow this first and cannot be asked now, so it was not done.";

export function deferrableExtension(
  tools: readonly DeferrableTool[],
  onDefer: (call: DeferredCall) => void,
  /** Puts a call to its owner. Absent when nobody can be asked. */
  onAsk?: (call: DeferredCall) => void,
): ChatToolExtension {
  const named = new Map(tools.map((item) => [item.name, item]));
  return {
    toolNames: tools.map(({ name }) => name),
    ...(tools[0]?.privateResults ? { privateResults: tools[0].privateResults } : {}),
    describeInput: (name, input) => named.get(name)?.describe?.(input) ?? "",
    createTools: ({ signal, deadlineAt = Infinity, requestPause }) => {
      let before: Promise<unknown> = Promise.resolve();
      let putOff = false;
      return Object.fromEntries(
        tools.map((item) => {
          const execute = async (input: unknown, callId: string) => {
            const call = { callId, tool: item.name, input };
            const needsMs = item.needsMs(input);
            if (needsMs > MAX_DEFERRED_MS) return { error: TOO_LONG_ERROR };
            const later = () => {
              if (!requestPause?.("defer")) return { error: TOO_LONG_ERROR };
              putOff ||= Boolean(item.serial);
              onDefer(call);
              return DEFERRED_RESULT;
            };
            if (item.serial && putOff) return later();
            const consent = (await item.consent?.()) ?? "run";
            if (typeof consent === "object") return consent;
            if (consent === "ask") {
              if (!onAsk || !requestPause?.("owner")) return { error: CANNOT_ASK_ERROR };
              onAsk(call);
              // The calls after it wait for the same answer.
              putOff ||= Boolean(item.serial);
              return DEFERRED_RESULT;
            }
            return fits(needsMs, deadlineAt)
              ? item.run(input, { callId, signal, deadlineAt })
              : later();
          };
          return [
            item.name,
            tool({
              description: item.description,
              inputSchema: item.inputSchema,
              execute: (input: unknown, { toolCallId }) => {
                if (!item.serial) return execute(input, toolCallId);
                const done = before.then(() => {
                  signal.throwIfAborted();
                  return execute(input, toolCallId);
                });
                before = done.catch(() => {});
                return done;
              },
            }),
          ];
        }),
      ) as ToolSet;
    },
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
    /** Takes the right to run it, once nothing else stands in the way. A result means that there is none. */
    claim?: () => Promise<{ result: unknown } | null>;
  },
): Promise<{ result: unknown } | "later"> {
  const item = tools.find(({ name }) => name === call.tool);
  if (!item || !(await host.mayDispatch()))
    return { result: { error: NOT_PERMITTED_ERROR } };
  if (!fits(item.needsMs(call.input), host.deadlineAt))
    return host.used ? "later" : { result: { error: TOO_LONG_ERROR } };
  // Whoever had to be asked has answered by now, so anything but yes is no.
  const consent = (await item.consent?.()) ?? "run";
  if (consent !== "run")
    return { result: consent === "ask" ? { error: CANNOT_ASK_ERROR } : consent };
  const without = await host.claim?.();
  if (without) return without;
  try {
    const { signal, deadlineAt } = host;
    return { result: await item.run(call.input, {
        callId: call.callId,
        signal,
        deadlineAt,
        ...(call.occurrence === undefined ? {} : { occurrence: call.occurrence }),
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

/** The calls of one step start together, so they defer in any order. Run them as the model wrote them,
 * each knowing how many calls like it the step made before. `messages` is that step. */
export function inCallOrder(
  calls: readonly DeferredCall[],
  messages: readonly ModelMessage[],
  tools: readonly Pick<DeferrableTool, "name" | "same">[],
): DeferredCall[] {
  const made = messages.flatMap(({ role, content }) =>
    role === "assistant" && Array.isArray(content)
      ? content.flatMap((part) =>
          part.type === "tool-call" ? [{ callId: part.toolCallId, tool: part.toolName, input: part.input as unknown }] : [])
      : [],
  );
  const place = (callId: string) => made.findIndex((call) => call.callId === callId);
  return [...calls]
    .sort((a, b) => place(a.callId) - place(b.callId))
    .map((call) => {
      const same = tools.find(({ name }) => name === call.tool)?.same;
      const key = same?.(call.input) ?? null;
      if (!same || key === null) return call;
      const before = made.slice(0, Math.max(0, place(call.callId)));
      return {
        ...call,
        occurrence: before.filter(({ tool, input }) => tool === call.tool && same(input) === key).length,
      };
    });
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
