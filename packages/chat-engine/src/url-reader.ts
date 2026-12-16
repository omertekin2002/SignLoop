import { readBoundedJson } from "./bounded-response";
import { getErrorMessage } from "./utils";
import { isIP } from "node:net";
import { isPublicIpAddress } from "./public-ip";

export const MAX_PAGE_CHARACTERS = 12_000;
const READ_TIMEOUT_MS = 30_000;
const FIRECRAWL_SCRAPE_URL = "https://api.firecrawl.dev/v2/scrape";
const JINA_READER_URL = "https://r.jina.ai/";
const MAX_TITLE_CHARACTERS = 240;

export type ReadUrlResult = {
  title: string;
  url: string;
  content: string;
  truncated: boolean;
  provider: "firecrawl" | "jina";
};

export type UrlReaderConfig = {
  /** Preferred hosted reader; Jina Reader is the fallback and also works without a key. */
  firecrawlApiKey?: string | null;
  jinaApiKey?: string | null;
  /** Keep a fallback's upstream error text out of a durable worker's logs. */
  quietFallback?: boolean;
  /** Send Jina Reader `DNT: 1`, which asks it not to cache the request's result. Off by default. */
  jinaDoNotTrack?: boolean;
  /** Treat a Firecrawl scrape whose origin returned HTTP 4xx/5xx as unavailable without falling back to Jina. Off by default. */
  failOnOriginError?: boolean;
};

/** The provider status is distinct from the origin site's response. */
class ReaderResponseError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;
  constructor(provider: string, response: Response) {
    super(`${provider} responded with ${response.status}`);
    this.status = response.status;
    this.retryAfter = response.headers.get("retry-after");
    void response.body?.cancel().catch(() => {});
  }
}

/** The origin site returned an HTTP error, reported in metadata by a reader that answered 200. */
class OriginStatusError extends Error {
  readonly status: number;
  constructor(provider: string, status: number) {
    super(`${provider} reported origin HTTP ${status}`);
    this.status = status;
  }
}

export class UrlReadError extends Error {
  get status() {
    return this.cause instanceof ReaderResponseError ||
      this.cause instanceof OriginStatusError
      ? this.cause.status
      : undefined;
  }
  get retryAfter() {
    return this.cause instanceof ReaderResponseError ? this.cause.retryAfter : undefined;
  }
  constructor(
    message: string,
    readonly publicMessage: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "UrlReadError";
  }
}

const INVALID_ADDRESS = "Only public http(s) web addresses can be read.";
const BLOCKED_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i;

/** Syntactic URL guard. Direct requests must also validate DNS at connection time. */
export function validatePublicHttpUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new UrlReadError(
      `Invalid URL: ${input.slice(0, 200)}`,
      INVALID_ADDRESS,
    );
  }
  if (
    input.length > 2048 ||
    (url.protocol !== "http:" && url.protocol !== "https:")
  )
    throw new UrlReadError(`Unsupported URL: ${url.protocol}`, INVALID_ADDRESS);
  if (url.username || url.password)
    throw new UrlReadError(
      "URLs with credentials are not allowed",
      INVALID_ADDRESS,
    );
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const isAddress = isIP(host) !== 0;
  if (
    BLOCKED_HOST.test(host) ||
    (isAddress ? !isPublicIpAddress(host) : !host.includes("."))
  )
    throw new UrlReadError(`Blocked host: ${host}`, INVALID_ADDRESS);
  return url;
}

function sanitizeTitle(value: unknown, fallback: string): string {
  const title =
    typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return (title || fallback).slice(0, MAX_TITLE_CHARACTERS);
}

