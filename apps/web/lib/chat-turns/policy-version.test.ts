import { MockLanguageModelV4 } from "ai/test";
import { expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ providers: vi.fn() }));
vi.mock("@/lib/chat-engine-config", () => ({
  chatProviderCandidates: mocks.providers,
  chatToolSelectionEnabled: () => true,
  webSearchConfig: () => ({}),
  urlReaderConfig: () => ({}),
  httpFetchConfig: () => ({ userAgent: "test" }),
  imageGenerationConfig: () => ({ baseURL: "https://images.test", model: "test" }),
}));
import { generateTurnSegmentStream } from "../chat";
import { chatSystemPrompt } from "../chat-context";
import { chatGenerationOptions } from "../chat-generation-options";
import { canonicalDigest } from "../chat-runs/store";
import { TURN_LIMITS, TURN_REPLAY, WRAP_UP_AT } from "./limits";
import * as note from "./note";
import { TURN_POLICY_VERSION } from "./policy-version";

/** For TURN_POLICY_VERSION 1. After an intended change to these inputs, raise the version and update
 * this together. Saved tasks have their own pin (chat-runs/policy-version.test.ts). */
const PINNED_TURN_POLICY_DIGEST = 
  "b6d62a484434e9fb221bc8acf0715c99427bea0ef857a6cd3966c2870cde5afe";

/** The instructions and tools the model is sent, for a chat with a document and images on. */
async function sent() {
  const model = new MockLanguageModelV4({
    doStream: async () => {
      throw new Error("Only the request matters");
    },
  });
  mocks.providers.mockReturnValue([
    { kind: "language-model", provider: "test", model: "test", languageModel: model },
  ]);
  const run = async () => {
    for await (const chunk of generateTurnSegmentStream(
      [
        { role: "system", content: `${chatSystemPrompt("default")}\n\n${note.TURN_NOTE}` },
        { role: "user", content: "Question" },
      ],
      chatGenerationOptions({
        userId: "owner", temporary: false, focusContract: null, approvalSecret: null,
        enableWebSearch: true, enableImageGeneration: true,
        documents: [{ id: "0f0e0d0c-0b0a-4908-8706-050403020100", name: "a.txt", mediaType: "text/plain", size: 1, text: "a" }] as never,
        plan: { threadId: "thread", plan: null },
      }),
      {
        now: () => new Date("2026-12-24T00:00:00.000Z"),
        guardExtension: (extension) => extension,
        onFile: () => {},
        savePlan: async () => ({ status: "not_found" }),
        privatePlan: false,
      },
    ))
      void chunk;
  };
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(run()).rejects.toThrow("Only the request matters");
  const { prompt, tools } = model.doStreamCalls[0]!;
  return { instructions: prompt[0]!.content, tools: tools! };
}

it("pins what a unified turn tells the model, its menu and its limits", async () => {
  expect(TURN_POLICY_VERSION).toBe(1);
  const { instructions, tools } = await sent();
  // No contract write, and nothing that finds more tools: approvals come with a later phase.
  expect(tools.map(({ name }) => name)).toEqual([
    "search_web", "read_url", "http_get", "list_contracts", "read_contract", "get_analysis",
    "list_decisions", "get_notes", "compare_drafts", "read_file", "create_file", "update_plan",
    "generate_image",
  ]);
  expect(
    canonicalDigest({
      instructions, tools, notes: { ...note }, limits: TURN_LIMITS, replay: TURN_REPLAY, wrapUp: WRAP_UP_AT,
    }),
  ).toBe(PINNED_TURN_POLICY_DIGEST);
});
