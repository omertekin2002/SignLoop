import type { ModelMessage } from "ai";

// The steps a saved quick reply keeps when it runs out of time (its `agentMessages` metadata), for
// the escalation spec: the suite's stub model never pauses a reply, so task-runtime.spec.ts adds
// these to a reply the app saved (database.ts seedPausedReply). One finished `update_plan` call,
// the saved chat's planning tool (lib/chat-plan-tools.ts), which "Continue in background" accepts
// (lib/chat-runs/escalation.ts ESCALATION_TOOLS) and which reads nothing from the web.
// lib/e2e-paused-reply.test.ts checks that the app still reads this format.

export const PAUSED_PLAN_CALL_ID = "call_e2e_paused_plan";

export const PAUSED_AGENT_MESSAGES: ModelMessage[] = [
  {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: PAUSED_PLAN_CALL_ID,
        toolName: "update_plan",
        input: {
          items: [
            { text: "List the offsite venues.", status: "done" },
            { text: "Compare the venues.", status: "in_progress" },
          ],
        },
      },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: PAUSED_PLAN_CALL_ID,
        toolName: "update_plan",
        // What update_plan returns once the plan is saved.
        output: { type: "json", value: { saved: true, done: 1, total: 2 } },
      },
    ],
  },
];

/** What seedPausedReply merges into the saved reply's metadata. */
export const PAUSED_REPLY_METADATA = {
  paused: "out_of_time",
  agentMessages: PAUSED_AGENT_MESSAGES,
} as const;
