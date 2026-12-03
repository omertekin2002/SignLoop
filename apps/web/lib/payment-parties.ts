// Dependency-free so the server (analysis, sources) and the page and briefs can share it.
import { isPaymentStated } from "@/lib/payment";
import { obligationTermClaims } from "@/lib/obligation-attribution";
import {
  namedFirst,
  normalizedTerm,
  otherPartyTerms,
  termOwnersOf,
  wholeWordIndex,
  wholeWordMatch,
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

const UNCLEAR: PaymentParties = { paid_by: null, paid_to: null };

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

/**
 * Decides who pays whom from the model's claim, keeping a party only when the verified quotation
 * of the payment clause supports it. The payer (`paid_by`) is kept only when:
 *
 * 1. the payment is stated and has a verified quotation (`quote`; the caller passes null otherwise);
 * 2. the claim names exactly one `parties` entry and the words naming it (`paid_by_term`);
 * 3. those words appear in the quotation as whole words, no other party's name or words claimed
 *    for another party come before them, within them, or join them in a compound subject ("The
 *    Client and the Provider shall share…"), and the same words are never claimed for another
 *    party anywhere in the analysis (`otherClaims`, obligations included) — `namedFirst`.
 *
 * The payee (`paid_to`) is kept only when the payer is, it is a different `parties` entry, its
 * words appear as whole words after the payer's in the quotation and are claimed for no other
 * party, and no third party (by name or claimed words) is named anywhere in the quotation.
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
  if (!payerMatch) return UNCLEAR;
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
  if (!wholeWordMatch(quote.slice(payerMatch.end), payeeTerm)) return paidBy;
  // A third party named anywhere in the quotation leaves the payee unclear.
  if (
    otherPartyTerms([payer, payee], parties, termOwners).some(
      (other) => wholeWordIndex(quote, other) >= 0,
    )
  )
    return paidBy;
  return { paid_by: payer, paid_to: payee };
}

/**
 * `paymentPartiesFrom` for a report: its stated payment's claim (`summary.payments.payment_evidence`)
 * and verified quotation (`summary.payments.payment_citation`), its `parties`, and the words its
 * obligations claim (`obligation_evidence`). An unstated payment is always unclear.
 */
export function paymentParties({
  payments,
  parties,
  obligation_evidence,
}: {
  /** The payment group, holding the model's `payment_evidence` and the verified `payment_citation`. */
  payments: unknown;
  parties: unknown;
  obligation_evidence?: unknown;
}): PaymentParties {
  if (!isObject(payments) || !isPaymentStated(payments)) return UNCLEAR;
  const citation = payments.payment_citation;
  const quote =
    isObject(citation) && citation.status === "verified" ? text(citation.quote) : null;
  return paymentPartiesFrom({
    quote,
    parties: strings(parties),
    claim: payments.payment_evidence,
    otherClaims: obligationTermClaims(obligation_evidence),
  });
}

/**
 * Who a stored report says pays whom, or undefined when it records nothing (analysed before this
 * existed), so the page and briefs keep their earlier wording. A party the report does not list
 * is null, and so is a payee without a payer or equal to it.
 */
export function storedPaymentParties(report: unknown): PaymentParties | undefined {
  if (!isObject(report) || !isObject(report[PAYMENT_PARTIES])) return undefined;
  const stored = report[PAYMENT_PARTIES];
  const parties = strings(report.parties);
  const listed = (value: unknown) =>
    typeof value === "string" && parties.includes(value) ? value : null;
  const paidBy = listed(stored.paid_by);
  const paidTo = paidBy ? listed(stored.paid_to) : null;
  return { paid_by: paidBy, paid_to: paidTo === paidBy ? null : paidTo };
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
  const summary = isObject(report) && isObject(report.summary) ? report.summary : null;
  const payments = summary && isObject(summary.payments) ? summary.payments : null;
  if (!payments || !isPaymentStated(payments)) return null;
  return paymentPartiesLabel(stored, party);
}

/** The line explaining the label, shown once with it. */
export const PAYMENT_PARTIES_NOTE =
  "Who pays is this analysis's reading of the quoted clause; check it against the quotation.";
