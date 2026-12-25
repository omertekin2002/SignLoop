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
  getChatThreadPlanForUser,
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
  getChatThreadPlanForUser: vi.fn(),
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
  getChatThreadPlanForUser,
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
  getChatThreadPlanForUser.mockResolvedValue(null);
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

  it("does not offer actions when an empty approval turn could not be saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    generateChatReplyStream.mockImplementation(async function* () {
      yield { type: "approval", request: decisionRequest };
      yield {
        type: "done",
        reply: {
          message: "",
          webSearch: null,
          agentMessages: pausedAgentMessages([approvalId]),
          pendingApprovals: [decisionRequest],
        },
      };
    });
    appendChatMessagesToThread.mockRejectedValueOnce(new Error("save failed"));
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
    const done = (await events(response)).at(-1);
    expect(done).toMatchObject({
      type: "done",
      persisted: false,
      message: expect.stringMatching(/could not be saved/),
    });
    expect(done).not.toHaveProperty("pendingApprovals");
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
    expect(earlier?.content).toMatch(/No changes from that step were applied/);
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
        expected: { approvalId },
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

  it("is still answered this way for an owner whose new messages run as unified turns", async () => {
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_OWNER_IDS", "owner");
    vi.stubEnv("CHAT_TASK_TURNS", "1");
    try {
      const streamed = await events(await POST(approvalRequest({ approvalId, approved: true })));
      expect(streamed.at(-1)).toMatchObject({ type: "done", message: resumedReply.message, persisted: true });
      expect(generateChatReplyStream.mock.calls[0]![1]).toMatchObject({ enableContractWrites: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes a denial and its reason to the model", async () => {
    await events(
      await POST(approvalRequest({ approvalId, approved: false, reason: "Not yet." })),
    );

    expect(generateChatReplyStream.mock.calls[0]![0].at(-1)).toMatchObject({
      approvalResponses: [{ approvalId, approved: false, reason: "Not yet." }],
    });
  });

  it("consumes the approval once before parallel writes, even if the follow-up stream fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    generateChatReplyStream.mockImplementation(async function* (_messages, options) {
      await Promise.all([options.beforeContractWrite(), options.beforeContractWrite()]);
      yield { type: "delta", text: "Checking the change" };
      throw new Error("follow-up failed");
    });
    const streamed = await events(await POST(approvalRequest({ approvalId, approved: true })));
    expect(streamed.at(-1)).toMatchObject({ type: "error" });
    expect(updateChatAssistantMessageForUser).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        expected: { approvalId },
        metadata: expect.objectContaining({ consumedApprovalId: approvalId }),
        content: expect.stringMatching(/check the contract/),
      }),
    );
    expect(updateChatAssistantMessageForUser.mock.calls[0]![0].metadata).not.toHaveProperty(
      "pendingApprovals",
    );
  });

  it("replaces the consumed step only after its writes have run", async () => {
    generateChatReply.mockImplementation(async (_messages, options) => {
      await options.beforeContractWrite();
      return resumedReply;
    });
    const result = await POST(approvalRequest({ approvalId, approved: true }, { stream: false }));
    expect(result.status).toBe(200);
    expect(updateChatAssistantMessageForUser.mock.calls.map(([input]) => input.expected)).toEqual([
      { approvalId },
      { consumedApprovalId: approvalId },
    ]);
  });

  it("does not submit another response for an earlier completed step", async () => {
    const pending = pausedReply([{ ...decisionRequest, approvalId: secondApprovalId }]);
    getRecentChatMessagesForThreadForUser.mockResolvedValue([
      question,
      { ...pending, agentMessages: [...resumedReply.agentMessages, ...pending.agentMessages] },
    ]);
    await events(await POST(approvalRequest({ approvalId: secondApprovalId, approved: true })));
    expect(generateChatReplyStream.mock.calls[0]![0].at(-1).approvalResponses).toEqual([
      { approvalId: secondApprovalId, approved: true },
    ]);
  });

  it.each([
    { ...notesRequest, tool: "set_party" },
    { ...notesRequest, input: { ...notesInput, openQuestions: "Different notes" } },
  ])("refuses mismatched cards before recording even a partial answer", async (card) => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([question, pausedReply([decisionRequest, card])]);
    const result = await POST(approvalRequest({ approvalId, approved: true }));
    expect(result.status).toBe(409);
    expect(admitChat).not.toHaveBeenCalled();
    expect(recordChatApprovalDecisionForUser).not.toHaveBeenCalled();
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
      expect.objectContaining({ expected: { approvalId: secondApprovalId } }),
    );
  });

  it("reports an approval the engine refuses as invalid", async () => {
    const signatureError = Object.assign(new Error("invalid signature"), {
      name: "AI_InvalidToolApprovalSignatureError",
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

const savedPlan = {
  items: [
    { text: "Read the liability clause", status: "done" },
    { text: "Check the renewal notice", status: "in_progress" },
  ],
  updatedAt: "2026-12-01T00:00:00.500Z",
};

/** A saved reply that ran out of time after one finished lookup. */
function timedOutReply(content = "I have read the liability clause") {
  return {
    id: "a0000000-0000-4000-8000-000000000002",
    threadId,
    role: "assistant" as const,
    content,
    position: 2,
    createdAt: "2026-12-01T00:00:01.000Z",
    model: "selected-model",
    provider: "primary-openai-compatible",
    agentMessages: [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-0",
            toolName: "read_contract",
            input: { contractId },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-0",
            toolName: "read_contract",
            output: { type: "json", value: { text: "Liability is capped." } },
          },
        ],
      },
    ],
    contractEvidence: [{ id: contractId, revision: "sha256:abc" }],
    paused: "out_of_time" as const,
  };
}

function continueRequest(extra: Record<string, unknown> = {}) {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId, continue: true, stream: true, ...extra }),
  });
}

