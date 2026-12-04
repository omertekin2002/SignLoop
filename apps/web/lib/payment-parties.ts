// Dependency-free so the server (analysis, sources) and the page and briefs can share it.
import { isPaymentStated } from "@/lib/payment";
import { LISTED_FEES, LISTED_PENALTIES } from "@/lib/listed-citations";
import { obligationTermClaims } from "@/lib/obligation-attribution";
import { exitRightTermClaims } from "@/lib/exit-rights";
import {
  namedFirst,
  normalizedTerm,
  otherPartyTerms,
  termOwnersOf,
  wholeWordIndex,
  wholeWordMatches,
  type TermClaim,
} from "@/lib/party-terms";

/**
 * Who pays whom on a report's stated payment, as stored in its `payment_parties`: the exact
 * `parties` entries the analysis read from the payment's verified quotation, or null for unclear.
 * A payee is only ever recorded with a payer.
 */
export type PaymentParties = {
  paid_by: string | null;
  paid_to: string | null;
};

/**
 * What the model claims about who pays whom, on `summary.payments.payment_evidence`: the payer
 * (`paid_by`, an exact `parties` entry, or null for passive wording, a joint payment or an unclear
 * clause) and payee (`paid_to`, likewise), each with the words in the quotation naming that party
 * (`paid_by_term`, `paid_to_term`, e.g. "The Client" and "the Provider").
 */
export type PaymentClaim = {
  paid_by?: unknown;
  paid_by_term?: unknown;
  paid_to?: unknown;
  paid_to_term?: unknown;
};

/** The report key holding `PaymentParties`, derived on the server and never taken from the model. */
export const PAYMENT_PARTIES = "payment_parties";

/**
 * Who pays one extra fee to whom, as stored in `summary.payments.fee_parties`: the fee's exact text
 * and the `parties` entries the analysis read from that fee's verified quotation, or null.
 */
export type FeeParties = PaymentParties & { fee: string };

/**
 * Who pays one cancellation penalty to whom, as stored in `summary.cancellation.penalty_parties`:
 * the penalty's exact text and the `parties` entries read from its verified quotation, or null.
 */
export type PenaltyParties = PaymentParties & { penalty: string };

/**
 * The `summary.payments` key holding one `FeeParties` per fee with a verified quotation, derived on
 * the server and never taken from the model.
 */
export const FEE_PARTIES = "fee_parties";

/**
 * The `summary.cancellation` key holding one `PenaltyParties` per penalty with a verified quotation,
 * derived on the server and never taken from the model.
 */
export const PENALTY_PARTIES = "penalty_parties";

/**
 * A cited list whose items each say who pays them (`listedPartiesFrom`): the extra fees and the
 * cancellation penalties. Each item's who-pays claim rides on its quotation proposal.
 */
export type PaidListedFact = typeof LISTED_FEES | typeof LISTED_PENALTIES;

/** The key, beside the list in its `summary` group, holding who pays each item of a `PaidListedFact`. */
export function listedPartiesKey(fact: PaidListedFact): typeof FEE_PARTIES | typeof PENALTY_PARTIES {
  return fact.item === LISTED_FEES.item ? FEE_PARTIES : PENALTY_PARTIES;
}

const UNCLEAR: PaymentParties = { paid_by: null, paid_to: null };

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

const sanitizedParties = (
  stored: Record<string, unknown>,
  parties: readonly string[],
): PaymentParties => {
  const listed = (value: unknown) =>
    typeof value === "string" && parties.includes(value) ? value : null;
  const paidBy = listed(stored.paid_by);
  const paidTo = paidBy ? listed(stored.paid_to) : null;
  return { paid_by: paidBy, paid_to: paidTo === paidBy ? null : paidTo };
};

/** A report's `summary` group (`payments`, `cancellation`), or null. */
const summaryGroupOf = (report: unknown, group: string): Record<string, unknown> | null => {
  const summary = isObject(report) && isObject(report.summary) ? report.summary : null;
  return summary && isObject(summary[group]) ? summary[group] : null;
};

