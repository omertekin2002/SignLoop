import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const payload = JSON.stringify({
  risk_badge: "LOW",
  key_points: ["Payment is monthly"],
  summary: {
    renewal: { auto_renew: false },
    cancellation: { how: "Email notice", notice_period_days: 30 },
  },
});

function providerResponse(status: string | undefined, text = payload) {
  return Response.json({
    id: "resp_test",
    usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
    object: "response",
    status,
    incomplete_details:
      status === "incomplete" ? { reason: "max_output_tokens" } : null,
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
  });
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("PRIMARY_LLM_BASE_URL", "https://analysis.test/v1");
  vi.stubEnv("PRIMARY_LLM_API_KEY", "test-primary-key");
  vi.stubEnv("OPENROUTER_API_KEY", "test-fallback-key");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("analysis response completion", () => {
  it.each(["gpt-6.1-sol", "gemini-3-flash", "openrouter/free", null])(
    "requests high effort for analysis with model selection %s",
    async (primaryModel) => {
      const fetchMock = vi.fn().mockResolvedValue(providerResponse("completed"));
      vi.stubGlobal("fetch", fetchMock);
      const { analyzeText } = await import("./analysis");

      await analyzeText("Monthly payment agreement", undefined, { primaryModel });

      expect(fetchMock).toHaveBeenCalledOnce();
      const request = JSON.parse(
        String((fetchMock.mock.calls[0]![1] as RequestInit).body),
      );
      expect(request.reasoning).toEqual({ effort: "high" });
    },
  );

  it("merges provider and input-coverage notices without losing or repeating either", async () => {
    const { analyzeText, buildAnalysisPrompt } = await import("./analysis");
    const contract = "Monthly payment agreement";
    // More context documents than the prompt takes, so the input itself carries a notice.
    const contextDocuments = Array.from({ length: 9 }, (_, index) => ({
      title: `Policy ${index + 1}`,
      text: `Context document ${index + 1}`,
    }));
    const { coverageNotices } = buildAnalysisPrompt(
      contract,
      undefined,
      contextDocuments,
    );
    expect(coverageNotices).toHaveLength(1);
    const fetchMock = vi.fn().mockResolvedValue(
      providerResponse(
        "completed",
        JSON.stringify({
          ...JSON.parse(payload),
          coverage_notices: ["No region was provided.", ...coverageNotices],
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const answer = await analyzeText(contract, undefined, { contextDocuments });
    expect(answer.result.coverage_notices).toEqual([
      ...coverageNotices,
      "No region was provided.",
    ]);
    expect(answer.result.key_points).toContain(coverageNotices[0]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["incomplete", "failed", undefined])(
    "rejects status %s without repair or another provider call",
    async (status) => {
      const fetchMock = vi.fn().mockResolvedValue(providerResponse(status));
      vi.stubGlobal("fetch", fetchMock);
      const { analyzeText } = await import("./analysis");

      await expect(analyzeText("Monthly payment agreement")).rejects.toThrow(
        /Analysis response did not complete/,
      );
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("rejects prose output without a repair call or another provider call", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        providerResponse("completed", "I'm sorry, I can't analyze this contract."),
      );
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeText } = await import("./analysis");

    await expect(analyzeText("Monthly payment agreement")).rejects.toThrow(
      /could not be parsed/,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["{", '{"risk_badge": "LOW", "key_points": [}', 'Refusal with a stray {']) (
    "rejects unrecoverable output %s without repair or fallback", async (malformed) => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(providerResponse("completed", malformed))
        .mockResolvedValueOnce(providerResponse("completed"));
      vi.stubGlobal("fetch", fetchMock);
      const { analyzeText } = await import("./analysis");
      await expect(analyzeText("Monthly payment agreement")).rejects.toThrow(/could not be parsed/);
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it.each([payload, `\`\`\`json\n${payload}\n\`\`\``, payload.replace(/}$/, ",}")])(
    "accepts complete facts with deterministic syntax recovery", async (content) => {
      const fetchMock = vi.fn().mockResolvedValue(providerResponse("completed", content));
      vi.stubGlobal("fetch", fetchMock);
      const { analyzeText } = await import("./analysis");
      const answer = await analyzeText("Monthly payment agreement");
      expect(answer.result.key_points).toContain("Payment is monthly");
      expect(answer.promptTokens).toBe(12);
      expect(answer.completionTokens).toBe(7);
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );
});

describe("analysis notice-period normalization", () => {
  function noticePayload(cancellation: Record<string, unknown>) {
    return JSON.stringify({
      ...JSON.parse(payload),
      summary: {
        renewal: { auto_renew: false },
        cancellation: { how: "Email notice", ...cancellation },
      },
    });
  }

  it.each([
    [{ notice_period: 30 }, 30, null],
    [{ notice_period_days: 30, notice_period_text: "Not specified" }, 30, null],
    [{ notice_period: "10 business days" }, null, "10 business days"],
    [{ notice_period_days: 2, notice_period_text: "2 months" }, null, "2 months"],
    [{ notice_period: null }, null, null],
  ])("accepts %j in one provider call", async (cancellation, days, text) => {
    const fetchMock = vi.fn().mockResolvedValue(
      providerResponse("completed", noticePayload(cancellation)),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeText } = await import("./analysis");

    const answer = await analyzeText("Monthly payment agreement");
    expect(answer.result.summary.cancellation).toMatchObject({
      notice_period_days: days,
      notice_period_text: text,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("still rejects a fractional legacy day count without a fallback call", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        providerResponse("completed", noticePayload({ notice_period: 30.5 })),
      )
      .mockResolvedValueOnce(providerResponse("completed"));
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeText } = await import("./analysis");

    await expect(analyzeText("Monthly payment agreement")).rejects.toThrow(
      /omitted or unusable/,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("analysis JSON format compatibility", () => {
  it.each([
    { message: "Unsupported parameter: text.format", param: "text.format" },
    { message: "Unsupported parameter", param: "response_format" },
    { message: "Invalid value: json_object", param: null },
  ])("retries a rejected JSON-format option: $message", async (error) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error }, { status: 400 }))
      .mockResolvedValueOnce(providerResponse("completed"));
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeText } = await import("./analysis");

    const answer = await analyzeText("Monthly payment agreement");
    expect(answer.provider).toBe("primary-openai-compatible");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const bodies = fetchMock.mock.calls.map((call) =>
      JSON.parse(String((call[1] as RequestInit).body)),
    );
    expect(bodies[0].text).toEqual({ format: { type: "json_object" } });
    expect(bodies[1]).not.toHaveProperty("text");
    for (const body of bodies) expect(body.reasoning).toEqual({ effort: "high" });
  });

  it.each([
    { status: 400, message: "Unsupported model audit-model", param: "model" },
    { status: 429, message: "JSON mode requests are not supported during overload", param: null },
    { status: 503, message: "JSON mode service unavailable", param: null },
  ])("does not resend an unrelated $status error to the same model", async ({ status, ...error }) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error }, { status }))
      .mockResolvedValueOnce(providerResponse("completed"));
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeText } = await import("./analysis");

    const answer = await analyzeText("Monthly payment agreement");
    expect(answer.provider).toBe("openrouter");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("analysis.test");
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("openrouter.ai");
    expect(JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body)).text)
      .toEqual({ format: { type: "json_object" } });
    for (const [, init] of fetchMock.mock.calls) {
      expect(JSON.parse(String((init as RequestInit).body)).reasoning).toEqual({
        effort: "high",
      });
    }
  });
});

describe("analysis activity", () => {
  // A streamed Responses reply: reasoning summary parts, then the JSON in two deltas.
  function streamedResponse(
    summary: string[],
    { text = payload, model = "gpt-6.2-sol", finalOutput = true } = {},
  ) {
    const message = {
      type: "message",
      id: "msg_1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    };
    const events = [
      { type: "response.created", response: { id: "resp_1", status: "in_progress", model } },
      ...summary.flatMap((part, index) => [
        { type: "response.reasoning_summary_part.added", item_id: "rs_1", output_index: 0, summary_index: index, part: { type: "summary_text", text: "" } },
        { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: index, delta: part },
      ]),
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: text.slice(0, 10) },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: text.slice(10) },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          object: "response",
          model,
          status: "completed",
          incomplete_details: null,
          output: finalOutput ? [message] : [],
          usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
        },
      },
    ];
    return new Response(
      events
        .map((event, sequence) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence })}\n\n`)
        .join(""),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  }
  const bodies = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit).body)));

  it("streams the call with reasoning summaries and reports it, with the same result as an unstreamed call", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(providerResponse("completed"))
      .mockResolvedValueOnce(streamedResponse(["**Reading the fees**", "**Checking renewal**"]));
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeText } = await import("./analysis");
    const onActivity = vi.fn();

    const plain = await analyzeText("Monthly payment agreement", undefined, { primaryModel: "gpt-6.2-sol" });
    const followed = await analyzeText("Monthly payment agreement", undefined, {
      primaryModel: "gpt-6.2-sol",
      onActivity,
    });

    expect(followed).toEqual(plain);
    const [unstreamed, streamed] = bodies(fetchMock);
    expect(unstreamed).not.toHaveProperty("stream");
    expect(unstreamed.reasoning).toEqual({ effort: "high" });
    expect(streamed).toMatchObject({
      stream: true,
      reasoning: { effort: "high", summary: "auto" },
      text: { format: { type: "json_object" } },
    });
    const events = onActivity.mock.calls.map(([event]) => event);
    expect(events.filter((event) => event.kind === "call")).toEqual([
      { kind: "call", id: "contract", label: "Reading the contract", status: "running", model: "gpt-6.2-sol", attempt: 1 },
      { kind: "call", id: "contract", label: "Reading the contract", status: "writing", model: "gpt-6.2-sol", attempt: 1 },
      { kind: "call", id: "contract", label: "Reading the contract", status: "done", model: "gpt-6.2-sol", attempt: 1 },
    ]);
    // Reasoning comes before the answer starts.
    const kinds = events.map((event) => (event.kind === "call" ? event.status : event.kind));
    expect(kinds.indexOf("writing")).toBeGreaterThan(kinds.lastIndexOf("reasoning"));
    expect(
      events.filter((event) => event.kind === "reasoning").map((event) => event.text).join(""),
    ).toBe("**Reading the fees**\n\n**Checking renewal**");
  });

  it("reads the streamed text when the final event leaves the output out", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(streamedResponse([], { finalOutput: false })));
    const { analyzeText } = await import("./analysis");
    const answer = await analyzeText("Monthly payment agreement", undefined, { onActivity: vi.fn() });
    expect(answer.result.key_points).toEqual(["Payment is monthly"]);
    expect(answer.promptTokens).toBe(12);
  });

  it("retries without reasoning summaries when the provider rejects them, still streaming", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: "Unsupported parameter: reasoning.summary", param: "reasoning.summary" } },
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(streamedResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeText } = await import("./analysis");

    const answer = await analyzeText("Monthly payment agreement", undefined, { onActivity: vi.fn() });
    expect(answer.provider).toBe("primary-openai-compatible");
    const [first, second] = bodies(fetchMock);
    expect(first.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(second).toMatchObject({ stream: true, reasoning: { effort: "high" }, text: { format: { type: "json_object" } } });
    expect(second.reasoning).not.toHaveProperty("summary");
  });

  it("reports a fallback as a second attempt of the same call, on the model that answered", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { message: "Upstream unavailable" } }, { status: 503 }))
      .mockResolvedValueOnce(streamedResponse(["**Fallback reading**"]));
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeText } = await import("./analysis");
    const { OPENROUTER_MODELS } = await import("./model-settings");
    const onActivity = vi.fn();

    const answer = await analyzeText("Monthly payment agreement", undefined, {
      primaryModel: "gpt-6.2-sol",
      onActivity,
    });
    expect(answer.provider).toBe("openrouter");
    expect(
      onActivity.mock.calls
        .map(([event]) => event)
        .filter((event) => event.kind === "call")
        .map(({ status, model, attempt }) => [status, model, attempt]),
    ).toEqual([
      ["running", "gpt-6.2-sol", 1],
      ["running", OPENROUTER_MODELS[0], 2],
      ["writing", OPENROUTER_MODELS[0], 2],
      ["done", OPENROUTER_MODELS[0], 2],
    ]);
  });

  it("reports a call that fails on every model", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ error: { message: "Upstream unavailable" } }, { status: 503 })),
    );
    const { analyzeText } = await import("./analysis");
    const onActivity = vi.fn();
    await expect(
      analyzeText("Monthly payment agreement", undefined, { primaryModel: "gpt-6.2-sol", onActivity }),
    ).rejects.toThrow();
    expect(onActivity).toHaveBeenLastCalledWith({
      kind: "call",
      id: "contract",
      label: "Reading the contract",
      status: "failed",
      model: "gpt-6.2-sol",
      attempt: 1,
    });
  });
});