async function readWithFirecrawl(
  url: URL,
  apiKey: string,
  failOnOriginError: boolean,
  signal: AbortSignal,
): Promise<Omit<ReadUrlResult, "truncated">> {
  const response = await fetch(FIRECRAWL_SCRAPE_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      url: url.href,
      formats: ["markdown"],
      onlyMainContent: true,
      parsers: ["pdf"],
      timeout: READ_TIMEOUT_MS,
    }),
    signal,
  });
  if (!response.ok)
    throw new ReaderResponseError("Firecrawl", response);
  const payload = (await readBoundedJson(response, signal)) as {
    success?: boolean;
    data?: {
      markdown?: string;
      metadata?: { title?: string; statusCode?: number };
    };
  };
  const originStatus = payload.data?.metadata?.statusCode;
  if (
    failOnOriginError &&
    payload.success &&
    typeof originStatus === "number" &&
    Number.isInteger(originStatus) &&
    originStatus >= 400
  ) {
    throw new OriginStatusError("Firecrawl", originStatus);
  }
  const content = payload.data?.markdown?.trim();
  if (!payload.success || !content)
    throw new Error("Firecrawl returned no markdown");
  return {
    provider: "firecrawl",
    title: sanitizeTitle(payload.data?.metadata?.title, url.hostname),
    // The reader's metadata is untrusted. Cite the validated URL we requested.
    url: url.href,
    content,
  };
}

async function readWithJina(
  url: URL,
  apiKey: string | null,
  doNotTrack: boolean,
  signal: AbortSignal,
): Promise<Omit<ReadUrlResult, "truncated">> {
  const response = await fetch(`${JINA_READER_URL}${url.href}`, {
    headers: {
      Accept: "application/json",
      "X-Return-Format": "markdown",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(doNotTrack ? { DNT: "1" } : {}),
    },
    signal,
  });
  if (!response.ok)
    throw new ReaderResponseError("Jina Reader", response);
  const payload = (await readBoundedJson(response, signal)) as {
    data?: { title?: string; content?: string };
  };
  const content = payload.data?.content?.trim();
  if (!content) throw new Error("Jina Reader returned no content");
  return {
    provider: "jina",
    title: sanitizeTitle(payload.data?.title, url.hostname),
    url: url.href,
    content,
  };
}

/** Fetches the readable text of a public page or PDF through a hosted reader; never contacts the host directly. */
export async function readUrl(
  input: string,
  options?: { signal?: AbortSignal; config?: UrlReaderConfig },
): Promise<ReadUrlResult> {
  options?.signal?.throwIfAborted();
  const url = validatePublicHttpUrl(input);
  const signal = AbortSignal.any([
    AbortSignal.timeout(READ_TIMEOUT_MS),
    ...(options?.signal ? [options.signal] : []),
  ]);
  const firecrawlKey = options?.config?.firecrawlApiKey?.trim() || null;
  const jinaKey = options?.config?.jinaApiKey?.trim() || null;
  try {
    let result: Omit<ReadUrlResult, "truncated"> | null = null;
    if (firecrawlKey) {
      try {
        result = await readWithFirecrawl(
          url,
          firecrawlKey,
          options?.config?.failOnOriginError === true,
          signal,
        );
      } catch (error) {
        if (signal.aborted || error instanceof OriginStatusError) throw error;
        if (!options?.config?.quietFallback) console.warn(
          "Firecrawl read failed, falling back to Jina:",
          getErrorMessage(error),
        );
      }
    }
    result ??= await readWithJina(
      url,
      jinaKey,
      options?.config?.jinaDoNotTrack === true,
      signal,
    );
    const truncated = result.content.length > MAX_PAGE_CHARACTERS;
    return {
      ...result,
      content: truncated
        ? result.content.slice(0, MAX_PAGE_CHARACTERS)
        : result.content,
      truncated,
    };
  } catch (error) {
    if (error instanceof UrlReadError) throw error;
    if (options?.signal?.aborted) throw error;
    const message = getErrorMessage(error);
    throw new UrlReadError(
      `Reading ${url.href} failed: ${message}`,
      /timed? ?out|TimeoutError/i.test(message)
        ? "Reading that page timed out. Try again or use search instead."
        : "That page could not be read. Try another address or search for the information instead.",
      { cause: error },
    );
  }
}