describe("a saved turn that runs out of time", () => {
  beforeEach(() => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([]);
    appendChatMessagesToThread.mockImplementation(async (input) => [
      { ...question, content: input.messages[0].content },
      timedOutReply(input.messages[1].content),
    ]);
  });

  it("is saved as paused with its partial text, and the done event says so", async () => {
    generateChatReplyStream.mockImplementation(async function* () {
      yield { type: "delta", text: "I have read the liability clause" };
      yield {
        type: "done",
        reply: {
          message: "I have read the liability clause",
          model: "selected-model",
          provider: "primary-openai-compatible",
          webSearch: {
            query: "liability caps",
            sources: [{ title: "Guide", url: "https://example.com/guide" }],
          },
          agentMessages: timedOutReply().agentMessages,
          contractEvidence: [{ id: contractId, revision: "sha256:abc" }],
          paused: "out_of_time",
        },
      };
    });

    const streamed = await events(
      await POST(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId,
            stream: true,
            messages: [{ role: "user", content: question.content }],
          }),
        }),
      ),
    );

    expect(appendChatMessagesToThread).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        messages: [
          expect.objectContaining({ role: "user" }),
          expect.objectContaining({
            role: "assistant",
            // Sources are added once the reply finishes, not to the part that ran out of time.
            content: "I have read the liability clause",
            metadata: expect.objectContaining({
              paused: "out_of_time",
              agentMessages: timedOutReply().agentMessages,
            }),
          }),
        ],
      }),
    );
    expect(streamed.at(-1)).toMatchObject({
      type: "done",
      paused: "out_of_time",
      persisted: true,
    });
  });

  it("gives a saved chat its plan and the pause deadline, and streams each plan it saves", async () => {
    getChatThreadPlanForUser.mockResolvedValue(savedPlan);
    const updatedPlan = {
      items: savedPlan.items.map((item) => ({ ...item, status: "done" })),
      updatedAt: "2026-12-01T00:00:02.000Z",
    };
    generateChatReplyStream.mockImplementation(async function* (
      _messages: unknown,
      options: { plan?: { onPlan?: (plan: unknown) => void } },
    ) {
      options.plan?.onPlan?.(updatedPlan);
      yield { type: "done", reply: { message: "Both steps are done.", webSearch: null } };
    });
    appendChatMessagesToThread.mockImplementation(async (input) => [
      { ...question, content: input.messages[0].content },
      { ...timedOutReply(input.messages[1].content), paused: undefined },
    ]);

    const streamed = await events(
      await POST(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId,
            stream: true,
            messages: [{ role: "user", content: "Finish the checklist." }],
          }),
        }),
      ),
    );

    expect(getChatThreadPlanForUser).toHaveBeenCalledExactlyOnceWith("owner", threadId);
    expect(generateChatReplyStream).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        pauseAfterMs: expect.any(Number),
        plan: expect.objectContaining({ threadId, plan: savedPlan }),
      }),
    );
    expect(streamed).toContainEqual({ type: "plan", plan: updatedPlan });
    expect(streamed.at(-1)).toMatchObject({ type: "done", plan: updatedPlan });
    expect(streamed.at(-1)).not.toHaveProperty("paused");
  });

  it("gives a temporary chat no plan and no pause", async () => {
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

    const options = generateChatReplyStream.mock.calls[0]![1] as Record<string, unknown>;
    expect(options.plan).toBeUndefined();
    expect(options.pauseAfterMs).toBeUndefined();
    expect(getChatThreadPlanForUser).not.toHaveBeenCalled();
  });

  it("tells the model a reply the user did not continue ran out of time", async () => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([question, timedOutReply()]);
    generateChatReplyStream.mockImplementation(async function* () {
      yield { type: "done", reply: { message: "The rent is 1,200.", webSearch: null } };
    });
    appendChatMessagesToThread.mockImplementation(async (input) => [
      { ...question, content: input.messages[0].content },
      { ...timedOutReply(input.messages[1].content), paused: undefined },
    ]);

    await events(
      await POST(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId,
            stream: true,
            messages: [{ role: "user", content: "Never mind, what is the rent?" }],
          }),
        }),
      ),
    );

    const history = generateChatReplyStream.mock.calls[0]![0] as Array<{
      role: string;
      content: string;
      pausedForTime?: boolean;
    }>;
    const earlier = history.find((message) => message.role === "assistant");
    expect(earlier?.content).toMatch(/ran out of time before it finished/);
    expect(earlier?.pausedForTime).toBeUndefined();
  });
});

