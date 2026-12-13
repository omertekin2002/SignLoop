import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  auth,
  claimGenerationOperation,
  admitChat,
  appendChatMessagesToThread,
  getChatTurnByTurnId,
  getRecentChatMessagesForThreadForUser,
  getUserSettingsByUserId,
  getChatDocumentsForUser,
  getContractRevisionForUser,
  recordChatApprovalDecisionForUser,
  updateChatAssistantMessageForUser,
  getModelAvailabilitySnapshot,
  generateChatTitle,
  generateChatReply,
  generateChatReplyStream,
  hasImageInputProvider,
  chatToolApprovalSecret,
  after,
} = vi.hoisted(() => ({
  auth: vi.fn(),
  claimGenerationOperation: vi.fn(),
  admitChat: vi.fn(),
  appendChatMessagesToThread: vi.fn(),
  getChatTurnByTurnId: vi.fn(),
  getRecentChatMessagesForThreadForUser: vi.fn(),
  getUserSettingsByUserId: vi.fn(),
  getChatDocumentsForUser: vi.fn(),
  getContractRevisionForUser: vi.fn(),
  recordChatApprovalDecisionForUser: vi.fn(),
  updateChatAssistantMessageForUser: vi.fn(),
  getModelAvailabilitySnapshot: vi.fn(),
  generateChatTitle: vi.fn(),
  generateChatReply: vi.fn(),
  generateChatReplyStream: vi.fn(),
  hasImageInputProvider: vi.fn(),
  chatToolApprovalSecret: vi.fn(),
  after: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after,
}));
vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/server-db", () => ({
  claimGenerationOperation,
  appendChatMessagesToThread,
  getChatTurnByTurnId,
  getRecentChatMessagesForThreadForUser,
  getUserSettingsByUserId,
  getChatDocumentsForUser,
  getContractRevisionForUser,
  recordChatApprovalDecisionForUser,
  updateChatAssistantMessageForUser,
  updateChatThreadTitleForUser: vi.fn(),
  getChatThreadFocusForUser: vi.fn().mockResolvedValue(null),
  getChatFocusContractForUser: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/chat-title", () => ({ generateChatTitle }));
vi.mock("@/lib/chat", () => ({
  generateChatReply,
  generateChatReplyStream,
  hasImageInputProvider,
}));
vi.mock("@/lib/chat-engine-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat-engine-config")>()),
  chatToolApprovalSecret,
}));
vi.mock("@/lib/model-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-settings")>()),
  getModelAvailabilitySnapshot,
}));
vi.mock("@/lib/chat-admission", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat-admission")>()),
  admitChat,
}));
vi.mock("@/lib/telemetry", () => ({
  isTelemetryEnabled: false,
  flushTelemetry: vi.fn(),
}));

import { POST } from "@/app/api/chat/route";

const threadId = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
const contractId = "22222222-2222-4222-8222-222222222222";
const analysisId = "33333333-3333-4333-8333-333333333333";
const approvalId = "approval-1";
const secondApprovalId = "approval-2";
const SECRET = "test-approval-secret-123456";

const decisionInput = {
  contractId,
  analysisId,
  itemKey: "v1:finding:liability-cap",
  itemLabel: "Liability cap",
  state: "resolved",
  reason: "Supplier agreed to a 2x cap.",
  expectedUpdatedAt: null,
};
const notesInput = {
  contractId,
  acceptanceReasons: "Cap agreed.",
  openQuestions: "",
  expectedUpdatedAt: null,
};

/** The stored transcript of a step that asked for the given approvals. */
function pausedAgentMessages(ids: string[]) {
  return [
    {
      role: "assistant",
      content: ids.flatMap((id, index) => [
        {
          type: "tool-call",
          toolCallId: `call-${index}`,
          toolName: index === 0 ? "record_decision" : "save_notes",
          input: index === 0 ? decisionInput : notesInput,
        },
        {
          type: "tool-approval-request",
          approvalId: id,
          toolCallId: `call-${index}`,
          signature: `sig-${id}`,
        },
      ]),
    },
  ];
}

const question = {
  id: "a0000000-0000-4000-8000-000000000001",
  threadId,
  role: "user" as const,
  content: "Mark the liability cap as resolved.",
  position: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
  model: null,
  provider: null,
};

function pausedReply(
  pendingApprovals: Array<Record<string, unknown>>,
  ids = pendingApprovals.map((item) => item.approvalId as string),
) {
  return {
    id: "a0000000-0000-4000-8000-000000000002",
    threadId,
    role: "assistant" as const,
    content: "",
    position: 2,
    createdAt: "2026-12-01T00:00:01.000Z",
    model: "selected-model",
    provider: "primary-openai-compatible",
    agentMessages: pausedAgentMessages(ids),
    toolActivity: [
      { id: "call-0", tool: "record_decision", query: "Liability cap", status: "running" },
    ],
    pendingApprovals,
  };
}

