import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_STREAM_UPDATE_MS,
  createChatImageUrls,
  createInlineImageConverter,
  parseToolActivity,
  readChatApiResponse,
  type ChatApiStreamSnapshot,
  type ChatImageUrls,
} from "./chat-api-response";
import { compactInlineImageDataUris } from "./chat-history-bounds";

const encoder = new TextEncoder();
const delta = (text: string) => ({ type: "delta", text });
const done = (message = "authoritative answer") => ({ type: "done", message });
const activity = {
  id: "search",
  tool: "search_web",
  query: "sources",
  status: "running",
};
const tool = (status = "running") => ({
  type: "tool",
  activity: { ...activity, status },
});
const line = (event: unknown) => JSON.stringify(event) + "\n";
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function source(
  options: { contentType?: string; cancel?: () => Promise<void> } = {},
) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn(options.cancel);
  const stream = new ReadableStream<Uint8Array>(
    {
      start(value) {
        controller = value;
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  const getReader = stream.getReader.bind(stream);
  let activeReads = 0;
  let maxReads = 0;
  let readCount = 0;
  vi.spyOn(stream, "getReader").mockImplementation(() => {
    const reader = getReader();
    const read = reader.read.bind(reader);
    vi.spyOn(reader, "read").mockImplementation(() => {
      readCount++;
      maxReads = Math.max(maxReads, ++activeReads);
      return read().then(
        (value) => {
          activeReads--;
          return value;
        },
        (error: unknown) => {
          activeReads--;
          throw error;
        },
      );
    });
    return reader;
  });
  return {
    response: new Response(stream, {
      headers: {
        "Content-Type": options.contentType ?? "application/x-ndjson",
      },
    }),
    stream,
    cancel,
    send: (...events: unknown[]) =>
      controller.enqueue(encoder.encode(events.map(line).join(""))),
    bytes: (bytes: Uint8Array) => controller.enqueue(bytes),
    close: () => controller.close(),
    error: () => controller.error(new Error("connection lost")),
    get reads() {
      return { active: activeReads, max: maxReads, count: readCount };
    },
  };
}
function collect(iterator: AsyncGenerator<ChatApiStreamSnapshot>) {
  const snapshots: ChatApiStreamSnapshot[] = [];
  // Observe failures immediately, avoiding unhandled rejections before a later assertion.
  const completed = (async () => {
    try {
      for await (const value of iterator) snapshots.push(value);
      return null;
    } catch (error) {
      return error;
    }
  })();
  return { snapshots, completed };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("production chat response coalescing", () => {
  it("retains downloadable files on terminal completion", async () => {
    const files = [{ id: "abcdef01-2345-4678-9abc-def012345678", name: "notes.txt", mediaType: "text/plain", size: 5, data: "SGVsbG8=" }];
    const documents = [{ id: files[0]!.id, name: "notes.txt", mediaType: "text/plain", size: 5, text: "Hello" }];
    const response = new Response(line({ type: "done", message: "Here are your notes.", files, documents }), { headers: { "Content-Type": "application/x-ndjson" } });
    const result = await readChatApiResponse(response).next();
    expect(result.value).toMatchObject({ done: true, files, documents });
  });
  it("reports a title still being written only when the server says so", async () => {
    for (const [titlePending, expected] of [
      [true, true],
      [undefined, undefined],
      ["yes", undefined],
    ] as const) {
      const event = { ...done("complete"), ...(titlePending === undefined ? {} : { titlePending }) };
      const streamed = await readChatApiResponse(
        new Response(line(event), { headers: { "Content-Type": "application/x-ndjson" } }),
      ).next();
      const json = await readChatApiResponse(Response.json(event)).next();
      for (const result of [streamed, json]) {
        expect(result.value?.done).toBe(true);
        expect(result.value?.titlePending).toBe(expected);
        if (expected === undefined) expect(result.value).not.toHaveProperty("titlePending");
      }
    }
  });
  it("paints first useful text immediately, even after tools and whitespace", async () => {
    const input = source();
    const run = collect(readChatApiResponse(input.response));
    input.send(tool(), delta("  "));
    await settle();
    expect(run.snapshots).toHaveLength(1);
    expect(run.snapshots[0]?.toolActivity).toEqual([activity]);
    input.send(delta("first"));
    await settle();
    expect(run.snapshots.map((s) => s.message)).toEqual(["", "  first"]);
    expect(vi.getTimerCount()).toBe(0);
    input.send(done());
    expect(await run.completed).toBeNull();
    expect(input.cancel).toHaveBeenCalledTimes(1);
    expect(input.stream.locked).toBe(false);
  });
  it("reduces 101 delta events to first text + one timer paint + terminal", async () => {
    const input = source();
    const run = collect(readChatApiResponse(input.response));
    input.send(delta("0"));
    await settle();
    input.send(...Array.from({ length: 100 }, () => delta("x")));
    await settle();
    expect(run.snapshots).toHaveLength(1);
    expect(input.reads).toMatchObject({ active: 1, max: 1 });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(CHAT_STREAM_UPDATE_MS - 1);
    expect(run.snapshots).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.snapshots.map((s) => s.message)).toEqual([
      "0",
      "0" + "x".repeat(100),
    ]);
    expect(input.reads).toMatchObject({ active: 1, max: 1 });
    input.send(done("0" + "x".repeat(100) + " suffix"));
    expect(await run.completed).toBeNull();
    expect(run.snapshots).toHaveLength(3);
    expect(run.snapshots.at(-1)?.done).toBe(true);
  });
  it("flushes on each 40ms deadline with no additional source chunks", async () => {
    const input = source();
    const run = collect(readChatApiResponse(input.response));
    input.send(delta("a"), delta("b"));
    await settle();
    const reads = input.reads.count;
    await vi.advanceTimersByTimeAsync(CHAT_STREAM_UPDATE_MS);
    expect(run.snapshots.map((s) => s.message)).toEqual(["a", "ab"]);
    await vi.advanceTimersByTimeAsync(10 * CHAT_STREAM_UPDATE_MS);
    expect(run.snapshots).toHaveLength(2);
    expect(input.reads.count).toBe(reads);
    input.send(delta("c"));
    await settle();
    await vi.advanceTimersByTimeAsync(CHAT_STREAM_UPDATE_MS);
    expect(run.snapshots.at(-1)?.message).toBe("abc");
    input.send(done("abc"));
    expect(await run.completed).toBeNull();
    expect(input.reads.max).toBe(1);
  });
  it("bypasses a pending deadline for exact authoritative text and all terminal metadata", async () => {
    const input = source();
    const run = collect(readChatApiResponse(input.response));
    input.send(delta("first"), delta(" pending"));
    await settle();
    await vi.advanceTimersByTimeAsync(7);
    const metadata = {
      provider: "mock-provider",
      model: "mock-model",
      persisted: false,
      toolActivity: [{ ...activity, status: "complete" }],
      storedMessages: [
        {
          id: "message",
          position: 1,
          role: "assistant",
          content: "saved text",
          createdAt: "2026-10-22T00:00:00Z",
        },
      ],
      agentMessages: [{ role: "assistant", content: "tool replay" }],
      webSources: [
        {
          number: 3,
          title: "Source",
          url: "https://example.com/source",
          snippet: "evidence",
        },
      ],
      quota: {
        limit: 30,
        used: 1,
        remaining: 29,
        resetAt: "2026-10-22T12:00:00Z",
        concurrency: { limit: 2, inUse: 1 },
      },
    };
    input.send(
      { ...done("  replaced authoritative answer with suffix\n"), ...metadata },
      delta("forbidden"),
      done("duplicate"),
    );
    expect(await run.completed).toBeNull();
    expect(run.snapshots).toHaveLength(2);
    expect(run.snapshots.at(-1)).toEqual({
      type: "done",
      message: "  replaced authoritative answer with suffix\n",
      done: true,
      ...metadata,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(run.snapshots).toHaveLength(2);
    expect(input.cancel).toHaveBeenCalledTimes(1);
    expect(input.stream.locked).toBe(false);
  });
  it("handles a whole response in one chunk without timer delay or duplicate terminal", async () => {
    const input = source();
    input.send(
      delta("a"),
      delta("b"),
      delta("c"),
      done("abc"),
      done("ignored"),
    );
    const run = collect(readChatApiResponse(input.response));
    expect(await run.completed).toBeNull();
    expect(run.snapshots.map((s) => [s.message, s.done])).toEqual([
      ["a", false],
      ["abc", true],
    ]);
  });
  it("allows done without deltas and without a final newline", async () => {
    const input = source();
    input.bytes(encoder.encode(JSON.stringify(done("complete"))));
    input.close();
    const run = collect(readChatApiResponse(input.response));
    expect(await run.completed).toBeNull();
    expect(run.snapshots.map((s) => [s.message, s.done])).toEqual([
      ["complete", true],
    ]);
    expect(input.stream.locked).toBe(false);
  });
  it("surfaces changed tool status promptly, flushing text and sharing unchanged metadata", async () => {
    const input = source();
    const run = collect(readChatApiResponse(input.response));
    input.send(
      tool(),
      delta("a"),
      delta("b"),
      tool("complete"),
      tool("complete"),
    );
    await settle();
    expect(run.snapshots.map((s) => s.message)).toEqual(["", "a", "ab"]);
    expect(run.snapshots[1]?.toolActivity).toBe(run.snapshots[0]?.toolActivity);
    expect(run.snapshots[2]?.toolActivity).not.toBe(
      run.snapshots[1]?.toolActivity,
    );
    expect(vi.getTimerCount()).toBe(0);
    input.send(delta("c"));
    await settle();
    await vi.advanceTimersByTimeAsync(CHAT_STREAM_UPDATE_MS);
    expect(run.snapshots[3]?.toolActivity).toBe(run.snapshots[2]?.toolActivity);
    input.send(done("abc"));
    expect(await run.completed).toBeNull();
  });
  it("decodes UTF-8 split at every byte and tolerates split comments/keepalives", async () => {
    const input = source();
    const run = collect(readChatApiResponse(input.response));
    const text = "İstanbul 🧑🏽‍💻 日本語";
    const bytes = encoder.encode(
      ": keepalive\n\nnot JSON\n" + line(delta(text)) + line(done(text)),
    );
    for (const byte of bytes) {
      input.bytes(Uint8Array.of(byte));
      await settle();
    }
    expect(await run.completed).toBeNull();
    expect(run.snapshots.map((s) => s.message)).toEqual([text, text]);
    expect(input.reads.max).toBe(1);
  });
  it.each([
    "error event",
    "invalid event",
    "unknown event",
    "invalid tool",
    "empty done",
    "EOF",
    "read rejection",
  ])(
    "flushes buffered partial text before %s, never fabricating completion",
    async (failure) => {
      const input = source();
      const run = collect(readChatApiResponse(input.response));
      input.send(delta("useful"), delta(" partial"));
      await settle();
      if (failure === "error event")
        input.send({ type: "error", error: "provider unavailable" });
      else if (failure === "invalid event")
        input.send({ message: "missing type" });
      else if (failure === "unknown event") input.send({ type: "unsupported" });
      else if (failure === "invalid tool")
        input.send({ type: "tool", activity: {} });
      else if (failure === "empty done") input.send(done("  "));
      else if (failure === "EOF") input.close();
      else input.error();
      expect(await run.completed).toBeInstanceOf(Error);
      expect(run.snapshots.map((s) => s.message)).toEqual([
        "useful",
        "useful partial",
      ]);
      expect(run.snapshots.every((s) => !s.done)).toBe(true);
      expect(input.stream.locked).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(run.snapshots).toHaveLength(2);
    },
  );
  it.each([false, true])(
    "aborts a paused read with pending timer=%s, without late text",
    async (pendingText) => {
      const input = source();
      const abort = new AbortController();
      const add = vi.spyOn(abort.signal, "addEventListener");
      const remove = vi.spyOn(abort.signal, "removeEventListener");
      const run = collect(readChatApiResponse(input.response, abort.signal));
      input.send(delta("first"));
      if (pendingText) input.send(delta("abandoned"));
      await settle();
      expect(input.reads.active).toBe(1);
      abort.abort(new DOMException("Stopped", "AbortError"));
      expect(input.cancel).toHaveBeenCalledTimes(1);
      expect(input.stream.locked).toBe(false);
      expect(await run.completed).toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(100);
      expect(run.snapshots.map((s) => s.message)).toEqual(["first"]);
      expect(add.mock.calls[0]?.[1]).toBe(remove.mock.calls[0]?.[1]);
    },
  );
  it("clears listeners when aborted while suspended at a yield", async () => {
    const input = source();
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, "removeEventListener");
    const iterator = readChatApiResponse(input.response, abort.signal);
    input.send(delta("a"), delta("b"));
    await iterator.next();
    const pending = iterator.next();
    await settle();
    await vi.advanceTimersByTimeAsync(CHAT_STREAM_UPDATE_MS);
    expect((await pending).value?.message).toBe("ab");
    abort.abort();
    expect(input.stream.locked).toBe(false);
    expect(remove).toHaveBeenCalled();
    await expect(iterator.next()).rejects.toMatchObject({ name: "AbortError" });
  });
  it.each([false, true])(
    "early return wakes an in-flight next() with pending timer=%s",
    async (pendingText) => {
      const input = source();
      const iterator = readChatApiResponse(input.response);
      input.send(delta("first"));
      await iterator.next();
      const pending = iterator.next().catch((error: unknown) => error);
      if (pendingText) input.send(delta("discard"));
      await settle();
      const returned = iterator.return(undefined);
      expect(await pending).toMatchObject({ name: "AbortError" });
      expect(await returned).toEqual({ value: undefined, done: true });
      expect(input.cancel).toHaveBeenCalledTimes(1);
      expect(input.stream.locked).toBe(false);
      expect(input.reads.active).toBe(0);
    },
  );
  it("cancels on a for-await break, before-first-next return, and iterator.throw", async () => {
    for (const mode of ["break", "unstarted", "throw"]) {
      const input = source();
      const iterator = readChatApiResponse(input.response);
      input.send(delta("first"), delta("unread"));
      if (mode === "break") {
        for await (const snapshot of iterator) {
          expect(snapshot.message).toBe("first");
          break;
        }
      } else if (mode === "unstarted") await iterator.return(undefined);
      else {
        await iterator.next();
        await expect(
          iterator.throw(new Error("consumer failed")),
        ).rejects.toThrow();
      }
      expect(input.cancel).toHaveBeenCalledTimes(1);
      expect(input.stream.locked).toBe(false);
    }
  });
  it.each(["pending", "rejecting"])(
    "does not delay completion or leak a lock for %s cancel hook",
    async (mode) => {
      const input = source({
        cancel: () =>
          mode === "pending"
            ? new Promise(() => {})
            : Promise.reject(new Error("cancel failed")),
      });
      input.send(delta("first"), delta("pending"), done("complete"));
      const run = collect(readChatApiResponse(input.response));
      expect(await run.completed).toBeNull();
      expect(run.snapshots.at(-1)?.message).toBe("complete");
      expect(input.stream.locked).toBe(false);
      await settle();
    },
  );
  it("handles a pre-aborted signal without reading or yielding", async () => {
    const input = source();
    const abort = new AbortController();
    abort.abort();
    const run = collect(readChatApiResponse(input.response, abort.signal));
    expect(await run.completed).toMatchObject({ name: "AbortError" });
    expect(run.snapshots).toEqual([]);
    expect(input.reads.count).toBe(0);
    expect(input.cancel).toHaveBeenCalledTimes(1);
    expect(input.stream.locked).toBe(false);
  });
  it("keeps completion successful when the client aborts after receiving done", async () => {
    const input = source();
    const abort = new AbortController();
    input.send(done());
    const iterator = readChatApiResponse(input.response, abort.signal);
    expect((await iterator.next()).value?.done).toBe(true);
    abort.abort();
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(input.cancel).toHaveBeenCalledTimes(1);
  });
  it("preserves JSON fallback and rejects malformed/HTTP error payloads", async () => {
    const success = collect(
      readChatApiResponse(
        Response.json({
          message: " json answer ",
          persisted: false,
          model: "json-model",
        }),
      ),
    );
    expect(await success.completed).toBeNull();
    expect(success.snapshots).toMatchObject([
      {
        message: " json answer ",
        done: true,
        persisted: false,
        model: "json-model",
      },
    ]);
    for (const response of [
      Response.json({ error: "upstream failed" }, { status: 503 }),
      Response.json({}),
      new Response(null),
    ]) {
      const failed = collect(readChatApiResponse(response));
      expect(await failed.completed).toBeInstanceOf(Error);
      expect(failed.snapshots).toEqual([]);
      expect(response.body?.locked ?? false).toBe(false);
    }
  });
  it("cancels paused JSON fallback reads as promptly as NDJSON", async () => {
    const input = source({ contentType: "application/json" });
    const abort = new AbortController();
    const run = collect(readChatApiResponse(input.response, abort.signal));
    input.bytes(encoder.encode('{"message":"unfinished'));
    await settle();
    abort.abort();
    expect(await run.completed).toMatchObject({ name: "AbortError" });
    expect(run.snapshots).toEqual([]);
    expect(input.stream.locked).toBe(false);
    expect(input.cancel).toHaveBeenCalledTimes(1);
  });
});

/** Image URLs that record what they were asked to make, as a browser would. */
function fakeImageUrls() {
  const created: Array<{ mediaType: string; base64: string; url: string }> = [];
  const released: string[][] = [];
  const urls: ChatImageUrls = {
    create(mediaType, base64) {
      const url = `blob:https://signloop.test/${created.length}`;
      created.push({ mediaType, base64, url });
      return url;
    },
    release(retained = []) {
      released.push([...retained]);
    },
  };
  return { urls, created, released };
}

const IMAGE_BASE64 = "iVBORw0KGgo" + "A".repeat(2_045);
const imageMarkdown = (base64 = IMAGE_BASE64, type = "png") =>
  `![Generated image](data:image/${type};base64,${base64})`;

describe("generated image object URLs", () => {
  it("replaces each complete Markdown image destination once, scanning only new text", () => {
    const { urls, created } = fakeImageUrls();
    const convert = createInlineImageConverter(urls);
    const text = `Here it is:\n\n${imageMarkdown()}\n\nAnd ${imageMarkdown(IMAGE_BASE64, "jpg")} too.`;
    let latest = "";
    // Arrive in pieces, including a split header and an unfinished payload.
    for (const end of [5, 20, 30, 40, 900, 2_000, 2_100, text.length - 2, text.length])
      latest = convert(text.slice(0, end));
    expect(latest).toBe(
      "Here it is:\n\n![Generated image](blob:https://signloop.test/0)\n\nAnd ![Generated image](blob:https://signloop.test/1) too.",
    );
    expect(created.map(({ mediaType }) => mediaType)).toEqual([
      "image/png",
      "image/jpeg",
    ]);
    expect(created.every(({ base64 }) => base64 === IMAGE_BASE64)).toBe(true);
    // Calling again with the same text makes no new URL.
    expect(convert(text)).toBe(latest);
    expect(created).toHaveLength(2);
  });

  it("keeps short, unrendered, unfinished and non-destination data URIs as text", () => {
    const { urls, created } = fakeImageUrls();
    const texts = [
      imageMarkdown("QUJD"),
      imageMarkdown(IMAGE_BASE64, "svg+xml"),
      `Inline data:image/png;base64,${IMAGE_BASE64} text`,
      `![Generated image](data:image/png;base64,${IMAGE_BASE64}`,
      `![Generated image](data:image/png;base64,${IMAGE_BASE64} trailing)`,
    ];
    for (const text of texts)
      expect(createInlineImageConverter(urls)(text)).toBe(text);
    expect(created).toEqual([]);
  });

  it("leaves a data URI inline when no object URL can be made", () => {
    const text = imageMarkdown();
    // Outside a browser (as in this Node test) the real registry declines.
    expect(createInlineImageConverter(createChatImageUrls())(text)).toBe(text);
  });

  it("revokes object URLs only once no retained text shows them", () => {
    vi.stubGlobal("window", {});
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    try {
      const urls = createChatImageUrls();
      const kept = urls.create("image/png", IMAGE_BASE64)!;
      const dropped = urls.create("image/png", IMAGE_BASE64)!;
      expect(kept).toMatch(/^blob:/);
      expect(urls.create("image/png", "not base64!")).toBeNull();
      urls.release([`![Generated image](${kept})`]);
      expect(revoke.mock.calls).toEqual([[dropped]]);
      urls.release();
      expect(revoke.mock.calls).toEqual([[dropped], [kept]]);
      urls.release();
      expect(revoke).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("streams and completes with object URLs that copy and history compact like the data URI", async () => {
    const { urls, created } = fakeImageUrls();
    const input = source();
    const run = collect(readChatApiResponse(input.response, undefined, urls));
    const image = imageMarkdown();
    input.send(delta("Look: "), delta(image.slice(0, 500)));
    await settle();
    input.send(delta(image.slice(500)), delta(" done."));
    await vi.advanceTimersByTimeAsync(CHAT_STREAM_UPDATE_MS);
    input.send(done(`Look: ${image} done.`));
    input.close();
    expect(await run.completed).toBeNull();
    const final = run.snapshots.at(-1)!;
    expect(final.done).toBe(true);
    expect(final.message).toBe(
      "Look: ![Generated image](blob:https://signloop.test/0) done.",
    );
    // The streamed and authoritative texts match, so the image is decoded once.
    expect(created).toHaveLength(1);
    expect(
      run.snapshots.every((snapshot) => !snapshot.message.includes("base64")),
    ).toBe(true);
    expect(compactInlineImageDataUris(final.message)).toBe(
      compactInlineImageDataUris(`Look: ${image} done.`),
    );
  });

  it("converts an authoritative text that differs from the streamed one", async () => {
    const { urls, created } = fakeImageUrls();
    const input = source();
    const run = collect(readChatApiResponse(input.response, undefined, urls));
    input.send(delta("Draft"), done(`Final ${imageMarkdown()}`));
    input.close();
    expect(await run.completed).toBeNull();
    expect(run.snapshots.at(-1)!.message).toBe(
      "Final ![Generated image](blob:https://signloop.test/0)",
    );
    expect(created).toHaveLength(1);
  });

  it("converts a JSON fallback reply", async () => {
    const { urls } = fakeImageUrls();
    const run = collect(
      readChatApiResponse(
        Response.json({ message: `Image: ${imageMarkdown()}` }),
        undefined,
        urls,
      ),
    );
    expect(await run.completed).toBeNull();
    expect(run.snapshots.at(-1)!.message).toBe(
      "Image: ![Generated image](blob:https://signloop.test/0)",
    );
  });

  it("replaces streamed deltas immediately when a revision event arrives and resets inline image conversion", async () => {
    const { urls, created } = fakeImageUrls();
    const input = source();
    const run = collect(readChatApiResponse(input.response, undefined, urls));
    input.send(delta("Draft "), delta("with bad quote"));
    await settle();
    // Pending 40ms timer is active for the second delta.
    expect(vi.getTimerCount()).toBe(1);
    const revised = `Verified answer with ${imageMarkdown()}`;
    input.send({ type: "revision", text: revised });
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    expect(run.snapshots.map((snapshot) => snapshot.message)).toEqual([
      "Draft ",
      "Verified answer with ![Generated image](blob:https://signloop.test/0)",
    ]);
    input.send(done(revised));
    input.close();
    expect(await run.completed).toBeNull();
    expect(run.snapshots.at(-1)).toMatchObject({
      done: true,
      message:
        "Verified answer with ![Generated image](blob:https://signloop.test/0)",
    });
    // The revision and done texts match, so the image in the revision is decoded once.
    expect(created).toHaveLength(1);
  });

  it("recognizes all workspace read and quote-check tools in tool activity", () => {
    const tools = [
      "get_analysis",
      "list_decisions",
      "get_notes",
      "compare_drafts",
      "check_quotes",
    ] as const;
    const parsed = parseToolActivity(
      tools.map((name, index) => ({
        id: `t-${index}`,
        tool: name,
        query: "detail",
        status: "complete",
      })),
    );
    expect(parsed.map((item) => item.tool)).toEqual([...tools]);
  });
  it("carries approval requests into snapshots and accepts a paused done with no text", async () => {
    const input = source();
    const run = collect(readChatApiResponse(input.response));
    const request = {
      approvalId: "approval-1",
      tool: "record_decision",
      input: { contractId: "c", itemLabel: "Liability cap", state: "resolved", reason: "" },
      contractTitle: "Studio services agreement",
    };
    input.send({ type: "approval", request });
    await settle();
    expect(run.snapshots.at(-1)).toMatchObject({
      done: false,
      pendingApprovals: [request],
    });
    input.send({ type: "done", message: "", pendingApprovals: [request] });
    input.close();
    expect(await run.completed).toBeNull();
    expect(run.snapshots.at(-1)).toMatchObject({
      done: true,
      message: "",
      pendingApprovals: [request],
    });
  });

  it("carries the streamed plan into snapshots and done, and accepts a paused done", async () => {
    const input = source();
    const run = collect(readChatApiResponse(input.response));
    const plan = {
      items: [{ text: "Check the renewal notice", status: "in_progress" }],
      updatedAt: "2026-12-14T00:00:00.000Z",
    };
    input.send({ type: "plan", plan });
    await settle();
    expect(run.snapshots.at(-1)).toMatchObject({ done: false, plan });
    input.send({ type: "done", message: "", paused: "out_of_time" });
    input.close();
    expect(await run.completed).toBeNull();
    expect(run.snapshots.at(-1)).toMatchObject({
      done: true,
      message: "",
      paused: "out_of_time",
      plan,
    });
  });

  it("carries a cleared plan as null and leaves an untouched plan out", async () => {
    const cleared = source();
    const clearedRun = collect(readChatApiResponse(cleared.response));
    cleared.send({ type: "plan", plan: null });
    cleared.send(done("Done."));
    cleared.close();
    expect(await clearedRun.completed).toBeNull();
    expect(clearedRun.snapshots.at(-1)).toMatchObject({ done: true, plan: null });

    const untouched = source();
    const untouchedRun = collect(readChatApiResponse(untouched.response));
    untouched.send(done("Done."));
    untouched.close();
    expect(await untouchedRun.completed).toBeNull();
    expect(untouchedRun.snapshots.at(-1)).not.toHaveProperty("plan");
  });

  it("rejects a malformed plan, and an empty done that is not paused", async () => {
    const malformed = source();
    const malformedRun = collect(readChatApiResponse(malformed.response));
    malformed.send({ type: "plan", plan: { items: [{ text: "Read", status: "skipped" }] } });
    malformed.close();
    expect(await malformedRun.completed).toEqual(new Error("Invalid chat plan"));

    const empty = source();
    const emptyRun = collect(readChatApiResponse(empty.response));
    empty.send({ type: "done", message: "" });
    empty.close();
    expect(await emptyRun.completed).toBeInstanceOf(Error);
  });

  it("rejects an approval request for a tool that cannot ask for one", async () => {
    const input = source();
    const run = collect(readChatApiResponse(input.response));
    input.send({
      type: "approval",
      request: { approvalId: "approval-1", tool: "delete_contract", input: {} },
    });
    input.close();
    expect(await run.completed).toEqual(new Error("Invalid tool approval request"));
  });

  it("recognizes the write tools in tool activity", () => {
    const tools = ["record_decision", "save_notes", "set_party", "set_jurisdiction"] as const;
    const parsed = parseToolActivity(
      tools.map((name, index) => ({
        id: `w-${index}`,
        tool: name,
        query: "detail",
        status: "complete",
      })),
    );
    expect(parsed.map((item) => item.tool)).toEqual([...tools]);
  });
});
