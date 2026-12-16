import { createHash } from "node:crypto";
import { withAbort } from "@repo/chat-engine/bounded-response";
import { createPublicHttpDispatcher } from "@repo/chat-engine/public-http-dispatcher";
import { requestPublicHttp } from "@repo/chat-engine/public-http-request";
import { sessionAddress } from "./addresses";
import {
  MISS_KINDS,
  SESSION_LIMITS,
  SessionUnavailable,
  type AddressGuard,
  type CopyMediaType,
  type DiscoverResources,
  type FetchBudget,
  type FetchDocument,
  type FetchedResources,
  type FetchResources,
  type FrozenDocument,
  type FrozenResource,
  type MissType,
  type ResourceKind,
  type ResourceRequest,
} from "./session-types";

// Server-side fetching for open-web browser sessions (WP4 §2.5). Every request is a GET through
// the engine's pinned public dispatcher (DNS checked at connect time), sends only the three
// headers below (never a cookie or credential), ignores every response header but status,
// Location, Content-Type, Content-Disposition and Content-Length, and re-validates each redirect
// hop as a session address before requesting it. The VM never fetches anything itself.

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = "SignLoop/1.0";
const ACCEPT_LANGUAGE = "en-US,en;q=0.8";
const DOCUMENT_ACCEPT = "text/html,application/xhtml+xml;q=0.9";
const RESOURCE_ACCEPT: Record<ResourceKind, string> = {
  script: "*/*",
  stylesheet: "text/css,*/*;q=0.1",
  data: "application/json,text/plain;q=0.9,*/*;q=0.8",
  image: "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8",
  font: "font/woff2,font/woff;q=0.9,*/*;q=0.8",
};

function headers(accept: string) {
  return {
    "User-Agent": USER_AGENT,
    Accept: accept,
    "Accept-Language": ACCEPT_LANGUAGE,
  };
}

function sha256(body: Buffer) {
  return createHash("sha256").update(body).digest("hex");
}

function cancel(response: Response) {
  void response.body?.cancel().catch(() => {});
}

function mediaType(response: Response) {
  return (
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ??
    ""
  );
}

/** The pinned dispatcher's refusal of a host that does not resolve only to public addresses
 * (`lookupPublicAddress`), wherever undici nests it. */
function refusedHost(error: unknown) {
  for (let cause = error, depth = 0; cause && depth < 5; depth++) {
    if (
      cause instanceof Error &&
      /did not resolve exclusively to public IP addresses/i.test(cause.message)
    )
      return true;
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The body, at most `max` bytes after content decoding. A larger declared `Content-Length` is
 * refused before reading, and a stream that passes `max` is cancelled at once. Over the cap it
 * throws `SessionUnavailable("large")`; an abort rejects with the signal's reason.
 */
export async function readBoundedBytes(
  response: Response,
  signal: AbortSignal,
  max: number,
): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    cancel(response);
    throw new SessionUnavailable("large");
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await withAbort(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > max) throw new SessionUnavailable("large");
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** One GET. An abort of `signal` rejects with its reason; a refused host gives `notPublic` and
 * any other failure (timeout, connection, unknown content encoding) `unavailable`. */
async function send(
  url: URL,
  accept: string,
  dispatcher: ReturnType<typeof createPublicHttpDispatcher>,
  signal: AbortSignal,
  request: AbortSignal,
) {
  try {
    return await withAbort(
      requestPublicHttp(url, {
        dispatcher,
        signal: request,
        headers: headers(accept),
      }),
      request,
    );
  } catch (error) {
    signal.throwIfAborted();
    throw new SessionUnavailable(
      refusedHost(error) ? "notPublic" : "unavailable",
    );
  }
}

function requestSignal(signal: AbortSignal, ms: number) {
  return AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, ms))]);
}

/** The next hop of a redirect as a session address, or a refusal: a malformed Location is
 * `unavailable`; a non-public or guard-flagged target `notPublic` or `privateText`. */
