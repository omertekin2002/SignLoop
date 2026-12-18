import { publicUrl } from "../research";
import { browserRequested } from "./pages";
import {
  SESSION_LIMITS,
  SessionUnavailable,
  type AddressGuard,
} from "./session-types";

/**
 * An address a browser session may request: a `browser_open` URL, a `follow` target, every
 * redirect hop and every file. It must be a public http(s) address (`publicUrl`: no credentials,
 * no `localhost`, `.local`, `.internal` or dotless host, IP literals only when public, at most
 * 2,048 characters before and after normalization) and repeat no private wording in either its
 * raw or its normalized form, exactly as `read_url` checks. The fragment is dropped; the query is
 * kept. Any port is allowed. The pinned dispatcher still refuses, at connect time, a host that does
 * not resolve only to public addresses.
 *
 * Throws `SessionUnavailable("notPublic" | "privateText")`; callers that skip a file silently
 * catch it.
 */
export function sessionAddress(raw: string, guard: AddressGuard): URL {
  const url = publicUrl(raw);
  if (!url) throw new SessionUnavailable("notPublic");
  if (guard.check(raw) || guard.check(url.href))
    throw new SessionUnavailable("privateText");
  return url;
}

// What ends an address written in prose: whitespace, quotes, angle and square brackets, and
// full-width or CJK punctuation (`https://a.example/pricing。` ends before the full stop).
const STOP = String.raw`\s<>"'\x60“”‘’«»\[\]、。，．！？：；（）［］｛｝【】「」『』《》〈〉〔〕…‥`;

// An address starts anywhere but inside a word or another address, so `**url**`, `__url__`,
// `[url]`, `(url)` and `label:url` are read, while `xhttps://` and `/https://` are not. Its body
// keeps parentheses (`/wiki/Mercury_(planet)`) and stops at a comma or semicolon that starts
// another address (`https://a.example/one,https://b.example/two`). A bracketed IP literal host
// is kept whole.
const ADDRESS = new RegExp(
  String.raw`(?<![A-Za-z0-9@%+.\-/])https?:\/\/(?:\[[\da-f:.]+\])?(?:(?![,;]https?:\/\/)[^${STOP}])*`,
  "gi",
);
const TRAILING = ".,!?;:*_~";

/**
 * Drops what prose puts after an address: sentence punctuation, Markdown emphasis, and closing
 * parentheses the address never opened, as GitHub's autolinks do. So
 * `(see https://w.example/wiki/Mercury_(planet)).` keeps `.../Mercury_(planet)`. Linear in the
 * text's length.
 */
function trimAddress(text: string) {
  let open = 0;
  let close = 0;
  for (const character of text)
    if (character === "(") open++;
    else if (character === ")") close++;
  let end = text.length;
  while (end > 0) {
    const last = text[end - 1]!;
    if (TRAILING.includes(last)) end--;
    else if (last === ")" && close > open) {
      close--;
      end--;
    } else break;
  }
  return text.slice(0, end);
}

/** Public addresses written in owner prose, with the same boundaries as browser requests. */
export function* publicAddresses(request: string) {
  for (const match of request.matchAll(ADDRESS)) {
    const url = publicUrl(trimAddress(match[0]));
    if (url) yield url.href;
  }
}

/**
 * The public http(s) pages the owner named in the request and its amendments, normalized like a
 * session address (fragment dropped, query kept), in order of first mention, at most 8, and only
 * when the request asks for the browser. Verification requires a capture of each, so an address
 * is read as the owner wrote it: parentheses inside it are kept, and the punctuation, emphasis
 * and brackets around it are not. They grant nothing, because any public page can be opened
 * anyway.
 */
export function namedPages(request: string): string[] {
  const named: string[] = [];
  if (!browserRequested(request)) return named;
  for (const address of publicAddresses(request)) {
    if (named.includes(address)) continue;
    named.push(address);
    if (named.length === SESSION_LIMITS.namedPages) break;
  }
  return named;
}
