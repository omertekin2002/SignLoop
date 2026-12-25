import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

// Real sockets and the real address check. Only two things are played: what a name resolves to, and that
// a public address, once it was allowed, leads to the server of this test.
const { dnsLookup } = vi.hoisted(() => ({ dnsLookup: vi.fn() }));
vi.mock("node:dns", () => ({ lookup: dnsLookup }));
vi.mock("./public-http-dispatcher", async (original) => {
  const real = await original<typeof import("./public-http-dispatcher")>();
  const { Agent } = await import("undici/index.js");
  const lookup: LookupFunction = (host, options, callback) =>
    real.lookupPublicAddress(host, options, (error) =>
      error ? callback(error, []) : callback(null, [{ address: "127.0.0.1", family: 4 }]));
  return { ...real, createPublicHttpDispatcher: () => new Agent({ connect: { lookup } }) };
});
import { downloadPublicFile, httpGet } from "./http-fetch";

const PUBLIC = "93.184.216.34";
const requests: string[] = [];
let port = 0;
const at = (host: string, path = "/") => `http://${host}:${port}${path}`;
const text = Buffer.from("month,total\n" + "Jan,10\n".repeat(2_000));
const encoded = (coding: string, body: Buffer) => (_: IncomingMessage, response: ServerResponse) => {
  response.writeHead(200, { "content-encoding": coding });
  response.end(body);
};
const encodedLazy = (coding: string, makeBody: () => Buffer) => {
  let body: Buffer | undefined;
  return (_: IncomingMessage, response: ServerResponse) => {
    body ??= makeBody();
    response.writeHead(200, { "content-encoding": coding });
    response.end(body);
  };
};
let cachedBombGzip: Buffer | undefined;
const bombGzip = () => {
  if (!cachedBombGzip) {
    // 80 concatenated 1 MB gzip members decompress to 80 MB without allocating an 80 MB buffer.
    const oneMb = gzipSync(Buffer.alloc(1_000_000));
    cachedBombGzip = Buffer.concat(Array.from({ length: 80 }, () => oneMb));
  }
  return cachedBombGzip;
};
const routes: Record<string, (request: IncomingMessage, response: ServerResponse) => void> = {
  "/a.csv": (_, response) => {
    response.writeHead(200, { "content-type": "text/csv", "content-disposition": 'attachment; filename="b.csv"' });
    response.end(text);
  },
  "/gzip": encodedLazy("gzip", () => gzipSync(text)),
  "/bomb": encodedLazy("gzip", bombGzip),
  "/bomb-br": encodedLazy("gzip, br", () => brotliCompressSync(bombGzip())),
  "/cut-gzip": encodedLazy("gzip", () => gzipSync(text).subarray(0, -9)),
  "/cut-br": encodedLazy("br", () => brotliCompressSync(text).subarray(0, -10)),
  "/cut-deflate": encodedLazy("deflate", () => deflateSync(text).subarray(0, -10)),
  "/declared": (_, response) => {
    response.writeHead(200, { "content-length": "999999999" });
    response.write("a");
  },
  "/endless": (_, response) => {
    response.writeHead(200);
    const more = () => response.write(Buffer.alloc(65_536, "a"), (error) => !error && !response.destroyed && more());
    more();
  },
  // More bytes than declared, and fewer.
  "/longer": (_, response) => void response.socket!.end("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabcdefgh"),
  "/shorter": (_, response) => void response.socket!.end("HTTP/1.1 200 OK\r\nContent-Length: 30\r\n\r\nabc"),
  "/slow": (_, response) => {
    response.writeHead(200);
    const timer = setInterval(() => response.write("a"), 20);
    response.on("close", () => clearInterval(timer));
  },
  "/tiny": (_, response) => {
    const socket = response.socket!;
    const chunks = Buffer.from("1\r\nx\r\n".repeat(50_000));
    socket.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n");
    let left = 40;
    const more = () => void (left-- ? socket.write(chunks, () => setImmediate(more)) : socket.end("0\r\n\r\n"));
    more();
  },
  "/codings": encoded(Array(6).fill("gzip").join(","), Array.from({ length: 6 }).reduce<Buffer>((body) => gzipSync(body), text)),
  "/missing": (_, response) => response.writeHead(404).end("<h1>Not here</h1>"),
  "/empty": (_, response) => response.writeHead(200).end(),
};
const server = createServer((request, response) => {
  requests.push(`${request.headers.host!.split(":")[0]}${request.url}`);
  const to = /^\/to\?(.*)$/.exec(request.url!)?.[1];
  // Without keep-alive every hop needs a new connection, and so a new look at the address.
  response.setHeader("connection", "close");
  if (to) response.writeHead(302, { location: decodeURIComponent(to) }).end();
  else routes[request.url!]!(request, response);
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  ({ port } = server.address() as AddressInfo);
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
const names = (table: Record<string, string[]>) =>
  dnsLookup.mockImplementation((host: string, _options: unknown, callback: (error: Error | null, found?: object[]) => void) => {
    const found = table[host] ?? [PUBLIC];
    callback(null, found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
  });
beforeEach(() => {
  requests.length = 0;
  names({});
});
const get = (url: string, more: Partial<Parameters<typeof downloadPublicFile>[1]> = {}) =>
  downloadPublicFile(url, { maxBytes: 1_000_000, timeoutMs: 3_000, ...more });
const via = (...to: string[]) => to.reduceRight((next, host) => at(host, `/to?${encodeURIComponent(next)}`));

it("brings a file whole, decompressed, with what its server says of it", async () => {
  const got = await get(at("data.test", "/to?/a.csv"));
  expect(got).toMatchObject({ url: at("data.test", "/a.csv"), status: 200, contentType: "text/csv", contentDisposition: 'attachment; filename="b.csv"' });
  expect(got.data.equals(text)).toBe(true);
  expect((await get(at("data.test", "/gzip"))).data.equals(text)).toBe(true);
});

it("sends nothing to an address that is not public, however it is written", async () => {
  names({ "rebind.test": ["10.0.0.7"], "mixed.test": [PUBLIC, "192.168.1.2"], "six.test": ["::1"], "mapped.test": ["::ffff:127.0.0.1"], "meta.test": ["169.254.169.254"] });
  for (const url of [
    at("127.0.0.1"), at("127.1"), at("2130706433"), at("0x7f.0.0.1"), at("0177.0.0.1"), at("0"), at("１２７.0.0.1"),
    at("[::1]"), at("[::]"), at("[::ffff:127.0.0.1]"), at("[::ffff:7f00:1]"), at("[64:ff9b::7f00:1]"), at("[fd00::1]"), at("[fe80::1]"),
    at("10.1.2.3"), at("169.254.169.254"), at("100.64.0.1"), at("localhost"), at("localhost."), at("a.localhost"), at("db.internal"), at("intranet"),
    at("rebind.test"), at("mixed.test"), at("six.test"), at("mapped.test"), at("meta.test"),
    `http://user:pw@data.test:${port}/a.csv`, `http://user@data.test:${port}/a.csv`,
    "file:///etc/passwd", `ftp://data.test:${port}/a.csv`, "data:text/csv,a", "javascript:1", `gopher://data.test:${port}/`,
  ])
    await expect(get(url), url).rejects.toHaveProperty("publicMessage");
  expect(requests).toEqual([]);
});

it("checks every hop before it is asked, and stops after the given number", async () => {
  names({ "inside.test": ["127.0.0.1"] });
  for (const last of [at("127.0.0.1", "/a.csv"), at("inside.test", "/a.csv"), at("[::1]", "/a.csv"), "file:///etc/passwd", `http://user:pw@c.test:${port}/a.csv`]) {
    requests.length = 0;
    const second = at("b.test", `/to?${encodeURIComponent(last)}`);
    await expect(get(at("a.test", `/to?${encodeURIComponent(second)}`)), last).rejects.toHaveProperty("publicMessage");
    expect(requests.map((item) => item.split("/")[0])).toEqual(["a.test", "b.test"]);
  }
  requests.length = 0;
  await expect(get(via("a.test", "b.test", "c.test", at("d.test", "/a.csv")), { maxRedirects: 2 })).rejects.toMatchObject({ publicMessage: expect.stringContaining("too many times") });
  expect(requests).toHaveLength(3);
});

it("looks at the address of each new connection, so a name that changes leads nowhere", async () => {
  let asked = 0;
  dnsLookup.mockImplementation((_host, _options, callback) => callback(null, [{ address: asked++ ? "127.0.0.1" : PUBLIC, family: 4 }]));
  await expect(get(at("changes.test", "/to?/a.csv"))).rejects.toHaveProperty("publicMessage");
  expect(asked).toBe(2);
  expect(requests).toHaveLength(1);
});

it.each(["/declared", "/endless", "/bomb", "/bomb-br"])("gives up on %s at the size limit", async (path) => {
  const before = process.memoryUsage().arrayBuffers;
  await expect(get(at("data.test", path))).rejects.toMatchObject({ publicMessage: expect.stringContaining("larger than") });
  expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(40_000_000);
});

it("keeps no part of a file that ended early, and never more than was declared", async () => {
  for (const path of ["/shorter", "/cut-gzip", "/cut-br", "/cut-deflate"])
    await expect(get(at("data.test", path)), path).rejects.toHaveProperty("publicMessage");
  const longer = await get(at("data.test", "/longer")).catch(() => null);
  expect(longer?.data.toString() ?? "abc").toBe("abc");
  // http_get still shows what there was.
  expect((await httpGet(at("data.test", "/cut-gzip"))).body).toContain("Jan,10");
});

it("ends a slow body at its time limit, and at once when its caller stops", async () => {
  await expect(get(at("data.test", "/slow"), { timeoutMs: 200 })).rejects.toMatchObject({ publicMessage: expect.stringContaining("timed out") });
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("stopped")), 100);
  await expect(get(at("data.test", "/slow"), { signal: stop.signal })).rejects.toThrow("stopped");
});

it("does not take an error page or an empty answer for the file", async () => {
  await expect(get(at("data.test", "/missing"))).rejects.toMatchObject({ publicMessage: expect.stringContaining("404") });
  await expect(get(at("data.test", "/empty"))).rejects.toMatchObject({ publicMessage: expect.stringContaining("without any content") });
});

it("undoes only a few codings, since each takes memory of its own", async () => {
  await expect(get(at("data.test", "/codings"))).rejects.toMatchObject({ publicMessage: expect.stringContaining("encoding") });
});

it("holds a body of tiny chunks in about its own size", async () => {
  const alloc = vi.spyOn(Buffer, "concat");
  const before = process.memoryUsage();
  let most = 0;
  const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().arrayBuffers - before.arrayBuffers)), 5);
  const got = await get(at("data.test", "/tiny"), { maxBytes: 4_000_000, timeoutMs: 15_000 });
  clearInterval(watch);
  expect(got.data).toHaveLength(2_000_000);
  expect(got.data.equals(Buffer.alloc(2_000_000, "x"))).toBe(true);
  // Node joins what arrives together, so there are never two million pieces to be joined at the end.
  expect(alloc.mock.calls.some(([list]) => list.length > 100_000)).toBe(false);
  alloc.mockRestore();
  expect(most).toBeLessThan(200_000_000);
}, 20_000);
