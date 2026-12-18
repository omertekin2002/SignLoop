import type { TaskBudgetMinutes } from "./budget";

export type TaskChoice = "short" | "auto" | TaskBudgetMinutes;
export type TaskAccess = {
  automatic: boolean;
  contracts?: boolean;
  calendar?: import("./calendar/types").CalendarAccount;
  files?: boolean;
  compute?: boolean;
  /** Present only when "Continue in background" may be offered on a paused saved reply. */
  escalation?: boolean;
  /** Why new background tasks are paused for everyone: starts closed by the operator switch,
   * or today's Workflow allowance spent. Absent while starts are open. */
  paused?: "closed" | "allowance";
};

export function validChoice(value: unknown): value is TaskChoice {
  return value === 30 || value === 60 || value === "auto" || value === "short";
}

// The routing rule lives in its own module so the held-out routing set
// (evals/routing/held-out-v2.test.ts) can hash it alone.
export { suggestedBudget } from "./routing-rule";
