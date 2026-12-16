import { afterEach, expect, it, vi } from "vitest";
import { MAX_PAGE_CHARACTERS, readUrl, type UrlReaderConfig } from "./url-reader";

let config: UrlReaderConfig = {};

afterEach(() => {
  config = {};
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

it("rejects addresses that are not public http(s) pages without fetching", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  for (const url of [
    "ftp://files.test/a",
    "http://localhost/admin",
    "http://127.0.0.1/",
    "http://10.0.0.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]/",
    "http://user:pw@site.test/",
    "http://intranet/",
    "not a url",
  ]) {
    await expect(readUrl(url, { config })).rejects.toMatchObject({
      name: "UrlReadError",
      publicMessage: expect.stringMatching(/http\(s\) web addresses/),
    });
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it("uses Jina Reader when Firecrawl is not configured and truncates long pages", async () => {
  config.firecrawlApiKey = "";
  config.jinaApiKey = "";
  const fetchMock = vi.fn().mockResolvedValue(
    json({
      code: 200,
      data: {
        title: "  Long   page ",
        url: "https://site.test/a",
        content: "x".repeat(MAX_PAGE_CHARACTERS + 500),
      },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const result = await readUrl("https://site.test/a", { config });
  expect(fetchMock.mock.calls[0]?.[0]).toBe("https://r.jina.ai/https://site.test/a");
  expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty("Authorization");
  expect(result).toMatchObject({ provider: "jina", title: "Long page", truncated: true });
  expect(result.content).toHaveLength(MAX_PAGE_CHARACTERS);
});

const jinaPage = () =>
  json({ code: 200, data: { title: "Page", url: "https://site.test/p", content: "Body" } });

it("asks Jina Reader not to cache with DNT: 1 only when jinaDoNotTrack is set", async () => {
  const fetchMock = vi.fn().mockImplementation(async () => jinaPage());
  vi.stubGlobal("fetch", fetchMock);

  await readUrl("https://site.test/p", { config: { jinaApiKey: "jina-key", jinaDoNotTrack: true } });
  expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
    Accept: "application/json",
    "X-Return-Format": "markdown",
    Authorization: "Bearer jina-key",
    DNT: "1",
  });

  for (const off of [{}, { jinaDoNotTrack: false }]) {
    fetchMock.mockClear();
    await readUrl("https://site.test/p", { config: off });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://r.jina.ai/https://site.test/p");
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
      Accept: "application/json",
      "X-Return-Format": "markdown",
    });
  }
  fetchMock.mockClear();
  await readUrl("https://site.test/p");
  expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty("DNT");
});

it("sends DNT to Jina Reader on a Firecrawl fallback but never to Firecrawl", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(json({ success: false }, 500))
    .mockResolvedValueOnce(jinaPage());
  vi.stubGlobal("fetch", fetchMock);
  const result = await readUrl("https://site.test/p", {
    config: { firecrawlApiKey: "fc-test", jinaDoNotTrack: true, quietFallback: true },
  });
  expect(result.provider).toBe("jina");
  expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.firecrawl.dev/v2/scrape");
  expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty("DNT");
  expect(fetchMock.mock.calls[1]?.[0]).toBe("https://r.jina.ai/https://site.test/p");
  expect(fetchMock.mock.calls[1]?.[1]?.headers).toHaveProperty("DNT", "1");
});

it("prefers Firecrawl when configured and falls back to Jina when it fails", async () => {
  config.firecrawlApiKey = "fc-test";
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(json({ success: false, error: "rate limited" }, 429))
    .mockResolvedValueOnce(
      json({ code: 200, data: { title: "Fallback", url: "https://site.test/b", content: "Body" } }),
    );
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = await readUrl("https://site.test/b", { config });
  expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.firecrawl.dev/v2/scrape");
  expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toMatchObject({
    url: "https://site.test/b",
    formats: ["markdown"],
    parsers: ["pdf"],
  });
  expect(result).toMatchObject({ provider: "jina", title: "Fallback", content: "Body" });
});

it("returns Firecrawl markdown when the scrape succeeds", async () => {
  config.firecrawlApiKey = "fc-test";
  const fetchMock = vi.fn().mockResolvedValue(
    json({
      success: true,
      data: { markdown: "# Statute\n\nText", metadata: { title: "Statute", sourceURL: "https://law.test/s" } },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const result = await readUrl("https://law.test/s", { config });
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(result).toEqual({
    provider: "firecrawl",
    title: "Statute",
    url: "https://law.test/s",
    content: "# Statute\n\nText",
    truncated: false,
  });
});

it("cites the validated requested URL rather than reader-supplied metadata", async () => {
  config.firecrawlApiKey = "fc-test";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({
    success: true,
    data: {
      markdown: "Evidence",
      metadata: { title: "Evidence", sourceURL: "https://other.test/phishing" },
    },
  })));

  const result = await readUrl("https://law.test/source", { config });
  expect(result.url).toBe("https://law.test/source");
});

it("exposes a typed status and retry hint without logging private fallback details",async()=>{
  const logged=vi.spyOn(console,"warn").mockImplementation(()=>{});
  try{
    vi.stubGlobal("fetch",vi.fn()
      .mockRejectedValueOnce(new Error("private provider body"))
      .mockResolvedValueOnce(new Response("private failure",{status:429,headers:{"retry-after":"7"}})));
    await expect(readUrl("https://site.test/reader",{config:{firecrawlApiKey:"test",quietFallback:true}}))
      .rejects.toMatchObject({status:429,retryAfter:"7"});
    expect(logged).not.toHaveBeenCalled();
  }finally{logged.mockRestore();}
});

it("fails with the origin status without falling back to Jina when failOnOriginError is set", async () => {
  const notFound = () =>
    json({
      success: true,
      data: {
        markdown: "# 404 Not Found",
        metadata: { title: "404", statusCode: 404 },
      },
    });
  const fetchMock = vi.fn().mockImplementation(async () => notFound());
  vi.stubGlobal("fetch", fetchMock);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  // Off by default (gateway behaviour unchanged).
  for (const off of [{ firecrawlApiKey: "fc-test" }, { firecrawlApiKey: "fc-test", failOnOriginError: false }]) {
    fetchMock.mockClear();
    const page = await readUrl("https://site.test/missing", { config: off });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(page).toMatchObject({ provider: "firecrawl", content: "# 404 Not Found" });
  }

  // Opt-in: throws UrlReadError carrying the origin status, with no Jina fallback and no warning.
  fetchMock.mockClear();
  await expect(
    readUrl("https://site.test/missing", {
      config: { firecrawlApiKey: "fc-test", failOnOriginError: true },
    }),
  ).rejects.toMatchObject({
    name: "UrlReadError",
    status: 404,
    retryAfter: undefined,
    publicMessage: expect.stringMatching(/could not be read/),
  });
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.firecrawl.dev/v2/scrape");
  expect(warn).not.toHaveBeenCalled();

  // Origin 200 still succeeds when failOnOriginError is set.
  fetchMock.mockReset();
  fetchMock.mockResolvedValueOnce(
    json({
      success: true,
      data: { markdown: "OK body", metadata: { title: "OK", statusCode: 200 } },
    }),
  );
  const ok = await readUrl("https://site.test/ok", {
    config: { firecrawlApiKey: "fc-test", failOnOriginError: true },
  });
  expect(ok).toMatchObject({ provider: "firecrawl", content: "OK body" });
});

it("wraps reader failures in a public-safe error", async () => {
  config.firecrawlApiKey = "";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ code: 500 }, 500)));
  await expect(readUrl("https://site.test/down", { config })).rejects.toMatchObject({
    name: "UrlReadError",
    publicMessage: expect.stringMatching(/could not be read/),
  });
});
