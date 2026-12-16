import { reviewerOnly } from "./records";
import { clip, storableText } from "./text";
import type { RunWork } from "./types";

/**
 * Assumptions and optional ideas the worker records, and the app-written notes a
 * published reply ends with. Pure. Model-written notes are refused when they hold
 * anything that could link, address or identify (URLs, domains, Markdown links or
 * images, HTML, UUIDs, backticks), and are escaped wherever they are rendered.
 */

export const NOTE_LIMITS = Object.freeze({
  assumptions: 8,
  improvements: 5,
  minLength: 3,
  maxLength: 240,
});

export const NOTE_TEXT = Object.freeze({
  assumptionRefused:
    "Write the assumption as plain text without links or identifiers.",
  ideaRefused: "Write the idea as plain text without links or identifiers.",
  assumptionsFull: "You have recorded the most assumptions this task allows.",
  ideasFull: "You have recorded the most ideas this task allows.",
  assumption: "Recorded an assumption",
  idea: "Noted an optional idea",
});

const URL_LIKE = /[a-z][a-z0-9+.-]*:\/\/|\bwww\./i;
const DOMAIN_LIKE = /\b[a-z0-9-]+\.[a-z]{2,24}(?:\/|\b)/i;
const MARKDOWN_LINK = /\[[^\]]*\]\([^)]*\)|!\[/;
const HTML_TAG = /<\/?[a-z!][^>]*>/i;
const UUID =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

const fold = (text: string) => text.replace(/\s+/g, " ").trim();

/** Plain text only: no URL, www., domain-like token, Markdown link or image, HTML tag,
 * UUID or backtick, 3-240 characters, and storable in PostgreSQL. */
export function validNote(text: string): boolean {
  const note = text.trim();
  return (
    note.length >= NOTE_LIMITS.minLength &&
    note.length <= NOTE_LIMITS.maxLength &&
    storableText(note) &&
    !note.includes("`") &&
    !URL_LIKE.test(note) &&
    !DOMAIN_LIKE.test(note) &&
    !MARKDOWN_LINK.test(note) &&
    !HTML_TAG.test(note) &&
    !UUID.test(note)
  );
}

export type NoteKind = "assumption" | "improvement";
export type NoteOutcome =
  | {
      ok: true;
      /** False for a duplicate, which is accepted without a second entry. */
      added: boolean;
      message: string;
      change: Pick<RunWork, "assumptions"> | Pick<RunWork, "improvements">;
    }
  | { ok: false; refusal: string };

/** Append one note to the list in `work` (append-only, deduplicated without regard to
 * case, at most 8 assumptions and 5 ideas). */
export function recordNote(
  work: Pick<RunWork, "assumptions" | "improvements">,
  kind: NoteKind,
  text: string,
): NoteOutcome {
  const assumption = kind === "assumption";
  if (!validNote(text))
    return {
      ok: false,
      refusal: assumption ? NOTE_TEXT.assumptionRefused : NOTE_TEXT.ideaRefused,
    };
  const list = (assumption ? work.assumptions : work.improvements) ?? [];
  const note = fold(text);
  const message = assumption ? NOTE_TEXT.assumption : NOTE_TEXT.idea;
  const same = (entry: string) =>
    fold(entry).toLowerCase() === note.toLowerCase();
  const change = (items: string[]) =>
    assumption ? { assumptions: items } : { improvements: items };
  if (list.some(same))
    return { ok: true, added: false, message, change: change([...list]) };
  if (
    list.length >=
    (assumption ? NOTE_LIMITS.assumptions : NOTE_LIMITS.improvements)
  )
    return {
      ok: false,
      refusal: assumption ? NOTE_TEXT.assumptionsFull : NOTE_TEXT.ideasFull,
    };
  return { ok: true, added: true, message, change: change([...list, note]) };
}

/** Backslash-escape inline Markdown (\ * _ [ ] < > # | ~ $ and backticks; chat replies
 * render `$…$` as math) and fold newlines. */
export function escapeMarkdown(text: string): string {
  return fold(text).replace(/[\\*_[\]<>#|~`$]/g, (c) => "\\" + c);
}

/** A criterion as a code span: backticks removed, whitespace squashed, at most `max`
 * characters. Empty when nothing is left. */
export function codeSpan(text: string, max: number): string {
  const plain = clip(text.replace(/[\s`]+/g, " ").trim(), max).trim();
  return plain ? "`" + plain + "`" : "";
}

const listed = (label: string, items: readonly string[]) => {
  const entries = items
    .map((item) => escapeMarkdown(item).replace(/[\s.;,:]+$/, ""))
    .filter(Boolean);
  return entries.length ? [`${label} ${entries.join("; ")}.`] : [];
};

/**
 * The paragraphs a Completed or delivered reply ends with, each only when non-empty:
 * assumptions, optional ideas, and the requirements only the reviewer judged. Calendar
 * replies get none: their answer is published exactly as verified.
 */
export function replyNotes(
  work: RunWork,
  goalVersion: number,
  calendar: boolean,
): string[] {
  if (calendar) return [];
  const reviewed = reviewerOnly(work, goalVersion)
    .map((r) => codeSpan(r.criterion, 120))
    .filter(Boolean);
  return [
    ...listed("_Assumptions:_", work.assumptions),
    ...listed("_Optional ideas, not done:_", work.improvements ?? []),
    ...(reviewed.length ? ["_Reviewed for:_ " + reviewed.join(" · ")] : []),
  ];
}
