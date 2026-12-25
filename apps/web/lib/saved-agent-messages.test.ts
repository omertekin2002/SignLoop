import { compactAgentMessages } from "@repo/chat-engine/chat-agent-history";
import { expect, it } from "vitest";
import { savedAgentMessages, SEARCH_RESULTS_DROPPED } from "./saved-agent-messages";

const exchange = (id: string, toolName: string, value: string) => [
  { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName, input: { query: "rates" } }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName, output: { type: "json", value: { found: value } } }] },
];

it("drops search results from a reply that has ended, keeps the rest, and can be saved again", () => {
  const work = [...exchange("a", "search_web", "LEAD ".repeat(900)), ...exchange("b", "read_url", "PAGE")];
  const saved = savedAgentMessages(work, false)!;
  expect(JSON.stringify(saved)).not.toContain("LEAD");
  expect(JSON.stringify(saved)).toContain("PAGE");
  expect(JSON.stringify(saved)).toContain(SEARCH_RESULTS_DROPPED);
  expect(savedAgentMessages(saved, false)).toEqual(saved);
  expect(compactAgentMessages(saved)).toEqual(saved);
});

it("keeps them while the reply is paused, because it goes on from them", () => {
  expect(JSON.stringify(savedAgentMessages(exchange("a", "search_web", "LEAD"), true))).toContain("LEAD");
  expect(savedAgentMessages(undefined, false)).toBeUndefined();
});
