import { getErrorMessage } from "./utils";
import { validatePublicHttpUrl } from "./url-reader";
import { withAbort } from "./bounded-response";
import { createPublicHttpDispatcher } from "./public-http-dispatcher";
import type { Agent } from "undici/index.js";
import {
  requestPublicHttp,
  UnsupportedContentEncodingError,
} from "./public-http-request";

// Raw HTTP GET for the chat agent. Unlike url-reader.ts, which proxies through a hosted
// reader and returns readability-extracted prose, this contacts the target host directly and
// returns the response body verbatim — the shape APIs answer in, and the shape a model can quote
// a single field out of instead of paraphrasing a summary.
//
// Every hop passes the URL guard, and the dispatcher validates DNS addresses at
// connection time. Connections use those verified addresses without a second lookup.

export const MAX_FETCH_RESPONSE_CHARACTERS = 12_000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const DEFAULT_HTTP_USER_AGENT = "SignLoop/1.0";

// One dispatcher serves every http_get that shares a caller's signal. The chat tool passes its
// turn's signal, so one turn's calls reuse keep-alive connections (and TLS sessions) to a host
// instead of opening and closing a dispatcher per call. Every new connection still resolves and
// checks its addresses at connect time; a reused one stays on the address checked when it opened.
// The dispatcher closes when that signal aborts or soon after its last request settles, and
// undici destroys the socket of any request whose body is abandoned (cancelled, redirected,
// oversized or failed) rather than returning it to the pool.
export const TURN_DISPATCHER_IDLE_MS = 5_000;

type TurnDispatcher = {
  agent: Agent;
  active: number;
  idle?: ReturnType<typeof setTimeout>;
  closed: boolean;
};

const turnDispatchers = new WeakMap<AbortSignal, TurnDispatcher>();

function closeTurnDispatcher(signal: AbortSignal, entry: TurnDispatcher): void {
  if (entry.closed) return;
  entry.closed = true;
  clearTimeout(entry.idle);
  if (turnDispatchers.get(signal) === entry) turnDispatchers.delete(signal);
  // Not awaited: a socket that is slow to close must not hold the tool call open.
  entry.agent.destroy().catch(() => {});
}

/** Borrow the dispatcher for `signal`'s calls, or a private one without a signal. */
function acquireDispatcher(signal?: AbortSignal): {
  dispatcher: Agent;
  release: () => void;
} {
  if (!signal || signal.aborted) {
    const agent = createPublicHttpDispatcher();
    return {
      dispatcher: agent,
      release: () => void agent.destroy().catch(() => {}),
    };
  }
  let entry = turnDispatchers.get(signal);
  if (!entry || entry.closed) {
    const created: TurnDispatcher = {
      agent: createPublicHttpDispatcher(),
      active: 0,
      closed: false,
    };
    turnDispatchers.set(signal, created);
    signal.addEventListener("abort", () => closeTurnDispatcher(signal, created), {
      once: true,
    });
    entry = created;
  }
  const current = entry;
  clearTimeout(current.idle);
  current.idle = undefined;
  current.active += 1;
  let released = false;
  return {
    dispatcher: current.agent,
    release: () => {
      if (released) return;
      released = true;
      current.active -= 1;
      if (current.active > 0 || current.closed) return;
      current.idle = setTimeout(
        () => closeTurnDispatcher(signal, current),
        TURN_DISPATCHER_IDLE_MS,
      );
      // An idle dispatcher must not keep a process (or a test run) alive.
      (current.idle as { unref?: () => void }).unref?.();
    },
  };
}

export type HttpFetchConfig = {
  /** Identifies the application to the hosts it contacts. */
  userAgent?: string;
  /** Opt-in rate limit metadata for a caller that schedules its own retries. */
  includeRetryAfter?: boolean;
};

export type HttpGetResult = {
  /** Final address after redirects, so citations point at what actually answered. */
  url: string;
  status: number;
  retryAfter?: string | null;
  contentType: string | null;
  body: string;
  truncated: boolean;
};

export class HttpFetchError extends Error {
  constructor(
    message: string,
    readonly publicMessage: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "HttpFetchError";
  }
}

