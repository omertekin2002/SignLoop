import { isRecord } from "@/lib/utils";

// Browser-safe (no `ai` or `zod` runtime imports) so the chat UI, client stream parsing, and
// server persistence share one plan shape.

export const MAX_PLAN_ITEMS = 12;
export const MAX_PLAN_ITEM_CHARACTERS = 200;
export const CHAT_PLAN_STATUSES = ["pending", "in_progress", "done"] as const;

export type ChatPlanStatus = (typeof CHAT_PLAN_STATUSES)[number];
export type ChatPlanItem = { text: string; status: ChatPlanStatus };
/**
 * A saved chat's working checklist. The agent writes it with update_plan; it is saved with the
 * thread, replayed to the model at the start of every turn, and shown above the composer.
 */
export type ChatPlan = { items: ChatPlanItem[]; updatedAt: string };

const STATUS_SET: ReadonlySet<string> = new Set(CHAT_PLAN_STATUSES);

/** Items as stored or streamed; null for anything malformed, empty, or over the caps. */
export function parseChatPlanItems(value: unknown): ChatPlanItem[] | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_PLAN_ITEMS)
    return null;
  const items: ChatPlanItem[] = [];
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.text !== "string" ||
      typeof item.status !== "string" ||
      !STATUS_SET.has(item.status)
    )
      return null;
    const text = item.text.trim();
    if (!text || text.includes("\u0000") || text.length > MAX_PLAN_ITEM_CHARACTERS) return null;
    items.push({ text, status: item.status as ChatPlanStatus });
  }
  return items;
}

export function parseChatPlan(value: unknown): ChatPlan | null {
  if (!isRecord(value)) return null;
  const items = parseChatPlanItems(value.items);
  const updatedAt =
    typeof value.updatedAt === "string"
      ? value.updatedAt
      : value.updatedAt instanceof Date
        ? value.updatedAt.toISOString()
        : null;
  if (!items || !updatedAt || Number.isNaN(Date.parse(updatedAt))) return null;
  return { items, updatedAt: new Date(updatedAt).toISOString() };
}

/** A plan with work left: the turn working through it is a task. */
export function isPlanOpen(plan: Pick<ChatPlan, "items"> | null | undefined): boolean {
  return Boolean(plan?.items.some((item) => item.status !== "done"));
}

export function planProgress(plan: Pick<ChatPlan, "items">): {
  done: number;
  total: number;
} {
  return {
    done: plan.items.filter((item) => item.status === "done").length,
    total: plan.items.length,
  };
}
