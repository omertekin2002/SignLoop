// Dependency-free so the server (analysis, sources) and the page and briefs can share it.

/**
 * Who owes one obligation, as stored in a report's `obligation_attributions`: the exact `parties`
 * entry the analysis read from the obligation's verified quotation, or null for Unclear.
 */
export type ObligationAttribution = {
  obligation: string;
  owed_by: string | null;
};

/**
 * What the model claims about who owes an obligation, from one `obligation_evidence` entry: the
 * party (`owed_by`, an exact `parties` entry, or null for a joint duty or an unclear clause) and
 * the words in its quotation that name that party (`owed_by_term`, e.g. "The Provider").
 */
export type OwnerClaim = {
  obligation?: unknown;
  owed_by?: unknown;
  owed_by_term?: unknown;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

/** Lower case with runs of whitespace as one space, so "the  Provider" and "The provider" agree. */
const normalized = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-word match bounds in `text` for `words`, ignoring case and whitespace runs. */
function wholeWordMatch(text: string, words: string): { index: number; end: number } | null {
  const parts = words.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])${parts.map(escapeRegExp).join("\\s+")}(?![\\p{L}\\p{N}_])`,
    "iu",
  );
  const match = pattern.exec(text);
  return match ? { index: match.index, end: match.index + match[0].length } : null;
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
function isJointSubjectWith(afterTerm: string, other: string): boolean {
  const parts = other.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  const otherPattern = parts.map(escapeRegExp).join("\\s+");
  const joint = new RegExp(
    `^(?:\\s*,\\s*(?:(?:and\\/or|and|or|&|(?:together|along|jointly)\\s+with|as\\s+well\\s+as)\\s+)?|\\s+(?:and\\/or|and|or|&|(?:together|along|jointly)\\s+with|as\\s+well\\s+as)\\s+)(?:the\\s+)?${otherPattern}(?![\\p{L}\\p{N}_])`,
    "iu",
  );
  return joint.test(afterTerm);
}

/** The claim's party: a string, null (stated as nobody in particular), or undefined (no claim). */
function claimedOwner(claim: OwnerClaim): string | null | undefined {
  if (claim.owed_by === null) return null;
  return typeof claim.owed_by === "string" && claim.owed_by.trim()
    ? claim.owed_by
    : undefined;
}

function claimedTerm(claim: OwnerClaim): string | null {
  return typeof claim.owed_by_term === "string" && claim.owed_by_term.trim()
    ? claim.owed_by_term
    : null;
}

/**
 * Decides who owes each obligation from the model's claims, keeping a party only when the
 * obligation's verified quotation supports it, and Unclear (null) otherwise. A party is kept only
 * when all of these hold:
 *
 * 1. the obligation has a verified quotation (`quoteOf`);
 * 2. every claim about the obligation (`claims` naming its exact text, from any section of the
 *    analysis) gives the same party, and that party is exactly one `parties` entry;
 * 3. the claimed words naming that party (`owed_by_term`) appear in the quotation as whole words,
 *    ignoring case;
 * 4. no other party's name, and no words claimed anywhere in the analysis for another party, appear
 *    in the quotation before those words, within them, or immediately joined to them in a compound
 *    subject (e.g. "The Provider and the Client shall…");
 * 5. those words are never claimed for two different parties in the analysis.
 *
 * Anything else is Unclear. The rules can only turn a party into Unclear, never into another party.
 * Returns one entry per distinct obligation, in list order.
 */
export function attributeObligationsFrom({
  obligations,
  parties,
  claims,
  quoteOf,
}: {
  obligations: readonly string[];
  parties: readonly string[];
  /** Every claim in the analysis, about any obligation. */
  claims: readonly OwnerClaim[];
  /** The verified quotation of the clause stating an obligation, or null. */
  quoteOf: (obligation: string) => string | null;
}): ObligationAttribution[] {
  const partySet = new Set(parties);
  // Which parties each normalized term is claimed for, across the whole analysis. A claim of no
  // party (a joint duty) claims its words for nobody.
  const termOwners = new Map<string, Set<string>>();
  for (const claim of claims) {
    const term = claimedTerm(claim);
    const owner = claimedOwner(claim);
    if (!term || typeof owner !== "string") continue;
    const key = normalized(term);
    const owners = termOwners.get(key) ?? new Set<string>();
    owners.add(owner);
    termOwners.set(key, owners);
  }

  const owe = (obligation: string): string | null => {
    const quote = quoteOf(obligation);
    if (!quote) return null;
    const about = claims.filter((claim) => claim.obligation === obligation);
    const owners = new Set(
      about.map(claimedOwner).filter((owner) => owner !== undefined),
    );
    if (owners.size !== 1) return null;
    const [owner] = [...owners];
    if (owner === null || owner === undefined || !partySet.has(owner)) return null;
    // The words naming the party: the first claim for this obligation that gives some.
    const term = about.map(claimedTerm).find((value) => value !== null);
    if (!term) return null;
    const termOwnersOf = termOwners.get(normalized(term));
    if (termOwnersOf && termOwnersOf.size > 1) return null;
    const match = wholeWordMatch(quote, term);
    if (!match) return null;
    // Other parties' names, and words claimed for any other party, must not come first, appear
    // inside the claimed words, or join them directly in a compound subject.
    // (The term's own claims all name `owner`, checked above, so it is never among them.)
    const others = [
      ...parties.filter((party) => party !== owner),
      ...[...termOwners.entries()]
        .filter(([, claimed]) => [...claimed].some((party) => party !== owner))
        .map(([key]) => key),
    ];
    const afterTerm = quote.slice(match.end);
    for (const other of others) {
      if (wholeWordIndex(term, other) >= 0) return null;
      const otherAt = wholeWordIndex(quote, other);
      if (otherAt >= 0 && otherAt < match.index) return null;
      if (isJointSubjectWith(afterTerm, other)) return null;
    }
    return owner;
  };

  return [...new Set(obligations)].map((obligation) => ({
    obligation,
    owed_by: owe(obligation),
  }));
}

/**
 * `attributeObligationsFrom` for a report whose obligation quotations are verified: its
 * `obligation_evidence` entries are the claims and its `obligation_citations` the quotations.
 */
export function attributeObligations(result: {
  obligations?: unknown;
  parties?: unknown;
  obligation_evidence?: unknown;
  obligation_citations?: unknown;
}): ObligationAttribution[] {
  const quotes = new Map<string, string>();
  for (const entry of Array.isArray(result.obligation_citations)
    ? result.obligation_citations
    : []) {
    if (!isObject(entry) || typeof entry.obligation !== "string") continue;
    const citation = entry.citation;
    if (
      isObject(citation) &&
      typeof citation.quote === "string" &&
      !quotes.has(entry.obligation)
    ) {
      quotes.set(entry.obligation, citation.quote);
    }
  }
  return attributeObligationsFrom({
    obligations: strings(result.obligations),
    parties: strings(result.parties),
    claims: Array.isArray(result.obligation_evidence)
      ? result.obligation_evidence.filter(isObject)
      : [],
    quoteOf: (obligation) => quotes.get(obligation) ?? null,
  });
}

/**
 * Who a stored report says owes the obligation with exactly this text: the party, null for Unclear,
 * or undefined when the report records no attributions (one stored before they existed), so the
 * page and briefs keep their earlier wording. A party the report does not list is Unclear.
 */
export function storedObligationOwner(
  report: unknown,
  obligation: unknown,
): string | null | undefined {
  if (!isObject(report) || !Array.isArray(report.obligation_attributions))
    return undefined;
  if (typeof obligation !== "string") return null;
  const entry = report.obligation_attributions.find(
    (candidate) => isObject(candidate) && candidate.obligation === obligation,
  );
  const owner = isObject(entry) ? entry.owed_by : null;
  return typeof owner === "string" && strings(report.parties).includes(owner)
    ? owner
    : null;
}

/** Whether a stored report records who owes its obligations. */
export function recordsObligationOwners(report: unknown): boolean {
  return isObject(report) && Array.isArray(report.obligation_attributions);
}

/** The page's and the briefs' label for one obligation's party. */
export function obligationOwnerLabel(owner: string | null): string {
  return owner ? `Owed by ${owner}` : "Unclear who owes this";
}

/** The line explaining the labels, shown once above the list. */
export const OBLIGATION_OWNER_NOTE =
  "Who owes each obligation is this analysis's reading of the quoted clause; check it against the quotation.";

/** The line a report stored before attributions keeps. */
export const OBLIGATION_OWNER_LEGACY_NOTE =
  "This analysis does not record which party owes each obligation.";

/** One listed obligation and its position in the stored `obligations`, which names its quotation. */
export type ListedObligation = { item: string; index: number };

/**
 * One group of "Obligations in the contract" once the person has confirmed their party: a heading,
 * an optional "Owed by ‹party›" line under it, and its obligations in list order, either as one list
 * (`heading: null`) or as one sub-list per party, each headed "Owed by ‹party›".
 */
export type ObligationGroup = {
  key: "deliver" | "receive" | "others" | "unclear";
  heading: string;
  ownerLine: string | null;
  lists: { heading: string | null; items: ListedObligation[] }[];
};

export const OBLIGATIONS_DELIVER_HEADING = "What you deliver";
export const OBLIGATIONS_RECEIVE_HEADING = "What you receive";
export const OBLIGATIONS_OTHERS_HEADING = "What the other parties owe";
export const OBLIGATIONS_UNCLEAR_HEADING = obligationOwnerLabel(null);

/** The line above the groups naming whose view they take. */
export function obligationGroupsNote(party: string): string {
  return `Grouped by the party you confirmed: ${party}.`;
}

/**
 * A report's obligations grouped for the party the person confirmed (`party`, already checked
 * against the latest analysis's parties): "What you deliver" (stored owner exactly `party`), "What
 * you receive" (one other named party) or "What the other parties owe" (one sub-list per party, in
 * the report's `parties` order), then "Unclear who owes this" (stored as Unclear, not attributed,
 * or naming `party` with different spacing). Each group appears only when it has obligations, and
 * every listed obligation is in exactly one, in list order. Returns null when the page and briefs
 * keep the flat list: no party, a report stored before attributions, or no listed obligations.
 * The page (`ObligationsSource`) and the briefs (`obligationsSection`) share it.
 */
export function groupObligationsByParty(
  report: unknown,
  party: string | null | undefined,
): ObligationGroup[] | null {
  if (typeof party !== "string" || !party || !recordsObligationOwners(report)) return null;
  const listed = isObject(report) && Array.isArray(report.obligations) ? report.obligations : [];
  const deliver: ListedObligation[] = [];
  const unclear: ListedObligation[] = [];
  const owed = new Map<string, ListedObligation[]>();
  let count = 0;
  listed.forEach((item: unknown, index) => {
    if (typeof item !== "string" || !item.trim()) return;
    count += 1;
    const entry = { item, index };
    const owner = storedObligationOwner(report, item);
    if (owner === party) deliver.push(entry);
    // The same name with other spacing is not another party, nor exactly the confirmed one.
    else if (typeof owner === "string" && owner.trim() !== party) {
      owed.set(owner, [...(owed.get(owner) ?? []), entry]);
    } else unclear.push(entry);
  });
  if (!count) return null;

  const parties = strings(isObject(report) ? report.parties : undefined);
  const others = [...owed.keys()].sort(
    (a, b) => parties.indexOf(a) - parties.indexOf(b),
  );
  const groups: ObligationGroup[] = [];
  if (deliver.length) {
    groups.push({
      key: "deliver",
      heading: OBLIGATIONS_DELIVER_HEADING,
      ownerLine: null,
      lists: [{ heading: null, items: deliver }],
    });
  }
  if (others.length === 1) {
    const [other] = others as [string];
    groups.push({
      key: "receive",
      heading: OBLIGATIONS_RECEIVE_HEADING,
      ownerLine: obligationOwnerLabel(other),
      lists: [{ heading: null, items: owed.get(other)! }],
    });
  } else if (others.length > 1) {
    groups.push({
      key: "others",
      heading: OBLIGATIONS_OTHERS_HEADING,
      ownerLine: null,
      lists: others.map((other) => ({
        heading: obligationOwnerLabel(other),
        items: owed.get(other)!,
      })),
    });
  }
  if (unclear.length) {
    groups.push({
      key: "unclear",
      heading: OBLIGATIONS_UNCLEAR_HEADING,
      ownerLine: null,
      lists: [{ heading: null, items: unclear }],
    });
  }
  return groups;
}
