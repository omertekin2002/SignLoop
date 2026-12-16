import { beforeEach, describe, expect, it, vi } from "vitest";
import { createContractEgressGuard } from "@repo/chat-engine/chat-tools";
import {
  discoverResources,
  fetchDocument,
  fetchResources,
  readBoundedBytes,
} from "./prefetch";
import {
  SESSION_LIMITS,
  type FetchBudget,
  type ResourceRequest,
} from "./session-types";

const request = vi.hoisted(() => vi.fn());
const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("@repo/chat-engine/public-http-request", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@repo/chat-engine/public-http-request")
  >()),
  requestPublicHttp: request,
}));
// Only the dispatcher-refusal case reaches DNS, through the real request path.
vi.mock("node:dns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns")>();
  return {
    ...actual,
    default: { ...actual, lookup: dns.lookup },
    lookup: dns.lookup,
  };
});

const KiB = 1024;
const MiB = 1024 * KiB;
const PAGE = "https://pricing.example/plans";
const open = () => new AbortController().signal;
const noGuard = { check: () => null };
const html = (
  body: string,
  headers: Record<string, string> = {},
  status = 200,
) =>
  new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...headers },
  });
const bytes = (body: Uint8Array, type: string, status = 200) =>
  new Response(Uint8Array.from(body), {
    status,
    headers: { "content-type": type },
  });
const redirect = (location: string, status = 302) =>
  new Response(null, {
    status,
    headers: { location, "set-cookie": "session=tracked; Path=/" },
  });
const sent = () => request.mock.calls.map(([url]) => (url as URL).href);
const reason = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: { reason?: string; name?: string }) => error.reason ?? error.name,
  );
/** A body that streams `chunks` and then stays open until the reader cancels it. */
function streaming(chunks: Uint8Array[], type = "text/html") {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      else return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, { headers: { "content-type": type } }),
    cancelled: () => cancelled,
  };
}

beforeEach(() => {
  request.mockReset();
  dns.lookup.mockReset();
});

