import type { RunAction } from "../types";
import { BROWSER_TOOLS } from "./session-types";

export const messages = {
  login: "The page needs sign-in or permission. The browser cannot sign in.",
  redirect:
    "The public page redirected. Only the exact permitted address can be read.",
  navigation:
    "The page changed address or opened another frame. Only the requested page can be captured.",
  oversize: "The screenshot exceeded 512 KiB. No observation was saved.",
  control:
    "The selected billing option could not be confirmed. No observation was saved.",
  unstable: "The page changed during capture. No observation was saved.",
  unavailable:
    "The isolated browser did not return a verified view. Request a new view or report the gap.",
  refused: "This browser request is outside the permitted scope.",
  limit:
    "The daily limit for isolated sessions has been reached. It resets at 00:00 UTC.",
  // Open-web browser sessions (WP4 §2.9). Each owner-facing barrier names its own step.
  forbidden:
    "The site refused the read-only browser (HTTP 403). It may block automated visits. To finish, share another public page with the same information.",
  challenge:
    "The site showed a bot check that the read-only browser cannot pass. To finish, share another public page with the same information.",
  notPublic:
    "That address, or a page it redirected to, is not on the public internet. The browser opens public pages only. To finish, share a public web address.",
  privateText:
    "That address repeats wording from your private documents or chat, so the browser did not open it. To finish, name the public page without that wording.",
  unsupported:
    "The address returned a file, not a web page. The browser opens HTML pages only. To finish, share the page's web address.",
  redirects:
    "The page redirected more than five times, so the browser stopped. To finish, share the page's final address.",
  large:
    "The page and its files are too large for the isolated browser. To finish, share a lighter page with the same information.",
  leftPage:
    "The page tried to open another address on its own, so no observation was saved. To finish, open the page you need directly.",
  sent: "The control tried to send data, open a window or transfer a file. The browser never does, so no observation was saved. To finish, ask for a view that needs no sending or downloading.",
  blocked:
    "That control could start a purchase, sign-in or other change. The browser only views public pages. To finish, do that step yourself.",
  allowance:
    "This task has used its browser or page-read allowance. To finish, start a new task for the remaining pages.",
  // Guidance for the model only: never shown as an ending.
  invalid:
    "Each step needs one action and one listed control, option, section, link or direction.",
  missing:
    "That control or link is not on the page. Use one listed in an observation.",
  unchanged:
    "The control did not change the page as expected. No observation was saved.",
  replay:
    "The page did not repeat the earlier steps the same way. Start a new session at the page you need.",
  expired:
    "The saved copy of a page in this session is no longer available. Use the observations already saved.",
  steps:
    "A session can take 8 steps across 4 pages. Start a new session at the page you need.",
  onePage:
    "A call can open one new page. Continue from the new observation for the next page.",
};
export type BrowserMessage = keyof typeof messages;

/** The messages an ending may show the owner: every Phase D message and the new barriers.
 * Model-only guidance (`invalid`, `missing`, `unchanged`, `replay`, `expired`, `steps`,
 * `onePage`) is never one of them. */
export const BARRIERS = [
  "login",
  "redirect",
  "navigation",
  "oversize",
  "control",
  "unstable",
  "unavailable",
  "refused",
  "limit",
  "forbidden",
  "challenge",
  "notPublic",
  "privateText",
  "unsupported",
  "redirects",
  "large",
  "leftPage",
  "sent",
  "blocked",
  "allowance",
] as const satisfies readonly BrowserMessage[];

const BARRIER_TEXT: ReadonlySet<string> = new Set(
  BARRIERS.map((key) => messages[key]),
);

/** Expose only known barriers. Never include raw page text or operator data. The last failed
 * browser action of the goal decides: its message is returned only when it is a barrier. */
export function browserBarrier(actions: RunAction[], goalVersion: number) {
  const failed = [...actions]
    .reverse()
    .find(
      (a) =>
        (BROWSER_TOOLS as readonly string[]).includes(a.tool) &&
        a.goalVersion === goalVersion &&
        a.state === "failed",
    );
  const result = failed?.result;
  return result &&
    typeof result === "object" &&
    "error" in result &&
    typeof result.error === "string" &&
    BARRIER_TEXT.has(result.error)
    ? result.error
    : undefined;
}
