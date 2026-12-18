import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { simulateReadableStream } from "ai";
import { fenceUntrusted } from "@repo/chat-engine/chat-tools";

// A saved chat about one contract, through the real route and generator; only the model, database
// and account edges are fake, so the test sees the exact prompt and tools the model receives.
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  claimGenerationOperation: vi.fn(),
  admitChat: vi.fn(),
  appendChatMessagesToThread: vi.fn(),
  getRecentChatMessagesForThreadForUser: vi.fn(),
  getUserSettingsByUserId: vi.fn(),
  getModelAvailabilitySnapshot: vi.fn(),
  listContractsForChat: vi.fn(),
  getContractWindowForUser: vi.fn(),
  getContractTextForUser: vi.fn(),
  getChatFocusContractForUser: vi.fn(),
  getChatThreadFocusForUser: vi.fn(),
  getChatTurnByTurnId: vi.fn(),
  generateChatTitle: vi.fn(),
  responses: vi.fn(),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/server-db", () => ({
  claimGenerationOperation: mocks.claimGenerationOperation,
  appendChatMessagesToThread: mocks.appendChatMessagesToThread,
  getRecentChatMessagesForThreadForUser:
    mocks.getRecentChatMessagesForThreadForUser,
  getUserSettingsByUserId: mocks.getUserSettingsByUserId,
  listContractsForChat: mocks.listContractsForChat,
  getContractTextForUser: mocks.getContractTextForUser,
  getContractWindowForUser: mocks.getContractWindowForUser,
  getChatFocusContractForUser: mocks.getChatFocusContractForUser,
  getChatThreadFocusForUser: mocks.getChatThreadFocusForUser,
  getChatThreadPlanForUser: vi.fn().mockResolvedValue(null),
  getChatTurnByTurnId: mocks.getChatTurnByTurnId,
}));
vi.mock("@ai-sdk/openai", () => ({
  createOpenAI: () => ({ responses: mocks.responses }),
}));
vi.mock("@/lib/llm-client", () => ({
  APP_NAME: "SignLoop",
  SITE_URL: "https://signloop.test",
  PRIMARY_LLM_BASE_URL: "https://primary.test/v1",
  PRIMARY_LLM_API_KEY: "test",
  OPENROUTER_BASE_URL: "https://fallback.test/v1",
  OPENROUTER_API_KEY: "test",
  OPENROUTER_MODELS: ["fallback"],
  isOpenRouterModel: () => false,
  resolvePrimaryModel: (value: string | null | undefined) =>
    value === null ? null : (value ?? "primary"),
}));
vi.mock("@repo/chat-engine/web-search", () => ({ searchWeb: vi.fn() }));
vi.mock("@repo/chat-engine/url-reader", () => ({ readUrl: vi.fn() }));
vi.mock("@repo/chat-engine/http-fetch", () => ({ httpGet: vi.fn() }));
vi.mock("@repo/chat-engine/image-generation", () => ({ generateImageReply: vi.fn() }));
vi.mock("@/lib/chat-title", () => ({ generateChatTitle: mocks.generateChatTitle }));
vi.mock("@/lib/model-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-settings")>()),
  getModelAvailabilitySnapshot: mocks.getModelAvailabilitySnapshot,
}));
vi.mock("@/lib/chat-admission", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat-admission")>()),
  admitChat: mocks.admitChat,
}));
vi.mock("@/lib/telemetry", () => ({
  isTelemetryEnabled: false,
  flushTelemetry: vi.fn(),
}));

import { POST } from "@/app/api/chat/route";

const threadId = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
const contractId = "33333333-3333-4333-8333-333333333333";
const otherContractId = "44444444-4444-4444-8444-444444444444";
const turnId = "55555555-5555-4555-8555-555555555555";
const contract = {
  id: contractId,
  title: "Office lease for Example Holdings",
  confirmedJurisdiction: null as string | null,
};
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function sequencedTextModel(replies: readonly string[]) {
  let index = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const text = replies[Math.min(index++, replies.length - 1)]!;
      return {
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            { type: "text-start", id: "text" },
            { type: "text-delta", id: "text", delta: text },
            { type: "text-end", id: "text" },
            { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage },
          ],
        }),
      } as Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
    },
  });
}

