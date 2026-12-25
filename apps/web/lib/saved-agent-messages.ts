import { compactAgentMessages } from "@repo/chat-engine/chat-agent-history";

type AgentMessages = NonNullable<ReturnType<typeof compactAgentMessages>>;

export const SEARCH_RESULTS_DROPPED =
  "The search results were dropped when this reply was saved. Search again if you need them. Pages that were read are among the reply's sources.";

/**
 * What a saved reply keeps of the model's work. Search services such as Brave forbid storing their
 * results, so those go once the reply has ended. A paused reply still needs them to go on.
 */
export function savedAgentMessages(
  value: unknown,
  paused: boolean,
): AgentMessages | undefined {
  const messages = compactAgentMessages(value);
  if (!messages || paused) return messages;
  return messages.map((message) =>
    message.role !== "tool"
      ? message
      : {
          ...message,
          content: message.content.map((part) =>
            part.type === "tool-result" && part.toolName === "search_web"
              ? { ...part, output: { type: "text" as const, value: SEARCH_RESULTS_DROPPED } }
              : part,
          ),
        },
  );
}