/** A report's `summary.payments` group, or null. */
const paymentsOf = (report: unknown) => summaryGroupOf(report, "payments");

const PRECEDED_BY_RECIPIENT_PREPOSITION =
  /\b(?:to|into|toward|towards|in\s+favou?r\s+of|for\s+the\s+(?:benefit|account)\s+of)\s+(?:the\s+)?$/iu;

const PRECEDED_BY_PREPOSITION =
  /\b(?:to|for|from|of|by|into|onto|toward|towards|under|with|without|against|between|through|via|on|upon|at|in|over|per)\s+(?:the\s+)?$/iu;

const STARTS_WITH_PREPOSITION =
  /^(?:to|for|from|of|by|into|onto|toward|towards|under|with|without|against|between|through|via|on|upon|at|in|over|per)\b/iu;

const FOLLOWED_BY_POSSESSIVE = /^(?:['’]s(?![\p{L}\p{N}_])|['’](?=\s|$|[,.;:!?]))/u;

const SAFE_PAYER_ADVERBS =
  "(?:(?:also|directly|forthwith|hereby|immediately|personally|promptly|solely|then|thereafter|timely)\\s+)*";

const PAYMENT_RESPONSIBILITY_AFTER =
  "(?:to\\s+(?:pay|reimburse|remit)|for\\s+(?:paying|reimbursing|remitting|payment\\s+of|reimbursement\\s+of))(?![\\p{L}\\p{N}_])";

const ACTIVE_PAYER_AFTER = new RegExp(
  `^(?:\\s*\\([^()]{1,40}\\))?\\s+${SAFE_PAYER_ADVERBS}(?:` +
    `(?:(?:shall|will|must|may)\\s+${SAFE_PAYER_ADVERBS}` +
    `|(?:(?:shall|will|must)\\s+${SAFE_PAYER_ADVERBS})?(?:agrees?|undertakes?|promises?|covenants?)\\s+to\\s+${SAFE_PAYER_ADVERBS}` +
    `|(?:is|are|(?:shall|will|must)\\s+${SAFE_PAYER_ADVERBS}be)\\s+(?:obligated|obliged|required)\\s+to\\s+${SAFE_PAYER_ADVERBS}` +
    `|(?:has|have|had)\\s+to\\s+${SAFE_PAYER_ADVERBS})?` +
    `(?:(?:pay|pays|reimburse|reimburses|remit|remits|forfeit|forfeits|incur|incurs)(?![\\p{L}\\p{N}_])` +
    `|(?:owe|owes)(?![\\p{L}\\p{N}_])(?!\\s+(?:no|nothing|zero)(?![\\p{L}\\p{N}_])))` +
    `|(?:is|are|becomes?|remains?|(?:shall|will|must|may)\\s+${SAFE_PAYER_ADVERBS}(?:be|become|remain))\\s+${SAFE_PAYER_ADVERBS}` +
    `(?:(?:fully\\s+|financially\\s+)?(?:liable|responsible)\\s+${PAYMENT_RESPONSIBILITY_AFTER}` +
    `|(?:charged(?!\\s+with(?![\\p{L}\\p{N}_]))|billed|assessed|invoiced)(?![\\p{L}\\p{N}_]))` +
    `)`,
  "iu",
);

