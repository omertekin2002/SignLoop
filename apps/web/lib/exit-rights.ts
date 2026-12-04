// Dependency-free so the server (analysis, sources) and the page and briefs can share it.
import { LISTED_EXIT_RIGHTS } from "@/lib/listed-citations";
import {
  namedFirst,
  termOwnersOf,
  wholeWordIndex,
  wholeWordMatches,
  type TermClaim,
} from "@/lib/party-terms";

/**
 * Who holds one way to end the agreement (`summary.cancellation.exit_rights`), as stored in
 * `summary.cancellation.exit_right_holders`: the right's exact text and the exact `parties` entry the
 * analysis read from its verified quotation, `"either"` when that quotation gives the right to either
 * party, or null for Unclear.
 */
export type ExitRightHolder = {
  exit_right: string;
  held_by: string | null;
};

/**
 * What the model claims about who holds an exit right, on its `exit_right_evidence` proposal: the
 * party (`held_by`, an exact `parties` entry, `"either"`, or null for passive or unclear wording)
 * and the words in its quotation naming that party (`held_by_term`, e.g. "Client").
 */
export type HolderClaim = {
  exit_right?: unknown;
  held_by?: unknown;
  held_by_term?: unknown;
};

/** The holder of a right the quotation gives to either, each or both parties. */
export const EITHER_PARTY = "either";

/**
 * The `summary.cancellation` key holding one `ExitRightHolder` per exit right with a verified
 * quotation, derived on the server and never taken from the model.
 */
export const EXIT_RIGHT_HOLDERS = "exit_right_holders";

/** The title of the list on the page and in both briefs. */
export const EXIT_RIGHTS_HEADING = "Ways to end it";

/** The line explaining the holder labels, shown once with the list. */
export const EXIT_RIGHTS_NOTE =
  "Who holds each right is this analysis's reading of the quoted clause, not legal advice; check it against the quotation.";

/**
 * The whole-word phrases that give a right to every party. Only these keep `"either"`; anything
 * vaguer ("a party", "the parties may agree") is Unclear.
 */
const EITHER_PHRASES = [
  "either party",
  "each party",
  "both parties",
  "either of the parties",
] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

/** Whether a claimed holder means "either party", ignoring case and surrounding space. */
const claimsEither = (value: unknown): boolean =>
  typeof value === "string" && value.trim().toLowerCase() === EITHER_PARTY;

/**
 * The words every exit-right quotation proposal (`summary.cancellation.exit_right_evidence`) claims
 * for a party, for the whole analysis's term-ownership check. A claim of `"either"` names no single
 * party, so its words are claimed for nobody.
 */
export function exitRightTermClaims(evidence: unknown): TermClaim[] {
  return (Array.isArray(evidence) ? evidence.filter(isObject) : []).map((claim) => ({
    party: claimsEither(claim.held_by) ? null : claim.held_by,
    term: claim.held_by_term,
  }));
}

const PRECEDED_BY_NON_SUBJECT =
  /\b(?:to|for|from|of|by|into|onto|toward|towards|under|with|without|against|between|through|via|on|upon|at|in|over|per|may|can|could|shall|will|must|do|does|did|not|never|nor|neither)\s+(?:the\s+)?$/iu;

const STARTS_WITH_PREPOSITION =
  /^(?:to|for|from|of|by|into|onto|toward|towards|under|with|without|against|between|through|via|on|upon|at|in|over|per)\b/iu;

const FOLLOWED_BY_POSSESSIVE = /^(?:['’]s(?![\p{L}\p{N}_])|['’](?=\s|$|[,.;:!?]))/u;

const EXIT_VERBS =
  "(?:terminate|terminates|cancel|cancels|end|ends|rescind|rescinds|revoke|revokes|withdraw\\s+from|withdraws\\s+from|discontinue|discontinues|stop|stops|prevent|prevents|opt\\s+out|opts\\s+out|elects?\\s+not\\s+to\\s+renew|chooses?\\s+not\\s+to\\s+renew|declines?\\s+to\\s+renew)";

const SAFE_EXIT_ADVERBS =
  "(?:(?:also|at\\s+any\\s+time|forthwith|immediately|promptly|unilaterally)\\s+)*";

const ACTIVE_EXIT_AFTER = new RegExp(
  `^(?:\\s*\\([^()]{1,40}\\))?\\s+(?:` +
    `(?:(?:may|can|could|shall|will|must)\\s+${SAFE_EXIT_ADVERBS}(?:(?:elect|choose|opt)\\s+to\\s+)?` +
    `|(?:(?:shall|will)\\s+)?(?:have|has)\\s+(?:a|an|the)\\s+(?:right|option)\\s+to\\s+` +
    `|(?:is|are|(?:shall|will)\\s+be)\\s+(?:entitled|permitted|allowed|free)\\s+to\\s+` +
    `|reserves?\\s+(?:a|an|the)\\s+(?:right|option)\\s+to\\s+)?` +
    `${EXIT_VERBS}` +
    `)(?![\\p{L}\\p{N}_])`,
  "iu",
);

