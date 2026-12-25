import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { ChatToolExtension } from "@repo/chat-engine/chat";
import { isRecord } from "@/lib/utils";

/** Stands in the saved step until the owner has answered. No model call sees it. */
export const WAITING_RESULT = { waiting: true } as const;

const NOTE = `Use ask_owner when only the user can settle something. With blocking true the work stops until they answer, so ask that only when a wrong guess would waste the work or change their records, and ask once. With blocking false, state the assumption you go on with ("Assuming monthly billing unless you say otherwise") and keep working. The answer is the user's own words.`;

const inputSchema = z.object({
  question: z.string().trim().min(1).max(1_000),
  options: z.array(z.string().trim().min(1).max(80)).max(4).optional(),
  blocking: z.boolean(),
});
export type AskedQuestion = z.output<typeof inputSchema>;

export function askOwnerExtension(input: {
  onQuestion: (callId: string, question: AskedQuestion) => void;
}): ChatToolExtension {
  return {
    toolNames: ["ask_owner"],
    note: NOTE,
    describeInput: (_name, value) =>
      isRecord(value) && typeof value.question === "string"
        ? value.question
        : "",
    createTools: ({ requestPause }) => {
      let waiting = false;
      return {
        ask_owner: tool({
          description:
            "Ask the user a question, with up to four short suggested answers, or tell them the assumption you go on with.",
          inputSchema,
          execute: async (question, { toolCallId }) => {
            if (!question.blocking) {
              input.onQuestion(toolCallId, question);
              return {
                shown: true,
                note: "The user sees this assumption. Go on with it.",
              };
            }
            if (waiting)
              return { error: "Ask one question at a time. The first one is waiting." };
            if (!requestPause?.("owner"))
              return { error: "The user cannot be asked now. State your assumption and go on." };
            waiting = true;
            input.onQuestion(toolCallId, question);
            return WAITING_RESULT;
          },
        }),
      } as ToolSet;
    },
  };
}
