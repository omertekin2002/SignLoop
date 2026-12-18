import { describe, expect, it } from "vitest";
import {
  assistantMessageForClient,
  toPublicChatMessage,
} from "./chat-public-message";
import type { ChatMessageRecord } from "./server-db";

describe("assistantMessageForClient", () => {
  const drafted = "![Generated image](data:image/png;base64,AAAA)\n\nA diagram.";
  const stored = "![Generated image](/api/chat/threads/thread/images/image)\n\nA diagram.";

  it("shows the stored attachment URL after a saved reply is persisted", () => {
    expect(
      assistantMessageForClient(
        drafted,
        [
          { role: "user", content: "Draw it" },
          { role: "assistant", content: stored },
        ],
        true,
      ),
    ).toBe(stored);
  });

  it("keeps the drafted bytes when the reply was not persisted", () => {
    expect(
      assistantMessageForClient(
        drafted,
        [{ role: "assistant", content: stored }],
        false,
      ),
    ).toBe(drafted);
  });
});

describe("toPublicChatMessage", () => {
  const record: ChatMessageRecord = {
    id: "message-1",
    threadId: "thread-1",
    role: "assistant",
    content: "Partial answer.",
    position: 1,
    createdAt: "2026-12-16T00:00:00.000Z",
    model: null,
    provider: null,
  };

  it("keeps a reply's background-task marker and its paused state, and omits both otherwise", () => {
    const plain = toPublicChatMessage(record);
    expect(plain).not.toHaveProperty("escalated");
    expect(plain).not.toHaveProperty("paused");
    const escalated = { runId: "run-1", status: "blocked" } as const;
    expect(
      toPublicChatMessage({ ...record, paused: "out_of_time", escalated }),
    ).toMatchObject({ paused: "out_of_time", escalated });
  });

  it("never sends the agent's replay state", () => {
    expect(
      toPublicChatMessage({
        ...record,
        agentMessages: [{ role: "assistant", content: "internal" }],
      }),
    ).not.toHaveProperty("agentMessages");
  });
});
