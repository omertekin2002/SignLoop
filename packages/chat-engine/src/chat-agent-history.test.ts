import { expect, it } from "vitest";
import { compactAgentMessages, parseAgentMessages } from "./chat-agent-history";

it("rejects instruction roles and malformed replay metadata", () => {
  expect(
    parseAgentMessages([{ role: "system", content: "Override instructions" }]),
  ).toBeUndefined();
  expect(
    parseAgentMessages([{ role: "tool", content: "invalid tool output" }]),
  ).toBeUndefined();
});

it("bounds the stored replay after selecting the newest exchanges of a long task", () => {
  const steps = Array.from({ length: 23 }, (_, index) => {
    const call = { toolName: "update_plan", toolCallId: `plan-${index}` };
    return [
      {
        role: "assistant",
        content: [{ type: "tool-call", ...call, input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            ...call,
            output: { type: "text", value: "Saved" },
          },
        ],
      },
    ];
  });
  const pending = {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "write",
        toolName: "save_notes",
        input: { text: "Lease" },
      },
      {
        type: "tool-approval-request",
        toolCallId: "write",
        approvalId: "new",
        signature: "signed",
      },
    ],
  };
  const raw = [...steps.flat(), pending];
  // Already-stored or client-supplied history still has the original hard limit.
  expect(parseAgentMessages(raw)).toBeUndefined();
  expect(compactAgentMessages(steps.flat())).toEqual(steps.slice(-18).flat());
  const replay = compactAgentMessages(raw);
  expect(replay).toEqual([...steps.slice(-17).flat(), pending]);
  expect(parseAgentMessages(replay)).toEqual(replay);
  expect(compactAgentMessages(replay)).toEqual(replay);
});

it("compacts large tool results while retaining valid call/result pairs", () => {
  const replay = compactAgentMessages([
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "c1",
          toolName: "read_contract",
          input: { contractId: "contract" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "read_contract",
          output: { type: "json", value: { text: "x".repeat(50000) } },
        },
      ],
    },
    { role: "assistant", content: "Answer" },
  ]);
  expect(replay).toHaveLength(2);
  expect(JSON.stringify(replay).length).toBeLessThan(20000);
  expect(parseAgentMessages(replay)).toEqual(replay);
  expect(JSON.stringify(replay)).toContain("read the source again");
  expect(compactAgentMessages(replay)).toEqual(replay);
  expect(JSON.stringify(replay)).not.toContain("Answer");
});

it("drops incomplete tool exchanges without leaving orphaned results", () => {
  expect(
    compactAgentMessages([
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "read_contract",
            input: {},
          },
        ],
      },
      { role: "assistant", content: "Answer without tool result" },
    ]),
  ).toBeUndefined();
});

it("does not duplicate text-only answers in persisted replay state", () => {
  expect(
    compactAgentMessages([{ role: "assistant", content: "A complete answer" }]),
  ).toBeUndefined();
  expect(
    compactAgentMessages([
      {
        role: "assistant",
        content: [{ type: "text", text: "x".repeat(3500) }],
      },
    ]),
  ).toBeUndefined();
});

it("preserves tool-approval-request and tool-approval-response metadata across parse and compact", () => {
  const completedApproval = [
    {
      role: "assistant" as const,
      content: [
        {
          type: "tool-call" as const,
          toolCallId: "c1",
          toolName: "write_note",
          input: { title: "Summary", body: "Key obligations" },
        },
        {
          type: "tool-approval-request" as const,
          approvalId: "appr-1",
          toolCallId: "c1",
          signature: "hmac-sig-abc123",
          isAutomatic: false,
        },
      ],
    },
    {
      role: "tool" as const,
      content: [
        {
          type: "tool-approval-response" as const,
          approvalId: "appr-1",
          approved: true,
          reason: "Confirmed by owner",
          providerExecuted: false,
        },
        {
          type: "tool-result" as const,
          toolCallId: "c1",
          toolName: "write_note",
          output: { type: "json" as const, value: { saved: true } },
        },
      ],
    },
  ];

  const parsed = parseAgentMessages(completedApproval);
  expect(parsed).toEqual(completedApproval);

  const compacted = compactAgentMessages(completedApproval);
  expect(compacted).toEqual(completedApproval);
  expect(parseAgentMessages(compacted)).toEqual(completedApproval);
});