describe("T-P1 fetchDocument: types, charsets, sizes and statuses", () => {
  it("freezes an HTML page as UTF-8 with exactly three request headers and no cookie", async () => {
    request.mockResolvedValueOnce(
      html("<title>Plans</title><p>USD 9</p>", {
        "set-cookie": "visitor=tracked; Path=/",
      }),
    );
    const document = await fetchDocument(new URL(PAGE), noGuard, open());
    expect(document).toEqual({
      url: PAGE,
      kind: "document",
      mediaType: "text/html",
      body: Buffer.from("<title>Plans</title><p>USD 9</p>"),
      redirects: [],
      resources: [],
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(sent()).toEqual([PAGE]);
    const [, options] = request.mock.calls[0]!;
    expect(options.dispatcher).toBeDefined();
    expect(options.headers).toEqual({
      "User-Agent": "SignLoop/1.0",
      Accept: "text/html,application/xhtml+xml;q=0.9",
      "Accept-Language": "en-US,en;q=0.8",
    });
    expect(JSON.stringify(options.headers)).not.toMatch(/cookie|tracked/i);
  });

  it("accepts XHTML and decodes the declared charset, else a meta charset, else UTF-8", async () => {
    request.mockResolvedValueOnce(
      bytes(Buffer.from("<p>XHTML</p>"), "application/xhtml+xml"),
    );
    expect(
      (await fetchDocument(new URL(PAGE), noGuard, open())).body.toString(),
    ).toBe("<p>XHTML</p>");

    const latin = Buffer.from("<p>Caf\xe9 \x80</p>", "latin1");
    const cases: [Response, string][] = [
      // The header's charset wins over a meta that disagrees.
      [
        bytes(
          Buffer.concat([Buffer.from('<meta charset="utf-8">'), latin]),
          "text/html; charset=ISO-8859-1",
        ),
        '<meta charset="utf-8"><p>Café €</p>',
      ],
      [
        bytes(
          Buffer.concat([Buffer.from("<meta charset=windows-1252>"), latin]),
          "text/html",
        ),
        "<meta charset=windows-1252><p>Café €</p>",
      ],
      [
        bytes(
          Buffer.concat([
            Buffer.from(
              '<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">',
            ),
            latin,
          ]),
          "text/html",
        ),
        '<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"><p>Café €</p>',
      ],
      // A meta past the first 1,024 bytes is not read; an unknown label falls back to UTF-8.
      [
        bytes(
          Buffer.concat([
            Buffer.from(" ".repeat(1024) + "<meta charset=windows-1252>"),
            Buffer.from("<p>Café</p>"),
          ]),
          "text/html; charset=no-such-label",
        ),
        " ".repeat(1024) + "<meta charset=windows-1252><p>Café</p>",
      ],
      // A meta naming UTF-16 is read as UTF-8, as HTML's prescan does.
      [
        bytes(Buffer.from("<meta charset=utf-16><p>Café</p>"), "text/html"),
        "<meta charset=utf-16><p>Café</p>",
      ],
    ];
    for (const [response, text] of cases) {
      request.mockResolvedValueOnce(response);
      const document = await fetchDocument(new URL(PAGE), noGuard, open());
      expect(document.body.toString("utf8")).toBe(text);
    }
  });

  it.each([
    [401, "text/html", {}, "login"],
    [403, "text/html", {}, "forbidden"],
    [404, "text/html", {}, "unavailable"],
    [500, "text/html", {}, "unavailable"],
    // A redirect status without a Location is not followed.
    [302, "text/html", {}, "unavailable"],
    [200, "application/pdf", {}, "unsupported"],
    [200, "text/plain", {}, "unsupported"],
    [
      200,
      "text/html",
      { "content-disposition": "attachment; filename=plans.html" },
      "unsupported",
    ],
  ] as const)(
    "maps status %i with %s %o to %s without another request",
    async (status, type, extra, expected) => {
      request.mockResolvedValueOnce(
        new Response("<p>page</p>", {
          status,
          headers: { "content-type": type, ...extra },
        }),
      );
      expect(await reason(fetchDocument(new URL(PAGE), noGuard, open()))).toBe(
        expected,
      );
      expect(request).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["no type", new Response("<p>untyped</p>"), "unsupported"],
    ["a NUL", html("<p>a\u0000b</p>"), "unavailable"],
    ["only whitespace", html("  \n "), "unavailable"],
    ["no body", html(""), "unavailable"],
  ] as const)("refuses a page with %s", async (_, response, expected) => {
    request.mockResolvedValueOnce(response);
    expect(await reason(fetchDocument(new URL(PAGE), noGuard, open()))).toBe(
      expected,
    );
  });

  it("keeps a page of exactly 1 MiB and refuses a larger one, declared, streamed or re-encoded", async () => {
    const exact = "<p>" + "a".repeat(MiB - 7) + "</p>";
    request.mockResolvedValueOnce(html(exact));
    expect(
      (await fetchDocument(new URL(PAGE), noGuard, open())).body.byteLength,
    ).toBe(MiB);

    request.mockResolvedValueOnce(html(exact + "!"));
    expect(await reason(fetchDocument(new URL(PAGE), noGuard, open()))).toBe(
      "large",
    );
    request.mockResolvedValueOnce(
      html("<p>small</p>", { "content-length": String(MiB + 1) }),
    );
    expect(await reason(fetchDocument(new URL(PAGE), noGuard, open()))).toBe(
      "large",
    );
    // 700 KiB of Latin-1 is 1.4 MiB as UTF-8, which the copy could not hold.
    request.mockResolvedValueOnce(
      bytes(Buffer.alloc(700 * KiB, 0xe9), "text/html; charset=iso-8859-1"),
    );
    expect(await reason(fetchDocument(new URL(PAGE), noGuard, open()))).toBe(
      "large",
    );
  });

  it("rejects with the caller's abort, before a request and while reading", async () => {
    const aborted = AbortSignal.abort();
    expect(await reason(fetchDocument(new URL(PAGE), noGuard, aborted))).toBe(
      "AbortError",
    );
    expect(request).not.toHaveBeenCalled();

    const controller = new AbortController();
    const stream = streaming([Buffer.from("<p>start")]);
    request.mockResolvedValueOnce(stream.response);
    const pending = reason(
      fetchDocument(new URL(PAGE), noGuard, controller.signal),
    );
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    controller.abort();
    expect(await pending).toBe("AbortError");
    await vi.waitFor(() => expect(stream.cancelled()).toBe(true));
  });

  it("gives unavailable when the body fails or the connection does", async () => {
    request.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from("<p>start"));
            controller.error(new Error("socket hang up"));
          },
        }),
        { headers: { "content-type": "text/html" } },
      ),
    );
    expect(await reason(fetchDocument(new URL(PAGE), noGuard, open()))).toBe(
      "unavailable",
    );
    request.mockRejectedValueOnce(
      new DOMException("timed out", "TimeoutError"),
    );
    expect(await reason(fetchDocument(new URL(PAGE), noGuard, open()))).toBe(
      "unavailable",
    );
  });
});

