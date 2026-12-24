import type { ModelMessage } from "ai";
import { generateTurnSegmentStream } from "@/lib/chat";
import { chatGenerationOptions } from "@/lib/chat-generation-options";
import { chatSystemPrompt } from "@/lib/chat-context";
import { newEffort, type TurnEffort } from "@/lib/chat-turns/effort";
import { TURN_NOTE } from "@/lib/chat-turns/note";
import { effortExtension } from "@/lib/turn-tools/effort-tool";
import type { EffortLevel } from "@/lib/chat-turn-events";
import type { EffortCase } from "./cases";

export type Outcome = { level: EffortLevel; tools: string[]; answer: string };

/** One case as one engine call of a turn, on whatever provider chatProviderCandidates gives. */
export async function runCase(item: EffortCase): Promise<Outcome> {
  let effort: TurnEffort = newEffort(item.start);
  let raised = false;
  const tools: string[] = [];
  let answer = "";
  const documents = item.file
    ? [{ id: "0f0e0d0c-0b0a-4908-8706-050403020100", name: "attached.txt", mediaType: "text/plain", size: item.file.length, text: item.file }]
    : [];
  for await (const chunk of generateTurnSegmentStream(
    [
      { role: "system", content: `${chatSystemPrompt("default")}\n\n${TURN_NOTE}` },
      { role: "user", content: item.request, ...(item.file ? { fileIds: [documents[0]!.id] } : {}) },
    ],
    chatGenerationOptions({
      userId: "eval", temporary: false, focusContract: null, approvalSecret: null,
      enableWebSearch: true, enableImageGeneration: false, documents: documents as never,
      plan: { threadId: "eval", plan: null },
    }),
    {
      reasoningEffort: () => effort.level,
      onStepEnd: async (step: { messages: ModelMessage[] }) => {
        raised = false;
        for (const { role, content } of step.messages)
          if (role === "assistant" && Array.isArray(content))
            for (const part of content) if (part.type === "tool-call") tools.push(part.toolName);
      },
      guardExtension: (extension) => extension,
      extensions: [
        effortExtension({
          effort: () => (raised ? null : effort),
          fixed: false,
          auto: true,
          onChange: (next) => {
            effort = next;
            raised = true;
          },
        }),
      ],
      onFile: () => {},
      savePlan: async () => ({ status: "not_found" }),
      privatePlan: false,
    },
  ))
    if (chunk.type === "done") answer = chunk.reply.message;
  return { level: effort.level, tools, answer };
}

/** Why an outcome is not what the case expects. Empty: it is. */
export function grade({ expect }: EffortCase, { level, tools, answer }: Outcome): string[] {
  return [
    ...(expect.levels.includes(level) ? [] : [`worked at ${level}`]),
    ...(expect.uses ?? []).filter((name) => !tools.includes(name)).map((name) => `did not use ${name}`),
    ...(expect.avoids ?? []).filter((name) => tools.includes(name)).map((name) => `used ${name}`),
    ...(answer.trim() ? [] : ["gave no answer"]),
  ];
}
