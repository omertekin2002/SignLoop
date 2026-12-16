/**
 * The prompts `suggestedBudget` (`lib/chat-runs/routing-rule.ts`) was tuned against. They are
 * not a measurement: the held-out set (`held-out-v1.json`) was written without them, and
 * `held-out.test.ts` refuses any held-out prompt that is a near duplicate of one of these.
 * `lib/chat-runs/client.test.ts` checks the rule on every one.
 */
import comparison from "../agent/cases/vendor-comparison-04.json";
import confirmAll from "../agent/cases/vendor-confirm-all-05.json";

/** Requests the rule must route to a task: 60 minutes when the text says "one hour", else 30. */
export const TUNING_TASK_PROMPTS: readonly string[] = [
  comparison.turns[0]!.user,
  confirmAll.turns[0]!.user,
  "Research the vendors in the background.",
  "Work on this in the background.",
  "Keep working while I'm away.",
  "Prepare an outline in the background, please.",
  "Compare six vendor websites for compliance.",
  "Investigate 10 public sources for the story.",
  "Do deep research into mangroves.",
  "Give me two separate files.",
  "Write a table and export a one-page PDF.",
  "Create a TXT index and a DOCX report.",
  "Finish the report after I close the tab.",
  "Run a background task for one hour.",
];

/** Requests the rule must leave to a quick reply. */
export const TUNING_SHORT_PROMPTS: readonly string[] = [
  "Write a haiku.",
  "What is background radiation?",
  "Explain the difference between PDF and DOCX.",
  "Summarize this contract.",
  "What is a background task in Linux?",
  "Make a PDF of the attached agreement.",
  "Quick reply. Check eight vendor websites.",
  "No background work. Create a PDF and a TXT.",
  "Please don't run this in the background.",
  "Draw me two files in a cabinet.",
  "Review these two products.",
  "List a dozen words.",
  "Read the table in this PDF.",
  "Write a two-line poem, please.",
];

/** Every tuning prompt, task prompts first. */
export const TUNING_PROMPTS: readonly string[] = [
  ...TUNING_TASK_PROMPTS,
  ...TUNING_SHORT_PROMPTS,
];
