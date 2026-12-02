import type { ClarifyDecisionState } from "@/lib/clarify-decisions";

/** Longest contract search the list accepts, in code points after trimming. */
export const MAX_CONTRACT_SEARCH_LENGTH = 200;

/**
 * Shortest search, in code points after trimming, that also looks in a contract's extracted text.
 * Shorter searches match titles only: one or two letters would be found in nearly every contract.
 */
export const MIN_CONTRACT_TEXT_SEARCH_LENGTH = 3;

/**
 * Code points of contract text an excerpt shows around a text match, before whitespace is collapsed
 * and cut ends are marked. A search longer than this widens the excerpt just enough to hold it.
 */
export const CONTRACT_SEARCH_EXCERPT_LENGTH = 160;

/** A contract's notes field a search matched, as `contract_notes` names its columns. */
export type ContractNotesSearchField = "acceptance_reasons" | "open_questions";

/**
 * Where a searched contract matched, in this order of precedence: its title; else one of the
 * owner's decisions on its "Before you sign" items (the most recently updated that matched, by its
 * reason or saved item label), with that decision's state; else the owner's notes on it; else a
 * finding of its latest analysis (the first that matched, by its explanation or type); else a
 * question its latest analysis said to ask; else its extracted text. Every kind but a title carries
 * a short excerpt around the first match. The owner's own words come first, then what the analysis
 * said, then the contract text, so the label says whose words matched. List items carry a match
 * only when the list was searched.
 */
export type ContractSearchMatch =
  | { in: "title" }
  | { in: "decision"; snippet: string; state: ClarifyDecisionState }
  | { in: "notes"; snippet: string; field: ContractNotesSearchField }
  | { in: "finding"; snippet: string }
  | { in: "question"; snippet: string }
  | { in: "text"; snippet: string };

/** Who wrote a chat message a search matched: the owner, or the assistant answering them. */
export type ChatSearchMessageRole = "user" | "assistant";

/**
 * Where a searched chat matched: its title; else, once the search is long enough, the most recent
 * of the owner's questions or the assistant's answers that matched, with a short plain-text excerpt
 * around the first match in it. List items carry a match only when the list was searched.
 */
export type ChatSearchMatch =
  | { in: "title" }
  | { in: "message"; role: ChatSearchMessageRole; snippet: string };

/** True when a search is long enough to look in contract text as well as titles. */
export function searchesContractText(search: string): boolean {
  return [...search.trim()].length >= MIN_CONTRACT_TEXT_SEARCH_LENGTH;
}

/** One run of an excerpt: text the search matched, or the text between matches. */
export type ExcerptPart = { text: string; match: boolean };

/**
 * Split an excerpt into the runs a search matched and the text around them, case-insensitively.
 * Whitespace in the search matches any run of whitespace, because excerpts collapse it.
 */
