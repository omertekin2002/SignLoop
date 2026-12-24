import { tool, type ToolSet } from "ai";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { ChatToolContext } from "@repo/chat-engine/chat";
import { TURN_LIMITS } from "../chat-turns/limits";
import { ALREADY_DONE_ERROR, guardTools, NOT_PERMITTED_ERROR } from "./grants";

function guarded(mayDispatch: () => Promise<boolean>, calls: Record<string, number> = {}) {
  const run = vi.fn(async () => ({ ok: true }));
  const { createTools } = guardTools({ mayDispatch, calls })({
    toolNames: ["work"],
    createTools: () => ({
      work: tool({ description: "Work", inputSchema: z.object({ id: z.number() }), execute: run }),
    }),
  });
  const tools = createTools!({} as ChatToolContext) as ToolSet;
  return {
    run,
    calls,
    call: (id: number) => tools.work!.execute!({ id }, { toolCallId: "c", messages: [] } as never),
  };
}

it("asks before every call whether it may still run", async () => {
  let allowed = true;
  const { call, run } = guarded(async () => allowed);
  expect(await call(1)).toEqual({ ok: true });
  allowed = false;
  expect(await call(2)).toEqual({ error: NOT_PERMITTED_ERROR });
  expect(run).toHaveBeenCalledTimes(1);
});

it("refuses the same call after its limit, also in a later segment, but not another input", async () => {
  const first = guarded(async () => true);
  for (let i = 0; i < TURN_LIMITS.identicalCalls; i++) expect(await first.call(1)).toEqual({ ok: true });
  const later = guarded(async () => true, { ...first.calls });
  expect(await later.call(1)).toEqual({ error: ALREADY_DONE_ERROR });
  expect(await later.call(2)).toEqual({ ok: true });
  expect(later.run).toHaveBeenCalledTimes(1);
});

it("never runs a contract change itself, whatever asks for it", async () => {
  const run = vi.fn();
  const { createTools } = guardTools({ mayDispatch: async () => true, calls: {} })({
    toolNames: ["save_notes"],
    createTools: () => ({
      save_notes: tool({ description: "Save", inputSchema: z.object({}), execute: run }),
    }),
  });
  const tools = createTools!({} as ChatToolContext) as ToolSet;
  expect(await tools.save_notes!.execute!({}, { toolCallId: "c", messages: [] } as never)).toEqual({
    error: NOT_PERMITTED_ERROR,
  });
  expect(run).not.toHaveBeenCalled();
});

it("leaves an extension without tools as it is", () => {
  const extension = { toolNames: ["work"] };
  expect(guardTools({ mayDispatch: async () => true, calls: {} })(extension)).toBe(extension);
});
