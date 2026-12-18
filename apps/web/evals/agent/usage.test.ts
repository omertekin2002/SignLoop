import { afterEach, describe, expect, it, vi } from "vitest";
import {
  proxyTokens,
  REASONING_TOKENS as WORKER_REASONING_TOKENS,
  type Output,
} from "@/lib/chat-runs/test-worker";
import { REPLAY_MODEL } from "../harness";
import { REPLAY_BASE_URL } from "../transport";
import { createModelReplay, streamedStepEvents } from "./model-replay";
import {
  MEMORY_SAMPLE_INTERVAL_MS,
  normalizeRequestText,
  normalizeSizes,
  proxyUsage,
  REASONING_TOKENS,
  replayCallTokens,
  startMemorySampler,
} from "./usage";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("agent token proxy", () => {
  it("matches the durable arms proxyTokens on shared samples", () => {
    expect(REASONING_TOKENS).toBe(WORKER_REASONING_TOKENS);
    const samples: Array<{
      call: { prompt: unknown; tools?: unknown };
      output: Output;
    }> = [
      {
        call: {
          prompt: [
            { role: "user", content: [{ type: "text", text: "Grüße" }] },
          ],
          tools: [{ type: "function", name: "done" }],
        },
        output: "Hi.",
      },
      {
        call: { prompt: [] },
        output: [{ name: "done", input: {} }],
      },
      {
        call: {
          prompt: {
            instructions: "Compare the eight pricing pages.",
            input: [{ role: "user", content: "Compare 12 seats in EUR (€10)." }],
            tools: [{ type: "function", name: "read_url", parameters: {} }],
          },
        },
        output: [
          {
            name: "read_url",
            input: { url: "https://slotwise.example.com/pricing" },
          },
        ],
      },
      {
        call: {
          prompt: [{ role: "system", content: "Answer plainly." }],
          tools: [
            { type: "function", name: "search_web" },
            { type: "function", name: "create_file" },
          ],
        },
        output: "Tandem Slots is 62.00 USD per month.",
      },
    ];

    for (const sample of samples) {
      const worker = proxyTokens(sample.call, sample.output);
      expect(proxyUsage(sample.call, sample.output)).toEqual({
        input: worker.inTokens,
        output: worker.outTokens,
      });
    }
  });

  it("matches proxyTokens for replayCallTokens when no request normalization applies", () => {
    const body = {
      instructions: "Use plain wording.",
      input: [{ role: "user", content: "Write four lines about cafés." }],
      tools: [{ type: "function", name: "find_tools" }],
    };
    const step = {
      text: "Four short lines.",
      tool_calls: [{ name: "find_tools", input: { query: "poem" } }],
    };
    const tokens = replayCallTokens(body, step);
    const workerInput = proxyTokens({ prompt: body }, "ignored");
    const expectedOutput =
      Math.ceil(Buffer.byteLength(JSON.stringify(step)) / 4) +
      WORKER_REASONING_TOKENS;
    expect(tokens).toEqual({
      input: workerInput.inTokens,
      output: expectedOutput,
    });
  });

  it("normalizes numeric size, bytes and byteLength fields in raw and escaped JSON", () => {
    expect(
      normalizeSizes('{"size":1423,"bytes": 4096,"byteLength":81920}'),
    ).toBe('{"size":0,"bytes": 0,"byteLength":0}');

    const toolOutput = JSON.stringify({
      type: "function_call_output",
      output: JSON.stringify({
        status: "attached",
        id: "file-1",
        name: "brief.pdf",
        mediaType: "application/pdf",
        size: 14_829,
        bytes: 14_829,
        byteLength: 14_829,
      }),
    });
    expect(normalizeSizes(toolOutput)).toBe(
      JSON.stringify({
        type: "function_call_output",
        output: JSON.stringify({
          status: "attached",
          id: "file-1",
          name: "brief.pdf",
          mediaType: "application/pdf",
          size: 0,
          bytes: 0,
          byteLength: 0,
        }),
      }),
    );

    // Non-numeric values and other key names are untouched.
    expect(
      normalizeSizes(
        '{"size":"large","oversize":99,"file_size":42,"count":7}',
      ),
    ).toBe('{"size":"large","oversize":99,"file_size":42,"count":7}');
  });

  it("produces identical request token proxies across different UUIDs, timestamps, dates and file sizes", () => {
    const buildBody = (opts: {
      iso: string;
      date: string;
      fileId: string;
      size: number;
      bytes: number;
      byteLength: number;
    }) => ({
      instructions: `Current UTC timestamp: ${opts.iso}\nCurrent UTC calendar date: ${opts.date}\nDates before ${opts.date} are in the past.`,
      input: [
        {
          type: "function_call_output",
          call_id: "call_1",
          output: JSON.stringify({
            status: "attached",
            id: opts.fileId,
            name: "scheduling-recommendation.pdf",
            mediaType: "application/pdf",
            size: opts.size,
            bytes: opts.bytes,
            byteLength: opts.byteLength,
          }),
        },
      ],
      tools: [{ type: "function", name: "create_file" }],
    });

    const first = buildBody({
      iso: "2026-01-01T00:00:00.000Z",
      date: "2026-01-01",
      fileId: "11111111-2222-4333-8444-555555555555",
      size: 9_998,
      bytes: 9_998,
      byteLength: 9_998,
    });
    const second = buildBody({
      iso: "2027-06-15T12:34:56.789Z",
      date: "2027-06-15",
      fileId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      size: 100_005,
      bytes: 100_005,
      byteLength: 100_005,
    });

    expect(normalizeRequestText(JSON.stringify(first))).toBe(
      normalizeRequestText(JSON.stringify(second)),
    );
    expect(replayCallTokens(first, { text: "Done." })).toEqual(
      replayCallTokens(second, { text: "Done." }),
    );
  });

  it("reports normalized token proxies in response.completed.usage and ModelCall.tokens", async () => {
    const step = { text: "Answer." };
    const replay = createModelReplay([step]);
    const body = {
      model: REPLAY_MODEL,
      stream: true,
      instructions: "System prompt.",
      input: [{ role: "user", content: "Hello" }],
      tools: [{ type: "function", name: "find_tools" }],
    };
    const response = await replay.fetch(`${REPLAY_BASE_URL}/responses`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    const expected = replayCallTokens(body, step);
    expect(replay.calls[0]?.tokens).toEqual(expected);

    const sse = await response.text();
    const completed = sse
      .split("\n\n")
      .map((chunk) =>
        chunk
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice("data: ".length),
      )
      .filter((line): line is string => Boolean(line))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((event) => event.type === "response.completed");

    expect(completed).toMatchObject({
      response: {
        usage: {
          input_tokens: expected.input,
          output_tokens: expected.output,
          total_tokens: expected.input + expected.output,
        },
      },
    });

    // Direct callers of streamedStepEvents receive the passed tokens too.
    const events = streamedStepEvents(step, 0, expected);
    const done = events.at(-1) as { response: { usage: Record<string, number> } };
    expect(done.response.usage).toEqual({
      input_tokens: expected.input,
      output_tokens: expected.output,
      total_tokens: expected.input + expected.output,
    });
  });

  it("leaves ModelCall.tokens null when a scripted step fails", async () => {
    const replay = createModelReplay([{ fail: { status: 503 } }]);
    const response = await replay.fetch(`${REPLAY_BASE_URL}/responses`, {
      method: "POST",
      body: JSON.stringify({
        model: REPLAY_MODEL,
        stream: true,
        input: [{ role: "user", content: "Hi" }],
      }),
    });
    expect(response.status).toBe(503);
    expect(replay.calls[0]?.tokens).toBeNull();
  });
});

describe("memory sampler", () => {
  it("tracks peak deltas, floors decreases at zero, and unrefs its 20 ms interval", () => {
    expect(MEMORY_SAMPLE_INTERVAL_MS).toBe(20);
    const unref = vi.fn();
    let tick: (() => void) | null = null;
    const fakeTimer = { unref } as unknown as ReturnType<typeof setInterval>;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((fn: () => void) => {
        tick = fn;
        return fakeTimer;
      }) as typeof setInterval);
    const clearIntervalSpy = vi
      .spyOn(globalThis, "clearInterval")
      .mockImplementation(() => undefined);

    const readings = [
      { rss: 100, heapTotal: 80, heapUsed: 50, external: 0, arrayBuffers: 0 },
      { rss: 90, heapTotal: 80, heapUsed: 40, external: 0, arrayBuffers: 0 },
      { rss: 175, heapTotal: 120, heapUsed: 95, external: 0, arrayBuffers: 0 },
      { rss: 110, heapTotal: 90, heapUsed: 45, external: 0, arrayBuffers: 0 },
    ];
    let index = 0;
    vi.spyOn(process, "memoryUsage").mockImplementation(
      (() => readings[Math.min(index++, readings.length - 1)]!) as unknown as typeof process.memoryUsage,
    );

    const sampler = startMemorySampler();
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 20);
    expect(unref).toHaveBeenCalledTimes(1);
    tick!();
    tick!();
    const peak = sampler.stop();
    expect(clearIntervalSpy).toHaveBeenCalledWith(fakeTimer);
    expect(peak).toEqual({ heapPeakDeltaBytes: 45, rssPeakDeltaBytes: 75 });
    // Calling stop() again is idempotent.
    expect(sampler.stop()).toEqual(peak);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it("floors negative deltas at zero when memory shrinks", () => {
    const readings = [
      { rss: 200, heapTotal: 100, heapUsed: 80, external: 0, arrayBuffers: 0 },
      { rss: 150, heapTotal: 90, heapUsed: 40, external: 0, arrayBuffers: 0 },
    ];
    let index = 0;
    vi.spyOn(process, "memoryUsage").mockImplementation(
      (() => readings[Math.min(index++, readings.length - 1)]!) as unknown as typeof process.memoryUsage,
    );
    const sampler = startMemorySampler(1_000);
    expect(sampler.stop()).toEqual({
      heapPeakDeltaBytes: 0,
      rssPeakDeltaBytes: 0,
    });
  });
});
