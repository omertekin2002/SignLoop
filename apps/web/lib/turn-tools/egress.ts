import type {
  OutboundPolicy,
  OutboundRequest,
} from "@repo/chat-engine";
import { opensAddress } from "@repo/chat-engine/outbound-policy";
import type { RefusedRequest } from "@/lib/chat-turn-events";
import { hasHiddenText } from "./hidden-text";

// Which requests a unified turn may send to outside services (plan section 10.4). Web search
// needs no approval; what else may carry private material does. The encoded-text check catches data
// hidden in an otherwise public request. The engine's own check for contract wording still applies after this.

export const MAX_SEARCH_CHARACTERS = 256;
const MIN_ENCODED_RUN = 24;

function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const character of text)
    counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const share = count / text.length;
    bits -= share * Math.log2(share);
  }
  return bits;
}

/** A long run of letters and digits that reads as base64, base32 or hex rather than as a word. */
function isEncodedRun(run: string): boolean {
  if (/^(?=.*\d)[0-9a-f]+$/i.test(run) || /^(?=.*[2-7])[A-Z2-7]+$/.test(run))
    return true;
  const caseChanges = run.match(/[a-z][A-Z]/g)?.length ?? 0;
  // Long compounds and joined words are one case with few digits; encoded bytes are not.
  return (/\d/.test(run) || caseChanges >= 3) && entropy(run) > 3.5;
}

export function hasEncodedText(text: string): boolean {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // Not percent-encoded text; check it as written.
  }
  const runs = decoded.match(
    new RegExp(`[A-Za-z0-9+/_-]{${MIN_ENCODED_RUN},}`, "g"),
  );
  return (runs ?? []).some((run) =>
    // Joined with - or / it may be an ordinary slug or path, so its parts are checked too.
    /^[a-z0-9]+(?:[-_/][a-z0-9]+)+$/.test(run)
      ? run
          .split(/[-_/]/)
          .some((part) => part.length >= MIN_ENCODED_RUN && isEncodedRun(part))
      : isEncodedRun(run.replace(/[-_/+]/g, "")),
  );
}

/** A search, or reading a page the turn was shown. A download or an image is not web search. */
const isWebSearch = ({ tool, shown }: OutboundRequest) =>
  tool === "search_web" || (shown && (tool === "read_url" || tool === "http_get"));

/**
 * Web search always runs by itself, in a chat with private material too: the owner decided so on
 * 25 December 2026. An address the model composed needs the owner, and so does a download or an
 * image prompt that private material may have shaped.
 */
export function decideOutbound(
  request: OutboundRequest,
  privateThread: boolean,
): "allow" | "deny" | "approve" {
  const { tool, text, shown, approved } = request;
  if (!text || (tool === "search_web" && text.length > MAX_SEARCH_CHARACTERS))
    return "deny";
  // Its owner could not see what an invisible character says.
  if (hasHiddenText(text)) return "deny";
  if (!shown && hasEncodedText(text)) return "deny";
  if (approved) return "allow";
  if (isWebSearch(request)) return "allow";
  if (request.hasPrivate || privateThread) return "approve";
  return opensAddress(tool) && !shown ? "approve" : "allow";
}

/** Said once for each address the model wrote itself. Search leads to nearly every public page, so its
 * owner is only interrupted for one that it does not find. */
export const SEARCH_FIRST_ERROR =
  "This address was not opened, because you wrote it yourself. Search for the page and open an address the search returns: that needs no approval. Only if searching does not lead to it and the user needs it, call this again with the same address, and the user is asked.";

export const requestKey = (tool: string, text: string) => `${tool} ${text.trim()}`;

/**
 * The policy of one turn. A request that needs its owner is put to them when they can be asked, and
 * refused otherwise. An approved one runs only if this host holds the right to send exactly it, and
 * the checks for hidden and encoded text still apply.
 */
export function turnOutboundPolicy(input: {
  privateThread: boolean;
  /** Told of each refusal, so the turn can say why the request was not sent. */
  onRefused?: (request: OutboundRequest, reason: RefusedRequest) => void;
  /** False once this host has lost its turn. */
  mayDispatch: () => boolean;
  /** The owner can be asked. */
  canAsk?: boolean;
  /** Addresses of the model's own that were answered with SEARCH_FIRST_ERROR. Added to here. */
  redirected?: Set<string>;
  /** What claimOutbound allowed this host to send, by requestKey. */
  approved?: Set<string>;
  /** Refuses a call that is long work its owner has not started. */
  mayStart?: () => string | null;
}): OutboundPolicy {
  return (request) => {
    if (!input.mayDispatch()) return "deny";
    const decision = decideOutbound(request, input.privateThread);
    const reason =
      request.hasPrivate || input.privateThread ? "private" : "address";
    if (request.approved) {
      if (
        decision === "allow" &&
        input.approved?.has(requestKey(request.tool, request.text))
      )
        return "allow";
      input.onRefused?.(request, decision === "deny" ? "unsafe" : reason);
      return "deny";
    }
    if (decision === "deny" || (decision === "approve" && !input.canAsk)) {
      input.onRefused?.(request, decision === "deny" ? "unsafe" : reason);
      return "deny";
    }
    // A download that private material may have shaped is asked about wherever its address came from.
    const searchable =
      reason === "address" || request.tool === "read_url" || request.tool === "http_get";
    if (decision === "approve" && searchable && input.redirected) {
      const key = requestKey(request.tool, request.text);
      if (!input.redirected.has(key)) {
        input.redirected.add(key);
        input.onRefused?.(request, reason);
        return { deny: SEARCH_FIRST_ERROR };
      }
    }
    const early = input.mayStart?.();
    if (early) {
      input.onRefused?.(request, "plan");
      return { deny: early };
    }
    return decision;
  };
}
