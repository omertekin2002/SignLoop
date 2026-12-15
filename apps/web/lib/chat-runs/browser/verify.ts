import {
  browserRequested,
  browserDestinations,
  browseInput,
  requestedPages,
} from "./pages";
import type { SourceCapture, RunAction } from "../types";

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
  const valid = captures.filter((s) => {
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
  });
  if (valid.length !== captures.length)
    failures.push(
      "A browser observation does not match its saved action. Obtain a new permitted view.",
    );
  const claim =
    /\b(?:I|we)(?:['’]ve| have)? (?:just )?(?:clicked|toggled|switched (?:to|the)|took a screenshot|captured a screenshot|opened (?:it|the page) in (?:a |the )?browser)\b|\bscreenshot (?:is |was )?(?:ready|captured|saved|available)\b/i.test(
      answer,
    );
  const required = browserRequested(request);
  if (!claim && !required) return;
  if (!valid.length) {
    failures.push(
      "No browser view was captured. Use an allowed public page and verify its observed state, or explain the barrier to the owner.",
    );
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