function textOnlyModel(text: string) {
  return sequencedTextModel([text]);
}

function savedRow(position: number, role: "user" | "assistant", content: string) {
  return {
    id: `00000000-0000-4000-8000-00000000000${position}`,
    threadId,
    role,
    content,
    position,
    createdAt: "2026-11-22T00:00:00.000Z",
    toolActivity: [],
    model: null,
    provider: null,
  };
}

let model: MockLanguageModelV4;

beforeEach(() => {
  mocks.auth.mockResolvedValue({ userId: "owner" });
  mocks.claimGenerationOperation.mockResolvedValue(vi.fn().mockResolvedValue(undefined));
  mocks.admitChat.mockResolvedValue({ release: vi.fn().mockResolvedValue(undefined) });
  mocks.getUserSettingsByUserId.mockResolvedValue(null);
  mocks.getModelAvailabilitySnapshot.mockResolvedValue({
    availablePrimaryModels: ["primary"],
    imageGenerationAvailable: false,
  });
  mocks.appendChatMessagesToThread.mockResolvedValue([]);
  mocks.getRecentChatMessagesForThreadForUser.mockResolvedValue([]);
  mocks.getChatThreadFocusForUser.mockResolvedValue(null);
  mocks.getChatFocusContractForUser.mockResolvedValue(null);
  mocks.getChatTurnByTurnId.mockResolvedValue(null);
  mocks.generateChatTitle.mockResolvedValue(null);
  model = textOnlyModel("Clause 4 says the notice period is sixty days.");
  mocks.responses.mockReturnValue(model);
});

afterEach(() => {
  vi.resetAllMocks();
});

function request(body: Record<string, unknown>) {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId,
      messages: [{ role: "user", content: "Can I end this early?" }],
      ...body,
    }),
  });
}

/** The system text the model received: SignLoop's prompt plus the engine's tool notes. */
function systemPrompt(): string {
  const prompt = model.doStreamCalls[0]?.prompt ?? [];
  return prompt
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
}

function offeredTools(): string[] {
  return (model.doStreamCalls[0]?.tools ?? []).map((tool) => tool.name);
}

function savedUserMetadata() {
  const call = mocks.appendChatMessagesToThread.mock.calls[0]?.[0] as {
    messages: Array<{ role: string; metadata?: Record<string, unknown> }>;
  };
  return call.messages.find((message) => message.role === "user")?.metadata;
}

function savedAssistantMetadata() {
  const call = mocks.appendChatMessagesToThread.mock.calls[0]?.[0] as {
    messages: Array<{ role: string; metadata?: Record<string, unknown> }>;
  };
  return call.messages.find((message) => message.role === "assistant")?.metadata;
}

/** The final result: the done event of a stream, or the JSON body. */
function finalResult(text: string, stream: boolean): Record<string, unknown> {
  if (!stream) return JSON.parse(text) as Record<string, unknown>;
  const events = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return events.find((event) => event.type === "done")!;
}

function expectNothingSpent() {
  expect(mocks.claimGenerationOperation).not.toHaveBeenCalled();
  expect(mocks.admitChat).not.toHaveBeenCalled();
  expect(mocks.responses).not.toHaveBeenCalled();
  expect(model.doStreamCalls).toHaveLength(0);
  expect(mocks.appendChatMessagesToThread).not.toHaveBeenCalled();
}

