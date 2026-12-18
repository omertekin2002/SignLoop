import { z } from "zod";
import type { ContractEgressGuard } from "@repo/chat-engine/chat-tools";
import { validatePublicHttpUrl } from "@repo/chat-engine/url-reader";
import { createPublicHttpDispatcher } from "@repo/chat-engine/public-http-dispatcher";
import { requestPublicHttp } from "@repo/chat-engine/public-http-request";
import {
  readBoundedResponse,
  withAbort,
} from "@repo/chat-engine/bounded-response";
import { webAllowed } from "../goal";

export const browseInput = z.strictObject({
  url: z.string().min(1).max(2048),
  view: z.enum(["observe", "monthly", "annual"]),
});
type Destination = { url: string; assets: string[] };
type Asset = { url: string; kind: "script" | "stylesheet"; body: string };
export type PageBundle = z.output<typeof browseInput> & {
  html: string;
  assets: Asset[];
};

export function browserRequested(request: string) {
  const words = request.replace(/https?:\/\/\S+/gi, " ").replace(/\s+/g, " ");
  if (
    !webAllowed(words) ||
    /\b(?:no|never|without|do not|don['’]t|skip|avoid) (?:\w+ ){0,3}(?:browser|interactive brows\w*|screen ?shots?|toggl(?:e|ing))\b|\bscreen ?shots? (?:are )?not (?:needed|required)\b/i.test(
      words,
    )
  )
    return false;
  return /\b(?:(?:use|using|via|with|in|open|launch|start|through) (?:an? |the |your )?(?:(?:web|isolated|interactive|headless) )?browser|(?:open|visit|check|use|inspect) (?:the |an? )?interactive (?:page|site|price|pricing|view)|(?:take|capture|save|get|provide|include|make|give me|show me) (?:\w+ ){0,3}screen ?shots?|(?:switch|toggle|change|select|click) (?:the )?(?:billing (?:period|option|toggle|view)|(?:from |to )?(?:annual(?:ly)?|monthly|yearly)))\b|^(?:browser|screen ?shot)\s*(?:[,.!:]|$)/i.test(
    words.trim(),
  );
}

// Use normalized, exact HTTPS paths from trusted deployment configuration.
// No query, fragment, port, wildcard, relative path or credentials. Browser
// input is never a base for discovering or requesting new destinations.
function address(raw: string) {
  const url = validatePublicHttpUrl(raw);
  if (
    url.protocol !== "https:" ||
    url.port ||
    /[#?*\\\s]/.test(raw) ||
    !/^\/(?:[\w./~-]|%[\da-f]{2})*$/i.test(url.pathname) ||
    url.href !== raw ||
    !/^[a-z0-9.-]+$/i.test(url.hostname)
  )
    throw Error("Unsupported browser address");
  return url;
}

const config = z.record(
  z.string().max(2048),
  z.array(z.string().max(2048)).max(4),
);
export function requestedPages(
  request: string,
  guard?: Pick<ContractEgressGuard, "check">,
) {
  const requested = new Set<string>();
  if (!browserRequested(request)) return requested;
  for (const match of request.matchAll(
    /(?:^|[\s(<"'\x60])https:\/\/[^\s()<>"'\x60[\]]+/gi,
  )) {
    const raw = match[0]
      .trim()
      .replace(/^[("'<> \x60]/, "")
      .replace(/[.,!;:]+$/, "");
    try {
      const url = address(
        /^https:\/\/[a-z0-9.-]+$/.test(raw) ? raw + "/" : raw,
      );
      if (!guard?.check(raw) && !guard?.check(url.href))
        requested.add(url.href);
    } catch {
      /* A malformed link grants no access. */
    }
  }
  return requested;
}

export function browserDestinations(
  request: string,
  guard?: Pick<ContractEgressGuard, "check">,
): Destination[] {
  const requested = requestedPages(request, guard);
  if (!requested.size) return [];
  const pages: Destination[] = [];
  try {
    const value = process.env.CHAT_TASK_BROWSER_PAGES;
    if (!value || value.length > 32_768) return [];
    for (const [url, assets] of Object.entries(
      config.parse(JSON.parse(value)),
    )) {
      if (!requested.has(url)) continue;
      const main = address(url);
      if (
        new Set(assets).size !== assets.length ||
        assets.some(
          (a) =>
            address(a).origin !== main.origin ||
            !/\.(?:js|mjs|css)$/i.test(a) ||
            guard?.check(a),
        )
      )
        return [];
      pages.push({ url, assets });
    }
  } catch {
    return [];
  }
  return pages.slice(0, 8);
}

export class PageUnavailable extends Error {
  constructor(readonly reason: "login" | "redirect" | "unavailable") {
    super("Public page unavailable");
  }
}

/** Fetch at most five exact addresses using the engine's pinned public DNS
 * dispatcher. No page instructions, redirects, response headers, user agent
 * cookies or browser-generated requests are forwarded. */
export async function loadPage(
  destination: Destination,
  view: PageBundle["view"],
  abort: AbortSignal,
  onAssetRequest?: () => void,
) {
  const signal = AbortSignal.any([abort, AbortSignal.timeout(15_000)]);
  const dispatcher = createPublicHttpDispatcher();
  const read = async (value: string, kind: "document" | Asset["kind"]) => {
    signal.throwIfAborted();
    const url = address(value);
    if (url.origin !== address(destination.url).origin)
      throw new PageUnavailable("unavailable");
    if (kind !== "document") onAssetRequest?.();
    const response = await withAbort(
      requestPublicHttp(url, {
        signal,
        dispatcher,
        headers: {
          "User-Agent": "SignLoop/1.0",
          Accept:
            kind === "document"
              ? "text/html"
              : kind === "script"
                ? "text/javascript, application/javascript"
                : "text/css",
        },
      }),
      signal,
    );
    const type = response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase();
    if (
      response.status !== 200 ||
      response.headers.has("content-disposition") ||
      !(kind === "document"
        ? type === "text/html"
        : kind === "script"
          ? type === "application/javascript" || type === "text/javascript"
          : type === "text/css")
    ) {
      void response.body?.cancel().catch(() => {});
      throw new PageUnavailable(
        response.status === 401 || response.status === 403
          ? "login"
          : response.status >= 300 && response.status < 400
            ? "redirect"
            : "unavailable",
      );
    }
    const body = await readBoundedResponse(
      response,
      signal,
      kind === "document" ? 512 * 1024 : 256 * 1024,
    );
    if (!body.trim() || body.includes("\u0000") || body.includes("\ufffd"))
      throw new PageUnavailable("unavailable");
    return body;
  };
  try {
    const html = await read(destination.url, "document");
    const assets: Asset[] = [];
    for (const url of destination.assets) {
      const kind = /\.css$/i.test(url) ? "stylesheet" : "script";
      assets.push({ url, kind, body: await read(url, kind) });
    }
    return { url: destination.url, view, html, assets };
  } finally {
    void dispatcher.destroy().catch(() => {});
  }
}
