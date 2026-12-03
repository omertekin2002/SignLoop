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

/**
 * Who pays one extra fee to whom, as stored in `summary.payments.fee_parties`: the fee's exact text
 * and the `parties` entries the analysis read from that fee's verified quotation, or null.
 */
export type FeeParties = PaymentParties & { fee: string };

/**
 * The `summary.payments` key holding one `FeeParties` per fee with a verified quotation, derived on
 * the server and never taken from the model.
 */
export const FEE_PARTIES = "fee_parties";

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

/** A report's `summary.payments` group, or null. */
const paymentsOf = (report: unknown): Record<string, unknown> | null => {
  const summary = isObject(report) && isObject(report.summary) ? report.summary : null;
  return summary && isObject(summary.payments) ? summary.payments : null;
};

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

/** The words a who-pays claim (`PaymentClaim`) names each party by, for the term-ownership check. */
export function paymentTermClaims(claim: unknown): TermClaim[] {
  if (!isObject(claim)) return [];
  return [
    { party: claim.paid_by, term: claim.paid_by_term },
    { party: claim.paid_to, term: claim.paid_to_term },
  ];
}

/** The words every fee quotation proposal (`summary.payments.fee_evidence`) claims for a party. */
export function feeTermClaims(feeEvidence: unknown): TermClaim[] {
  return Array.isArray(feeEvidence) ? feeEvidence.flatMap(paymentTermClaims) : [];
}

/**
 * Who pays each extra fee to whom: `paymentPartiesFrom` run on each fee's verified quotation and the
 * claim on the very proposal that verified it, one entry per distinct fee in the order given. A fee
 * without a verified quotation must not be passed: it gets no entry, never an unclear one.
 * `otherClaims` holds every term claim in the analysis (obligations, the payment and every fee), so
 * words claimed for two parties anywhere are not trusted on any fee.
 */
export function feePartiesFrom({
  fees,
  parties,
  otherClaims = [],
}: {
  /** Each fee with a verified quotation (`quote`) and the proposal that verified it (`claim`). */
  fees: readonly { fee: string; quote: string; claim: unknown }[];
  parties: readonly string[];
  otherClaims?: readonly TermClaim[];
}): FeeParties[] {
  const seen = new Set<string>();
  return fees.flatMap(({ fee, quote, claim }) => {
    if (seen.has(fee)) return [];
    seen.add(fee);
    return [{ fee, ...paymentPartiesFrom({ quote, parties, claim, otherClaims }) }];
  });
}

/**
 * `paymentPartiesFrom` for a report: its stated payment's claim (`summary.payments.payment_evidence`)
 * and verified quotation (`summary.payments.payment_citation`), its `parties`, and the words its
 * obligations (`obligation_evidence`) and extra fees (`fee_evidence`) claim. An unstated payment is
 * always unclear.
 */
export function paymentParties({
  payments,
  parties,
  obligation_evidence,
  fee_evidence,
}: {
  /** The payment group, holding the model's `payment_evidence` and the verified `payment_citation`. */
  payments: unknown;
  parties: unknown;
  obligation_evidence?: unknown;
  /** The model's fee quotation proposals, whose who-pays claims count as claimed words too. */
  fee_evidence?: unknown;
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
 * Who a stored report says pays the extra fee with exactly this text: its parties, null when the
 * report records fee parties but none for this fee (it had no verified quotation), or undefined
 * when the report records none at all (analysed before `fee_parties` existed). Like
 * `storedPaymentParties`, a party the report does not list is null, and so is a payee without a
 * payer or equal to it.
 */
export function storedFeeParties(
  report: unknown,
  fee: unknown,
): PaymentParties | null | undefined {
  const payments = paymentsOf(report);
  if (!payments || !Array.isArray(payments[FEE_PARTIES])) return undefined;
  if (typeof fee !== "string") return null;
  const entry = (payments[FEE_PARTIES] as unknown[]).find(
    (candidate) => isObject(candidate) && candidate.fee === fee,
  );
  if (!isObject(entry)) return null;
  return sanitizedParties(entry, strings(isObject(report) ? report.parties : undefined));
}

/**
 * The "who pays" line under one extra fee on the page and in both briefs, in `paymentPartiesLabel`'s
 * wording, or null when none shows: a report stored before `fee_parties`, or a fee without a
 * verified quotation.
 */
export function feePartiesLine(
  report: unknown,
  fee: unknown,
  party: string | null | undefined = null,
): string | null {
  const stored = storedFeeParties(report, fee);
  return stored ? paymentPartiesLabel(stored, party) : null;
}

/** Whether any listed extra fee of a stored report shows a "who pays" line (`feePartiesLine`). */
export function anyFeePartiesLine(report: unknown): boolean {
  const fees = paymentsOf(report)?.fees;
  return strings(fees).some((fee) => feePartiesLine(report, fee) !== null);
}

/**
 * Where "Payments and fees" shows `PAYMENT_PARTIES_NOTE`, once: with the payment's "who pays" line
 * when it shows, otherwise with the fees when any fee shows one, otherwise nowhere.
 */
export function paymentPartiesNotePlacement(report: unknown): "payment" | "fees" | null {
  if (paymentPartiesLine(report) !== null) return "payment";
  return anyFeePartiesLine(report) ? "fees" : null;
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
