// Dependency-free so the server (analysis, sources) and the page and briefs can share it.
// The whole-word matching and "no other party named before it" rule shared by who owes an
// obligation (`lib/obligation-attribution.ts`) and who pays whom (`lib/payment-parties.ts`).

/** Lower case with runs of whitespace as one space, so "the  Provider" and "The provider" agree. */
export const normalizedTerm = (value: string) =>
  value.trim().replace(/\s+/g, " ").toLowerCase();

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function wholeWordPattern(words: string, flags: "iu" | "giu"): RegExp | null {
  const parts = words.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])${parts.map(escapeRegExp).join("\\s+")}(?![\\p{L}\\p{N}_])`,
    flags,
  );
}

/** Whole-word match bounds in `text` for `words`, ignoring case and whitespace runs. */
export function wholeWordMatch(
  text: string,
  words: string,
): { index: number; end: number } | null {
  const pattern = wholeWordPattern(words, "iu");
  if (!pattern) return null;
  const match = pattern.exec(text);
  return match ? { index: match.index, end: match.index + match[0].length } : null;
}

/** Every whole-word match in `text` for `words`, in document order, ignoring case and whitespace runs. */
export function wholeWordMatches(
  text: string,
  words: string,
): { index: number; end: number }[] {
  const pattern = wholeWordPattern(words, "giu");
  if (!pattern) return [];
  const matches: { index: number; end: number }[] = [];
  for (const match of text.matchAll(pattern)) {
    if (match.index !== undefined) {
      matches.push({ index: match.index, end: match.index + match[0].length });
    }
  }
  return matches;
}

/**
 * Where `words` first appears in `text` as whole words, ignoring case and treating any run of
 * whitespace as one space, or -1. "Client" is found in "the Client's", never in "Clientele".
 */
export function wholeWordIndex(text: string, words: string): number {
  return wholeWordMatch(text, words)?.index ?? -1;
}

/**
 * Whether `other` immediately joins the claimed party in the same compound subject right after its
 * naming words (e.g. "The Provider and the Client shall share the cost").
 */
export function isJointSubjectWith(afterTerm: string, other: string): boolean {
  const parts = other.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  const otherPattern = parts.map(escapeRegExp).join("\\s+");
  const joint = new RegExp(
    `^(?:\\s*,\\s*(?:(?:and\\/or|and|or|&|(?:together|along|jointly)\\s+with|as\\s+well\\s+as)\\s+)?|\\s+(?:and\\/or|and|or|&|(?:together|along|jointly)\\s+with|as\\s+well\\s+as)\\s+)(?:the\\s+)?${otherPattern}(?![\\p{L}\\p{N}_])`,
    "iu",
  );
  return joint.test(afterTerm);
}

/** One claim that some words name a party: the party, or null when the claim names nobody. */
export type TermClaim = { party: unknown; term: unknown };

/**
 * Which parties each normalized term is claimed for, across a whole analysis. A claim of no party
 * (a joint duty, passive wording) claims its words for nobody.
 */
export function termOwnersOf(claims: Iterable<TermClaim>): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>();
  for (const { party, term } of claims) {
    if (typeof term !== "string" || !term.trim()) continue;
    if (typeof party !== "string" || !party.trim()) continue;
    const key = normalizedTerm(term);
    const set = owners.get(key) ?? new Set<string>();
    set.add(party);
    owners.set(key, set);
  }
  return owners;
}

/**
 * Where a quotation names `party` first by the claimed `term`, or null when it does not. Kept only
 * when all of these hold:
 *
 * 1. `party` is exactly one `parties` entry;
 * 2. `term` is never claimed for two different parties in the analysis (`termOwners`);
 * 3. `term` appears in the quotation as whole words, ignoring case;
 * 4. no other party's name, and no words claimed anywhere in the analysis for another party, appear
 *    in the quotation before those words, within them, or immediately joined to them in a compound
 *    subject (e.g. "The Provider and the Client shall…").
 *
 * The caller must have counted the claim of `term` for `party` itself in `termOwners`.
 */
export function namedFirst({
  quote,
  party,
  term,
  parties,
  termOwners,
}: {
  quote: string;
  party: string;
  term: string;
  parties: readonly string[];
  termOwners: ReadonlyMap<string, ReadonlySet<string>>;
}): { index: number; end: number } | null {
  if (!parties.includes(party)) return null;
  const claimedFor = termOwners.get(normalizedTerm(term));
  if (claimedFor && claimedFor.size > 1) return null;
  const match = wholeWordMatch(quote, term);
  if (!match) return null;
  const afterTerm = quote.slice(match.end);
  for (const other of otherPartyTerms(party, parties, termOwners)) {
    if (wholeWordIndex(term, other) >= 0) return null;
    const otherAt = wholeWordIndex(quote, other);
    if (otherAt >= 0 && otherAt < match.index) return null;
    if (isJointSubjectWith(afterTerm, other)) return null;
  }
  return match;
}

/**
 * The names of every party except `excluded`, and every term claimed anywhere in the analysis for a
 * party other than those.
 */
export function otherPartyTerms(
  excluded: string | readonly string[],
  parties: readonly string[],
  termOwners: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const skip = new Set(typeof excluded === "string" ? [excluded] : excluded);
  return [
    ...parties.filter((party) => !skip.has(party)),
    ...[...termOwners.entries()]
      .filter(([, claimed]) => [...claimed].some((party) => !skip.has(party)))
      .map(([key]) => key),
  ];
}
