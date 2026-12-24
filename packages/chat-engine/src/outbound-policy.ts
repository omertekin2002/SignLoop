import { isRecord } from "./utils";

/** Tools that send model-written text outside the application: the engine's own, and
 * download_to_workspace, which an application may add as an extension. It asks for an address like
 * http_get and is checked the same way. */
export const OUTBOUND_TOOL_NAMES = [
  "search_web",
  "read_url",
  "http_get",
  "generate_image",
  "download_to_workspace",
] as const;
export type OutboundToolName = (typeof OUTBOUND_TOOL_NAMES)[number];

/** One call that is about to leave the application. */
export type OutboundRequest = {
  tool: OutboundToolName;
  /** Exactly what would be sent: the search query, the address or the image prompt. */
  text: string;
  /** For a tool that opens an address: it already appeared in the user's text or public results. */
  shown: boolean;
  /** Every address the turn was shown, for checks on parts of `text`. */
  shownUrls: ReadonlySet<string>;
  /** Private material has reached this conversation, so it may have shaped the request. */
  hasPrivate: boolean;
  /** The owner approved this exact call, which is now being run. */
  approved: boolean;
};

/** `{ deny }` answers the call with that text instead of OUTBOUND_DENIED_ERROR. */
export type OutboundDecision = "allow" | "deny" | "approve" | { deny: string };
export type OutboundPolicy = (request: OutboundRequest) => OutboundDecision;

export const OUTBOUND_DENIED_ERROR =
  "This request cannot be sent to an outside service. Continue without it, or ask the user.";

export function isOutboundTool(name: string): name is OutboundToolName {
  return (OUTBOUND_TOOL_NAMES as readonly string[]).includes(name);
}

/** Tools whose text is the address they open. */
export const opensAddress = (tool: string): boolean =>
  isOutboundTool(tool) && tool !== "search_web" && tool !== "generate_image";

export function outboundText(tool: OutboundToolName, input: unknown): string {
  const record = isRecord(input) ? input : {};
  const value =
    tool === "search_web"
      ? record.query
      : tool === "generate_image"
        ? record.prompt
        : record.url;
  return typeof value === "string" ? value.trim() : "";
}

// A page can hold any number of links. An address past the cap is treated as not shown.
const MAX_SHOWN_URLS = 5_000;
const URL_PATTERN = /https?:\/\/[^\s<>"'`\\)\]}]+/gi;

const href = (url: string): string | undefined => {
  try {
    return new URL(url).href;
  } catch {
    return undefined;
  }
};

/** The addresses a turn was shown, written as shown and in their normal form. */
export function createShownUrls(initial: Iterable<string> = []) {
  const urls = new Set<string>(initial);
  const add = (url: string) => {
    if (urls.size >= MAX_SHOWN_URLS) return;
    urls.add(url);
    const normal = href(url);
    if (normal) urls.add(normal);
  };
  return {
    urls: urls as ReadonlySet<string>,
    learn(text: string) {
      for (const [match] of text.matchAll(URL_PATTERN)) {
        // Sentence punctuation after a link is usually not part of it.
        add(match.replace(/[.,;:!?]+$/, ""));
        if (urls.size >= MAX_SHOWN_URLS) return;
      }
    },
    has(url: string): boolean {
      return urls.has(url) || urls.has(href(url) ?? url);
    },
  };
}
