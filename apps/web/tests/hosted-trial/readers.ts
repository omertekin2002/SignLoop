/**
 * Reader conformance (WP6 §5 RC) and Firecrawl credit reads (§3.5, §3.8). Requests are the app's
 * own (`packages/chat-engine/src/url-reader.ts`), restated here with explicit keys read from
 * private files; nothing is read from the environment.
 */
import { createHash } from "node:crypto";
import { MAX_PAGE_CHARACTERS, validatePublicHttpUrl } from "@repo/chat-engine/url-reader";
import type { LiveSpecPage } from "@/evals/hosted/specs";

/** The engine's reader endpoints and timeout (`url-reader.ts`), restated. */
export const JINA_READER_URL = "https://r.jina.ai/";
export const FIRECRAWL_SCRAPE_URL = "https://api.firecrawl.dev/v2/scrape";
export const FIRECRAWL_CREDITS_URL = "https://api.firecrawl.dev/v2/team/credit-usage";
const READ_TIMEOUT_MS = 30_000;

export type ReaderRead = {
  reader: "jina" | "firecrawl";
  url: string;
  httpStatus: number;
  /** Firecrawl's `success`, Jina's 2xx with content. */
  ok: boolean;
  /** Firecrawl `metadata.statusCode`; Jina's `data.warning` when present. */
  originStatus: number | null;
  warning: string | null;
  title: string | null;
  /** The first MAX_PAGE_CHARACTERS of the markdown, as the task sees it. */
  content: string;
  digest: string | null;
  ms: number;
  error: string | null;
};

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** A Jina read with the app's headers and the U7.4a do-not-track header. */
export async function jinaRead(url: string, apiKey: string | null): Promise<ReaderRead> {
  const valid = validatePublicHttpUrl(url);
  const started = performance.now();
  try {
    const response = await fetch(`${JINA_READER_URL}${valid.href}`, {
      headers: {
        Accept: "application/json",
        "X-Return-Format": "markdown",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        DNT: "1",
      },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    const payload = (await response.json().catch(() => null)) as {
      code?: number;
      data?: { title?: string; content?: string; warning?: string };
    } | null;
    const content = (payload?.data?.content ?? "").trim().slice(0, MAX_PAGE_CHARACTERS);
    return {
      reader: "jina",
      url,
      httpStatus: response.status,
      ok: response.ok && content.length > 0,
      originStatus: null,
      warning: payload?.data?.warning ?? null,
      title: payload?.data?.title ?? null,
      content,
      digest: content ? digest(content) : null,
      ms: performance.now() - started,
      error: null,
    };
  } catch (error) {
    return failed("jina", url, started, error);
  }
}

/** A Firecrawl read with the app's exact body. */
export async function firecrawlRead(url: string, apiKey: string): Promise<ReaderRead> {
  const valid = validatePublicHttpUrl(url);
  const started = performance.now();
  try {
    const response = await fetch(FIRECRAWL_SCRAPE_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        url: valid.href,
        formats: ["markdown"],
        onlyMainContent: true,
        parsers: ["pdf"],
        timeout: READ_TIMEOUT_MS,
      }),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS + 5_000),
    });
    const payload = (await response.json().catch(() => null)) as {
      success?: boolean;
      data?: { markdown?: string; metadata?: { title?: string; statusCode?: number } };
    } | null;
    const content = (payload?.data?.markdown ?? "").trim().slice(0, MAX_PAGE_CHARACTERS);
    return {
      reader: "firecrawl",
      url,
      httpStatus: response.status,
      ok: response.ok && payload?.success === true && content.length > 0,
      originStatus: payload?.data?.metadata?.statusCode ?? null,
      warning: null,
      title: payload?.data?.metadata?.title ?? null,
      content,
      digest: content ? digest(content) : null,
      ms: performance.now() - started,
      error: null,
    };
  } catch (error) {
    return failed("firecrawl", url, started, error);
  }
}

function failed(reader: "jina" | "firecrawl", url: string, started: number, error: unknown): ReaderRead {
  return {
    reader,
    url,
    httpStatus: 0,
    ok: false,
    originStatus: null,
    warning: null,
    title: null,
    content: "",
    digest: null,
    ms: performance.now() - started,
    error: error instanceof Error ? error.name : "error",
  };
}

/** Remaining Firecrawl credits this billing period. */
export async function firecrawlCredits(apiKey: string): Promise<number> {
  const response = await fetch(FIRECRAWL_CREDITS_URL, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(20_000),
  });
  const payload = (await response.json().catch(() => null)) as {
    data?: { remainingCredits?: number; remaining_credits?: number };
  } | null;
  const remaining = payload?.data?.remainingCredits ?? payload?.data?.remaining_credits;
  if (!response.ok || typeof remaining !== "number") throw new Error(`Firecrawl credit usage answered ${response.status}`);
  return remaining;
}

type KeyFacts = Pick<LiveSpecPage, "url" | "title" | "titleAliases" | "version" | "person">;

/** Each candidate read against its key page: a 2xx read whose first 12,000 characters hold
 * every stated fact conforms (§4.1). Reads of pages outside the key (the probes) are left out. */
export function conformance(
  reads: readonly Pick<ReaderRead, "reader" | "url" | "ok" | "content">[],
  pages: readonly KeyFacts[],
): { url: string; reader: "jina" | "firecrawl"; conforms: boolean; missing: string[] }[] {
  return reads.flatMap((read) => {
    const page = pages.find((p) => p.url === read.url);
    if (!page) return [];
    const facts = read.ok ? factsPresent(read.content, page) : { ok: false, missing: ["read"] };
    return [{ url: read.url, reader: read.reader, conforms: facts.ok, missing: facts.missing }];
  });
}

/**
 * The §4.1 rules a frozen key needs: each stated fact's literal string occurs in the first
 * 12,000 characters (the title or one of its aliases, the version, the person).
 */
export function factsPresent(
  content: string,
  page: Pick<LiveSpecPage, "title" | "titleAliases" | "version" | "person">,
): { ok: boolean; missing: string[] } {
  const text = content.slice(0, MAX_PAGE_CHARACTERS);
  const missing: string[] = [];
  if (![page.title, ...page.titleAliases].some((title) => text.includes(title))) missing.push("title");
  if (page.version !== null && !text.includes(page.version)) missing.push("version");
  if (page.person !== null && !text.includes(page.person)) missing.push("person");
  return { ok: missing.length === 0, missing };
}
