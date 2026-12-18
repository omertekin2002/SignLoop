import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contractAnalysisSegments } from "./source-citations";
import {
  completed,
  contractOf,
  mergeOutput,
  sectionOutput,
  streamed,
} from "./fixtures/analysis-provider";

const singlePayload = {
  risk_badge: "LOW",
  key_points: ["Payment is monthly"],
  summary: {
    renewal: { auto_renew: false },
    cancellation: { how: "Email notice", notice_period_days: 30 },
  },
};

function requestBodies(
  fetchMock: ReturnType<typeof vi.fn>,
): Array<Record<string, unknown>> {
  return fetchMock.mock.calls.map(
    ([, init]) =>
      JSON.parse(String((init as RequestInit | undefined)?.body)) as Record<
        string,
        unknown
      >,
  );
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

describe("analysis Responses API store: false", () => {
  it("sends store: false on unstreamed primary and OpenRouter fallback requests", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: "Primary unavailable" } },
          { status: 503 },
        ),
      )
      .mockResolvedValueOnce(completed(singlePayload));
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeText } = await import("./analysis");

    const answer = await analyzeText("Monthly payment agreement", undefined, {
      primaryModel: "gpt-6.2-sol",
    });

    expect(answer.provider).toBe("openrouter");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const bodies = requestBodies(fetchMock);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.store).toBe(false);
    }
  });

  it("sends store: false on streamed requests when activity reporting is enabled", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(streamed(singlePayload, { summary: ["**Reading**"] }));
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeText } = await import("./analysis");

    await analyzeText("Monthly payment agreement", undefined, {
      primaryModel: "gpt-6.2-sol",
      onActivity: vi.fn(),
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [body] = requestBodies(fetchMock);
    expect(body).toMatchObject({ stream: true, store: false });
  });

  it("keeps store: false across JSON-mode and reasoning-summary compatibility retries", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: "Unsupported parameter: text.format", param: "text.format" } },
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              message: "Unsupported parameter: reasoning.summary",
              param: "reasoning.summary",
            },
          },
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(streamed(singlePayload));
    vi.stubGlobal("fetch", fetchMock);
    const { analyzeText } = await import("./analysis");

    await analyzeText("Monthly payment agreement", undefined, {
      primaryModel: "gpt-6.2-sol",
      onActivity: vi.fn(),
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const bodies = requestBodies(fetchMock);
    expect(bodies[0]).toMatchObject({
      store: false,
      stream: true,
      text: { format: { type: "json_object" } },
      reasoning: { summary: "auto" },
    });
    expect(bodies[1]).toMatchObject({
      store: false,
      stream: true,
      reasoning: { summary: "auto" },
    });
    expect(bodies[1]).not.toHaveProperty("text");
    expect(bodies[2]).toMatchObject({
      store: false,
      stream: true,
    });
    expect(bodies[2]).not.toHaveProperty("text");
    expect(bodies[2]?.reasoning).not.toHaveProperty("summary");
  });

  it.each(["unstreamed", "streamed"] as const)(
    "sends store: false on every section call and the merge call (%s)",
    async (mode) => {
      const text = contractOf(175);
      const segments = contractAnalysisSegments(text);
      expect(segments).toHaveLength(2);
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input?: string };
        const match = String(body.input ?? "").match(
          /This request contains section (\d+) of/,
        );
        const output = match
          ? sectionOutput(segments[Number(match[1]) - 1]!)
          : mergeOutput();
        return mode === "streamed" ? streamed(output) : completed(output);
      });
      vi.stubGlobal("fetch", fetchMock);
      const { analyzeText } = await import("./analysis");

      await analyzeText(text, undefined, {
        primaryModel: "gpt-6.2-sol",
        ...(mode === "streamed" ? { onActivity: vi.fn() } : {}),
      });

      expect(fetchMock).toHaveBeenCalledTimes(3);
      const bodies = requestBodies(fetchMock);
      for (const body of bodies) {
        expect(body.store).toBe(false);
        if (mode === "streamed") {
          expect(body.stream).toBe(true);
        } else {
          expect(body).not.toHaveProperty("stream");
        }
      }
    },
  );
});