function hop(location: string, from: URL, guard: AddressGuard) {
  let next: string;
  try {
    next = new URL(location, from).href;
  } catch {
    throw new SessionUnavailable("unavailable");
  }
  return sessionAddress(next, guard);
}

const DOCUMENT_TYPES = new Set(["text/html", "application/xhtml+xml"]);

/** The page's encoding: the `Content-Type` charset, else a `<meta charset>` (or `http-equiv`
 * content charset) in the first 1,024 bytes, else UTF-8. A meta label for UTF-16 means UTF-8, as
 * in HTML's prescan, because the bytes that declared it were ASCII. */
function decoderFor(contentType: string | null, bytes: Buffer) {
  const header = /charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(
    contentType ?? "",
  )?.[1];
  const meta = /<meta\b[^>]*?charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(
    bytes.subarray(0, 1024).toString("latin1"),
  )?.[1];
  for (const [label, declared] of [
    [header, false],
    [meta, true],
  ] as const) {
    if (!label) continue;
    try {
      const decoder = new TextDecoder(label);
      if (declared && decoder.encoding.startsWith("utf-16")) break;
      return decoder;
    } catch {
      // An unknown label falls through to the next source.
    }
  }
  return new TextDecoder("utf-8");
}

/**
 * Fetches one public HTML document for a session. Redirects (301, 302, 303, 307 and 308 with a
 * Location) are followed up to five hops, each re-validated as a session address before it is
 * requested; a sixth gives `redirects`. The final response must be 200, `text/html` or
 * `application/xhtml+xml`, not an attachment, at most 1 MiB and free of NUL: 401 gives `login`,
 * 403 `forbidden`, another type or an attachment `unsupported`, a larger body `large`, anything
 * else `unavailable`. The body is decoded with its declared charset and frozen as UTF-8, keyed by
 * the final URL; `redirects` lists the addresses before it, the requested one first.
 */
export const fetchDocument: FetchDocument = async (url, guard, signal) => {
  signal.throwIfAborted();
  let target = sessionAddress(url.href, guard);
  const chain: string[] = [];
  const dispatcher = createPublicHttpDispatcher();
  try {
    for (;;) {
      const request = requestSignal(signal, SESSION_LIMITS.fetchMs);
      const response = await send(
        target,
        DOCUMENT_ACCEPT,
        dispatcher,
        signal,
        request,
      );
      const location = response.headers.get("location");
      if (REDIRECTS.has(response.status) && location) {
        cancel(response);
        if (chain.length >= SESSION_LIMITS.documentHops)
          throw new SessionUnavailable("redirects");
        const next = hop(location, target, guard);
        chain.push(target.href);
        target = next;
        continue;
      }
      if (response.status !== 200) {
        cancel(response);
        throw new SessionUnavailable(
          response.status === 401
            ? "login"
            : response.status === 403
              ? "forbidden"
              : "unavailable",
        );
      }
      if (
        /^\s*attachment\b/i.test(
          response.headers.get("content-disposition") ?? "",
        ) ||
        !DOCUMENT_TYPES.has(mediaType(response))
      ) {
        cancel(response);
        throw new SessionUnavailable("unsupported");
      }
      let bytes: Buffer;
      try {
        bytes = await readBoundedBytes(
          response,
          request,
          SESSION_LIMITS.bytes.document,
        );
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof SessionUnavailable) throw error;
        throw new SessionUnavailable("unavailable");
      }
      const html = decoderFor(
        response.headers.get("content-type"),
        bytes,
      ).decode(bytes);
      if (!html.trim() || html.includes("\u0000"))
        throw new SessionUnavailable("unavailable");
      const body = Buffer.from(html, "utf8");
      if (body.byteLength > SESSION_LIMITS.bytes.document)
        throw new SessionUnavailable("large");
      const document: FrozenDocument = {
        url: target.href,
        kind: "document",
        mediaType: "text/html",
        body,
        redirects: chain,
        resources: [],
        digest: sha256(body),
      };
      return document;
    }
  } finally {
    void dispatcher.destroy().catch(() => {});
  }
};

