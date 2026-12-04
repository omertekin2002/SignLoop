// Dependency-free so the server (analysis, sources) and the page and briefs can share it.
import { namedFirst, termOwnersOf, wholeWordIndex, type TermClaim } from "@/lib/party-terms";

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

export { wholeWordIndex };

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
 * The words each `obligation_evidence` entry claims for a party, so other checks (who pays whom,
 * `lib/payment-parties.ts`) see every term the analysis claims.
 */
export function obligationTermClaims(evidence: unknown): TermClaim[] {
  return (Array.isArray(evidence) ? evidence.filter(isObject) : []).map((claim) => ({
    party: claimedOwner(claim),
    term: claimedTerm(claim),
  }));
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
 * 5. those words are never claimed for two different parties in the analysis (obligations, and
 *    `otherClaims`: the payment's, every fee's and every penalty's who-pays claims, and every exit
 *    right's holder claim).
 *
 * Anything else is Unclear. The rules can only turn a party into Unclear, never into another party.
 * Returns one entry per distinct obligation, in list order.
 */
export function attributeObligationsFrom({
  obligations,
  parties,
  claims,
  quoteOf,
  otherClaims = [],
}: {
  obligations: readonly string[];
  parties: readonly string[];
  /** Every claim in the analysis, about any obligation. */
  claims: readonly OwnerClaim[];
  /** The verified quotation of the clause stating an obligation, or null. */
  quoteOf: (obligation: string) => string | null;
  /** Every other claim in the analysis that some words name a party (who pays what). */
  otherClaims?: readonly TermClaim[];
}): ObligationAttribution[] {
  // Which parties each normalized term is claimed for, across the whole analysis.
  const termOwners = termOwnersOf([
    ...claims.map((claim) => ({ party: claimedOwner(claim), term: claimedTerm(claim) })),
    ...otherClaims,
  ]);

  const owe = (obligation: string): string | null => {
    const quote = quoteOf(obligation);
    if (!quote) return null;
    const about = claims.filter((claim) => claim.obligation === obligation);
    const owners = new Set(
      about.map(claimedOwner).filter((owner) => owner !== undefined),
    );
    if (owners.size !== 1) return null;
    const [owner] = [...owners];
    if (owner === null || owner === undefined) return null;
    // The words naming the party: the first claim for this obligation that gives some.
    const term = about.map(claimedTerm).find((value) => value !== null);
    if (!term) return null;
    // (The term's own obligation claims all name `owner`, checked above; words also claimed for
    // another party elsewhere are refused by `namedFirst`.)
    return namedFirst({ quote, party: owner, term, parties, termOwners }) ? owner : null;
  };

  return [...new Set(obligations)].map((obligation) => ({
    obligation,
    owed_by: owe(obligation),
  }));
}

/**
 * `attributeObligationsFrom` for a report whose obligation quotations are verified: its
 * `obligation_evidence` entries are the claims and its `obligation_citations` the quotations.
 * `otherClaims` are the words the rest of the analysis claims for a party (who pays what).
 */
export function attributeObligations(
  result: {
    obligations?: unknown;
    parties?: unknown;
    obligation_evidence?: unknown;
    obligation_citations?: unknown;
  },
  otherClaims: readonly TermClaim[] = [],
): ObligationAttribution[] {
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
    otherClaims,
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
 * The parties a report lists besides the confirmed `party`, each once, in `parties` order, or null
 * when the report's own `parties` does not list `party` exactly (an older analysis may name the
 * same side differently). A listed name differing from `party` only in spacing counts as another
 * party here. "What you receive" and "the other side" are used only when this has exactly one
 * entry; the obligation groups and "Your side" share it, so they always agree.
 */
export function otherListedParties(report: unknown, party: string): string[] | null {
  const parties = [...new Set(strings(isObject(report) ? report.parties : undefined))];
  return parties.includes(party) ? parties.filter((other) => other !== party) : null;
}

/**
 * A report's obligations grouped for the party the person confirmed (`party`): "What you deliver"
 * (stored owner exactly `party`), "What you receive" (the report lists exactly one party besides
 * `party`, `otherListedParties`) or "What the other parties owe" (one sub-list per owing party,
 * in the report's `parties` order), then "Unclear who owes this" (stored as Unclear, not attributed,
 * or naming `party` with different spacing). Each group appears only when it has obligations, and
 * every listed obligation is in exactly one, in list order. Returns null when the page and briefs
 * keep the flat list: no party, a report whose own `parties` does not list `party` exactly (an
 * earlier analysis naming the side differently), a report stored before attributions, or no listed
 * obligations. The page (`ObligationsSource`) and the briefs (`obligationsSection`) share it.
 */
export function groupObligationsByParty(
  report: unknown,
  party: string | null | undefined,
): ObligationGroup[] | null {
  if (typeof party !== "string" || !party || !recordsObligationOwners(report)) return null;
  const otherParties = otherListedParties(report, party);
  if (!otherParties) return null;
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
  if (others.length === 1 && otherParties.length === 1) {
    const [other] = others as [string];
    groups.push({
      key: "receive",
      heading: OBLIGATIONS_RECEIVE_HEADING,
      ownerLine: obligationOwnerLabel(other),
      lists: [{ heading: null, items: owed.get(other)! }],
    });
  } else if (others.length) {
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
