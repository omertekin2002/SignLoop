"use client";

import { useId, useState } from "react";
import { ChevronDown, Circle, CircleCheck, CircleDot } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  planProgress,
  type ChatPlan,
  type ChatPlanStatus,
} from "@/lib/chat-plan";

export const PLAN_STATUS_LABELS: Record<ChatPlanStatus, string> = {
  pending: "To do",
  in_progress: "In progress",
  done: "Done",
};

const STATUS_ICONS = {
  pending: Circle,
  in_progress: CircleDot,
  done: CircleCheck,
} as const;

/**
 * The checklist the assistant keeps for a multi-step task in a saved chat. It sits above the
 * composer, collapsed to its progress and current step; each step names its status in words, so
 * the icons never carry it alone.
 */
export function ChatPlanCard({ plan }: { plan: ChatPlan | null | undefined }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (!plan?.items.length) return null;
  const { done, total } = planProgress(plan);
  const current =
    plan.items.find((item) => item.status === "in_progress") ??
    plan.items.find((item) => item.status === "pending");
  return (
    <section
      aria-label="Plan"
      className="mx-auto mb-2 max-w-3xl rounded-card border border-border bg-card text-card-foreground"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full min-w-0 items-center gap-2 rounded-card px-4 py-2.5 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="shrink-0 font-medium text-foreground">Plan</span>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {done} of {total} done
        </span>
        {current && !open ? (
          <span className="min-w-0 truncate text-subtle-foreground">
            · {current.text}
          </span>
        ) : null}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "ml-auto h-4 w-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            open && "rotate-180",
          )}
        />
      </button>
      <ol
        id={listId}
        hidden={!open}
        className="max-h-[30dvh] space-y-1.5 overflow-y-auto overscroll-contain border-t border-border px-4 py-3"
      >
        {plan.items.map((item, index) => {
          const Icon = STATUS_ICONS[item.status];
          return (
            <li key={index} className="flex items-start gap-2 text-sm">
              <Icon
                aria-hidden="true"
                className={cn(
                  "mt-0.5 h-4 w-4 shrink-0",
                  item.status === "done"
                    ? "text-success"
                    : item.status === "in_progress"
                      ? "text-primary-text"
                      : "text-muted-foreground",
                )}
              />
              <span className="min-w-0 break-words">
                <span
                  className={cn(
                    item.status === "done"
                      ? "text-muted-foreground"
                      : "text-foreground",
                  )}
                >
                  {item.text}
                </span>
                <span className="text-muted-foreground">
                  {" "}
                  · {PLAN_STATUS_LABELS[item.status]}
                </span>
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