function resolveDecoder(contentType: string | null): TextDecoder {
  const charset = contentType?.match(/charset=["']?([\w-]+)/i)?.[1];
  if (charset) {
    try {
      return new TextDecoder(charset);
    } catch {
      // An unknown charset label is not worth failing the whole read over.
    }
  }
  return new TextDecoder("utf-8");
}

/** Decode only the useful prefix plus one lookahead character, with a separate byte ceiling. */
async function readBoundedBody(
  response: Response,
  signal: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  const decoder = resolveDecoder(response.headers.get("content-type"));
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  let text = "";
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      // Race the signal too: a body that stops arriving must not outlive the fetch deadline.
      const { done, value } = await withAbort(reader.read(), signal);
      if (done) break;
      if (!value?.byteLength) continue;
      let offset = 0;
      while (
        offset < value.byteLength &&
        total < MAX_RESPONSE_BYTES &&
        text.length <= MAX_FETCH_RESPONSE_CHARACTERS
      ) {
        const length = Math.min(
          value.byteLength - offset,
          MAX_RESPONSE_BYTES - total,
          MAX_FETCH_RESPONSE_CHARACTERS + 1 - text.length,
        );
        text += decoder.decode(value.subarray(offset, offset + length), {
          stream: true,
        });
        total += length;
        offset += length;
      }
      if (
        text.length > MAX_FETCH_RESPONSE_CHARACTERS ||
        total >= MAX_RESPONSE_BYTES
      ) {
        truncated = true;
        break;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  text += decoder.decode();
  return {
    text: text.slice(0, MAX_FETCH_RESPONSE_CHARACTERS),
    truncated: truncated || text.length > MAX_FETCH_RESPONSE_CHARACTERS,
  };
}

type PublicRequest = {
  dispatcher: Agent;
  signal: AbortSignal;
  accept: string;
  config?: HttpFetchConfig;
  maxRedirects?: number;
  whole?: boolean;
};

/** GETs a public address and follows its redirects by hand, so every destination is checked before
 * anything is sent to it. `at` holds the address being asked, also after a failure. */
async function openPublicUrl(
  at: { target: URL },
  { dispatcher, signal, accept, config, maxRedirects = MAX_REDIRECTS, whole }: PublicRequest,
): Promise<Response> {
  const first = at.target.href;
  for (let hop = 0; ; hop++) {
    const response = await withAbort(
      requestPublicHttp(at.target, {
        dispatcher,
        headers: {
          Accept: accept,
          "User-Agent": config?.userAgent || DEFAULT_HTTP_USER_AGENT,
        },
        signal,
        ...(whole ? { whole } : {}),
      }),
      signal,
    );
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || !location) return response;
    await response.body?.cancel().catch(() => {});
    if (hop >= maxRedirects) {
      throw new HttpFetchError(
        `Too many redirects from ${first}`,
        "That address redirected too many times.",
      );
    }
    // Re-validate: the guard on the model-supplied URL says nothing about where it points next.
    at.target = validatePublicHttpUrl(new URL(location, at.target).href);
  }
}

/** What a caller sees of a failed request. Rethrows its own abort. */
function fetchFailure(error: unknown, target: URL, callerSignal?: AbortSignal): unknown {
  if (error instanceof HttpFetchError) return error;
  if (error instanceof UnsupportedContentEncodingError)
    return new HttpFetchError(
      `Fetching ${target.href} failed: ${error.message}`,
      "That address answered in an encoding that cannot be read. Try a different source.",
      { cause: error },
    );
  // A blocked host or malformed redirect target arrives as UrlReadError, which already carries a
  // publicMessage; let it through untouched.
  if (error instanceof Error && "publicMessage" in error) return error;
  if (callerSignal?.aborted) return error;
  const message = getErrorMessage(error);
  return new HttpFetchError(
    `Fetching ${target.href} failed: ${message}`,
    /timed? ?out|TimeoutError/i.test(message)
      ? "That request timed out. Try again or use a different address."
      : "That address could not be fetched. Check the URL or try a different source.",
    { cause: error },
  );
}

/**
 * GETs a public http(s) URL and returns the raw body. Redirects are followed manually so each
 * destination is re-checked; non-2xx responses are returned rather than thrown, so the model can
 * read the status and adapt instead of only learning that "something failed".
 */
export async function httpGet(
  input: string,
  options?: { signal?: AbortSignal; config?: HttpFetchConfig },
): Promise<HttpGetResult> {
  options?.signal?.throwIfAborted();
  const signal = AbortSignal.any([
    AbortSignal.timeout(FETCH_TIMEOUT_MS),
    ...(options?.signal ? [options.signal] : []),
  ]);
  const at = { target: validatePublicHttpUrl(input) };
  const { dispatcher, release } = acquireDispatcher(options?.signal);

  try {
    const response = await openPublicUrl(at, {
      dispatcher,
      signal,
      accept: "application/json, text/plain;q=0.9, */*;q=0.8",
      config: options?.config,
    });
    const { text, truncated } = await readBoundedBody(response, signal);
    return {
      url: at.target.href,
      status: response.status,
      ...(options?.config?.includeRetryAfter ? { retryAfter: response.headers.get("retry-after") } : {}),
      contentType: response.headers.get("content-type"),
      body: text,
      truncated,
    };
  } catch (error) {
    throw fetchFailure(error, at.target, options?.signal);
  } finally {
    release();
  }
}

export type PublicDownload = {
  /** The address that answered, after redirects. */
  url: string;
  status: number;
  /** What the server says of the file. The bytes may be something else. */
  contentType: string | null;
  contentDisposition: string | null;
  data: Buffer;
};

/**
 * GETs a public file whole, under the same address checks as httpGet. It is all or nothing: an error
 * status, a body over `maxBytes` (as declared, or as it arrives after decompression), one that ends
 * early or one that takes longer than `timeoutMs` gives an HttpFetchError and no bytes.
 */
export async function downloadPublicFile(
  input: string,
  options: {
    maxBytes: number;
    timeoutMs: number;
    maxRedirects?: number;
    signal?: AbortSignal;
    config?: HttpFetchConfig;
  },
): Promise<PublicDownload> {
  const { maxBytes, timeoutMs, maxRedirects, signal: callerSignal, config } = options;
  callerSignal?.throwIfAborted();
  const signal = AbortSignal.any([
    AbortSignal.timeout(timeoutMs),
    ...(callerSignal ? [callerSignal] : []),
  ]);
  const at = { target: validatePublicHttpUrl(input) };
  const { dispatcher, release } = acquireDispatcher(callerSignal);
  const refuse = (why: string, publicMessage: string) =>
    new HttpFetchError(`Downloading ${at.target.href} failed: ${why}`, publicMessage);
  try {
    const response = await openPublicUrl(at, {
      dispatcher,
      signal,
      accept: "*/*",
      config,
      maxRedirects,
      whole: true,
    });
    const reader = response.body?.getReader();
    try {
      if (response.status < 200 || response.status > 299)
        throw refuse(
          `status ${response.status}`,
          `That address answered with status ${response.status}, so there is no file.`,
        );
      const tooLarge = () =>
        refuse("too large", "That file is larger than can be downloaded here.");
      if (Number(response.headers.get("content-length")) > maxBytes) throw tooLarge();
      // One buffer that grows: a body can come in millions of chunks of one byte.
      let data = Buffer.alloc(0);
      let size = 0;
      while (reader) {
        // Race the signal too: a body that stops arriving must not outlive the deadline.
        const { done, value } = await withAbort(reader.read(), signal);
        if (done) break;
        if (size + value.byteLength > maxBytes) throw tooLarge();
        if (size + value.byteLength > data.length) {
          const grown = Buffer.allocUnsafeSlow(Math.min(maxBytes, Math.max(65_536, 2 * data.length, size + value.byteLength)));
          data.copy(grown, 0, 0, size);
          data = grown;
        }
        data.set(value, size);
        size += value.byteLength;
      }
      if (!size) throw refuse("empty", "That address answered without any content.");
      return {
        url: at.target.href,
        status: response.status,
        contentType: response.headers.get("content-type"),
        contentDisposition: response.headers.get("content-disposition"),
        // A copy, so that no unused rest stays in memory with it.
        data: size === data.length ? data : Buffer.from(data.subarray(0, size)),
      };
    } finally {
      // Ends the connection of a body that was not read to its end.
      void reader?.cancel().catch(() => {});
    }
  } catch (error) {
    throw fetchFailure(error, at.target, callerSignal);
  } finally {
    release();
  }
}
