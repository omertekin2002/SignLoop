import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import { recordTelemetry } from "../test-telemetry";
import { EMPTY_USAGE } from "./budget";
import { modelInputBytes, prepareModel, type ModelRequest } from "./model";
import type { RunRow } from "./types";

// Every durable-task model call goes through prepareModel: the parent's decisions (decide.ts), the
// independent review (verify.ts) and the researchers (specialists/delegate.ts). With a global
// integration registered, as instrumentation.ts registers Langfuse's, the real engine decision
// must report nothing, whatever LANGFUSE_RECORD_CONTENT says.

const SECRET = {
  instructions: "PRIVATE-INSTRUCTIONS-1D7C",
  request: "PRIVATE-REQUEST-5B21",
  document: "PRIVATE-DOCUMENT-9E40",
  answer: "PRIVATE-ANSWER-3A88",
  candidate: "PRIVATE-CANDIDATE-62F5",
  verdict: "PRIVATE-VERDICT-0C4D",
};

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function provider(content: "answer" | "review") {
  const languageModel = new MockLanguageModelV4({
    doGenerate: async () => ({
      content:
        content === "answer"
          ? [{ type: "text" as const, text: `Done. ${SECRET.answer}` }]
          : [
              {
                type: "tool-call" as const,
                toolCallId: "call-review",
                toolName: "submit_review",
                input: JSON.stringify({ feedback: SECRET.verdict }),
              },
            ],
      finishReason: {
        unified: content === "answer" ? "stop" : "tool-calls",
        raw: undefined,
      },
      usage,
      warnings: [],
    }),
  });
  const candidate: ChatProviderCandidate = {
    kind: "language-model",
    provider: "scripted",
    model: "stub",
    languageModel,
  };
  return { languageModel, providers: [candidate] };
}

const run = {
  id: "8b0f2e6c-41d3-4a5e-9f70-2c1d3b4a5e6f",
  work: { retries: 0 },
  usage: EMPTY_USAGE,
  remainingMs: 25 * 60_000,
} as RunRow;

// A decision after a read: the owner's request, a document's text as a tool result, the tools.
const DECISION: ModelRequest = {
  instructions: `Decide the next step. ${SECRET.instructions}`,
  messages: [
    { role: "user", content: `Summarize my notes. ${SECRET.request}` },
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
          output: { type: "text", value: SECRET.document },
        },
      ],
    },
  ],
  tools: {
    read_file: tool({
      description: "Read a selected file.",
      inputSchema: z.strictObject({ fileId: z.string() }),
    }),
  },
};

const REVIEW: ModelRequest = {
  instructions: `Review the candidate. ${SECRET.instructions}`,
  messages: [{ role: "user", content: `Candidate: ${SECRET.candidate}` }],
  tools: {
    submit_review: tool({
      description: "Submit the review.",
      inputSchema: z.strictObject({ feedback: z.string() }),
    }),
  },
  toolChoice: "required",
};

let probe: ReturnType<typeof recordTelemetry>;
beforeEach(() => {
  probe = recordTelemetry();
});
afterEach(() => {
  probe.restore();
  vi.unstubAllEnvs();
});

describe.each([undefined, "true"])(
  "a task model call with LANGFUSE_RECORD_CONTENT=%s",
  (recordContent) => {
    beforeEach(() => vi.stubEnv("LANGFUSE_RECORD_CONTENT", recordContent));

    it("sends a decision's request, document and answer to no integration", async () => {
      const { languageModel, providers } = provider("answer");
      const { reply } = await prepareModel(run, providers, DECISION).call(
        new AbortController().signal,
      );
      expect(reply).toMatchObject({
        ok: true,
        decision: { type: "answer", text: `Done. ${SECRET.answer}` },
      });
      // The model received the private text; telemetry received none of it, nor any event.
      const sent = JSON.stringify(languageModel.doGenerateCalls);
      for (const text of [SECRET.instructions, SECRET.request, SECRET.document])
        expect(sent).toContain(text);
      expect(probe.leaked(Object.values(SECRET))).toEqual([]);
      expect(probe.hooks()).toEqual([]);
    });

    it("sends an independent review's candidate and verdict to no integration", async () => {
      const { languageModel, providers } = provider("review");
      const { reply } = await prepareModel(run, providers, {
        reviewBytes: modelInputBytes(REVIEW),
      }).call(new AbortController().signal, REVIEW);
      expect(reply).toMatchObject({
        ok: true,
        decision: {
          type: "tool-calls",
          proposals: [
            { toolName: "submit_review", input: { feedback: SECRET.verdict } },
          ],
        },
      });
      expect(JSON.stringify(languageModel.doGenerateCalls)).toContain(
        SECRET.candidate,
      );
      expect(probe.leaked(Object.values(SECRET))).toEqual([]);
      expect(probe.hooks()).toEqual([]);
    });
  },
);