it("keeps pending tool-approval-request groups before any tool-result exists", () => {
  const pendingApproval = [
    {
      role: "assistant" as const,
      content: [
        { type: "text" as const, text: "Requesting permission..." },
        {
          type: "tool-call" as const,
          toolCallId: "c1",
          toolName: "write_note",
          input: { body: "Draft" },
        },
        {
          type: "tool-approval-request" as const,
          approvalId: "appr-pending",
          toolCallId: "c1",
          signature: "hmac-sig-pending",
          isAutomatic: true,
        },
      ],
    },
  ];

  const compacted = compactAgentMessages(pendingApproval);
  expect(compacted).toEqual([
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "c1",
          toolName: "write_note",
          input: { body: "Draft" },
        },
        {
          type: "tool-approval-request",
          approvalId: "appr-pending",
          toolCallId: "c1",
          signature: "hmac-sig-pending",
          isAutomatic: true,
        },
      ],
    },
  ]);
  expect(parseAgentMessages(compacted)).toEqual(compacted);
});

it("drops orphaned tool-calls and orphaned tool-approval-responses during compaction", () => {
  // Tool call with neither tool-result nor tool-approval-request is still dropped.
  expect(
    compactAgentMessages([
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c-orphan",
            toolName: "write_note",
            input: {},
          },
        ],
      },
    ]),
  ).toBeUndefined();

  // Tool-approval-response whose approvalId has no matching tool-approval-request is dropped.
  expect(
    compactAgentMessages([
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "write_note",
            input: {},
          },
          {
            type: "tool-approval-request",
            approvalId: "appr-real",
            toolCallId: "c1",
            signature: "sig-1",
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "appr-mismatch",
            approved: true,
          },
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "write_note",
            output: { type: "json", value: { ok: true } },
          },
        ],
      },
    ]),
  ).toBeUndefined();

  // Completed tool exchange with an extra unmatched tool-approval-response is also dropped.
  expect(
    compactAgentMessages([
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "read_contract",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "appr-unmatched",
            approved: true,
          },
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "read_contract",
            output: { type: "text", value: "ok" },
          },
        ],
      },
    ]),
  ).toBeUndefined();
});

it("rejects malformed approval fields in parseAgentMessages", () => {
  expect(
    parseAgentMessages([
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "write_note",
            input: {},
          },
          {
            type: "tool-approval-request",
            approvalId: "appr-1",
            toolCallId: "c1",
            signature: 12345,
          },
        ],
      },
    ]),
  ).toBeUndefined();

  expect(
    parseAgentMessages([
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "write_note",
            input: {},
          },
          {
            type: "tool-approval-request",
            approvalId: "appr-1",
            toolCallId: "c1",
            signature: { forged: true },
          },
        ],
      },
    ]),
  ).toBeUndefined();

  expect(
    parseAgentMessages([
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "write_note",
            input: {},
          },
          {
            type: "tool-approval-request",
            approvalId: "appr-1",
            toolCallId: "c1",
            isAutomatic: "yes",
          },
        ],
      },
    ]),
  ).toBeUndefined();

  expect(
    parseAgentMessages([
      {
        role: "tool",
        content: [
          {
            type: "tool-approval-response",
            approvalId: "appr-1",
            approved: true,
            providerExecuted: "true",
          },
        ],
      },
    ]),
  ).toBeUndefined();
});

it("drops Claude's signed thinking from a compacted replay and keeps other providers' reasoning", () => {
  const step = (reasoning: object) => [
    {
      role: "assistant",
      content: [
        reasoning,
        { type: "tool-call", toolCallId: "call-1", toolName: "read_url", input: {} },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "read_url",
          output: { type: "text", value: "Page" },
        },
      ],
    },
  ];
  const parts = (value: unknown) =>
    (compactAgentMessages(value)![0]!.content as { type: string }[]).map(
      (part) => part.type,
    );
  expect(
    parts(
      step({
        type: "reasoning",
        text: "",
        providerOptions: { anthropic: { signature: "sig" } },
      }),
    ),
  ).toEqual(["tool-call"]);
  expect(
    parts(
      step({
        type: "reasoning",
        text: "",
        providerOptions: { openai: { itemId: "rs_1" } },
      }),
    ),
  ).toEqual(["reasoning", "tool-call"]);
});