describe("continuing a reply that ran out of time", () => {
  const finished = {
    message: "The liability cap is 12 months of fees, and renewal needs 30 days' notice.",
    model: "selected-model",
    provider: "primary-openai-compatible",
    webSearch: null,
    agentMessages: timedOutReply().agentMessages,
    contractEvidence: [{ id: contractId, revision: "sha256:abc" }],
  };

  beforeEach(() => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([question, timedOutReply()]);
    generateChatReplyStream.mockImplementation(async function* () {
      yield { type: "delta", text: finished.message };
      yield { type: "done", reply: finished };
    });
    updateChatAssistantMessageForUser.mockImplementation(async (input) => [
      { ...timedOutReply(input.content), paused: input.metadata.paused },
    ]);
  });

  it("resumes the turn from its saved steps and replaces the paused reply in place", async () => {
    const response = await POST(continueRequest());
    const streamed = await events(response);

    expect(response.status).toBe(200);
    expect(admitChat).toHaveBeenCalledExactlyOnceWith("owner");
    const [history, options] = generateChatReplyStream.mock.calls[0]!;
    expect(history).toContainEqual({
      role: "system",
      content: expect.stringMatching(/ran out of time partway through this task/),
    });
    expect(history.at(-2)).toMatchObject({ role: "user", content: question.content });
    expect(history.at(-1)).toEqual(
      expect.objectContaining({
        role: "assistant",
        pausedForTime: true,
        agentMessages: timedOutReply().agentMessages,
        contractEvidence: [{ id: contractId, revision: "sha256:abc" }],
      }),
    );
    expect(options).toMatchObject({ pauseAfterMs: expect.any(Number) });
    expect(appendChatMessagesToThread).not.toHaveBeenCalled();
    expect(updateChatAssistantMessageForUser).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userId: "owner",
        threadId,
        messageId: "a0000000-0000-4000-8000-000000000002",
        expected: { pausedForTime: true },
        content: finished.message,
        metadata: expect.not.objectContaining({ paused: expect.anything() }),
      }),
    );
    expect(streamed.at(-1)).toMatchObject({
      type: "done",
      message: finished.message,
      persisted: true,
    });
    expect(streamed.at(-1)).not.toHaveProperty("paused");
  });

  it("saves the reply as paused again when the continued turn also runs out of time", async () => {
    generateChatReplyStream.mockImplementation(async function* () {
      yield {
        type: "done",
        reply: { ...finished, message: "", paused: "out_of_time" },
      };
    });

    const streamed = await events(await POST(continueRequest()));

    expect(updateChatAssistantMessageForUser).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        expected: { pausedForTime: true },
        content: "",
        metadata: expect.objectContaining({ paused: "out_of_time" }),
      }),
    );
    expect(streamed.at(-1)).toMatchObject({ type: "done", paused: "out_of_time" });
  });

  it("does not charge for Continue when a stale contract invalidated the checkpoint", async () => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([
      question,
      { ...timedOutReply(), agentMessages: undefined },
    ]);
    expect((await POST(continueRequest())).status).toBe(409);
    expect(admitChat).not.toHaveBeenCalled();
  });

  it("refuses when the newest reply is not paused, before spending quota", async () => {
    getRecentChatMessagesForThreadForUser.mockResolvedValue([
      question,
      { ...timedOutReply("Done."), paused: undefined },
    ]);

    const response = await POST(continueRequest());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "There is no paused reply to continue in this chat.",
    });
    expect(admitChat).not.toHaveBeenCalled();
    expect(generateChatReplyStream).not.toHaveBeenCalled();
  });

  it("reports a paused reply that another request already continued", async () => {
    updateChatAssistantMessageForUser.mockResolvedValue(null);

    const streamed = await events(await POST(continueRequest()));

    expect(streamed.at(-1)).toMatchObject({ type: "done", persisted: false });
  });

  it.each([
    ["a temporary chat", { temporary: true }],
    ["a message", { messages: [{ role: "user", content: "Hi" }] }],
    ["an approval", { approval: { approvalId, approved: true } }],
    ["a value other than true", { continue: "yes" }],
  ])("rejects a continue request with %s", async (_label, extra) => {
    const response = await POST(continueRequest(extra));

    expect(response.status).toBe(400);
    expect(claimGenerationOperation).not.toHaveBeenCalled();
    expect(generateChatReplyStream).not.toHaveBeenCalled();
  });

  it("requires a signed-in owner", async () => {
    auth.mockResolvedValue({ userId: null });

    const response = await POST(continueRequest());

    expect(response.status).toBe(401);
    expect(generateChatReplyStream).not.toHaveBeenCalled();
  });
});