// ---------------------------------------------------------------------------------------------
// Static discovery

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function unescapeAttribute(value: string) {
  return value.replace(
    /&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|apos));?/gi,
    (match, decimal?: string, hex?: string, name?: string) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? match;
      const code = decimal ? Number(decimal) : parseInt(hex!, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    },
  );
}

function attributes(source: string) {
  const values = new Map<string, string>();
  for (const match of source.matchAll(
    /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
  )) {
    const name = match[1]!.toLowerCase();
    if (!values.has(name))
      values.set(
        name,
        unescapeAttribute(match[2] ?? match[3] ?? match[4] ?? ""),
      );
  }
  return values;
}

const PRELOAD_TYPES: Record<string, MissType> = {
  script: "script",
  style: "stylesheet",
  fetch: "fetch",
  font: "font",
  image: "image",
};

function requestOf(
  tag: string,
  values: Map<string, string>,
): [string, MissType] | undefined {
  if (tag === "script")
    return values.has("src") && !values.has("nomodule")
      ? [values.get("src")!, "script"]
      : undefined;
  if (tag === "img")
    return values.has("src") ? [values.get("src")!, "image"] : undefined;
  const href = values.get("href");
  if (!href) return;
  const rel = (values.get("rel") ?? "").toLowerCase().split(/\s+/);
  if (rel.includes("stylesheet")) return [href, "stylesheet"];
  if (rel.includes("modulepreload")) return [href, "script"];
  if (rel.includes("preload")) {
    const type = PRELOAD_TYPES[(values.get("as") ?? "").trim().toLowerCase()];
    return type ? [href, type] : undefined;
  }
}

/** Elements whose content is never markup that loads anything: raw text and RCDATA (a `<!--` or
 * `<img>` in them is text), `<noscript>` with scripting on, and inert `<template>` content. */
const RAW_TEXT = new Map(
  ["script", "style", "template", "textarea", "title", "noscript"].map(
    (tag) => [tag, new RegExp(`</${tag}(?=[\\s/>])`, "gi")],
  ),
);
const SCANNED = new Set(["script", "link", "img"]);

/** Where the comment whose `<!--` ends at `from` closes (`-->` or `--!>`; `<!-->` and `<!--->`
 * are empty), or -1 when it runs to the end of the document. */
function commentEnd(html: string, from: number) {
  if (html.startsWith(">", from)) return from + 1;
  if (html.startsWith("->", from)) return from + 2;
  const close = /--!?>/g;
  close.lastIndex = from;
  return close.exec(html) ? close.lastIndex : -1;
}

/**
 * The `<script>`, `<link>` and `<img>` start tags of `html` with their attribute text, in one
 * left-to-right pass as HTML's tokenizer reads them: a comment or a raw-text element is consumed
 * whole wherever it starts first, so a `<!--` inside a script is script text and a tag inside a
 * comment is comment text. Every search moves forward or ends the scan, so the pass is linear in
 * the document's length whatever the markup (a page is up to 1 MiB of untrusted text).
 */
function* startTags(html: string): Generator<[string, string]> {
  const next = /<(?:!--|([a-z][^\s/>]*))/gi;
  for (let match; (match = next.exec(html));) {
    const from = next.lastIndex;
    if (match[1] === undefined) {
      const end = commentEnd(html, from);
      if (end < 0) return;
      next.lastIndex = end;
      continue;
    }
    const close = html.indexOf(">", from);
    if (close < 0) return;
    next.lastIndex = close + 1;
    const tag = match[1].toLowerCase();
    if (SCANNED.has(tag)) yield [tag, html.slice(from, close)];
    const end = RAW_TEXT.get(tag);
    if (end) {
      end.lastIndex = close + 1;
      if (!end.exec(html)) return;
      next.lastIndex = end.lastIndex;
    }
  }
}