const decisionRequest = {
  approvalId,
  tool: "record_decision",
  input: decisionInput,
  contractTitle: "Studio services agreement",
};
const notesRequest = {
  approvalId: secondApprovalId,
  tool: "save_notes",
  input: notesInput,
  contractTitle: "Studio services agreement",
};

function approvalRequest(
  approval: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId, approval, stream: true, ...extra }),
  });
}

async function events(response: Response) {
  return (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const quota = {
  limit: 30,
  used: 1,
  remaining: 29,
  resetAt: "2026-12-01T01:00:00.000Z",
  concurrency: { limit: 2, inUse: 1 },
};

let releaseLease: ReturnType<typeof vi.fn>;

beforeEach(() => {
  releaseLease = vi.fn().mockResolvedValue(undefined);
  auth.mockResolvedValue({ userId: "owner" });
  claimGenerationOperation.mockResolvedValue(releaseLease);
  admitChat.mockResolvedValue({
    release: vi.fn().mockResolvedValue(undefined),
    quota,
  });
  chatToolApprovalSecret.mockReturnValue(SECRET);
  getUserSettingsByUserId.mockResolvedValue({ primaryModel: "selected-model" });
  getModelAvailabilitySnapshot.mockResolvedValue({
    availablePrimaryModels: ["selected-model"],
    availableImageInputModels: [],
    imageGenerationAvailable: false,
  });
  getChatTurnByTurnId.mockResolvedValue(null);
  getChatDocumentsForUser.mockResolvedValue([]);
  generateChatTitle.mockResolvedValue(null);
  getContractRevisionForUser.mockResolvedValue({
    id: contractId,
    title: "Studio services agreement",
    revision: "sha256:abc",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("a saved turn that pauses for approval", () => {
  beforeEach(() => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([]);
    appendChatMessagesToThread.mockImplementation(async (input) => [
      { ...question, content: input.messages[0].content },
      pausedReply([decisionRequest]),
    ]);
  });

  it("streams the request with the contract's title, saves it as pending and ends the turn", async () => {
    generateChatReplyStream.mockImplementation(async function* () {
      yield {
        type: "tool",
        activity: { id: "call-0", tool: "record_decision", query: "Liability cap", status: "running" },
      };
      yield {
        type: "approval",
        request: { approvalId, tool: "record_decision", input: decisionInput },
      };
      yield {
        type: "done",
        reply: {
          message: "",
          model: "selected-model",
          provider: "primary-openai-compatible",
          webSearch: null,
          agentMessages: pausedAgentMessages([approvalId]),
          pendingApprovals: [{ approvalId, tool: "record_decision", input: decisionInput }],
        },
      };
    });

    const response = await POST(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          stream: true,
          messages: [{ role: "user", content: question.content }],
        }),
      }),
    );
    const streamed = await events(response);

    expect(generateChatReplyStream).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        contractsUserId: "owner",
        enableContractWrites: true,
        toolApprovalSecret: SECRET,
      }),
    );
    expect(streamed).toContainEqual({ type: "approval", request: decisionRequest });
    expect(getContractRevisionForUser).toHaveBeenCalledExactlyOnceWith("owner", contractId);
    expect(appendChatMessagesToThread).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        messages: [
          expect.objectContaining({ role: "user" }),
          expect.objectContaining({
            role: "assistant",
            content: "",
            metadata: expect.objectContaining({
              pendingApprovals: [decisionRequest],
              agentMessages: pausedAgentMessages([approvalId]),
            }),
          }),
        ],
      }),
    );
    expect(streamed.at(-1)).toMatchObject({
      type: "done",
      persisted: true,
      pendingApprovals: [decisionRequest],
    });
    expect(releaseLease).toHaveBeenCalledOnce();
  });

  it("offers no write tools to a temporary chat", async () => {
    generateChatReplyStream.mockImplementation(async function* () {
      yield { type: "done", reply: { message: "Hello.", webSearch: null } };
    });

    await events(
      await POST(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            temporary: true,
            stream: true,
            messages: [{ role: "user", content: "Hi" }],
          }),
        }),
      ),
    );

    expect(generateChatReplyStream).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ enableContractWrites: false, toolApprovalSecret: null }),
    );
    expect(chatToolApprovalSecret).not.toHaveBeenCalled();
  });

  it("offers no write tools when no approval secret is configured", async () => {
    chatToolApprovalSecret.mockReturnValue(null);
    generateChatReplyStream.mockImplementation(async function* () {
      yield { type: "done", reply: { message: "Hello.", webSearch: null } };
    });

    await events(
      await POST(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId,
            stream: true,
            messages: [{ role: "user", content: "Hi" }],
          }),
        }),
      ),
    );

    expect(generateChatReplyStream).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ enableContractWrites: false }),
    );
  });

  it("tells the model an earlier request went unanswered and replays none of its transcript", async () => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([
      question,
      pausedReply([decisionRequest]),
    ]);
    generateChatReplyStream.mockImplementation(async function* () {
      yield { type: "done", reply: { message: "Sure.", webSearch: null } };
    });

    await events(
      await POST(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId,
            stream: true,
            messages: [{ role: "user", content: "Never mind, what does clause 4 say?" }],
          }),
        }),
      ),
    );

    const history = generateChatReplyStream.mock.calls[0]![0] as Array<{
      role: string;
      content: string;
      agentMessages?: unknown;
    }>;
    const earlier = history.find((message) => message.role === "assistant");
    expect(earlier?.content).toMatch(/did not answer, so nothing was changed/);
    expect(earlier?.agentMessages).toBeUndefined();
  });
});

