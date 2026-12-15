import type { TaskBudgetMinutes } from "./budget";

export type TaskChoice = "short" | "auto" | TaskBudgetMinutes;
export type TaskAccess = {
  automatic: boolean;
  contracts?: boolean;
  calendar?: import("./calendar/types").CalendarAccount;
  files?: boolean;
  compute?: boolean;
};

export function validChoice(value: unknown): value is TaskChoice {
  return value === 30 || value === 60 || value === "auto" || value === "short";
}

/** A local hint for general-purpose saved chat. Never infer permission from
 * earlier messages, file contents, model output or a tool result. */
export function suggestedBudget(message: string): TaskBudgetMinutes | null {
  const text = message.slice(0, 4000).toLowerCase().replace(/\s+/g, " ");
  if (
    /\b(?:what (?:is|are) (?:an? |the )?background tasks?|quick (?:answer|reply)|reply (?:here|now)|no background|(?:do not|don't|don’t|never|without) .{0,30}\bbackground|(?:my|this|our|the) (?:contract|agreement)|signloop (?:contract|project)|generate (?:an? )?image|draw me)\b/.test(
      text,
    )
  )
    return null;
  if (
    /\b(?:work|run|do|research|compare|complete|prepare|make|write|create|build|check|investigate|finish|process|analyze|analyse)\b.{0,120}\bin the background\b|\b(?:keep working|continue working|while i(?:'m|’m| am) away|background task|after i close (?:this|the) (?:chat|tab))\b/.test(
      text,
    )
  ) {
    return /\b(?:60 min(?:ute)?s?|(?:an?|one|1) hour)\b/.test(text) ? 60 : 30;
  }
  const writing =
    /\b(?:make|write|prepare|deliver|give me|create|produce|export|generate|build|save|provide|return|draft|put)\b/.test(
      text,
    );
  const formats =
    text.match(/\b(?:pdf|docx|txt|table|spreadsheet|workbook|csv|xlsx)\b/g) ??
    [];
  if (
    writing &&
    (new Set(formats).size >= 2 ||
      /\b(?:two|2) (?:separate )?(?:downloads?|files?|documents?|pdfs?)\b/.test(
        text,
      ))
  )
    return 30;
  const research =
    /\b(?:research|compare|investigate|verify|check|read|find|review|analyse|analyze)\b/.test(
      text,
    );
  if (
    research &&
    ((text.match(/https?:\/\//g)?.length ?? 0) > 5 ||
      /\b(?:[6-9]|\d{2,3}|six|seven|eight|nine|ten|twelve|twenty) (?:different )?(?:[\p{L}-]+ ){0,3}(?:vendors|products|sites|websites|pages|sources|companies|tools|services|plans)\b/u.test(
        text,
      ) ||
      /\b(?:deep research|in-depth research|comprehensive research)\b/.test(
        text,
      ))
  )
    return 30;
  return null;
}
