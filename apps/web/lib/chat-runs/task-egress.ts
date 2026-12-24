import {
  replayedPrivateText,
  replayedPrivatePhrases,
  type ChatMessage,
} from "@repo/chat-engine/chat";
import {
  createContractEgressGuard,
  type ContractEgressGuard,
} from "@repo/chat-engine/chat-tools";
import { publicAddresses } from "./browser/addresses";
import type { RunAction, SourceCapture } from "./types";

// A delegation's input is empty and its report holds only owner-listed names, codes, numbers and
// hosts, so it never seeds the guard with page text.
const PUBLIC = new Set([
  "search_web",
  "read_url",
  "http_get",
  "read_source",
  "browse_page",
  "browser_open",
  "browser_act",
  "delegate_research",
]);

const DRAFT_TOOLS = new Set(["create_file", "edit_file", "export_file"]);

export type TaskEgressGuard = ContractEgressGuard & {
  /** Only the public page and HTTP readers may use this after address and site checks. */
  allowsReadUrl?: (raw: string, href: string) => boolean;
};

/** Draft citations can repeat a public address verbatim. Keep their wording protected for
 * searches and arbitrary destinations, and always enforce the separate private-data guard. */
export function taskEgressGuard(
  messages: ChatMessage[],
  current: ChatMessage,
  actions: readonly Pick<RunAction, "input" | "result" | "tool">[],
  request: string,
  sources: readonly Pick<SourceCapture, "url" | "status">[],
): TaskEgressGuard {
  const replay = [...messages, current];
  const names = new Set<string>();
  for (const message of replay)
    for (const exchange of message.agentMessages ?? []) {
      if (!Array.isArray(exchange.content)) continue;
      for (const part of exchange.content)
        if (
          (part.type === "tool-call" || part.type === "tool-result") &&
          !PUBLIC.has(part.toolName)
        )
          names.add(part.toolName);
    }
  const nonDraft = new Set([...names].filter((name) => !DRAFT_TOOLS.has(name)));
  const guard = createContractEgressGuard(
    function* () {
      yield* replayedPrivateText(messages, names);
      yield* replayedPrivateText([current], nonDraft);
    },
    () => replayedPrivatePhrases(replay, names),
  );
  const drafts = createContractEgressGuard(() =>
    replayedPrivateText([current], DRAFT_TOOLS),
  );
  // createTaskResearch protects all selected documents before offering a reader.
  for (const action of actions) {
    if (!PUBLIC.has(action.tool)) {
      (DRAFT_TOOLS.has(action.tool) ? drafts : guard).addContractText(
        JSON.stringify([action.input, action.result]).replace(
          /\\(?:u[0-9a-fA-F]{4}|.)/g,
          " ",
        ),
      );
    }
  }
  const known = new Set(publicAddresses(request));
  for (const source of sources) {
    if (source.status >= 200 && source.status < 300) known.add(source.url);
  }
  return {
    ...guard,
    check: (text) => guard.check(text) ?? drafts.check(text),
    hasPrivate: () => guard.hasPrivate() || drafts.hasPrivate(),
    allowsReadUrl(raw, href) {
      if (guard.check(raw) || guard.check(href)) return false;
      // Allow host-case differences only. URL parsing can discard fragments, dot segments
      // and control characters, so normalizing the whole input would hide extra text.
      const exact = raw.replace(/^https?:\/\/[^/?#]+/i, (origin) =>
        origin.toLowerCase(),
      );
      if (exact === href && known.has(href)) return true;
      return !drafts.check(raw) && !drafts.check(href);
    },
  };
}
