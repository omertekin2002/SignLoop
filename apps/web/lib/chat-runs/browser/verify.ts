import {
  browserRequested,
  browserDestinations,
  browseInput,
  requestedPages,
} from "./pages";
import type { SourceCapture, RunAction } from "../types";
import { publicUrl } from "../research";
import { namedPages } from "./addresses";
import { isSessionTool, receiptSteps, sessionOf } from "./session";
import { browserReceipt, type BrowserReceipt } from "./session-types";

const MISMATCH =
  "A browser observation does not match its saved action. Obtain a new permitted view.";
const NOT_CAPTURED =
  "No browser view was captured. Use an allowed public page and verify its observed state, or explain the barrier to the owner.";
const CLAIM =
  /\b(?:I|we)(?:['’]ve| have)? (?:just )?(?:clicked|toggled|switched (?:to|the)|took a screenshot|captured a screenshot|opened (?:it|the page) in (?:a |the )?browser)\b|\bscreenshot (?:is |was )?(?:ready|captured|saved|available)\b/i;

/** A Phase D capture: its own `browse_page` action, URL and view. */
function phaseDValid(s: SourceCapture, actions: readonly RunAction[]) {
  const action = actions.find(
    (a) =>
      a.id === s.actionId &&
      a.tool === "browse_page" &&
      a.state === "succeeded",
  );
  const data = action && browseInput.safeParse(action.input).data;
  return (
    data &&
    data.url === s.url &&
    !!s.browserState &&
    !!s.screenshotDigest &&
    s.status === 200 &&
    s.passage.trim() &&
    (data.view === "observe" ||
      s.browserState.toLowerCase() === data.view + " billing selected")
  );
}

const sameSteps = (
  a: SourceCapture["browserSteps"],
  b: ReturnType<typeof receiptSteps>,
) =>
  !!a &&
  a.length === b.length &&
  a.every(
    (step, i) => step.label === b[i]!.label && step.url === b[i]!.url,
  );

/** A session capture's receipt, when the capture is exactly what its succeeded session action
 * saved (WP4 §2.7). Otherwise undefined. */
export function sessionReceipt(
  s: SourceCapture,
  actions: readonly RunAction[],
): BrowserReceipt | undefined {
  if (!s.browserSession) return undefined;
  const action = actions.find(
    (a) =>
      a.id === s.actionId && isSessionTool(a.tool) && a.state === "succeeded",
  );
  const receipt = action && browserReceipt.safeParse(action.receipt).data;
  if (
    !action ||
    !receipt ||
    receipt.session !== sessionOf(action) ||
    receipt.sourceId !== s.id ||
    receipt.session !== s.browserSession ||
    receipt.url !== s.url ||
    receipt.location !== s.browserLocation ||
    receipt.state !== s.browserState ||
    receipt.screenshotDigest !== s.screenshotDigest ||
    !sameSteps(s.browserSteps, receiptSteps(receipt)) ||
    s.status !== 200 ||
    !s.passage.trim() ||
    receipt.documents.some((d) => !publicUrl(d.url) || !publicUrl(d.requested))
  )
    return undefined;
  return receipt;
}

/** Session rules apply once a session capture or action exists (F11). */
function sessionMode(
  captures: readonly SourceCapture[],
  actions: readonly RunAction[],
) {
  return (
    actions.some((a) => isSessionTool(a.tool)) ||
    captures.some((s) => s.browserSession)
  );
}

function verifySessions(
  request: string,
  answer: string,
  captures: readonly SourceCapture[],
  actions: readonly RunAction[],
  failures: string[],
) {
  const sessions: { capture: SourceCapture; receipt: BrowserReceipt }[] = [];
  const valid = captures.filter((s) => {
    if (!s.browserSession) return phaseDValid(s, actions);
    const receipt = sessionReceipt(s, actions);
    if (receipt) sessions.push({ capture: s, receipt });
    return !!receipt;
  });
  if (valid.length !== captures.length) failures.push(MISMATCH);
  const claim = CLAIM.test(answer);
  const required = browserRequested(request);
  if (!claim && !required) return;
  if (!valid.length) {
    failures.push(NOT_CAPTURED);
    return;
  }
  if (!required) return;
  const views = requiredViews(request);
  const named = namedPages(request);
  for (const url of named) {
    // A session counts for a named page when its first document was requested at it or ended
    // at it, so a page reached by redirect satisfies the address the owner wrote.
    const checked: SourceCapture[] = [
      ...sessions
        .filter(({ receipt }) => {
          const first = receipt.documents[0]!;
          return first.requested === url || first.url === url;
        })
        .map(({ capture }) => capture),
      ...valid.filter((s) => !s.browserSession && s.url === url),
    ];
    if (!checked.length)
      failures.push("Open the requested interactive page at " + url);
    for (const name of views) {
      if (!checked.some((s) => s.browserState === name + " billing selected"))
        failures.push(
          "Capture the " +
            name.toLowerCase() +
            " billing view at " +
            url +
            " and confirm the selection.",
        );
    }
  }
  if (!named.length)
    for (const name of views)
      if (!valid.some((s) => s.browserState === name + " billing selected"))
        failures.push(
          "Capture the " +
            name.toLowerCase() +
            " billing view and confirm the selection.",
        );
}

/** A static page read, search hit or model claim of a click cannot satisfy a
 * requested view. An observed state is tied to its own URL and action. */
export function verifyBrowser(
  request: string,
  answer: string,
  sources: readonly SourceCapture[],
  actions: readonly RunAction[],
  failures: string[],
) {
  const captures = sources.filter((s) => s.browserState || s.screenshotDigest);
  if (sessionMode(captures, actions))
    return verifySessions(request, answer, captures, actions, failures);
  const valid = captures.filter((s) => phaseDValid(s, actions));
  if (valid.length !== captures.length) failures.push(MISMATCH);
  const claim = CLAIM.test(answer);
  const required = browserRequested(request);
  if (!claim && !required) return;
  if (!valid.length) {
    failures.push(NOT_CAPTURED);
    return;
  }
  if (!required) return;
  const pages = browserDestinations(request);
  if (!pages.length || pages.length !== requestedPages(request).size)
    failures.push(
      "There is no authorized browser destination for this request.",
    );
  const views = requiredViews(request);
  for (const { url } of pages) {
    const checked = valid.filter((s) => s.url === url);
    if (!checked.length)
      failures.push("Open the requested interactive page at " + url);
    for (const name of views) {
      if (!checked.some((s) => s.browserState === name + " billing selected"))
        failures.push(
          "Capture the " +
            name.toLowerCase() +
            " billing view at " +
            url +
            " and confirm the selection.",
        );
    }
  }
}

/** Accumulate comparisons across amendments. Excluding one option must not
 * erase an independent requirement for the other option. */
export function requiredViews(request: string) {
  const views = new Set<"Monthly" | "Annual">();
  for (const segment of request.split("\n\nOwner amendment\n")) {
    const words = segment.replace(/https?:\/\/\S+/gi, "").replace(/\s+/g, " ");
    if (
      /\b(?:instead (?:use|select|show|switch to)|(?:only|just)(?: (?:use|show|capture|select|check))? (?:the )?(?:monthly|annual(?:ly)?|yearly)|(?:switch|change) (?:it )?(?:from (?:monthly|annual(?:ly)?|yearly)(?: billing)? )?to (?:monthly|annual(?:ly)?|yearly))\b/i.test(
        words,
      )
    )
      views.clear();
    const targets = words.replace(
      /\bfrom (?:the )?(?:monthly|annual(?:ly)?|yearly)(?: billing| pricing| view)? (?:over )?to\b/gi,
      "to",
    );
    for (const match of targets.matchAll(
      /\b(?:(not|instead of|rather than|skip|ignore|without|no|exclude|omit|do not check|don['’]t check) (?:the )?)?(annual(?:ly)?|yearly|monthly)\b/gi,
    )) {
      const name = match[2]!.toLowerCase() === "monthly" ? "Monthly" : "Annual";
      if (match[1]) views.delete(name);
      else views.add(name);
    }
  }
  return views;
}
