import type { ToolSet } from "ai";
import type { ChatToolExtension } from "@repo/chat-engine/chat";
import { canonicalDigest } from "@/lib/chat-runs/store";
import { isContractWriteToolName } from "@/lib/chat-approval";
import { TURN_LIMITS } from "@/lib/chat-turns/limits";

export const ALREADY_DONE_ERROR =
  "This exact call was already made several times. Use its earlier result, or change the input.";
export const NOT_PERMITTED_ERROR =
  "This tool can no longer run in this reply. Answer with what you have.";

const MAX_COUNTED_CALLS = 200;

/**
 * Being on the menu gives no permission. Before each call of SignLoop's own tools this asks again
 * whether the host still holds the turn and the owner still has it, and refuses a call repeated
 * with the same input. Outbound tools go through turnOutboundPolicy instead.
 */
export function guardTools(input: {
  mayDispatch: () => Promise<boolean>;
  /** Shared with the checkpoint, so a repeat counts across segments. */
  calls: Record<string, number>;
  /** Refuses a call that is long work its owner has not started. */
  mayStart?: (name: string) => string | null;
}) {
  const refuse = async (name: string, value: unknown) => {
    if (!(await input.mayDispatch())) return NOT_PERMITTED_ERROR;
    const key = canonicalDigest([name, value]).slice(0, 16);
    const made = input.calls[key] ?? 0;
    if (made >= TURN_LIMITS.identicalCalls) return ALREADY_DONE_ERROR;
    const early = input.mayStart?.(name);
    if (early) return early;
    if (made || Object.keys(input.calls).length < MAX_COUNTED_CALLS)
      input.calls[key] = made + 1;
    return null;
  };
  // One check after another, so calls of one step reach their tools in the order the model made them.
  let last: Promise<unknown> = Promise.resolve();
  const refuseInOrder = (name: string, value: unknown) => {
    const next = last.then(() => refuse(name, value));
    last = next.catch(() => {});
    return next;
  };
  return (extension: ChatToolExtension): ChatToolExtension => {
    const { createTools } = extension;
    if (!createTools) return extension;
    return {
      ...extension,
      createTools: (context) => {
        const guarded: ToolSet = {};
        for (const [name, definition] of Object.entries(createTools(context))) {
          const { execute } = definition;
          // A contract change is only made by chat-turns/execute.ts, from the owner's saved approval.
          if (isContractWriteToolName(name)) {
            guarded[name] = {
              ...definition,
              execute: async () => ({ error: NOT_PERMITTED_ERROR }),
            } as typeof definition;
            continue;
          }
          guarded[name] = execute
            ? ({
                ...definition,
                execute: async (value: never, options: never) => {
                  const error = await refuseInOrder(name, value);
                  return error ? { error } : execute(value, options);
                },
              } as typeof definition)
            : definition;
        }
        return guarded;
      },
    };
  };
}