/**
 * The files a document names in its markup, in document order and once each, at most 40:
 * `<script src>`, `<link rel=stylesheet|modulepreload href>`, `<link rel=preload
 * as=script|style|fetch|font|image href>` and `<img src>`, with attributes in any order. Each is
 * resolved against the document's own URL (`<base>` is ignored, as the VM's `base-uri 'none'`
 * does), only http(s) addresses are kept, an https page's http files are dropped as Chromium
 * blocks them, and fragments are removed. Comments and the content of scripts, styles,
 * templates, text areas, titles and `<noscript>` are not scanned (`startTags`). Pure; addresses
 * are checked when they are fetched.
 */
export const discoverResources: DiscoverResources = (html, documentUrl) => {
  const base = new URL(documentUrl);
  const found: ResourceRequest[] = [];
  const seen = new Set<string>();
  for (const [tag, source] of startTags(html)) {
    const request = requestOf(tag, attributes(source));
    if (!request) continue;
    let url: URL;
    try {
      url = new URL(request[0].trim(), base);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    if (base.protocol === "https:" && url.protocol === "http:") continue;
    url.hash = "";
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    found.push({ url: url.href, type: request[1] });
    if (found.length === SESSION_LIMITS.staticResources) break;
  }
  return found;
};

// ---------------------------------------------------------------------------------------------
// Resources

const SCRIPT_TYPES = new Set([
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/ecmascript",
  "application/ecmascript",
]);
const IMAGE_TYPES = new Set<CopyMediaType>([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/svg+xml",
]);
const FONT_TYPES: Record<string, CopyMediaType> = {
  "font/woff2": "font/woff2",
  "font/woff": "font/woff",
  "font/ttf": "font/ttf",
  "font/otf": "font/otf",
  "application/font-woff": "font/woff",
  "application/x-font-ttf": "font/ttf",
};

/** The stored media type of a resource of `kind` answered with `type` at `url`, or undefined
 * when the kind does not accept it (WP4 §2.5's table). */
export function resourceMediaType(
  kind: ResourceKind,
  type: string,
  url: URL,
): CopyMediaType | undefined {
  const path = url.pathname.toLowerCase();
  switch (kind) {
    case "script":
      return SCRIPT_TYPES.has(type) ||
        ((type === "text/plain" || type === "application/octet-stream") &&
          /\.m?js$/.test(path))
        ? "text/javascript"
        : undefined;
    case "stylesheet":
      return type === "text/css" ||
        (type === "text/plain" && path.endsWith(".css"))
        ? "text/css"
        : undefined;
    case "data":
      return type === "application/json" ||
        /^application\/[\w.+-]+\+json$/.test(type)
        ? "application/json"
        : type === "text/plain" || type === "text/html"
          ? type
          : undefined;
    case "image":
      return IMAGE_TYPES.has(type as CopyMediaType)
        ? (type as CopyMediaType)
        : undefined;
    case "font":
      return FONT_TYPES[type];
  }
}

type Usage = {
  resources: number;
  images: number;
  fonts: number;
  bytes: number;
};

/** Takes one slot of each cap the kind counts against, or none when a cap is full. */
function take(usage: Usage, budget: FetchBudget, kind: ResourceKind) {
  if (
    usage.resources >= budget.resources ||
    (kind === "image" && usage.images >= budget.images) ||
    (kind === "font" && usage.fonts >= budget.fonts)
  )
    return false;
  usage.resources++;
  if (kind === "image") usage.images++;
  if (kind === "font") usage.fonts++;
  return true;
}
function release(usage: Usage, kind: ResourceKind) {
  usage.resources--;
  if (kind === "image") usage.images--;
  if (kind === "font") usage.fonts--;
}

/** Every file request ends, and none starts, this long before `budget.until`, so a file still
 * loading at the deadline is skipped and the call has settled before a caller's signal that ends
 * at the same deadline (as the pre-launch fetch's does) can turn the deadline into an abort. */
const SETTLE_MS = 250;

/**
 * Fetches files for a document under `budget`: at most six at a time, 8 s each, and every request
 * over `SETTLE_MS` before `budget.until`. Each address must be a session address (a private or
 * guard-flagged one is skipped without a request), up to three redirect hops are followed and
 * each re-validated, a requested https file whose redirect leads to http is skipped before that
 * hop is requested (Chromium blocks the downgrade on a secure page, and the copy, served under the
 * https address to any document of the run, would carry a cleartext body), and the final answer
 * must be 200 with a type and size the request's kind accepts (§2.5). A copy
 * is keyed by the address requested. Every request that is not frozen counts as skipped: the VM
 * aborts it as unknown. Duplicates are fetched once. An abort of `signal` rejects with its
 * reason.
 */
export const fetchResources: FetchResources = async (
  requests,
  guard,
  budget,
  signal,
) => {
  signal.throwIfAborted();
  let skipped = 0;
  const queue: { url: URL; kind: ResourceKind }[] = [];
  const seen = new Set<string>();
  for (const request of requests) {
    const kind = (MISS_KINDS as Partial<Record<string, ResourceKind>>)[
      request.type
    ];
    let url: URL;
    try {
      if (!kind) throw new SessionUnavailable("unsupported");
      url = sessionAddress(request.url, guard);
    } catch {
      skipped++;
      continue;
    }
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    queue.push({ url, kind });
  }
  const frozen: (FrozenResource | undefined)[] = [];
  const usage: Usage = { resources: 0, images: 0, fonts: 0, bytes: 0 };
  const dispatcher = createPublicHttpDispatcher();

  async function fetchOne({ url, kind }: (typeof queue)[number]) {
    const left = budget.until - SETTLE_MS - Date.now();
    const room = budget.bytes - usage.bytes;
    if (left <= 0 || room <= 0 || !take(usage, budget, kind)) return;
    const request = requestSignal(
      signal,
      Math.min(SESSION_LIMITS.fetchMs, left),
    );
    try {
      let target = url;
      for (let hops = 0; ; hops++) {
        const response = await send(
          target,
          RESOURCE_ACCEPT[kind],
          dispatcher,
          signal,
          request,
        );
        const location = response.headers.get("location");
        if (REDIRECTS.has(response.status) && location) {
          cancel(response);
          if (hops >= SESSION_LIMITS.resourceHops)
            throw new SessionUnavailable("redirects");
          target = hop(location, target, guard);
          if (url.protocol === "https:" && target.protocol === "http:")
            throw new SessionUnavailable("unsupported");
          continue;
        }
        const type =
          response.status === 200
            ? resourceMediaType(kind, mediaType(response), target)
            : undefined;
        if (!type) {
          cancel(response);
          throw new SessionUnavailable("unsupported");
        }
        const body = await readBoundedBytes(
          response,
          request,
          Math.min(SESSION_LIMITS.bytes[kind], room),
        );
        if (!body.byteLength || usage.bytes + body.byteLength > budget.bytes)
          throw new SessionUnavailable("large");
        usage.bytes += body.byteLength;
        return {
          url: url.href,
          kind,
          mediaType: type,
          body,
          digest: sha256(body),
        } satisfies FrozenResource;
      }
    } catch {
      signal.throwIfAborted();
      release(usage, kind);
    }
  }

  try {
    let next = 0;
    const worker = async () => {
      while (next < queue.length) {
        const index = next++;
        frozen[index] = await fetchOne(queue[index]!);
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(SESSION_LIMITS.fetchConcurrency, queue.length) },
        worker,
      ),
    );
  } finally {
    void dispatcher.destroy().catch(() => {});
  }
  signal.throwIfAborted();
  const resources = frozen.filter((r): r is FrozenResource => Boolean(r));
  const result: FetchedResources = {
    resources,
    skipped: skipped + queue.length - resources.length,
  };
  return result;
};