const NOTICE_VERB_AFTER =
  /^(?:\s*\([^()]{1,40}\))?\s+(?:(?:may|can|shall|will|must)\s+)?(?:give|gives|deliver|delivers|provide|provides|send|sends|serve|serves|submit|submits|issue|issues|notify|notifies)(?![\p{L}\p{N}_])/iu;

const EXIT_NOTICE_IN_CLAUSE =
  /^[^.;:!?]{0,80}\b(?:notice\s+of\s+(?:termination|cancellation|non-renewal)|(?:termination|cancellation|non-renewal)\s+notice|not\s+to\s+renew)\b/iu;

const UNLESS_BEFORE = /\bunless\s+(?:the\s+)?$/iu;

const EXIT_PURPOSE_BEFORE =
  /(?:^|[.;:!?])[^.;:!?]*\bto\s+(?:cancel|terminate|end|stop|prevent\s+renewal|opt\s+out)\b/iu;

const PASSIVE_EXIT_BEFORE =
  /(?:^|[\s,(])(?<!\b(?:not|never|cannot|can['’]t)\s+(?:be\s+)?)(?:terminated|cancelled|canceled|ended|rescinded|revoked|discontinued|stopped|termination|cancellation|non-renewal)\b(?:(?!\b(?:if|when|upon|after|unless|because|due|is|are|was|were|has|have|had|breach|default|insolvency|bankruptcy|non-?payment|misconduct|act|omission|failure|conduct|fault|violation|notice|request|consent|agreement|mutual|and|or|but)\b)[^.;:!?]){0,60}\bby\s+(?:the\s+)?$/iu;

/**
 * Whether `match` in `quote` names the actor exercising the exit right (active subject, passive
 * `terminated by` agent, or exit-notice sender), rather than a possessive trigger ("Either party's
 * material breach..."), an indirect grant clause (which may be negated earlier in the sentence),
 * or a non-exercising reference.
 */
function hasExitHolderRole(quote: string, match: { index: number; end: number }): boolean {
  const before = quote.slice(0, match.index);
  const after = quote.slice(match.end);
  if (FOLLOWED_BY_POSSESSIVE.test(after)) return false;
  if (PASSIVE_EXIT_BEFORE.test(before)) return true;
  if (PRECEDED_BY_NON_SUBJECT.test(before)) return false;
  if (ACTIVE_EXIT_AFTER.test(after)) return true;
  if (NOTICE_VERB_AFTER.test(after)) {
    return (
      UNLESS_BEFORE.test(before) ||
      EXIT_PURPOSE_BEFORE.test(before) ||
      EXIT_NOTICE_IN_CLAUSE.test(after)
    );
  }
  return false;
}

/** Where the first whole-word "either party" phrase (`EITHER_PHRASES`) starts in a quotation, or null. */
function eitherPhraseIndex(quote: string): number | null {
  const found = EITHER_PHRASES.flatMap((phrase) =>
    wholeWordMatches(quote, phrase).map((match) => match.index),
  );
  return found.length ? Math.min(...found) : null;
}

/** Where the first "either party" phrase exercising an exit right starts in a quotation, or null. */
function eitherHolderIndex(quote: string): number | null {
  const found = EITHER_PHRASES.flatMap((phrase) =>
    wholeWordMatches(quote, phrase)
      .filter((match) => hasExitHolderRole(quote, match))
      .map((match) => match.index),
  );
  return found.length ? Math.min(...found) : null;
}

/**
 * Decides who holds one exit right from the model's claim on the proposal whose quotation verified
 * (`claim`) and that verified quotation (`quote`; null when there is none):
 *
 * - a named holder is kept only when `namedFirst` keeps it (exactly one `parties` entry, its claimed
 *   words in the quotation as whole words with no other party's name or words claimed for another
 *   party before, within or joined to them, and those words never claimed for two parties anywhere
 *   in the analysis, `otherClaims`), no "either party" phrase comes before those words, and the
 *   quotation uses those words as the actor exercising the right;
 * - `"either"` is kept only when the quotation holds "either party", "each party", "both parties" or
 *   "either of the parties" as whole words naming who can exercise the right (not a possessive
 *   trigger such as "Either party's material breach..."), and no party's name and no words claimed
 *   anywhere in the analysis for a party come before that phrase.
 *
 * Anything else is null (Unclear). A failed check can only turn a holder into null, never into
 * another party or into `"either"`.
 */
export function exitRightHolderFrom({
  quote,
  parties,
  claim,
  otherClaims = [],
}: {
  quote: string | null;
  parties: readonly string[];
  claim: unknown;
  /** Every claim in the analysis that some words name a party, exit rights' own included. */
  otherClaims?: readonly TermClaim[];
}): string | null {
  if (!quote || !isObject(claim)) return null;
  if (claimsEither(claim.held_by)) {
    const eitherAt = eitherHolderIndex(quote);
    if (eitherAt === null) return null;
    const termOwners = termOwnersOf(otherClaims);
    const namedBefore = [...parties, ...termOwners.keys()].some((words) => {
      const at = wholeWordIndex(quote, words);
      return at >= 0 && at < eitherAt;
    });
    return namedBefore ? null : EITHER_PARTY;
  }
  const eitherAt = eitherPhraseIndex(quote);
  const holder = text(claim.held_by);
  const term = text(claim.held_by_term);
  if (!holder || !term || STARTS_WITH_PREPOSITION.test(term.trim())) return null;
  const termOwners = termOwnersOf([...otherClaims, { party: holder, term }]);
  const match = namedFirst({ quote, party: holder, term, parties, termOwners });
  if (!match) return null;
  if (eitherAt !== null && eitherAt < match.index) return null;
  if (!wholeWordMatches(quote, term).some((occurrence) => hasExitHolderRole(quote, occurrence))) {
    return null;
  }
  return holder;
}

/**
 * Who holds each exit right: `exitRightHolderFrom` run on each right's verified quotation and the
 * claim on the very proposal that verified it, one entry per distinct right in the order given. A
 * right without a verified quotation must not be passed: it gets no entry, never an unclear one.
 * `otherClaims` holds every term claim in the analysis (obligations, the payment, every fee, every
 * penalty and every exit right), so words claimed for two parties anywhere are not trusted here.
 */
export function exitRightHoldersFrom({
  items,
  parties,
  otherClaims = [],
}: {
  /** Each right with a verified quotation (`quote`) and the proposal that verified it (`claim`). */
  items: readonly { item: string; quote: string; claim: unknown }[];
  parties: readonly string[];
  otherClaims?: readonly TermClaim[];
}): ExitRightHolder[] {
  const seen = new Set<string>();
  return items.flatMap(({ item, quote, claim }) => {
    if (seen.has(item)) return [];
    seen.add(item);
    return [
      {
        exit_right: item,
        held_by: exitRightHolderFrom({ quote, parties, claim, otherClaims }),
      },
    ];
  });
}

/** A stored report's `summary.cancellation`, or null. */
function cancellationOf(report: unknown): Record<string, unknown> | null {
  const summary = isObject(report) && isObject(report.summary) ? report.summary : null;
  return summary && isObject(summary[LISTED_EXIT_RIGHTS.group])
    ? (summary[LISTED_EXIT_RIGHTS.group] as Record<string, unknown>)
    : null;
}

/**
 * The exit rights a stored report lists, with their positions in its `exit_rights` (which name their
 * quotations). Empty for a report stored before exit rights, or one listing none.
 */
export function listedExitRights(report: unknown): { item: string; index: number }[] {
  const listed = cancellationOf(report)?.[LISTED_EXIT_RIGHTS.list];
  return Array.isArray(listed)
    ? listed.flatMap((item: unknown, index) =>
        typeof item === "string" && item.trim() ? [{ item, index }] : [],
      )
    : [];
}

/**
 * Who a stored report says holds the exit right with exactly this text: `{ held_by }` (a listed
 * party, `"either"`, or null for Unclear), null when the report records holders but none for this
 * right (it had no verified quotation), or undefined when it records none at all (stored before
 * `exit_right_holders`). A party the report does not list is Unclear.
 */
export function storedExitRightHolder(
  report: unknown,
  right: unknown,
): { held_by: string | null } | null | undefined {
  const stored = cancellationOf(report)?.[EXIT_RIGHT_HOLDERS];
  if (!Array.isArray(stored)) return undefined;
  if (typeof right !== "string") return null;
  const entry = stored.find(
    (candidate) => isObject(candidate) && candidate.exit_right === right,
  );
  if (!isObject(entry)) return null;
  const parties = strings(isObject(report) ? report.parties : undefined);
  const holder = entry.held_by;
  return {
    held_by:
      holder === EITHER_PARTY || (typeof holder === "string" && parties.includes(holder))
        ? holder
        : null,
  };
}

/**
 * The page's and the briefs' label for who holds an exit right. Without a confirmed `party`: "Held
 * by ‹party›", "Either party", or "Unclear who holds this right". With the confirmed party (already
 * checked against the latest analysis's parties): "You hold this right", "‹party› holds this right",
 * or "Either party, including you".
 */
export function exitRightHolderLabel(
  holder: string | null,
  party: string | null | undefined = null,
): string {
  if (!holder) return "Unclear who holds this right";
  const you = typeof party === "string" && party ? party : null;
  if (holder === EITHER_PARTY) return you ? "Either party, including you" : "Either party";
  if (!you) return `Held by ${holder}`;
  return holder === you ? "You hold this right" : `${holder} holds this right`;
}

/**
 * The holder line under one exit right on the page and in both briefs, or null when none shows: a
 * report stored before holders, or a right without a verified quotation.
 */
export function exitRightHolderLine(
  report: unknown,
  right: unknown,
  party: string | null | undefined = null,
): string | null {
  const stored = storedExitRightHolder(report, right);
  return stored ? exitRightHolderLabel(stored.held_by, party) : null;
}
