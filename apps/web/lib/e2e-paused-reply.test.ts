import { parseAgentMessages } from "@repo/chat-engine/chat-agent-history";
import { validateChatDecisionHistory } from "@repo/chat-engine/chat-decision";
import { describe, expect, it } from "vitest";
import {
  PAUSED_AGENT_MESSAGES,
  PAUSED_PLAN_CALL_ID,
  PAUSED_REPLY_METADATA,
} from "@/e2e/signed-in/paused-reply";
import { ESCALATION_TOOLS, escalationSeed } from "@/lib/chat-runs/escalation";
import { PLAN_TOOL_NAMES } from "@/lib/chat-plan-tools";

// The signed-in escalation spec (e2e/signed-in/task-runtime.spec.ts) seeds these steps on a saved
// reply. A change to the stored format, to the tools a paused reply may have used, or to the
// history a task accepts must fail here, in `bun run test`, not only in the signed-in run.

/** As the database returns the metadata: plain JSON. */
const stored = (): unknown => JSON.parse(JSON.stringify(PAUSED_AGENT_MESSAGES));

function toolParts() {
  return PAUSED_AGENT_MESSAGES.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.flatMap((part) =>
          part.type === "tool-call" || part.type === "tool-result"
            ? [part]
            : [],
        )
      : [],
  );
}

describe("the signed-in suite's paused reply fixture", () => {
  it("is read back unchanged from stored metadata", () => {
    expect(parseAgentMessages(stored())).toEqual(PAUSED_AGENT_MESSAGES);
    expect(PAUSED_REPLY_METADATA).toEqual({
      paused: "out_of_time",
      agentMessages: PAUSED_AGENT_MESSAGES,
    });
  });

  it("holds one finished update_plan call, a tool a paused reply may move to the background with", () => {
    const parts = toolParts();
    expect(
      parts.map((part) => [part.type, part.toolName, part.toolCallId]),
    ).toEqual([
      ["tool-call", "update_plan", PAUSED_PLAN_CALL_ID],
      ["tool-result", "update_plan", PAUSED_PLAN_CALL_ID],
    ]);
    expect(PLAN_TOOL_NAMES).toContain("update_plan");
    for (const part of parts) expect(ESCALATION_TOOLS).toContain(part.toolName);
    // Nothing else in the steps: no text, approval request or approval response.
    expect(
      PAUSED_AGENT_MESSAGES.reduce(
        (count, message) =>
          count + (Array.isArray(message.content) ? message.content.length : 1),
        0,
      ),
    ).toBe(parts.length);
  });

  it("seeds a background task with exactly these steps, as a history a task decision accepts", () => {
    const agentMessages = parseAgentMessages(stored());
    expect(agentMessages).toBeDefined();
    const seed = escalationSeed({
      content: "Stub reply to: Compare the offsite venues.",
      agentMessages: agentMessages!,
    });
    // No page read to relabel and no source number to remove, so the seed is the steps themselves.
    expect(seed).toEqual(PAUSED_AGENT_MESSAGES);
    expect(
      validateChatDecisionHistory([
        { role: "user", content: "Compare the offsite venues." },
        ...seed!,
      ]),
    ).toBeNull();
  });

  it("would not seed a task without its result or without any step", () => {
    expect(
      escalationSeed({
        content: "",
        agentMessages: PAUSED_AGENT_MESSAGES.slice(0, 1),
      }),
    ).toBeNull();
    expect(escalationSeed({ content: "", agentMessages: [] })).toBeNull();
    expect(parseAgentMessages([])).toBeUndefined();
  });
});