export function splitExcerptMatches(excerpt: string, search: string): ExcerptPart[] {
  const words = search.trim().split(/\s+/u).filter(Boolean);
  if (!excerpt || words.length === 0) return excerpt ? [{ text: excerpt, match: false }] : [];
  const pattern = words
    .map((word) => word.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&"))
    .join("\\s+");
  // A capturing group makes split keep the matches: they land at the odd indices.
  return excerpt
    .split(new RegExp(`(${pattern})`, "iu"))
    .map((text, index) => ({ text, match: index % 2 === 1 }))
    .filter((part) => part.text);
}

/**
 * Cut a search box's text so that the search it holds, once trimmed, is at most
 * MAX_CONTRACT_SEARCH_LENGTH code points, the unit the list routes count. Leading whitespace is
 * kept and not counted, because the search is trimmed before it is sent; counting it would cut a
 * search the routes accept. Search boxes use this instead of a native `maxLength`, which counts
 * UTF-16 code units and so stops emoji and other characters outside the Basic Multilingual Plane
 * at half the limit.
 */
export function capContractSearch(value: string): string {
  // A code point is at least one code unit, so a string this short is within the limit.
  if (value.length <= MAX_CONTRACT_SEARCH_LENGTH) return value;
  const search = value.trimStart();
  let codePoints = 0;
  let end = value.length - search.length;
  // Iterating a string yields whole code points, never half a surrogate pair.
  for (const character of search) {
    if (codePoints === MAX_CONTRACT_SEARCH_LENGTH) break;
    codePoints += 1;
    end += character.length;
  }
  return value.slice(0, end);
}

/** Escape LIKE wildcards and the escape character itself so a search term matches literally. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/** Analysis-status filters for the contracts list, as the `status` query parameter spells them. */
export const CONTRACT_STATUS_FILTERS = {
  analyzed: { label: "Analyzed", description: "analyzed", status: "ANALYZED" },
  draft: { label: "Not analyzed yet", description: "not analyzed yet", status: "DRAFT" },
} as const;

export type ContractStatusFilter = keyof typeof CONTRACT_STATUS_FILTERS;

/** Added-date filters for the contracts list, as the `added` query parameter spells them. */
export const CONTRACT_ADDED_FILTERS = {
  "7d": { label: "Last 7 days", description: "added in the last 7 days", days: 7 },
  "30d": { label: "Last 30 days", description: "added in the last 30 days", days: 30 },
  "365d": { label: "Last 12 months", description: "added in the last 12 months", days: 365 },
} as const;

export type ContractAddedFilter = keyof typeof CONTRACT_ADDED_FILTERS;

/**
 * Decision filters for the contracts list, as the `decisions` query parameter spells them. `open`
 * keeps contracts where the owner marked at least one "Before you sign" item Still open on the text
 * their latest analysis read: a decision on an earlier revision describes text they no longer see.
 * A decision counts only when the contract page would attach it to an item of the latest
 * analysis's checklist (`hasAttachedClarifyDecision`): one whose key no longer names exactly one
 * item, because a re-analysis dropped or reworded it, shows under "Decisions from earlier
 * analyses" there, so it doesn't count here either.
 */
export const CONTRACT_DECISION_FILTERS = {
  open: {
    label: "Still-open decisions",
    description: "with still-open decisions",
    state: "open",
  },
} as const satisfies Record<string, { label: string; description: string; state: ClarifyDecisionState }>;

export type ContractDecisionFilter = keyof typeof CONTRACT_DECISION_FILTERS;

/** The optional filters a contracts list request carries besides its title search. */
export type ContractListFilters = {
  status?: ContractStatusFilter | null;
  added?: ContractAddedFilter | null;
  decisions?: ContractDecisionFilter | null;
};

export function isContractStatusFilter(value: string): value is ContractStatusFilter {
  return Object.hasOwn(CONTRACT_STATUS_FILTERS, value);
}

export function isContractAddedFilter(value: string): value is ContractAddedFilter {
  return Object.hasOwn(CONTRACT_ADDED_FILTERS, value);
}

export function isContractDecisionFilter(value: string): value is ContractDecisionFilter {
  return Object.hasOwn(CONTRACT_DECISION_FILTERS, value);
}

/** True when a filter narrows the list, which then spans every contract, as a title search does. */
export function hasContractListFilters(filters: ContractListFilters): boolean {
  return Boolean(filters.status || filters.added || filters.decisions);
}

/**
 * The active filters in words, e.g. "analyzed, added in the last 30 days, with still-open
 * decisions", or "" when none is set.
 */
export function describeContractListFilters(filters: ContractListFilters): string {
  return [
    filters.status ? CONTRACT_STATUS_FILTERS[filters.status].description : null,
    filters.added ? CONTRACT_ADDED_FILTERS[filters.added].description : null,
    filters.decisions ? CONTRACT_DECISION_FILTERS[filters.decisions].description : null,
  ]
    .filter(Boolean)
    .join(", ");
}