const PASSIVE_PAYER_BEFORE =
  /(?:^|[\s,(])(?<!\b(?:not|never)\s+(?:be\s+)?)(?:(?:paid|payable|borne|owed|reimbursed|reimbursable|remitted|covered|settled|incurred|funded|forfeited)\b(?:(?!\b(?:and|or|but|if|when|upon|after|before|unless|until|of|from|invoice|invoiced|issued|charged|collected|requested|request|notice|demand|billing|termination|cancellation|breach|default|delivery|approval|receipt|sent|set|determined|calculated|provided|specified|assessed|billed|received)\b)[^.;:!?]){0,60}\bby|(?:due|owed|payable|collectible|recoverable)\b(?:(?!\b(?:and|or|but|if|when|upon|after|before|unless|until|of|from|invoice|invoiced|issued|charged|collected|requested|request|notice|demand|billing|termination|cancellation|breach|default|delivery|approval|receipt|sent|set|determined|calculated|provided|specified|assessed|billed|received)\b)[^.;:!?]){0,60}\b(?:by|from))\s+(?:the\s+)?$/iu;

/**
 * Whether `quote` uses `payerTerm` in a payer role (active subject of a payment/liability clause or
 * passive `by`/`from` payer agent), rather than as a recipient ("payable to the Provider"),
 * invoicer ("the Provider may charge"), or possessive modifier.
 */
function supportsPayerRole(
  quote: string,
  payerTerm: string,
  firstMatch: { index: number; end: number },
): boolean {
  if (STARTS_WITH_PREPOSITION.test(payerTerm.trim())) return false;
  if (PRECEDED_BY_RECIPIENT_PREPOSITION.test(quote.slice(0, firstMatch.index))) return false;
  return wholeWordMatches(quote, payerTerm).some((match) => {
    const before = quote.slice(0, match.index);
    const after = quote.slice(match.end);
    if (FOLLOWED_BY_POSSESSIVE.test(after)) return false;
    if (PASSIVE_PAYER_BEFORE.test(before)) return true;
    return !PRECEDED_BY_PREPOSITION.test(before) && ACTIVE_PAYER_AFTER.test(after);
  });
}

const DIRECT_PAYEE_BEFORE =
  /(?<!\b(?:not|never|without)\s+)\b(?:pay|pays|paying|reimburse|reimburses|reimbursing|remit|remits|remitting|owe|owes|compensate|compensates)\s+(?:(?:also|directly|forthwith|immediately|promptly)\s+)?(?:the\s+)?$/iu;

const RECIPIENT_PAYEE_BEFORE =
  /(?:^|[\s,(])(?<!\b(?:not|never|no|without)\s+(?:be\s+)?)(?:pay|pays|paid|payable|reimburse|reimburses|reimbursed|reimbursable|remit|remits|remitted|owe|owes|owed|compensate|compensates|payment)\b(?:(?!\b(?:if|unless|when|upon|without|not|never|no|rather\s+than|instead\s+of|except|other\s+than|due\s+to|subject|prior|according|pursuant|compared|relative|related|attributable|notice|deliver|delivers|delivered|delivery|return|returns|returned|send|sends|sent|submit|submits|submitted|report|reports|reported|provide|provides|provided|give|gives|given)\b)[^.;:!?]){0,80}\b(?:to|in\s+favou?r\s+of|for\s+the\s+(?:benefit|account)\s+of)\s+(?:the\s+)?$/iu;

/**
 * Whether `quote` uses `payeeTerm` after `payerEnd` in a recipient role (direct object of a
 * payment verb like "pay the Provider", or recipient preposition like "pay 100 GBP to the
 * Provider"), rather than a non-payee mention ("without reimbursement from the Provider",
 * "upon written notice to the Provider", or possessive modifiers).
 */
function supportsPayeeRole(quote: string, payeeTerm: string, payerEnd: number): boolean {
  if (STARTS_WITH_PREPOSITION.test(payeeTerm.trim())) return false;
  return wholeWordMatches(quote, payeeTerm)
    .filter((match) => match.index >= payerEnd)
    .some((match) => {
      const before = quote.slice(0, match.index);
      const after = quote.slice(match.end);
      if (FOLLOWED_BY_POSSESSIVE.test(after)) return false;
      return DIRECT_PAYEE_BEFORE.test(before) || RECIPIENT_PAYEE_BEFORE.test(before);
    });
}

/**
 * Decides who pays whom from the model's claim, keeping a party only when the verified quotation
 * of the payment clause supports it. The payer (`paid_by`) is kept only when:
 *
 * 1. the payment is stated and has a verified quotation (`quote`; the caller passes null otherwise);
 * 2. the claim names exactly one `parties` entry and the words naming it (`paid_by_term`);
 * 3. those words appear in the quotation as whole words, no other party's name or words claimed
 *    for another party come before them, within them, or join them in a compound subject ("The
 *    Client and the Provider shall share…"), and the same words are never claimed for another
 *    party anywhere in the analysis (`otherClaims`, obligations included) — `namedFirst`;
 * 4. the quotation uses those words in a payer role (not as a passive payee like "payable to the
 *    Provider", an invoicer, or a possessive modifier) — `supportsPayerRole`.
 *
 * The payee (`paid_to`) is kept only when the payer is, it is a different `parties` entry, its
 * words appear as whole words after the payer's in a recipient role (`supportsPayeeRole`) and are
 * claimed for no other party, and no third party (by name or claimed words) is named anywhere in
 * the quotation.
 *
 * Anything else is null. A failed check can only turn a party into null, never into another party.
 */
export function paymentPartiesFrom({
  quote,
  parties,
  claim,
  otherClaims = [],
}: {
  /** The verified quotation of the stated payment's clause, or null. */
  quote: string | null;
  parties: readonly string[];
  claim: unknown;
  /** Every other claim in the analysis that some words name a party (obligations' `owed_by_term`). */
  otherClaims?: readonly TermClaim[];
}): PaymentParties {
  if (!quote || !isObject(claim)) return UNCLEAR;
  const payer = text(claim.paid_by);
  const payerTerm = text(claim.paid_by_term);
  const payee = text(claim.paid_to);
  const payeeTerm = text(claim.paid_to_term);
  if (!payer || !payerTerm) return UNCLEAR;
  const termOwners = termOwnersOf([
    ...otherClaims,
    { party: payer, term: payerTerm },
    { party: payee, term: payeeTerm },
  ]);
  const payerMatch = namedFirst({
    quote,
    party: payer,
    term: payerTerm,
    parties,
    termOwners,
  });
  if (!payerMatch || !supportsPayerRole(quote, payerTerm, payerMatch)) return UNCLEAR;
  const paidBy = { paid_by: payer, paid_to: null };

  if (!payee || !payeeTerm || payee === payer || !parties.includes(payee)) return paidBy;
  const payeeClaimedFor = termOwners.get(normalizedTerm(payeeTerm));
  if (payeeClaimedFor && payeeClaimedFor.size > 1) return paidBy;
  // The payee's words must not name the payer too.
  if (
    wholeWordIndex(payeeTerm, payer) >= 0 ||
    wholeWordIndex(payeeTerm, payerTerm) >= 0
  )
    return paidBy;
  if (!supportsPayeeRole(quote, payeeTerm, payerMatch.end)) return paidBy;
  // A third party named anywhere in the quotation leaves the payee unclear.
  if (
    otherPartyTerms([payer, payee], parties, termOwners).some(
      (other) => wholeWordIndex(quote, other) >= 0,
    )
  )
    return paidBy;
  return { paid_by: payer, paid_to: payee };
}

/** The words a who-pays claim (`PaymentClaim`) names each party by, for the term-ownership check. */
export function paymentTermClaims(claim: unknown): TermClaim[] {
  if (!isObject(claim)) return [];
  return [
    { party: claim.paid_by, term: claim.paid_by_term },
    { party: claim.paid_to, term: claim.paid_to_term },
  ];
}

/**
 * The words every quotation proposal of a cited list claims for a party (`paid_by_term`,
 * `paid_to_term`): `summary.payments.fee_evidence` or `summary.cancellation.penalty_evidence`.
 */
function listedTermClaims(evidence: unknown): TermClaim[] {
  return Array.isArray(evidence) ? evidence.flatMap(paymentTermClaims) : [];
}

/** The words every fee quotation proposal (`summary.payments.fee_evidence`) claims for a party. */
export const feeTermClaims = listedTermClaims;

/**
 * The words every penalty quotation proposal (`summary.cancellation.penalty_evidence`) claims for a
 * party.
 */
export const penaltyTermClaims = listedTermClaims;

/**
 * Who pays each item of a cited list (each extra fee, each cancellation penalty) to whom:
 * `paymentPartiesFrom` run on each item's verified quotation and the claim on the very proposal that
 * verified it, one entry per distinct item in the order given, keyed by the list's item key (`fee`,
 * `penalty`). An item without a verified quotation must not be passed: it gets no entry, never an
 * unclear one. `otherClaims` holds every term claim in the analysis (obligations, the payment, every
 * fee, every penalty and every exit right), so words claimed for two parties anywhere are not trusted on any item.
 */
export function listedPartiesFrom<F extends PaidListedFact>({
  fact,
  items,
  parties,
  otherClaims = [],
}: {
  fact: F;
  /** Each item with a verified quotation (`quote`) and the proposal that verified it (`claim`). */
  items: readonly { item: string; quote: string; claim: unknown }[];
  parties: readonly string[];
  otherClaims?: readonly TermClaim[];
}): (PaymentParties & Record<F["item"], string>)[] {
  const seen = new Set<string>();
  return items.flatMap(({ item, quote, claim }) => {
    if (seen.has(item)) return [];
    seen.add(item);
    return [
      {
        [fact.item]: item,
        ...paymentPartiesFrom({ quote, parties, claim, otherClaims }),
      } as PaymentParties & Record<F["item"], string>,
    ];
  });
}

/**
 * `paymentPartiesFrom` for a report: its stated payment's claim (`summary.payments.payment_evidence`)
 * and verified quotation (`summary.payments.payment_citation`), its `parties`, and the words its
 * obligations (`obligation_evidence`), extra fees (`fee_evidence`), cancellation penalties
 * (`penalty_evidence`) and exit rights (`exit_right_evidence`) claim. An unstated payment is always
 * unclear.
 */
export function paymentParties({
  payments,
  parties,
  obligation_evidence,
  fee_evidence,
  penalty_evidence,
  exit_right_evidence,
}: {
  /** The payment group, holding the model's `payment_evidence` and the verified `payment_citation`. */
  payments: unknown;
  parties: unknown;
  obligation_evidence?: unknown;
  /** The model's fee quotation proposals, whose who-pays claims count as claimed words too. */
  fee_evidence?: unknown;
  /** The model's penalty quotation proposals, whose who-pays claims count as claimed words too. */
  penalty_evidence?: unknown;
  /** The model's exit-right quotation proposals, whose holder claims count as claimed words too. */
  exit_right_evidence?: unknown;
}): PaymentParties {
  if (!isObject(payments) || !isPaymentStated(payments)) return UNCLEAR;
  const citation = payments.payment_citation;
  const quote =
    isObject(citation) && citation.status === "verified" ? text(citation.quote) : null;
  return paymentPartiesFrom({
    quote,
    parties: strings(parties),
    claim: payments.payment_evidence,
    otherClaims: [
      ...obligationTermClaims(obligation_evidence),
      ...feeTermClaims(fee_evidence),
      ...penaltyTermClaims(penalty_evidence),
      ...exitRightTermClaims(exit_right_evidence),
    ],
  });
}

/**
 * Who a stored report says pays whom, or undefined when it records nothing (analysed before this
 * existed), so the page and briefs keep their earlier wording. A party the report does not list
 * is null, and so is a payee without a payer or equal to it.
 */
export function storedPaymentParties(report: unknown): PaymentParties | undefined {
  if (!isObject(report) || !isObject(report[PAYMENT_PARTIES])) return undefined;
  return sanitizedParties(report[PAYMENT_PARTIES], strings(report.parties));
}

/**
 * Who a stored report says pays the item of a cited list (`PaidListedFact`) with exactly this text:
 * its parties, null when the report records parties for that list but none for this item (it had
 * no verified quotation), or undefined when the report records none at all (analysed before
 * `fee_parties` or `penalty_parties` existed). Like `storedPaymentParties`, a party the report does
 * not list is null, and so is a payee without a payer or equal to it.
 */
export function storedListedParties(
  fact: PaidListedFact,
  report: unknown,
  item: unknown,
): PaymentParties | null | undefined {
  const container = summaryGroupOf(report, fact.group);
  const stored = container?.[listedPartiesKey(fact)];
  if (!Array.isArray(stored)) return undefined;
  if (typeof item !== "string") return null;
  const entry = stored.find(
    (candidate) => isObject(candidate) && candidate[fact.item] === item,
  );
  if (!isObject(entry)) return null;
  return sanitizedParties(entry, strings(isObject(report) ? report.parties : undefined));
}

/**
 * The "who pays" line under one item of a cited list (an extra fee, a cancellation penalty) on the
 * page and in both briefs, in `paymentPartiesLabel`'s wording, or null when none shows: a report
 * stored before that list's parties, or an item without a verified quotation.
 */
export function listedPartiesLine(
  fact: PaidListedFact,
  report: unknown,
  item: unknown,
  party: string | null | undefined = null,
): string | null {
  const stored = storedListedParties(fact, report, item);
  return stored ? paymentPartiesLabel(stored, party) : null;
}

/** Whether any listed item of a stored report's cited list shows a "who pays" line. */
export function anyListedPartiesLine(fact: PaidListedFact, report: unknown): boolean {
  const items = summaryGroupOf(report, fact.group)?.[fact.list];
  return strings(items).some((item) => listedPartiesLine(fact, report, item) !== null);
}

/**
 * Where "Payments and fees" shows `PAYMENT_PARTIES_NOTE`, once: with the payment's "who pays" line
 * when it shows, otherwise with the fees when any fee shows one, otherwise nowhere.
 */
export function paymentPartiesNotePlacement(report: unknown): "payment" | "fees" | null {
  if (paymentPartiesLine(report) !== null) return "payment";
  return anyListedPartiesLine(LISTED_FEES, report) ? "fees" : null;
}

/**
 * The page's and the briefs' label for who pays whom. Without a confirmed `party`: "Paid by
 * ‹payer› to ‹payee›", "Paid by ‹payer›", or "Unclear who pays this". With the confirmed party
 * (already checked against the latest analysis's parties): "You pay ‹payee›" or "You pay this" when
 * it is the payer, and "‹payer› pays you" when it is the payee. A payee is never inferred.
 */
export function paymentPartiesLabel(
  { paid_by: payer, paid_to: payee }: PaymentParties,
  party: string | null | undefined = null,
): string {
  if (!payer) return "Unclear who pays this";
  const you = typeof party === "string" && party ? party : null;
  if (you && payer === you) return payee ? `You pay ${payee}` : "You pay this";
  if (you && payee === you) return `${payer} pays you`;
  return payee ? `Paid by ${payer} to ${payee}` : `Paid by ${payer}`;
}

/**
 * The "who pays" line for a stored report's payment, or null when the page and briefs show none: a
 * report stored before `payment_parties` existed, or a payment that is not stated.
 */
export function paymentPartiesLine(
  report: unknown,
  party: string | null | undefined = null,
): string | null {
  const stored = storedPaymentParties(report);
  if (!stored) return null;
  const payments = paymentsOf(report);
  if (!payments || !isPaymentStated(payments)) return null;
  return paymentPartiesLabel(stored, party);
}

/** The line explaining the label, shown once with it. */
export const PAYMENT_PARTIES_NOTE =
  "Who pays is this analysis's reading of the quoted clause; check it against the quotation.";
