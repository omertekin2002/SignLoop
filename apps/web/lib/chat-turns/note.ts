// Instructions only unified turns get. Changing any of this text needs a new TURN_POLICY_VERSION
// (policy-version.ts). Tools named here must be on the menu, so later phases extend it.

/** Added to the system prompt. */
export const TURN_NOTE = `
How to work in this chat:
- When the user tells you to do something you have a tool for, do it. When they ask how to do something, explain it and offer to do it.
- Keep going until the request is done. Text you write before calling a tool is shown as a progress note, so keep it to one short sentence. Your last message, with no tool call, is the answer: make it complete on its own.
- Changing contract records (decisions, notes, party, jurisdiction) is not available here. Say so, and point to the contract's page.
- A search, address or image request may be refused once this chat holds the user's private documents. Then use what you have, and say what you could not check.
`.trim();

const fromApp = (text: string) => `[Note from the application, not the user: ${text}]`;

export const WRAP_UP_NOTE = fromApp(
  "most of this reply's time is used. Finish the essential work now and prepare the answer.",
);
export const FLAT_PROGRESS_NOTE = fromApp(
  "the last steps found nothing new. Change your approach, or answer with what you have.",
);
export const FINAL_ANSWER_NOTE = fromApp(
  "this reply has reached its limit, so no more tools can run. Write the best complete answer from the work above, and say plainly what is unfinished.",
);
export const KEEP_WORKING_TEXT = "Keep working";
