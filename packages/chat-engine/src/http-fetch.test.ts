import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
const { dnsLookup } = vi.hoisted(() => ({ dnsLookup: vi.fn() }));
vi.mock("node:dns", () => ({ lookup: dnsLookup }));
import { Agent } from "undici/index.js";
import {
  httpGet,
  MAX_FETCH_RESPONSE_CHARACTERS,
  TURN_DISPATCHER_IDLE_MS,
} from "./http-fetch";
// Keep response/redirect tests deterministic; the connect-time DNS guard is exercised by the
// redirect-hop test below and by public-http-dispatcher.test.ts.
type RequestInit = Parameters<typeof import("./public-http-request").requestPublicHttp>[1];
vi.mock("./public-http-request", async (importOriginal) => ({
  ...await importOriginal<typeof import("./public-http-request")>(),
  requestPublicHttp: (url: URL, init: RequestInit) => globalThis.fetch(url, init as globalThis.RequestInit),
}));

afterEach(() => {
  dnsLookup.mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function redirect(location: string, status = 302) {
  return new Response(null, { status, headers: { location } });
}

it("rejects addresses that are not public http(s) endpoints without fetching", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  for (const url of [
    "ftp://files.test/a",
    "http://localhost:8317/v1/models",
    "http://localhost.:8317/v1/models",
    "http://service.internal./",
    "http://127.0.0.1/",
    "http://10.0.0.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://224.0.0.1/",
    "http://198.18.0.1/",
    "http://user:pw@site.test/",
    "http://intranet/",
    "not a url",
  ]) {
    await expect(httpGet(url)).rejects.toMatchObject({
      publicMessage: expect.stringMatching(/http\(s\) web addresses/),
    });
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it("returns the raw body, status, and content type verbatim", async () => {
  const body = JSON.stringify({ symbol: "ISCTR", close: 13.38, currency: "TRY" });
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(body, { status: 200, headers: { "Content-Type": "application/json" } }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const result = await httpGet("https://api.test/quote?symbol=ISCTR");
  expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ dispatcher: expect.anything(), signal: expect.any(AbortSignal) });
  expect(result).toEqual({
    url: "https://api.test/quote?symbol=ISCTR",
    status: 200,
    contentType: "application/json",
    body,
    truncated: false,
  });
});

it("identifies itself with the configured user agent", async () => {
  const fetchMock = vi.fn().mockImplementation(async () => new Response("ok"));
  vi.stubGlobal("fetch", fetchMock);
  await httpGet("https://api.test/a", {
    config: { userAgent: "SignLoop/1.0 (+https://signloop.test)" },
  });
  await httpGet("https://api.test/b");
  expect(fetchMock.mock.calls.map(([, init]) => init.headers["User-Agent"])).toEqual([
    "SignLoop/1.0 (+https://signloop.test)",
    "SignLoop/1.0",
  ]);
});

it("returns non-2xx responses instead of throwing, so the model can adapt", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response("no session data", { status: 404 })),
  );
  const result = await httpGet("https://api.test/quote?date=2026-09-08");
  expect(result).toMatchObject({ status: 404, body: "no session data" });
});

it("follows redirects and reports the address that actually answered", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(redirect("/v2/quote", 301))
    .mockResolvedValueOnce(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const result = await httpGet("https://api.test/quote");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(String(fetchMock.mock.calls[1]?.[0])).toBe("https://api.test/v2/quote");
  expect(result.url).toBe("https://api.test/v2/quote");
});

it.each(["http://169.254.169.254/latest/meta-data", "http://localhost.:3000/"])("rejects a redirect to %s", async (destination) => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(redirect(destination));
  vi.stubGlobal("fetch", fetchMock);
  await expect(httpGet("https://api.test/quote")).rejects.toMatchObject({
    publicMessage: expect.stringMatching(/http\(s\) web addresses/),
  });
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("revalidates DNS at connect time on a redirect hop after the first", async () => {
  const { requestPublicHttp: realRequest } = await vi.importActual<typeof import("./public-http-request")>("./public-http-request");
  let requests = 0;
  const server = createServer((_request, response) => { requests++; response.end("private"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    dnsLookup.mockImplementation((_host, _options, callback) => callback(null, [{ address: "127.0.0.1", family: 4 }]));
    // Hop 1 is a stub that never opens a socket; hop 2 runs real undici with the dispatcher httpGet passes.
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(redirect(`http://alias.test:${port}/probe`))
      .mockImplementation((url: URL, init: RequestInit) => realRequest(url, init)));
    await expect(httpGet("https://api.test/start", { signal: AbortSignal.timeout(3000) })).rejects.toMatchObject({
      name: "HttpFetchError",
      publicMessage: expect.stringMatching(/could not be fetched/),
    });
    expect(dnsLookup).toHaveBeenCalledWith("alias.test", expect.anything(), expect.any(Function));
    expect(requests).toBe(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

it("stops after too many redirects", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(redirect("https://api.test/loop")));
  await expect(httpGet("https://api.test/start")).rejects.toMatchObject({
    name: "HttpFetchError",
    publicMessage: expect.stringMatching(/redirected too many times/),
  });
});

it("truncates oversized bodies", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response("x".repeat(MAX_FETCH_RESPONSE_CHARACTERS + 500))),
  );
  const result = await httpGet("https://api.test/big");
  expect(result.truncated).toBe(true);
  expect(result.body).toHaveLength(MAX_FETCH_RESPONSE_CHARACTERS);
});

it("cancels after the useful prefix without requesting a failed tail", async () => {
  const cancel = vi.fn();
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (pull.mock.calls.length > 1) {
      controller.error(new Error("The unused tail failed"));
      return;
    }
    controller.enqueue(new TextEncoder().encode("x".repeat(16000)));
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
  )));

  expect(await httpGet("https://api.test/big")).toMatchObject({
    body: "x".repeat(MAX_FETCH_RESPONSE_CHARACTERS), truncated: true,
  });
  expect(pull).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
});

