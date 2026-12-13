import { describe, expect, it } from "vitest";
import {
  MAX_PLAN_ITEM_CHARACTERS,
  MAX_PLAN_ITEMS,
  isPlanOpen,
  parseChatPlan,
  parseChatPlanItems,
  planProgress,
  type ChatPlanItem,
} from "./chat-plan";

const items: ChatPlanItem[] = [
  { text: "Read the payment clause", status: "done" },
  { text: "Check the renewal notice", status: "in_progress" },
  { text: "Draft the questions", status: "pending" },
];

describe("chat plans", () => {
  it("parses items, trimming their text", () => {
    expect(
      parseChatPlanItems([{ text: "  Read the payment clause  ", status: "done" }]),
    ).toEqual([{ text: "Read the payment clause", status: "done" }]);
    expect(parseChatPlanItems(items)).toEqual(items);
  });

  it.each([
    ["an empty list", []],
    ["a non-list", { items }],
    ["an unknown status", [{ text: "Read", status: "skipped" }]],
    ["blank text", [{ text: "   ", status: "pending" }]],
    ["text over the cap", [{ text: "x".repeat(MAX_PLAN_ITEM_CHARACTERS + 1), status: "pending" }]],
    ["too many items", Array.from({ length: MAX_PLAN_ITEMS + 1 }, () => items[0])],
    ["a non-object item", ["Read the payment clause"]],
  ])("refuses %s", (_label, value) => {
    expect(parseChatPlanItems(value)).toBeNull();
  });

  it("parses a stored plan, normalizing its timestamp from a string or a Date", () => {
    const updatedAt = "2026-12-14T00:00:00.000Z";
    expect(parseChatPlan({ items, updatedAt: "2026-12-14T03:00:00+03:00" })).toEqual({
      items,
      updatedAt,
    });
    expect(parseChatPlan({ items, updatedAt: new Date(updatedAt) })).toEqual({
      items,
      updatedAt,
    });
    expect(parseChatPlan({ items, updatedAt: "not a date" })).toBeNull();
    expect(parseChatPlan({ items })).toBeNull();
    expect(parseChatPlan({ items: [], updatedAt })).toBeNull();
    expect(parseChatPlan(null)).toBeNull();
  });

  it("counts progress and knows when work is left", () => {
    expect(planProgress({ items })).toEqual({ done: 1, total: 3 });
    expect(isPlanOpen({ items })).toBe(true);
    expect(isPlanOpen({ items: [{ text: "Read", status: "done" }] })).toBe(false);
    expect(isPlanOpen(null)).toBe(false);
  });
});