describe.each([false, true])("a saved chat about one contract (stream=%s)", (stream) => {
  async function send(body: Record<string, unknown>) {
    const response = await POST(request({ stream, ...body }));
    const text = await response.text();
    return { status: response.status, text };
  }

  it("names the owner's contract in the system note on the first turn and stores the focus with it", async () => {
    mocks.getChatFocusContractForUser.mockResolvedValue(contract);

    expect((await send({ focusContractId: contractId.toUpperCase() })).status).toBe(200);

    expect(mocks.getChatThreadFocusForUser).toHaveBeenCalledWith("owner", threadId);
    expect(mocks.getChatFocusContractForUser).toHaveBeenCalledWith("owner", contractId);
    const system = systemPrompt();
    expect(system).toContain(`This conversation is about one of the user's contracts, id ${contractId}.`);
    expect(system).toContain(fenceUntrusted(contract.title));
    expect(system).toContain(`call read_contract with contractId ${contractId} first`);
    expect(system).toContain("The user has not confirmed a jurisdiction for this contract");
    expect(offeredTools()).toEqual(
      expect.arrayContaining([
        "read_contract",
        "list_contracts",
        "get_analysis",
        "list_decisions",
        "get_notes",
        "compare_drafts",
        "check_quotes",
      ]),
    );
    // Only the note names the contract: its text is read through read_contract, never inlined.
    expect(mocks.getContractWindowForUser).not.toHaveBeenCalled();
    expect(savedUserMetadata()).toEqual({ focusContractId: contractId });
  });

  it("includes the jurisdiction the owner confirmed", async () => {
    mocks.getChatFocusContractForUser.mockResolvedValue({
      ...contract,
      confirmedJurisdiction: "England and Wales",
    });

    await send({ focusContractId: contractId });

    expect(systemPrompt()).toContain(fenceUntrusted("England and Wales"));
    expect(systemPrompt()).not.toContain("has not confirmed");
  });

  it("answers a contract that is missing or another user's with the same 404, before any lease, quota, model or save", async () => {
    mocks.getChatFocusContractForUser.mockResolvedValue(null);

    const response = await send({ focusContractId: contractId });

    expect(response.status).toBe(404);
    expect(JSON.parse(response.text)).toEqual({ error: "Contract not found" });
    expect(mocks.getChatFocusContractForUser).toHaveBeenCalledWith("owner", contractId);
    expectNothingSpent();
  });

  it("rejects a malformed focus before touching the database", async () => {
    const response = await send({ focusContractId: "not-a-uuid" });

    expect(response.status).toBe(400);
    expect(mocks.getChatThreadFocusForUser).not.toHaveBeenCalled();
    expectNothingSpent();
  });

  it("keeps the thread's stored focus on a follow-up turn that sends none, checking ownership again", async () => {
    mocks.getChatThreadFocusForUser.mockResolvedValue({ contractId, contract });
    mocks.getRecentChatMessagesForThreadForUser.mockResolvedValue([
      savedRow(1, "user", "What is the notice period?"),
      savedRow(2, "assistant", "Sixty days."),
    ]);

    expect((await send({})).status).toBe(200);

    // The stored focus came with the owner's contract, so no client value was needed.
    expect(mocks.getChatFocusContractForUser).not.toHaveBeenCalled();
    expect(systemPrompt()).toContain(`id ${contractId}`);
    expect(savedUserMetadata()).toEqual({ focusContractId: contractId });
  });

  it("keeps the focus on a retry of the interrupted first turn", async () => {
    mocks.getChatThreadFocusForUser.mockResolvedValue({ contractId, contract });
    mocks.getRecentChatMessagesForThreadForUser.mockResolvedValue([
      { ...savedRow(1, "user", "Can I end this early?"), turnId, interrupted: "stopped" },
    ]);

    expect((await send({ turnId, focusContractId: contractId })).status).toBe(200);

    expect(systemPrompt()).toContain(`id ${contractId}`);
    expect(mocks.appendChatMessagesToThread).toHaveBeenCalledWith(
      expect.objectContaining({ turnId }),
    );
    expect(savedUserMetadata()).toEqual({ focusContractId: contractId });
  });

  it("replays a retried first turn that another request saved while this one waited, instead of refusing it", async () => {
    // Before the lease the thread had no focus yet; under the lease the overlapping request has
    // saved the turn, with its focus, so the retry gets that saved answer back.
    mocks.getChatThreadFocusForUser
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ contractId, contract });
    mocks.getChatFocusContractForUser.mockResolvedValue(contract);
    mocks.getRecentChatMessagesForThreadForUser.mockResolvedValue([
      { ...savedRow(1, "user", "Can I end this early?"), turnId },
      savedRow(2, "assistant", "Clause 9 allows it."),
    ]);
    mocks.getChatTurnByTurnId.mockResolvedValue([
      { ...savedRow(1, "user", "Can I end this early?"), turnId },
      savedRow(2, "assistant", "Clause 9 allows it."),
    ]);

    const response = await send({ turnId, focusContractId: contractId });

    expect(response.status).toBe(200);
    expect(response.text).toContain("Clause 9 allows it.");
    expect(mocks.getChatThreadFocusForUser).toHaveBeenCalledTimes(2);
    expect(mocks.admitChat).not.toHaveBeenCalled();
    expect(model.doStreamCalls).toHaveLength(0);
    expect(mocks.appendChatMessagesToThread).not.toHaveBeenCalled();
  });

  it("refuses a client focus that conflicts with the thread's stored one, never merging them", async () => {
    mocks.getChatThreadFocusForUser.mockResolvedValue({ contractId, contract });

    const response = await send({ focusContractId: otherContractId });

    expect(response.status).toBe(409);
    // The requested contract is read alongside the thread's focus, owner-scoped, and never used.
    expect(mocks.getChatFocusContractForUser).toHaveBeenCalledExactlyOnceWith(
      "owner",
      otherContractId,
    );
    expect(response.text).not.toContain(otherContractId);
    expectNothingSpent();
  });

  it("refuses to turn an ordinary chat with history into a focused one", async () => {
    mocks.getChatFocusContractForUser.mockResolvedValue(contract);
    mocks.getRecentChatMessagesForThreadForUser.mockResolvedValue([
      savedRow(1, "user", "Hello"),
      savedRow(2, "assistant", "Hi there."),
    ]);

    const response = await send({ focusContractId: contractId });

    expect(response.status).toBe(409);
    expect(mocks.admitChat).not.toHaveBeenCalled();
    expect(model.doStreamCalls).toHaveLength(0);
    expect(mocks.appendChatMessagesToThread).not.toHaveBeenCalled();
  });

  it("answers unfocused, without storing a focus, once the thread's contract was deleted", async () => {
    mocks.getChatThreadFocusForUser.mockResolvedValue({ contractId, contract: null });
    mocks.getRecentChatMessagesForThreadForUser.mockResolvedValue([
      savedRow(1, "user", "What is the notice period?"),
      savedRow(2, "assistant", "Sixty days."),
    ]);

    // Even the deleted contract's own id, sent by a page that has not noticed yet, is not a 404.
    expect((await send({ focusContractId: contractId })).status).toBe(200);

    expect(systemPrompt()).not.toContain("This conversation is about one of the user's contracts");
    expect(savedUserMetadata()).toBeUndefined();
  });

  it("keeps the deleted focus id when retrying an interrupted first turn so the deleted-contract notice stays", async () => {
    mocks.getChatThreadFocusForUser.mockResolvedValue({ contractId, contract: null });
    mocks.getRecentChatMessagesForThreadForUser.mockResolvedValue([
      { ...savedRow(1, "user", "Can I end this early?"), turnId, interrupted: "stopped" },
    ]);

    expect((await send({ turnId, focusContractId: contractId })).status).toBe(200);

    expect(systemPrompt()).not.toContain("This conversation is about one of the user's contracts");
    expect(savedUserMetadata()).toEqual({ focusContractId: contractId });
  });

  it("adds no focus note to an ordinary saved chat", async () => {
    expect((await send({})).status).toBe(200);

    expect(mocks.getChatFocusContractForUser).not.toHaveBeenCalled();
    expect(systemPrompt()).not.toContain("This conversation is about one of the user's contracts");
    // An ambiguous question without a focused agreement needs clarification before
    // consulting the private workspace.
    expect(offeredTools()).not.toContain("read_contract");
    expect(offeredTools()).not.toContain("check_quotes");
    expect(systemPrompt()).not.toContain("list_contracts");
    expect(savedUserMetadata()).toBeUndefined();
  });
});

