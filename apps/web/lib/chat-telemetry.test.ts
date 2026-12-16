import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ModelMessage } from "ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordTelemetry } from "./test-telemetry";

// A saved chat's next turn sends the chat's earlier messages to the model. After a task in that
// chat they include the task's request and answer and, when settlement kept them
// (lib/chat-runs/settlement.ts), its tool exchanges, such as a document read_file returned. The
// task's own model calls are never traced (lib/chat-runs/model-telemetry.test.ts), but this turn
// is a chat turn: lib/chat.ts traces it, replayed history included, only when
// LANGFUSE_RECORD_CONTENT is true and the chat is saved.

const TASK = {
  request: "PRIVATE-TASK-REQUEST-7A1F",
  document: "PRIVATE-TASK-DOCUMENT-C3E9",
  answer: "PRIVATE-TASK-ANSWER-58B2",
};
const FOLLOW_UP = "PRIVATE-FOLLOW-UP-2D64";
const REPLY = "PRIVATE-REPLY-90AB";

/** The thread as the chat route replays it (toEarlierHistoryMessage), then the new message. */
const MESSAGES = [
  { role: "user" as const, content: `Summarize my notes. ${TASK.request}` },
  {
    role: "assistant" as const,
    content: `Done. ${TASK.answer}`,
    agentMessages: [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-read",
            toolName: "read_file",
            input: { fileId: "file-1" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-read",
            toolName: "read_file",
            output: { type: "text", value: TASK.document },
          },
        ],
      },
    ] satisfies ModelMessage[],
  },
  { role: "user" as const, content: `And the deadline? ${FOLLOW_UP}` },
];

/** A streamed Responses API reply holding REPLY. */
function reply() {
  const events = [
    {
      type: "response.created",
      response: { id: "resp_test", model: "test", created_at: 1 },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg" },
    },
    {
      type: "response.output_text.delta",
      item_id: "msg",
      output_index: 0,
      content_index: 0,
      delta: `Friday. ${REPLY}`,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "message", id: "msg" },
    },
    { type: "response.completed", response: { status: "completed" } },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

let probe: ReturnType<typeof recordTelemetry>;
const fetchMock = vi.fn(async () => reply());
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("PRIMARY_LLM_BASE_URL", "https://primary.test/v1");
  vi.stubEnv("PRIMARY_LLM_API_KEY", "test");
  vi.stubEnv("OPENROUTER_API_KEY", "");
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  probe = recordTelemetry();
});
afterEach(() => {
  probe.restore();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** One turn of a saved or temporary chat; the model always receives the task's content. */
async function turn(recordTelemetry: boolean) {
  const { generateChatReply } = await import("./chat");
  const { message } = await generateChatReply(MESSAGES, {
    primaryModel: "test",
    recordTelemetry,
  });
  expect(message).toContain(REPLY);
  expect(fetchMock).toHaveBeenCalledOnce();
  const sent = JSON.stringify(fetchMock.mock.calls);
  for (const text of [...Object.values(TASK), FOLLOW_UP])
    expect(sent).toContain(text);
}

it.each([undefined, "false", "1", "TRUE"])(
  "traces no saved-chat turn unless LANGFUSE_RECORD_CONTENT is true (%s)",
  async (value) => {
    vi.stubEnv("LANGFUSE_RECORD_CONTENT", value);
    await turn(true);
    expect(probe.hooks()).toEqual([]);
  },
);

it("never traces a temporary chat", async () => {
  vi.stubEnv("LANGFUSE_RECORD_CONTENT", "true");
  await turn(false);
  expect(probe.hooks()).toEqual([]);
});

it("with true, traces a saved-chat turn with the task history it replays", async () => {
  vi.stubEnv("LANGFUSE_RECORD_CONTENT", "true");
  await turn(true);
  const content = [...Object.values(TASK), FOLLOW_UP, REPLY];
  expect(probe.leaked(content)).toEqual(content);
});

// Operators choose LANGFUSE_RECORD_CONTENT from this comment, so it must not promise that a
// task's content never reaches the trace: the turn above shows that it can.
it("says in .env.local.example what a later saved-chat turn's trace holds", () => {
  const example = readFileSync(
    fileURLToPath(new URL("../.env.local.example", import.meta.url)),
    "utf8",
  );
  const comment = example
    .slice(
      example.indexOf("# Optional AI SDK chat tracing."),
      example.indexOf("# LANGFUSE_RECORD_CONTENT="),
    )
    .replace(/^# ?/gm, "")
    .replace(/\s+/g, " ");
  expect(comment).not.toMatch(/content (?:is )?never|never recorded/);
  expect(comment).toMatch(/later turn [^.]*task's request [^.]*tool results/);
  expect(comment).toMatch(/saved tasks' own model calls [^.]*never traced/);
});
