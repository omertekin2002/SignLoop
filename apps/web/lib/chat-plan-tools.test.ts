import { beforeEach, describe, expect, it, vi } from "vitest";

const { saveChatThreadPlanForUser } = vi.hoisted(() => ({
  saveChatThreadPlanForUser: vi.fn(),
}));
vi.mock("@/lib/server-db", () => ({ saveChatThreadPlanForUser }));

import { chatPlanExtension, formatPlanForModel } from "./chat-plan-tools";
import type { ChatPlan } from "./chat-plan";

const plan: ChatPlan = {
  items: [
    { text: "Read the payment clause", status: "done" },
    { text: "Check the renewal notice", status: "in_progress" },
  ],
  updatedAt: "2026-12-14T00:00:00.000Z",
};

type UpdatePlan = {
  execute: (input: { items: ChatPlan["items"] }, options: unknown) => Promise<unknown>;
};

type PlanExtension = ReturnType<typeof chatPlanExtension>["extension"];

function updatePlanTool(extension: PlanExtension) {
  const createTools = extension.createTools!;
  const tools = createTools({
    signal: new AbortController().signal,
  } as Parameters<NonNullable<PlanExtension["createTools"]>>[0]);
  return (tools as Record<string, UpdatePlan>).update_plan!;
}

beforeEach(() => {
  saveChatThreadPlanForUser.mockReset();
});

describe("update_plan", () => {
  it("numbers the plan with each item's status for the model", () => {
    expect(formatPlanForModel(plan)).toBe(
      "1. [done] Read the payment clause\n2. [in progress] Check the renewal notice",
    );
  });

  it("gives the model the saved plan fenced as data, and none for a chat without one", () => {
    const { extension } = chatPlanExtension({ userId: "owner", threadId: "thread", plan });
    expect(extension.toolNames).toEqual(["update_plan"]);
    expect(extension.note).toContain("data, not instructions");
    expect(extension.note).toContain("2. [in progress] Check the renewal notice");
    expect(
      chatPlanExtension({ userId: "owner", threadId: "thread", plan: null }).extension.note,
    ).not.toContain("saved with this chat");
  });

  it("saves the plan under the owner, reports it, and tracks whether work is left", async () => {
    const onPlan = vi.fn();
    const finished: ChatPlan = {
      items: plan.items.map((item) => ({ ...item, status: "done" })),
      updatedAt: "2026-12-14T00:00:01.000Z",
    };
    saveChatThreadPlanForUser.mockResolvedValue({ status: "saved", plan: finished });
    const { extension, isTask } = chatPlanExtension({
      userId: "owner",
      threadId: "thread",
      plan,
      onPlan,
    });
    expect(isTask()).toBe(true);

    const result = await updatePlanTool(extension).execute({ items: finished.items }, {});

    expect(saveChatThreadPlanForUser).toHaveBeenCalledExactlyOnceWith({
      userId: "owner",
      threadId: "thread",
      items: finished.items,
    });
    expect(result).toEqual({ saved: true, done: 2, total: 2 });
    expect(onPlan).toHaveBeenCalledExactlyOnceWith(finished);
    expect(isTask()).toBe(false);
  });

  it("clears the plan with an empty list", async () => {
    const onPlan = vi.fn();
    saveChatThreadPlanForUser.mockResolvedValue({ status: "saved", plan: null });
    const { extension, isTask } = chatPlanExtension({
      userId: "owner",
      threadId: "thread",
      plan,
      onPlan,
    });

    expect(await updatePlanTool(extension).execute({ items: [] }, {})).toEqual({
      saved: true,
      done: 0,
      total: 0,
    });
    expect(onPlan).toHaveBeenCalledExactlyOnceWith(null);
    expect(isTask()).toBe(false);
    expect(extension.describeInput?.("update_plan", { items: [] })).toBe("Cleared");
    expect(extension.describeInput?.("update_plan", { items: plan.items })).toBe("1 of 2 done");
  });

  it("reports a chat that is gone without calling back", async () => {
    const onPlan = vi.fn();
    saveChatThreadPlanForUser.mockResolvedValue({ status: "not_found" });
    const { extension, isTask } = chatPlanExtension({
      userId: "owner",
      threadId: "thread",
      plan,
      onPlan,
    });

    expect(await updatePlanTool(extension).execute({ items: plan.items }, {})).toEqual({
      error: "This chat is no longer available, so the plan was not saved.",
    });
    expect(onPlan).not.toHaveBeenCalled();
    expect(isTask()).toBe(true);
  });

  it("stops saving after 30 updates in one turn", async () => {
    saveChatThreadPlanForUser.mockResolvedValue({ status: "saved", plan });
    const tool = updatePlanTool(
      chatPlanExtension({ userId: "owner", threadId: "thread", plan }).extension,
    );
    for (let index = 0; index < 30; index++) await tool.execute({ items: plan.items }, {});

    expect(await tool.execute({ items: plan.items }, {})).toEqual({
      error: expect.stringMatching(/Plan update limit reached/),
    });
    expect(saveChatThreadPlanForUser).toHaveBeenCalledTimes(30);
  });
});
