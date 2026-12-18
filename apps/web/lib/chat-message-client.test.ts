import { expect, it } from "vitest";
import type { ThreadMessage } from "@assistant-ui/react";
import { promotionBody, toApiMessages } from "./chat-message-client";
import { parseClientChatMessages } from "./chat-policy";
import { savedChatFile } from "./chat-files-shared";
import { chatImage } from "./fixtures/chat-image";

// Only fields read by the serializer; no assistant-ui runtime is needed for this boundary test.
function message(
  role: "user" | "assistant",
  text: string,
  attachment = false,
): ThreadMessage {
  return {
    role,
    content: text ? [{ type: "text", text }] : [],
    attachments: attachment ? [{ id: "local-image" }] : [],
    metadata: { custom: {} },
    status: { type: "complete", reason: "stop" },
  } as unknown as ThreadMessage;
}

it("round-trips a temporary image and its follow-up through the server's real validator", () => {
  const prepared = new Map([["temporary:local-image", chatImage]]);
  const history = [
    message("user", "", true),
    message("assistant", "A screenshot."),
    message("user", "What is highlighted?"),
  ];
  const payload = toApiMessages(history, prepared, "temporary", true);
  expect(payload[0]).toMatchObject({
    content: "Please read the attached files.",
    images: [chatImage],
    documents: [],
  });
  expect(payload[1]).not.toHaveProperty("images");
  expect(parseClientChatMessages({ messages: payload })).toMatchObject({
    ok: true,
  });
});

it("sends only saved file IDs and never copies image bytes into a saved chat request", () => {
  const prepared = new Map([
    ["saved:local-image", savedChatFile(chatImage, "thread")],
  ]);
  const payload = toApiMessages(
    [message("user", "", true)],
    prepared,
    "saved",
    false,
  );
  expect(payload[0]).toMatchObject({ fileIds: [chatImage.id] });
  expect(payload[0]).not.toHaveProperty("images");
  expect(JSON.stringify(payload)).not.toContain(chatImage.data);
});

const promotionId = "e7759a3e-25cd-4c5c-a725-d6396eb70bff";

it("moves the complete original text, leaving sources, identity and the unsent draft out", () => {
  const text = "  Question 1?\n";
  const assistant = message("assistant", "Yes.");
  const agentMessages = [{ role: "assistant", content: "Yes." }];
  Object.assign(assistant.metadata.custom, {
    agentMessages,
    webSources: [1],
    model: "secret",
  });
  const request = promotionBody(
    promotionId,
    [message("user", text), assistant],
    false,
  );
  if ("error" in request) throw Error(request.error);
  expect(JSON.parse(request.body)).toEqual({
    promotionId,
    messages: [
      { role: "user", content: text },
      { role: "assistant", content: "Yes.", agentMessages },
    ],
  });
});

it("checks UTF-8 bytes and inline media in tool messages before uploading a transcript", () => {
  const questions = Array(6)
    .fill([
      message("user", "界".repeat(4_000)),
      message("assistant", "界".repeat(4_000)),
    ])
    .flat();
  expect(promotionBody(promotionId, questions, false)).toMatchObject({
    error: expect.stringContaining("too long"),
  });
  const assistant = message("assistant", "Example");
  assistant.metadata.custom.agentMessages = [
    { role: "assistant", content: "data:image/png;base64,AAAA" },
  ];
  expect(
    promotionBody(promotionId, [message("user", "Hi"), assistant], false),
  ).toMatchObject({
    error: expect.stringContaining("files and images"),
  });
});

it("never trims the transcript or sends temporary attachments, interrupted replies or private tool use", () => {
  const q = message("user", "Hello");
  const a = message("assistant", "Hi");
  expect(promotionBody(promotionId, [q, a], true)).toHaveProperty("error");
  for (const messages of [
    [q],
    [a, q],
    [message("user", "Question", true), a],
    [q, message("assistant", "![pic](blob:local)")],
    [q, message("assistant", "a".repeat(4_001))],
    Array(16).fill([q, a]).flat(),
    Array(10)
      .fill([
        message("user", "a".repeat(4_000)),
        message("assistant", "b".repeat(4_000)),
      ])
      .flat(),
    [
      q,
      {
        ...a,
        status: { type: "incomplete", reason: "cancelled" },
      } as ThreadMessage,
    ],
  ])
    expect(promotionBody(promotionId, messages, false)).toHaveProperty("error");
  for (const metadata of [
    { pendingApprovals: [{}] },
    { files: [{}] },
    { documents: [{}] },
    { paused: "out_of_time" },
    { toolActivity: [{ tool: "get_notes" }] },
    {
      agentMessages: [
        {
          role: "assistant",
          content: [{ type: "tool-call", toolName: "read_file" }],
        },
      ],
    },
  ]) {
    const assistant = message("assistant", "Example");
    Object.assign(assistant.metadata.custom, metadata);
    expect(promotionBody(promotionId, [q, assistant], false)).toHaveProperty(
      "error",
    );
  }
});