it("preserves multibyte text split across chunks and an exact-length response", async () => {
  const expected = `${"😀".repeat(5999)}ab`;
  const bytes = new TextEncoder().encode(expected);
  const chunks = [bytes.subarray(0, 3), bytes.subarray(3, 17003), bytes.subarray(17003)];
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    new ReadableStream({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
    }),
  )));
  expect(await httpGet("https://api.test/unicode")).toMatchObject({
    body: expected, truncated: false,
  });
});

it("uses the declared charset when decoding and truncating incrementally", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    new Uint8Array(MAX_FETCH_RESPONSE_CHARACTERS + 1).fill(0x80),
    { headers: { "Content-Type": "text/plain; charset=windows-1252" } },
  )));
  expect(await httpGet("https://api.test/encoded")).toMatchObject({
    body: "€".repeat(MAX_FETCH_RESPONSE_CHARACTERS), truncated: true,
  });
});

it("wraps transport failures in a public-safe error", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED 1.2.3.4:443")));
  await expect(httpGet("https://api.test/down")).rejects.toMatchObject({
    name: "HttpFetchError",
    publicMessage: expect.stringMatching(/could not be fetched/),
  });
});

it("gives up on a body that stops arriving once the signal aborts", async () => {
  // The read used to wait on the stream alone, so a stalled body held the tool call (and the whole
  // chat turn) open past every deadline.
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("partial")); } }),
  )));
  const started = Date.now();
  await expect(httpGet("https://api.test/stall", { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({
    name: "TimeoutError",
  });
  expect(Date.now() - started).toBeLessThan(2000);
});

it("reports an unreadable content encoding as a public-safe error", async () => {
  const { UnsupportedContentEncodingError } = await import("./public-http-request");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new UnsupportedContentEncodingError("zstd")));
  await expect(httpGet("https://api.test/zstd")).rejects.toMatchObject({
    name: "HttpFetchError",
    publicMessage: expect.stringMatching(/encoding that cannot be read/),
  });
});

it("reuses one dispatcher for a turn's calls and closes it once the turn is idle or aborted", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const destroy = vi.spyOn(Agent.prototype, "destroy");
    // undici's promise form of destroy() calls itself with a callback, so count dispatchers.
    const destroyed = () => new Set(destroy.mock.contexts).size;
    const dispatcherOf = (call: number) =>
      (fetchMock.mock.calls[call] as unknown as [URL, { dispatcher: Agent }])[1].dispatcher;
    const turn = new AbortController();
    await Promise.all([
      httpGet("https://api.test/a", { signal: turn.signal }),
      httpGet("https://api.test/b", { signal: turn.signal }),
    ]);
    await httpGet("https://api.test/c", { signal: turn.signal });
    expect(dispatcherOf(1)).toBe(dispatcherOf(0));
    expect(dispatcherOf(2)).toBe(dispatcherOf(0));
    expect(destroyed()).toBe(0);

    // Another turn never shares it.
    const other = new AbortController();
    await httpGet("https://api.test/d", { signal: other.signal });
    expect(dispatcherOf(3)).not.toBe(dispatcherOf(0));

    await vi.advanceTimersByTimeAsync(TURN_DISPATCHER_IDLE_MS);
    expect(destroyed()).toBe(2);

    // A later call in the same turn opens a fresh one, which the turn's abort closes.
    await httpGet("https://api.test/e", { signal: turn.signal });
    expect(dispatcherOf(4)).not.toBe(dispatcherOf(0));
    turn.abort();
    expect(destroyed()).toBe(3);
    expect(destroy.mock.contexts).toContain(dispatcherOf(4));
    await vi.advanceTimersByTimeAsync(TURN_DISPATCHER_IDLE_MS);
    expect(destroyed()).toBe(3);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it("closes a dispatcher without a caller signal after its one call", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
  const destroy = vi.spyOn(Agent.prototype, "destroy");
  try {
    await httpGet("https://api.test/once");
    expect(new Set(destroy.mock.contexts).size).toBe(1);
  } finally {
    vi.restoreAllMocks();
  }
});