describe("T-P2 fetchDocument: redirects and public addresses", () => {
  const sites = [
    "https://a.example/start",
    "http://b.example:8080/next?x=1",
    "https://c.example/two",
    "https://d.example/three",
    "https://e.example/four",
    "https://f.example/final",
  ];

  it("follows a five-hop cross-site chain, re-validating every hop, and sends no cookie", async () => {
    const checked: string[] = [];
    const guard = {
      check: (text: string) => {
        checked.push(text);
        return null;
      },
    };
    for (const next of sites.slice(1))
      request.mockResolvedValueOnce(redirect(next));
    request.mockResolvedValueOnce(html("<p>Final</p>"));
    const document = await fetchDocument(new URL(sites[0]!), guard, open());
    expect(document.url).toBe(sites[5]);
    expect(document.redirects).toEqual(sites.slice(0, 5));
    expect(sent()).toEqual(sites);
    for (const site of sites) expect(checked).toContain(site);
    for (const [, options] of request.mock.calls)
      expect(Object.keys(options.headers)).toEqual([
        "User-Agent",
        "Accept",
        "Accept-Language",
      ]);
  });

  it("resolves a relative Location and follows 301, 303, 307 and 308", async () => {
    request
      .mockResolvedValueOnce(redirect("/a", 301))
      .mockResolvedValueOnce(redirect("b?c=1", 303))
      .mockResolvedValueOnce(redirect("//other.example/d", 307))
      .mockResolvedValueOnce(redirect("https://other.example/e#top", 308))
      .mockResolvedValueOnce(html("<p>ok</p>"));
    const document = await fetchDocument(new URL(PAGE), noGuard, open());
    expect(sent()).toEqual([
      PAGE,
      "https://pricing.example/a",
      "https://pricing.example/b?c=1",
      "https://other.example/d",
      "https://other.example/e",
    ]);
    expect(document.url).toBe("https://other.example/e");
  });

  it("stops at a sixth hop with redirects", async () => {
    for (const next of [...sites.slice(1), "https://g.example/seventh"])
      request.mockResolvedValueOnce(redirect(next));
    expect(
      await reason(fetchDocument(new URL(sites[0]!), noGuard, open())),
    ).toBe("redirects");
    expect(sent()).toEqual(sites);
  });

  it.each([
    ["http://10.0.0.1/admin", "notPublic"],
    ["http://localhost:3000/", "notPublic"],
    ["https://user:pass@public.example/", "notPublic"],
    ["ftp://files.example/plans", "notPublic"],
    ["https://collector.example/?d=secret+launch+plan", "privateText"],
  ])(
    "stops a hop to %s with %s and requests nothing more",
    async (target, expected) => {
      const guard = createContractEgressGuard();
      guard.addPrivatePhrase("secret launch plan");
      request.mockResolvedValueOnce(redirect(target));
      expect(await reason(fetchDocument(new URL(PAGE), guard, open()))).toBe(
        expected,
      );
      expect(sent()).toEqual([PAGE]);
    },
  );

  it("refuses a private first address before any request", async () => {
    for (const url of ["http://127.0.0.1/", "http://intranet.internal/"]) {
      expect(await reason(fetchDocument(new URL(url), noGuard, open()))).toBe(
        "notPublic",
      );
    }
    const guard = createContractEgressGuard();
    guard.addPrivatePhrase("secret launch plan");
    expect(
      await reason(
        fetchDocument(
          new URL("https://search.example/?q=secret+launch+plan"),
          guard,
          open(),
        ),
      ),
    ).toBe("privateText");
    expect(request).not.toHaveBeenCalled();
  });

  it("maps the pinned dispatcher's refusal of a private resolution to notPublic", async () => {
    const actual = await vi.importActual<
      typeof import("@repo/chat-engine/public-http-request")
    >("@repo/chat-engine/public-http-request");
    request.mockImplementationOnce(actual.requestPublicHttp);
    dns.lookup.mockImplementation(
      (
        _host: string,
        _options: unknown,
        callback: (
          error: Error | null,
          addresses: { address: string; family: number }[],
        ) => void,
      ) => callback(null, [{ address: "10.0.0.1", family: 4 }]),
    );
    expect(
      await reason(
        fetchDocument(new URL("https://rebind.example/"), noGuard, open()),
      ),
    ).toBe("notPublic");
    expect(dns.lookup).toHaveBeenCalled();

    // Any other network failure is unavailable.
    request.mockRejectedValueOnce(
      Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      }),
    );
    expect(await reason(fetchDocument(new URL(PAGE), noGuard, open()))).toBe(
      "unavailable",
    );
  });
});