const CONTRACT_TEXT = [
  "4. Notice",
  "Either party may end this lease by giving sixty days'",
  "written notice to the other party.",
].join("\n");
const REVISION = `sha256:${"a".repeat(64)}`;
const QUOTING_REPLY = [
  "Clause 4 allows it:",
  "",
  "> Either party may end this lease by giving sixty days’ written notice to the other party.",
  "",
  'It does not say "the Tenant may leave at any time without notice".',
].join("\n");
const EXPECTED_CHECKS = {
  contractId,
  revision: REVISION,
  checks: [
    {
      quote: "Either party may end this lease by giving sixty days’ written notice to the other party",
      status: "found",
    },
    { quote: "the Tenant may leave at any time without notice", status: "not_found" },
  ],
};

const REPAIRED_REPLY = [
  "Clause 4 allows either party to end the lease with sixty days' written notice:",
  "",
  "> Either party may end this lease by giving sixty days’ written notice to the other party.",
].join("\n");
const REPAIRED_CHECKS = {
  contractId,
  revision: REVISION,
  checks: [
    {
      quote:
        "Either party may end this lease by giving sixty days’ written notice to the other party",
      status: "found",
    },
  ],
};

function parseStreamEvents(text: string): Array<Record<string, unknown>> {
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe.each([false, true])("quotation checks in a saved chat (stream=%s)", (stream) => {
  async function send(body: Record<string, unknown>) {
    const response = await POST(request({ stream, ...body }));
    const text = await response.text();
    return {
      status: response.status,
      result: finalResult(text, stream),
      events: stream ? parseStreamEvents(text) : [],
    };
  }

  beforeEach(() => {
    model = textOnlyModel(QUOTING_REPLY);
    mocks.responses.mockReturnValue(model);
    mocks.getContractTextForUser.mockResolvedValue({
      id: contractId,
      title: contract.title,
      status: "ready",
      revision: REVISION,
      text: CONTRACT_TEXT,
      extractionWarning: null,
    });
  });

  it("runs once without emitting a revision when all quotations verify", async () => {
    model = textOnlyModel(REPAIRED_REPLY);
    mocks.responses.mockReturnValue(model);
    mocks.getChatFocusContractForUser.mockResolvedValue(contract);

    const { status, result, events } = await send({ focusContractId: contractId });

    expect(status).toBe(200);
    expect(mocks.getContractTextForUser).toHaveBeenCalledWith("owner", contractId);
    expect(savedAssistantMetadata()?.quoteChecks).toEqual(REPAIRED_CHECKS);
    expect(result.quoteChecks).toEqual(REPAIRED_CHECKS);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(mocks.admitChat).toHaveBeenCalledTimes(1);
    if (stream) {
      expect(events.some((event) => event.type === "revision")).toBe(false);
    }
  });

  it("runs one repair pass when a quotation fails, emits a revision event, and verifies the repaired reply", async () => {
    model = sequencedTextModel([QUOTING_REPLY, REPAIRED_REPLY]);
    mocks.responses.mockReturnValue(model);
    mocks.getChatFocusContractForUser.mockResolvedValue(contract);

    const { status, result, events } = await send({ focusContractId: contractId });

    expect(status).toBe(200);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(mocks.admitChat).toHaveBeenCalledTimes(1);
    // Repair pass received feedback naming the missing quotation.
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(
      "the Tenant may leave at any time without notice",
    );
    expect(result.message).toBe(REPAIRED_REPLY);
    expect(savedAssistantMetadata()?.quoteChecks).toEqual(REPAIRED_CHECKS);
    expect(result.quoteChecks).toEqual(REPAIRED_CHECKS);
    if (stream) {
      expect(events.map((event) => event.type)).toEqual([
        "delta",
        "revision",
        "done",
      ]);
      expect(events[1]).toEqual({ type: "revision", text: REPAIRED_REPLY });
    }
  });

  it("caps repair at one pass and keeps post-turn checkReplyQuotations as the final source of truth", async () => {
    mocks.getChatFocusContractForUser.mockResolvedValue(contract);

    const { status, result, events } = await send({ focusContractId: contractId });

    expect(status).toBe(200);
    expect(mocks.getContractTextForUser).toHaveBeenCalledWith("owner", contractId);
    expect(savedAssistantMetadata()?.quoteChecks).toEqual(EXPECTED_CHECKS);
    // A matched quotation also links the checked contract revision into contractEvidence for replay invalidation.
    expect(savedAssistantMetadata()?.contractEvidence).toEqual([
      { id: contractId, revision: REVISION },
    ]);
    expect(result.quoteChecks).toEqual(EXPECTED_CHECKS);
    // Pass 1 + at most one repair pass; admission is charged only once.
    expect(model.doStreamCalls).toHaveLength(2);
    expect(mocks.admitChat).toHaveBeenCalledTimes(1);
    if (stream) {
      expect(events.filter((event) => event.type === "revision")).toHaveLength(1);
    }
  });

  it("checks a follow-up turn against the thread's stored focus", async () => {
    mocks.getChatThreadFocusForUser.mockResolvedValue({ contractId, contract });
    mocks.getRecentChatMessagesForThreadForUser.mockResolvedValue([
      savedRow(1, "user", "What is the notice period?"),
      savedRow(2, "assistant", "Sixty days."),
    ]);

    await send({});

    expect(savedAssistantMetadata()?.quoteChecks).toEqual(EXPECTED_CHECKS);
  });

  it("never checks an unfocused reply, even one with quotations", async () => {
    const { status, result } = await send({});

    expect(status).toBe(200);
    expect(mocks.getContractTextForUser).not.toHaveBeenCalled();
    expect(savedAssistantMetadata()).not.toHaveProperty("quoteChecks");
    expect(result).not.toHaveProperty("quoteChecks");
  });

  it("loads no contract text for a focused reply that quotes nothing", async () => {
    model = textOnlyModel("Clause 4 gives a notice period of sixty days.");
    mocks.responses.mockReturnValue(model);
    mocks.getChatFocusContractForUser.mockResolvedValue(contract);

    const { result } = await send({ focusContractId: contractId });

    expect(mocks.getContractTextForUser).not.toHaveBeenCalled();
    expect(savedAssistantMetadata()).not.toHaveProperty("quoteChecks");
    expect(result).not.toHaveProperty("quoteChecks");
  });

  it.each([
    ["deleted mid-turn", () => mocks.getContractTextForUser.mockResolvedValue(null)],
    ["unreadable", () => mocks.getContractTextForUser.mockRejectedValue(new Error("db down"))],
  ])("saves the reply without checks when the contract is %s", async (_label, arrange) => {
    arrange();
    mocks.getChatFocusContractForUser.mockResolvedValue(contract);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const { status, result } = await send({ focusContractId: contractId });

    expect(status).toBe(200);
    expect(result.message).toBe(QUOTING_REPLY);
    expect(result.persisted).toBe(true);
    expect(mocks.appendChatMessagesToThread).toHaveBeenCalledTimes(1);
    expect(savedAssistantMetadata()).not.toHaveProperty("quoteChecks");
    expect(result).not.toHaveProperty("quoteChecks");
    consoleError.mockRestore();
  });

  it("returns a replayed turn's stored checks", async () => {
    mocks.getChatThreadFocusForUser.mockResolvedValue({ contractId, contract });
    mocks.getChatTurnByTurnId.mockResolvedValue([
      { ...savedRow(1, "user", "Can I end this early?"), turnId },
      { ...savedRow(2, "assistant", QUOTING_REPLY), quoteChecks: EXPECTED_CHECKS },
    ]);

    const { result } = await send({ turnId });

    expect(result.quoteChecks).toEqual(EXPECTED_CHECKS);
    expect(mocks.getContractTextForUser).not.toHaveBeenCalled();
    expect(model.doStreamCalls).toHaveLength(0);
  });
});

describe.each([
  ["signed-in", "owner"],
  ["anonymous", null],
])("%s temporary chat", (_label, userId) => {
  it("ignores focusContractId, valid or not, and never looks up or checks a contract", async () => {
    mocks.auth.mockResolvedValue({ userId });
    // Even a reply with quotations is never checked: a temporary chat has no focus.
    model = textOnlyModel(QUOTING_REPLY);
    mocks.responses.mockReturnValue(model);
    for (const focusContractId of [contractId, "not-a-uuid"]) {
      const response = await POST(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            temporary: true,
            focusContractId,
            messages: [{ role: "user", content: "Can I end this early?" }],
          }),
        }),
      );
      expect(response.status).toBe(200);
    }

    expect(mocks.getChatThreadFocusForUser).not.toHaveBeenCalled();
    expect(mocks.getChatFocusContractForUser).not.toHaveBeenCalled();
    expect(mocks.appendChatMessagesToThread).not.toHaveBeenCalled();
    expect(mocks.getContractTextForUser).not.toHaveBeenCalled();
    expect(model.doStreamCalls).toHaveLength(2);
    expect(systemPrompt()).not.toContain("This conversation is about one of the user's contracts");
  });
});