describe("answering an approval request", () => {
  const resumedReply = {
    message: "Recorded the liability cap as resolved.",
    model: "selected-model",
    provider: "primary-openai-compatible",
    webSearch: null,
    agentMessages: [
      ...pausedAgentMessages([approvalId]),
      {
        role: "tool",
        content: [
          { type: "tool-approval-response", approvalId, approved: true },
          {
            type: "tool-result",
            toolCallId: "call-0",
            toolName: "record_decision",
            output: { type: "json", value: { status: "saved" } },
          },
        ],
      },
    ],
    contractEvidence: [{ id: contractId, revision: "sha256:abc" }],
    toolActivity: [
      { id: "call-0", tool: "record_decision", query: "Liability cap", status: "complete" },
    ],
  };

  beforeEach(() => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([
      question,
      pausedReply([decisionRequest]),
    ]);
    generateChatReplyStream.mockImplementation(async function* () {
      yield { type: "delta", text: resumedReply.message };
      yield { type: "done", reply: resumedReply };
    });
    updateChatAssistantMessageForUser.mockImplementation(async (input) => [
      { ...pausedReply([]), content: input.content, pendingApprovals: undefined },
    ]);
  });

  it("rebuilds the turn from the database, appends the answer, resumes and updates the paused reply", async () => {
    const response = await POST(approvalRequest({ approvalId, approved: true }));
    const streamed = await events(response);

    expect(response.status).toBe(200);
    expect(admitChat).toHaveBeenCalledExactlyOnceWith("owner");
    const [history, options] = generateChatReplyStream.mock.calls[0]!;
    expect(history.at(-2)).toMatchObject({ role: "user", content: question.content });
    expect(history.at(-1)).toEqual(
      expect.objectContaining({
        role: "assistant",
        awaitingApproval: true,
        agentMessages: pausedAgentMessages([approvalId]),
        approvalResponses: [{ approvalId, approved: true }],
      }),
    );
    expect(options).toMatchObject({ enableContractWrites: true, toolApprovalSecret: SECRET });
    expect(appendChatMessagesToThread).not.toHaveBeenCalled();
    expect(updateChatAssistantMessageForUser).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userId: "owner",
        threadId,
        messageId: "a0000000-0000-4000-8000-000000000002",
        expectedApprovalId: approvalId,
        content: resumedReply.message,
        metadata: expect.not.objectContaining({ pendingApprovals: expect.anything() }),
      }),
    );
    expect(streamed.at(-1)).toMatchObject({
      type: "done",
      message: resumedReply.message,
      persisted: true,
    });
    expect(streamed.at(-1)).not.toHaveProperty("pendingApprovals");
    expect(releaseLease).toHaveBeenCalledOnce();
  });

  it("passes a denial and its reason to the model", async () => {
    await events(
      await POST(approvalRequest({ approvalId, approved: false, reason: "Not yet." })),
    );

    expect(generateChatReplyStream.mock.calls[0]![0].at(-1)).toMatchObject({
      approvalResponses: [{ approvalId, approved: false, reason: "Not yet." }],
    });
  });

  it.each([
    ["a forged id", { approvalId: "forged", approved: true }],
    ["an id the reply never asked for", { approvalId: "approval-9", approved: false }],
  ])("refuses %s before quota or generation", async (_label, approval) => {
    const response = await POST(approvalRequest(approval));

    expect(response.status).toBe(409);
    expect(admitChat).not.toHaveBeenCalled();
    expect(generateChatReplyStream).not.toHaveBeenCalled();
    expect(updateChatAssistantMessageForUser).not.toHaveBeenCalled();
    expect(releaseLease).toHaveBeenCalledOnce();
  });

  it("refuses a request that is no longer the newest message", async () => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([
      question,
      pausedReply([decisionRequest]),
      { ...question, id: "a0000000-0000-4000-8000-000000000003", position: 3 },
    ]);

    const response = await POST(approvalRequest({ approvalId, approved: true }));

    expect(response.status).toBe(409);
    expect(generateChatReplyStream).not.toHaveBeenCalled();
  });

  it("refuses a request whose stored transcript lost its approval request", async () => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([
      question,
      { ...pausedReply([decisionRequest]), agentMessages: undefined },
    ]);

    const response = await POST(approvalRequest({ approvalId, approved: true }));

    expect(response.status).toBe(409);
    expect(generateChatReplyStream).not.toHaveBeenCalled();
  });

  it("refuses a request that was already answered", async () => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([
      question,
      pausedReply([
        { ...decisionRequest, decision: { approved: true } },
        notesRequest,
      ]),
    ]);

    const response = await POST(approvalRequest({ approvalId, approved: false }));

    expect(response.status).toBe(409);
    expect(recordChatApprovalDecisionForUser).not.toHaveBeenCalled();
    expect(generateChatReplyStream).not.toHaveBeenCalled();
  });

  it("only stores an answer while another request of the step still waits", async () => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([
      question,
      pausedReply([decisionRequest, notesRequest]),
    ]);
    const stored = pausedReply([
      { ...decisionRequest, decision: { approved: true } },
      notesRequest,
    ]);
    recordChatApprovalDecisionForUser.mockResolvedValue({
      status: "recorded",
      messages: [stored],
    });

    const response = await POST(approvalRequest({ approvalId, approved: true }));
    const streamed = await events(response);

    expect(recordChatApprovalDecisionForUser).toHaveBeenCalledExactlyOnceWith({
      userId: "owner",
      threadId,
      messageId: stored.id,
      approvalId,
      decision: { approved: true },
    });
    expect(admitChat).not.toHaveBeenCalled();
    expect(generateChatReplyStream).not.toHaveBeenCalled();
    expect(streamed).toEqual([
      expect.objectContaining({
        type: "done",
        persisted: true,
        pendingApprovals: stored.pendingApprovals,
        storedMessages: [expect.objectContaining({ id: stored.id })],
      }),
    ]);
  });

  it("resumes with every stored answer once the last one arrives, refusing requests never shown", async () => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([
      question,
      pausedReply(
        [
          { ...decisionRequest, decision: { approved: false, reason: "Wrong item." } },
          notesRequest,
        ],
        [approvalId, secondApprovalId, "approval-unlisted"],
      ),
    ]);

    await events(await POST(approvalRequest({ approvalId: secondApprovalId, approved: true })));

    expect(recordChatApprovalDecisionForUser).not.toHaveBeenCalled();
    expect(generateChatReplyStream.mock.calls[0]![0].at(-1)).toMatchObject({
      approvalResponses: [
        { approvalId, approved: false, reason: "Wrong item." },
        { approvalId: secondApprovalId, approved: true },
        { approvalId: "approval-unlisted", approved: false, reason: expect.any(String) },
      ],
    });
    expect(updateChatAssistantMessageForUser).toHaveBeenCalledWith(
      expect.objectContaining({ expectedApprovalId: secondApprovalId }),
    );
  });

  it("reports an approval the engine refuses as invalid", async () => {
    const signatureError = Object.assign(new Error("invalid signature"), {
      name: "InvalidToolApprovalSignatureError",
    });
    generateChatReply.mockRejectedValue(signatureError);

    const response = await POST(
      approvalRequest({ approvalId, approved: true }, { stream: false }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "That approval request is no longer valid.",
    });
    expect(updateChatAssistantMessageForUser).not.toHaveBeenCalled();
  });

  it.each([
    ["a temporary chat", { temporary: true }, 400],
    ["a message alongside the answer", { messages: [{ role: "user", content: "Hi" }] }, 400],
  ])("rejects an answer sent with %s", async (_label, extra, status) => {
    const response = await POST(approvalRequest({ approvalId, approved: true }, extra));

    expect(response.status).toBe(status);
    expect(generateChatReplyStream).not.toHaveBeenCalled();
    expect(admitChat).not.toHaveBeenCalled();
  });

  it("rejects a malformed answer", async () => {
    const response = await POST(
      approvalRequest({ approvalId, approved: "yes", agentMessages: [] }),
    );

    expect(response.status).toBe(400);
    expect(claimGenerationOperation).not.toHaveBeenCalled();
  });

  it("rejects an answer when approvals are not configured", async () => {
    chatToolApprovalSecret.mockReturnValue(null);

    const response = await POST(approvalRequest({ approvalId, approved: true }));

    expect(response.status).toBe(400);
    expect(claimGenerationOperation).not.toHaveBeenCalled();
  });

  it("requires a signed-in owner", async () => {
    auth.mockResolvedValue({ userId: null });

    const response = await POST(approvalRequest({ approvalId, approved: true }));

    expect(response.status).toBe(401);
    expect(generateChatReplyStream).not.toHaveBeenCalled();
  });
});