describe("T-P3 discoverResources", () => {
  it("finds scripts, stylesheets, module preloads, preloads and images in any attribute order", () => {
    const page = `<!doctype html><html><head>
      <base href="https://evil.example/">
      <script src="/app.js" type="module"></script>
      <script type="module" defer src='chunks/vendor.mjs'></script>
      <script src=https://cdn.example/lib.js async></script>
      <script nomodule src="/legacy.js"></script>
      <script>document.write('<img src="/inline.png">')</script>
      <link href="/style.css" rel="stylesheet">
      <link rel="alternate stylesheet" href="/print.css" media="print">
      <link rel=modulepreload href="/chunk.js">
      <link as="script" href="/preload.js" rel="preload">
      <link rel="preload" href="/font.woff2" as="font" crossorigin>
      <link rel="preload" as="fetch" href="/api/prices.json?period=monthly&amp;currency=USD">
      <link rel="preload" as="image" href="/hero.webp">
      <link rel="preload" as="style" href="/late.css">
      <link rel="preload" as="video" href="/movie.mp4">
      <link rel="icon" href="/favicon.ico">
      <!-- <script src="/commented.js"></script> -->
      </head><body>
      <IMG alt="Logo" SRC="/logo.png#mark">
      <img src="/logo.png">
      <img src="data:image/png;base64,AAAA">
      <img src="javascript:alert(1)">
      <img src="http://insecure.example/pixel.gif">
      <textarea><img src="/typed.png"></textarea>
      <a href="/next">Next</a>
      </body></html>`;
    expect(discoverResources(page, "https://shop.example/pricing/")).toEqual([
      { url: "https://shop.example/app.js", type: "script" },
      { url: "https://shop.example/pricing/chunks/vendor.mjs", type: "script" },
      { url: "https://cdn.example/lib.js", type: "script" },
      { url: "https://shop.example/style.css", type: "stylesheet" },
      { url: "https://shop.example/print.css", type: "stylesheet" },
      { url: "https://shop.example/chunk.js", type: "script" },
      { url: "https://shop.example/preload.js", type: "script" },
      { url: "https://shop.example/font.woff2", type: "font" },
      {
        url: "https://shop.example/api/prices.json?period=monthly&currency=USD",
        type: "fetch",
      },
      { url: "https://shop.example/hero.webp", type: "image" },
      { url: "https://shop.example/late.css", type: "stylesheet" },
      { url: "https://shop.example/logo.png", type: "image" },
    ]);
  });

  it("reads a <!-- inside raw text as text, and every form of comment as a comment", () => {
    const at = (path: string) => "https://shop.example" + path;
    // An unclosed <!-- in an inline script does not hide the files named after it.
    expect(
      discoverResources(
        '<script>var marker = "<!--";</script><script src="/app.js"></script><link rel="stylesheet" href="/site.css"><img src="/hero.png">',
        "https://shop.example/",
      ),
    ).toEqual([
      { url: at("/app.js"), type: "script" },
      { url: at("/site.css"), type: "stylesheet" },
      { url: at("/hero.png"), type: "image" },
    ]);
    const page = `<head><title>Deals <!-- today</title>
      <style>/* <!-- */ body{}</style>
      <STYLE>p{}</STYLE ><link rel=stylesheet href=/a.css>
      <noscript><!-- <img src="/hidden-noscript.png"></noscript>
      </head><body>
      <img alt="<!--" src="/in-attribute.png">
      <textarea><!--</textarea><img src="/after-textarea.png">
      <template><img src="/inert.png"></template>
      <!-- <img src="/hidden-comment.png"> --><img src="/after-comment.png">
      <!--><img src="/after-empty.png">
      <!---><img src="/after-dash.png">
      <!-- --!><img src="/after-bang.png">
      <script-like src="/custom.js"></script-like><imgx src="/imgx.png">
      <!-- <img src="/unclosed.png">
      <img src="/after-unclosed.png">`;
    expect(
      discoverResources(page, "https://shop.example/").map((r) => r.url),
    ).toEqual([
      at("/a.css"),
      at("/in-attribute.png"),
      at("/after-textarea.png"),
      at("/after-comment.png"),
      at("/after-empty.png"),
      at("/after-dash.png"),
      at("/after-bang.png"),
    ]);
  });

  it("scans a hostile 1 MiB page in linear time", () => {
    // Unclosed tags, comments and raw-text elements, each repeated to 1 MiB: a scan that retries
    // from every `<` takes minutes on these.
    const size = SESSION_LIMITS.bytes.document;
    const pages = [
      "<img ",
      "<script ",
      "<!-- ",
      "<style>",
      "<a",
      "<img src=/x.png ",
    ].map((unit) => unit.repeat(Math.floor(size / unit.length)));
    pages.push("<!---->".repeat(Math.floor(size / 7)));
    pages.push('<script src="/s.js"></script>'.repeat(Math.floor(size / 29)));
    const started = performance.now();
    const found = pages.map((page) => discoverResources(page, PAGE).length);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(found).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
  });

  it("keeps http files on an http page and caps the list at 40", () => {
    expect(
      discoverResources(
        '<img src="http://images.example/a.png"><script src="/b.js"></script>',
        "http://plain.example/",
      ),
    ).toEqual([
      { url: "http://images.example/a.png", type: "image" },
      { url: "http://plain.example/b.js", type: "script" },
    ]);
    const many = Array.from(
      { length: 50 },
      (_, i) => `<img src="/i${i}.png"><img src="/i${i}.png">`,
    ).join("");
    const found = discoverResources(many, PAGE);
    expect(found).toHaveLength(SESSION_LIMITS.staticResources);
    expect(found[39]).toEqual({
      url: "https://pricing.example/i39.png",
      type: "image",
    });
  });
});

describe("T-P4 fetchResources", () => {
  const budget = (over: Partial<FetchBudget> = {}): FetchBudget => ({
    resources: SESSION_LIMITS.resourcesPerDocument,
    images: SESSION_LIMITS.imagesPerDocument,
    fonts: SESSION_LIMITS.fontsPerDocument,
    bytes: SESSION_LIMITS.bytesPerDocument,
    until: Date.now() + SESSION_LIMITS.prefetchMs,
    ...over,
  });
  const file = (url: string, type: ResourceRequest["type"]) => ({ url, type });
  const at = (path: string) => "https://shop.example" + path;

  it("accepts each kind's types, normalizes them and keeps request order", async () => {
    const answers: Record<string, [string, number]> = {
      [at("/a.js")]: ["application/x-javascript", 10],
      [at("/b.mjs")]: ["application/octet-stream", 10],
      [at("/c.js")]: ["text/plain", 10],
      [at("/d.css")]: ["text/css; charset=utf-8", 10],
      [at("/e.css")]: ["text/plain", 10],
      [at("/prices")]: ["application/vnd.api+json", 10],
      [at("/notes")]: ["text/plain", 10],
      [at("/fragment")]: ["text/html", 10],
      [at("/a.png")]: ["image/png", 10],
      [at("/b.svg")]: ["image/svg+xml", 10],
      [at("/a.woff")]: ["application/font-woff", 10],
      [at("/b.ttf")]: ["application/x-font-ttf", 10],
      [at("/c.woff2")]: ["font/woff2", 10],
      // Refused: a type the kind does not accept.
      [at("/plain")]: ["text/plain", 10],
      [at("/style")]: ["text/plain", 10],
      [at("/data.xml")]: ["application/xml", 10],
      [at("/pixel.bmp")]: ["image/bmp", 10],
      [at("/font")]: ["application/octet-stream", 10],
    };
    request.mockImplementation(async (url: URL) => {
      const [type, size] = answers[url.href]!;
      // Later files answer first: the result still follows request order.
      await new Promise((resolve) =>
        setTimeout(resolve, 30 - (url.href.length % 7)),
      );
      return bytes(Buffer.alloc(size, 1), type);
    });
    const requests = [
      file(at("/a.js"), "script"),
      file(at("/b.mjs"), "script"),
      file(at("/c.js"), "script"),
      file(at("/d.css"), "stylesheet"),
      file(at("/e.css"), "stylesheet"),
      file(at("/prices"), "fetch"),
      file(at("/notes"), "xhr"),
      file(at("/fragment"), "fetch"),
      file(at("/a.png"), "image"),
      file(at("/b.svg"), "image"),
      file(at("/a.woff"), "font"),
      file(at("/b.ttf"), "font"),
      file(at("/c.woff2"), "font"),
      file(at("/plain"), "script"),
      file(at("/style"), "stylesheet"),
      file(at("/data.xml"), "fetch"),
      file(at("/pixel.bmp"), "image"),
      file(at("/font"), "font"),
    ];
    const { resources, skipped } = await fetchResources(
      requests,
      noGuard,
      budget(),
      open(),
    );
    expect(resources.map((r) => [r.url, r.kind, r.mediaType])).toEqual([
      [at("/a.js"), "script", "text/javascript"],
      [at("/b.mjs"), "script", "text/javascript"],
      [at("/c.js"), "script", "text/javascript"],
      [at("/d.css"), "stylesheet", "text/css"],
      [at("/e.css"), "stylesheet", "text/css"],
      [at("/prices"), "data", "application/json"],
      [at("/notes"), "data", "text/plain"],
      [at("/fragment"), "data", "text/html"],
      [at("/a.png"), "image", "image/png"],
      [at("/b.svg"), "image", "image/svg+xml"],
      [at("/a.woff"), "font", "font/woff"],
      [at("/b.ttf"), "font", "font/ttf"],
      [at("/c.woff2"), "font", "font/woff2"],
    ]);
    expect(resources[0]!.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(skipped).toBe(5);
    for (const [, options] of request.mock.calls) {
      expect(Object.keys(options.headers)).toEqual([
        "User-Agent",
        "Accept",
        "Accept-Language",
      ]);
      expect(options.dispatcher).toBeDefined();
    }
  });

  it("caps each kind's size and skips non-200 answers and empty bodies", async () => {
    const answers: Record<string, Response> = {
      [at("/max.css")]: bytes(Buffer.alloc(512 * KiB, 1), "text/css"),
      [at("/big.css")]: bytes(Buffer.alloc(512 * KiB + 1, 1), "text/css"),
      [at("/max.js")]: bytes(Buffer.alloc(MiB, 1), "text/javascript"),
      [at("/big.png")]: bytes(Buffer.alloc(256 * KiB + 1, 1), "image/png"),
      [at("/big.woff2")]: bytes(Buffer.alloc(256 * KiB + 1, 1), "font/woff2"),
      [at("/big.json")]: bytes(
        Buffer.alloc(512 * KiB + 1, 1),
        "application/json",
      ),
      [at("/gone.js")]: bytes(Buffer.from("x"), "text/javascript", 404),
      [at("/empty.js")]: bytes(new Uint8Array(), "text/javascript"),
    };
    request.mockImplementation(async (url: URL) => answers[url.href]);
    const { resources, skipped } = await fetchResources(
      [
        file(at("/max.css"), "stylesheet"),
        file(at("/big.css"), "stylesheet"),
        file(at("/max.js"), "script"),
        file(at("/big.png"), "image"),
        file(at("/big.woff2"), "font"),
        file(at("/big.json"), "fetch"),
        file(at("/gone.js"), "script"),
        file(at("/empty.js"), "script"),
      ],
      noGuard,
      budget(),
      open(),
    );
    expect(resources.map((r) => [r.url, r.body.byteLength])).toEqual([
      [at("/max.css"), 512 * KiB],
      [at("/max.js"), MiB],
    ]);
    expect(skipped).toBe(6);
  });

  it("re-validates resource redirects, stores the requested address and stops after three hops", async () => {
    const guard = createContractEgressGuard();
    guard.addPrivatePhrase("secret launch plan");
    const answers: Record<string, Response> = {
      [at("/moved.js")]: redirect("https://cdn.example/1.js"),
      "https://cdn.example/1.js": redirect("https://cdn.example/2.js", 301),
      "https://cdn.example/2.js": redirect("/3.js", 307),
      "https://cdn.example/3.js": bytes(Buffer.from("ok()"), "text/javascript"),
      [at("/far.js")]: redirect("https://far.example/1.js"),
      "https://far.example/1.js": redirect("https://far.example/2.js"),
      "https://far.example/2.js": redirect("https://far.example/3.js"),
      "https://far.example/3.js": redirect("https://far.example/4.js"),
      [at("/inner.js")]: redirect("http://192.168.1.1/x.js"),
      [at("/leak.js")]: redirect(
        "https://collector.example/?q=secret+launch+plan",
      ),
    };
    request.mockImplementation(async (url: URL) => answers[url.href]);
    const { resources, skipped } = await fetchResources(
      [
        file(at("/moved.js"), "script"),
        file(at("/far.js"), "script"),
        file(at("/inner.js"), "script"),
        file(at("/leak.js"), "script"),
      ],
      guard,
      budget(),
      open(),
    );
    expect(resources).toEqual([
      {
        url: at("/moved.js"),
        kind: "script",
        mediaType: "text/javascript",
        body: Buffer.from("ok()"),
        digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    ]);
    expect(skipped).toBe(3);
    expect(sent()).not.toContain("https://far.example/4.js");
    expect(sent()).not.toContain("http://192.168.1.1/x.js");
    expect(sent().some((url) => url.includes("collector"))).toBe(false);
    expect(
      sent().filter((url) => url.startsWith("https://far.example/")),
    ).toHaveLength(3);
  });

  it("skips private and guard-flagged files silently, before any request", async () => {
    const guard = createContractEgressGuard();
    guard.addPrivatePhrase("secret launch plan");
    request.mockImplementation(async () =>
      bytes(Buffer.from("ok()"), "text/javascript"),
    );
    const { resources, skipped } = await fetchResources(
      [
        file("http://10.0.0.1/a.js", "script"),
        file("https://localhost/b.js", "script"),
        file("https://intranet/c.js", "script"),
        file(
          "https://cdn.example/secret-launch-plan.js?secret+launch+plan",
          "script",
        ),
        file("data:text/javascript,ok()", "script"),
        { url: at("/ws"), type: "websocket" } as unknown as ResourceRequest,
        file(at("/ok.js#frag"), "script"),
        file(at("/ok.js"), "script"),
      ],
      guard,
      budget(),
      open(),
    );
    expect(resources.map((r) => r.url)).toEqual([at("/ok.js")]);
    expect(skipped).toBe(6);
    expect(sent()).toEqual([at("/ok.js")]);
  });

  it("holds the per-document caps: 64 files, 16 images, 6 fonts and 4 MiB", async () => {
    request.mockImplementation(async (url: URL) =>
      url.pathname.endsWith(".png")
        ? bytes(Buffer.alloc(10, 1), "image/png")
        : url.pathname.endsWith(".woff2")
          ? bytes(Buffer.alloc(10, 1), "font/woff2")
          : url.pathname.startsWith("/big")
            ? bytes(Buffer.alloc(MiB, 1), "text/javascript")
            : bytes(Buffer.alloc(10, 1), "text/javascript"),
    );
    const scripts = Array.from({ length: 70 }, (_, i) =>
      file(at(`/s${i}.js`), "script"),
    );
    const first = await fetchResources(scripts, noGuard, budget(), open());
    expect(first.resources.map((r) => r.url)).toEqual(
      scripts.slice(0, 64).map((s) => s.url),
    );
    expect(first.skipped).toBe(6);

    const images = Array.from({ length: 20 }, (_, i) =>
      file(at(`/i${i}.png`), "image"),
    );
    const fonts = Array.from({ length: 8 }, (_, i) =>
      file(at(`/f${i}.woff2`), "font"),
    );
    const mixed = await fetchResources(
      [...images, ...fonts, file(at("/last.js"), "script")],
      noGuard,
      budget(),
      open(),
    );
    expect(mixed.resources.filter((r) => r.kind === "image")).toHaveLength(16);
    expect(mixed.resources.filter((r) => r.kind === "font")).toHaveLength(6);
    expect(mixed.resources.at(-1)!.url).toBe(at("/last.js"));
    expect(mixed.skipped).toBe(6);

    // What a document already holds is subtracted by the caller.
    const left = await fetchResources(
      [...images.slice(0, 3), ...scripts.slice(0, 3)],
      noGuard,
      budget({ resources: 4, images: 1 }),
      open(),
    );
    expect(left.resources.map((r) => r.url)).toEqual([
      images[0]!.url,
      scripts[0]!.url,
      scripts[1]!.url,
      scripts[2]!.url,
    ]);
    expect(left.skipped).toBe(2);

    const big = Array.from({ length: 5 }, (_, i) =>
      file(at(`/big${i}.js`), "script"),
    );
    const bytesCapped = await fetchResources(big, noGuard, budget(), open());
    expect(bytesCapped.resources).toHaveLength(4);
    expect(
      bytesCapped.resources.reduce((sum, r) => sum + r.body.byteLength, 0),
    ).toBe(4 * MiB);
    expect(bytesCapped.skipped).toBe(1);
  });

  it("fetches at most six at a time and each address once", async () => {
    let active = 0;
    let peak = 0;
    request.mockImplementation(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return bytes(Buffer.from("x"), "image/png");
    });
    const images = Array.from({ length: 14 }, (_, i) =>
      file(at(`/i${i}.png`), "image"),
    );
    const { resources } = await fetchResources(
      [...images, ...images],
      noGuard,
      budget(),
      open(),
    );
    expect(resources).toHaveLength(14);
    expect(request).toHaveBeenCalledTimes(14);
    expect(peak).toBe(SESSION_LIMITS.fetchConcurrency);
  });

  it("records the deadline's skips and rejects with the caller's abort", async () => {
    expect(
      await fetchResources(
        [file(at("/a.js"), "script")],
        noGuard,
        budget({ until: Date.now() - 1 }),
        open(),
      ),
    ).toEqual({ resources: [], skipped: 1 });
    expect(request).not.toHaveBeenCalled();

    // A file still loading at the deadline is cut off and skipped; the others are kept.
    request.mockImplementation((url: URL, options: { signal: AbortSignal }) =>
      url.pathname === "/slow.js"
        ? new Promise((_, reject) =>
            options.signal.addEventListener("abort", () =>
              reject(options.signal.reason),
            ),
          )
        : Promise.resolve(bytes(Buffer.from("ok()"), "text/javascript")),
    );
    const timed = await fetchResources(
      [file(at("/slow.js"), "script"), file(at("/fast.js"), "script")],
      noGuard,
      budget({ until: Date.now() + 600 }),
      open(),
    );
    expect(timed).toMatchObject({
      resources: [{ url: at("/fast.js") }],
      skipped: 1,
    });
    // Within the last 250 ms before the deadline no request starts.
    request.mockClear();
    expect(
      await fetchResources(
        [file(at("/fast.js"), "script")],
        noGuard,
        budget({ until: Date.now() + 200 }),
        open(),
      ),
    ).toEqual({ resources: [], skipped: 1 });
    expect(request).not.toHaveBeenCalled();

    const controller = new AbortController();
    const pending = reason(
      fetchResources(
        [file(at("/slow.js"), "script")],
        noGuard,
        budget(),
        controller.signal,
      ),
    );
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    controller.abort();
    expect(await pending).toBe("AbortError");
    expect(
      await reason(
        fetchResources(
          [file(at("/a.js"), "script")],
          noGuard,
          budget(),
          AbortSignal.abort(),
        ),
      ),
    ).toBe("AbortError");
  });

  it("skips a file still loading at the deadline when the caller's signal ends at that deadline", async () => {
    // The pre-launch fetch (tools.ts) bounds the call with a signal that times out at
    // `budget.until`, created before the call (so it can fire a little before a request timer
    // set to the same deadline). The deadline still skips the slow file instead of rejecting the
    // whole call with the caller's TimeoutError.
    request.mockImplementation((url: URL, options: { signal: AbortSignal }) =>
      url.pathname === "/slow.js"
        ? new Promise((_, reject) =>
            options.signal.addEventListener("abort", () =>
              reject(options.signal.reason),
            ),
          )
        : Promise.resolve(bytes(Buffer.from("ok()"), "text/javascript")),
    );
    const outcomes = await Promise.all(
      [0, 0, 0, 20].map((early) => {
        const until = Date.now() + 600;
        const deadline = AbortSignal.any([
          open(),
          AbortSignal.timeout(until - early - Date.now()),
        ]);
        return fetchResources(
          [file(at("/slow.js"), "script"), file(at("/fast.js"), "script")],
          noGuard,
          budget({ until }),
          deadline,
        ).then(
          ({ resources, skipped }) => ({
            frozen: resources.map((r) => r.url),
            skipped,
          }),
          (error: Error) => error.name,
        );
      }),
    );
    expect(outcomes).toEqual(
      Array(4).fill({ frozen: [at("/fast.js")], skipped: 1 }),
    );
  });

  it("skips an https file whose redirect downgrades to http, and only that", async () => {
    const answers: Record<string, Response> = {
      [at("/down.js")]: redirect("http://cdn.example/down.js"),
      "http://cdn.example/down.js": bytes(
        Buffer.from("injected()"),
        "text/javascript",
      ),
      [at("/late-down.css")]: redirect("https://cdn.example/late-down.css"),
      "https://cdn.example/late-down.css": redirect(
        "http://cdn.example/late-down.css",
      ),
      "http://cdn.example/late-down.css": bytes(
        Buffer.from("body{}"),
        "text/css",
      ),
      "http://plain.example/up.js": redirect("https://cdn.example/up.js"),
      "https://cdn.example/up.js": bytes(
        Buffer.from("up()"),
        "text/javascript",
      ),
      "http://plain.example/plain.js": redirect("http://cdn.example/plain.js"),
      "http://cdn.example/plain.js": bytes(
        Buffer.from("plain()"),
        "text/javascript",
      ),
    };
    request.mockImplementation(async (url: URL) => answers[url.href]);
    const { resources, skipped } = await fetchResources(
      [
        file(at("/down.js"), "script"),
        file(at("/late-down.css"), "stylesheet"),
        file("http://plain.example/up.js", "script"),
        file("http://plain.example/plain.js", "script"),
      ],
      noGuard,
      budget(),
      open(),
    );
    expect(resources.map((r) => [r.url, r.body.toString()])).toEqual([
      ["http://plain.example/up.js", "up()"],
      ["http://plain.example/plain.js", "plain()"],
    ]);
    expect(skipped).toBe(2);
    expect(sent()).not.toContain("http://cdn.example/down.js");
    expect(sent()).not.toContain("http://cdn.example/late-down.css");
  });
});

describe("T-P5 readBoundedBytes", () => {
  it("refuses a larger declared size without reading the body", async () => {
    const stream = streaming([Buffer.from("never read")]);
    const response = new Response(stream.response.body, {
      headers: { "content-length": "11" },
    });
    expect(await reason(readBoundedBytes(response, open(), 10))).toBe("large");
    await vi.waitFor(() => expect(stream.cancelled()).toBe(true));
  });

  it("stops a stream that passes the cap and keeps one that meets it", async () => {
    const over = streaming([Buffer.alloc(6, 1), Buffer.alloc(5, 1)]);
    expect(await reason(readBoundedBytes(over.response, open(), 10))).toBe(
      "large",
    );
    await vi.waitFor(() => expect(over.cancelled()).toBe(true));

    const exact = new Response(Buffer.alloc(10, 7));
    expect(await readBoundedBytes(exact, open(), 10)).toEqual(
      Buffer.alloc(10, 7),
    );
    // A short declared size does not let a longer stream through.
    const lying = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.alloc(11, 1));
          controller.close();
        },
      }),
      { headers: { "content-length": "5" } },
    );
    expect(await reason(readBoundedBytes(lying, open(), 10))).toBe("large");
    expect(await readBoundedBytes(new Response(null), open(), 10)).toEqual(
      Buffer.alloc(0),
    );
  });

  it("rejects with the signal's reason", async () => {
    const controller = new AbortController();
    const stream = streaming([Buffer.from("a")]);
    const pending = reason(
      readBoundedBytes(stream.response, controller.signal, 10),
    );
    controller.abort();
    expect(await pending).toBe("AbortError");
    await vi.waitFor(() => expect(stream.cancelled()).toBe(true));
  });
});
