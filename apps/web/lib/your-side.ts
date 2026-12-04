// Pure: the contract page's "Your side" card and both briefs' "## Your side" section share it.
import { isPaymentStated } from "@/lib/payment";
import {
  LISTED_EXIT_RIGHTS,
  LISTED_FEES,
  LISTED_OBLIGATIONS,
  LISTED_PENALTIES,
  listedCitationRef,
  type ListedCitationRef,
} from "@/lib/listed-citations";
import {
  groupObligationsByParty,
  obligationOwnerLabel,
  recordsObligationOwners,
  storedObligationOwner,
} from "@/lib/obligation-attribution";
import {
  FEE_PARTIES,
  PAYMENT_PARTIES,
  PENALTY_PARTIES,
  paymentPartiesLabel,
  storedListedParties,
  storedPaymentParties,
  type PaidListedFact,
  type PaymentParties,
} from "@/lib/payment-parties";
import {
  EITHER_PARTY,
  EXIT_RIGHT_HOLDERS,
  exitRightHolderLabel,
  listedExitRights,
  storedExitRightHolder,
} from "@/lib/exit-rights";

/** The title of the card on the page and of the section in both briefs. */
export const YOUR_SIDE_HEADING = "Your side";

/** The reading note, shown once under the heading. */
export const YOUR_SIDE_NOTE =
  "Who owes, pays or holds each item is this analysis's reading of the quoted clause; check it against the quotation.";

/** The caution line for an analysis older than the contract or its context. */
export const YOUR_SIDE_STALE =
  "The contract or its context changed after this analysis.";

/** The caution line for an analysis with coverage or extraction warnings on the contract or its context. */
export const YOUR_SIDE_PARTIAL =
  "This analysis has coverage or extraction warnings for the contract or its context; your side may include more.";

/** The section of the page and the briefs where an item's own quotation (or its marker) is shown. */
export type YourSideSource =
  | "Payments and fees"
  | "Term, renewal and how it ends"
  | "Obligations in the contract";

/**
 * One item of the summary: the stored text it shows, a line saying who owes, pays or holds it (or
 * null), and the citation reference its quotation already has on the page and in the briefs.
 */
export type YourSideItem = {
  text: string;
  detail: string | null;
  ref: "payment" | ListedCitationRef;
  /** What the item is, numbered by `ref` for the quotation button's name, e.g. "fee 1". */
  noun: string;
  source: YourSideSource;
};

export type YourSideGroupKey =
  | "deliver"
  | "receive"
  | "others"
  | "pay"
  | "paid"
  | "exit"
  | "other-exit";

/**
 * One group of the summary: a heading, an optional line under it (who owes everything in it), and
 * its items, as one list (`heading: null`) or one sub-list per party.
 */
export type YourSideGroup = {
  key: YourSideGroupKey;
  heading: string;
  ownerLine: string | null;
  lists: { heading: string | null; items: YourSideItem[] }[];
};

export type YourSide = {
  party: string;
  /** Caution lines to show before anything else: `YOUR_SIDE_STALE`, `YOUR_SIDE_PARTIAL`. */
  cautions: string[];
  /** The groups that have items, in order. An empty group is left out, never shown as "none". */
  groups: YourSideGroup[];
  /** How many obligations, payments, fees, penalties and exit rights have an Unclear attribution. */
  unclear: number;
  /** The line naming `unclear`, or null when it is 0. */
  unclearLine: string | null;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const summaryGroup = (report: unknown, group: string): Record<string, unknown> =>
  isObject(report) && isObject(report.summary) && isObject(report.summary[group])
    ? report.summary[group]
    : {};

/** Whether a stored report records any attribution: who owes, pays or holds anything. */
export function recordsAttributions(report: unknown): boolean {
  return (
    recordsObligationOwners(report) ||
    (isObject(report) && isObject(report[PAYMENT_PARTIES])) ||
    Array.isArray(summaryGroup(report, LISTED_FEES.group)[FEE_PARTIES]) ||
    Array.isArray(summaryGroup(report, LISTED_PENALTIES.group)[PENALTY_PARTIES]) ||
    Array.isArray(summaryGroup(report, LISTED_EXIT_RIGHTS.group)[EXIT_RIGHT_HOLDERS])
  );
}

/** The line counting the Unclear items, singular or plural. */
export function yourSideUnclearLine(count: number): string | null {
  if (count <= 0) return null;
  return count === 1
    ? "1 item doesn't say clearly who owes, pays or holds it; see the sections below."
    : `${count} items don't say clearly who owes, pays or holds them; see the sections below.`;
}

/** The listed, non-blank items of a cited list, with their positions in the stored list. */
function listed(container: Record<string, unknown>, list: string) {
  const items = container[list];
  return Array.isArray(items)
    ? items.flatMap((item: unknown, index) =>
        typeof item === "string" && item.trim() ? [{ item, index }] : [],
      )
    : [];
}

/**
 * A cited "who pays" list's items (each extra fee, each cancellation penalty), split by the
 * confirmed party's role: what it pays, what it is paid, and how many say nothing clear about who
 * pays. A list stored before its parties existed adds nothing; an item without a stored entry (it
 * had no verified quotation) or with no payer is Unclear.
 */
function paidListed(
  fact: PaidListedFact,
  report: unknown,
  party: string,
  noun: string,
  source: YourSideSource,
) {
  const pay: YourSideItem[] = [];
  const paid: YourSideItem[] = [];
  let unclear = 0;
  for (const { item, index } of listed(summaryGroup(report, fact.group), fact.list)) {
    const stored = storedListedParties(fact, report, item);
    if (stored === undefined) continue;
    if (!stored?.paid_by) {
      unclear += 1;
      continue;
    }
    const entry = (parties: PaymentParties): YourSideItem => ({
      text: item,
      detail: paymentPartiesLabel(parties, party),
      ref: listedCitationRef(fact, index),
      noun: `${noun} ${index + 1}`,
      source,
    });
    if (stored.paid_by === party) pay.push(entry(stored));
    else if (stored.paid_to === party) paid.push(entry(stored));
  }
  return { pay, paid, unclear };
}

/**
 * The confirmed party's side of a stored report, built only from the attributions the report
 * already records (who owes each obligation, who pays the payment, each fee and each penalty, and who
 * holds each exit right). It adds no inference of its own: a payee is shown only when stored, and an
 * Unclear attribution is counted, never guessed.
 *
 * `party` must already be checked against the latest analysis (`listedConfirmedParty`). Returns null
 * when there is nothing to say: no party, a party the report's `parties` does not list, a report
 * stored before attributions, or nothing attributed and nothing Unclear.
 */
export function buildYourSide({
  report,
  party,
  stale = false,
  extractionWarning = null,
}: {
  report: unknown;
  party: string | null | undefined;
  /** The contract or its context changed after this analysis ran. */
  stale?: boolean;
  /** The contract's current extraction warning, as the page and the briefs show it. */
  extractionWarning?: string | null;
}): YourSide | null {
  if (typeof party !== "string" || !party) return null;
  if (!isObject(report)) return null;
  const parties = [...new Set(strings(report.parties))];
  if (!parties.includes(party) || !recordsAttributions(report)) return null;
  // Exactly one other listed party is "the other side"; otherwise each other party is named.
  const oneOther = parties.filter((other) => other !== party).length === 1;

  const groups: YourSideGroup[] = [];
  let unclear = 0;

  // Obligations: what you deliver, what the other side owes, and how many are Unclear.
  const obligationItem = ({ item, index }: { item: string; index: number }): YourSideItem => ({
    text: item,
    detail: null,
    ref: listedCitationRef(LISTED_OBLIGATIONS, index),
    noun: `obligation ${index + 1}`,
    source: "Obligations in the contract",
  });
  const owed: { owner: string; items: YourSideItem[] }[] = [];
  for (const group of groupObligationsByParty(report, party) ?? []) {
    const items = group.lists.flatMap((list) => list.items);
    if (group.key === "unclear") unclear += items.length;
    else if (group.key === "deliver") {
      groups.push({
        key: "deliver",
        heading: "What you deliver",
        ownerLine: null,
        lists: [{ heading: null, items: items.map(obligationItem) }],
      });
    } else {
      for (const list of group.lists) {
        const owner = storedObligationOwner(report, list.items[0]?.item);
        if (owner) owed.push({ owner, items: list.items.map(obligationItem) });
      }
    }
  }
  if (owed.length === 1 && oneOther) {
    const [{ owner, items }] = owed as [(typeof owed)[number]];
    groups.push({
      key: "receive",
      heading: "What you receive",
      ownerLine: obligationOwnerLabel(owner),
      lists: [{ heading: null, items }],
    });
  } else if (owed.length) {
    groups.push({
      key: "others",
      heading: "What other parties owe",
      ownerLine: null,
      lists: owed.map(({ owner, items }) => ({
        heading: obligationOwnerLabel(owner),
        items,
      })),
    });
  }

  // Money: the stated payment, each fee and each penalty you pay or are paid.
  const pay: YourSideItem[] = [];
  const paid: YourSideItem[] = [];
  const payments = summaryGroup(report, "payments");
  const payment = storedPaymentParties(report);
  if (payment && isPaymentStated(payments)) {
    const amount = text(payments.amount);
    const frequency = text(payments.frequency);
    const entry: YourSideItem = {
      text: `Payment: ${[amount, frequency].filter(Boolean).join(", ")}`,
      detail: paymentPartiesLabel(payment, party),
      ref: "payment",
      noun: "the payment",
      source: "Payments and fees",
    };
    if (!payment.paid_by) unclear += 1;
    else if (payment.paid_by === party) pay.push(entry);
    else if (payment.paid_to === party) paid.push(entry);
  }
  for (const [fact, noun, source] of [
    [LISTED_FEES, "fee", "Payments and fees"],
    [LISTED_PENALTIES, "penalty", "Term, renewal and how it ends"],
  ] as const) {
    const split = paidListed(fact, report, party, noun, source);
    pay.push(...split.pay);
    paid.push(...split.paid);
    unclear += split.unclear;
  }
  if (pay.length) {
    groups.push({
      key: "pay",
      heading: "What you pay",
      ownerLine: null,
      lists: [{ heading: null, items: pay }],
    });
  }
  if (paid.length) {
    groups.push({
      key: "paid",
      heading: "What you're paid",
      ownerLine: null,
      lists: [{ heading: null, items: paid }],
    });
  }

  // Exit rights: yours (or either party's), and the other side's.
  const exit: YourSideItem[] = [];
  const otherExit: YourSideItem[] = [];
  for (const { item, index } of listedExitRights(report)) {
    const stored = storedExitRightHolder(report, item);
    if (stored === undefined) continue;
    const holder = stored?.held_by ?? null;
    if (!holder) {
      unclear += 1;
      continue;
    }
    const entry: YourSideItem = {
      text: item,
      detail: exitRightHolderLabel(holder, party),
      ref: listedCitationRef(LISTED_EXIT_RIGHTS, index),
      noun: `exit right ${index + 1}`,
      source: "Term, renewal and how it ends",
    };
    if (holder === party || holder === EITHER_PARTY) exit.push(entry);
    else otherExit.push(entry);
  }
  if (exit.length) {
    groups.push({
      key: "exit",
      heading: "How you can exit",
      ownerLine: null,
      lists: [{ heading: null, items: exit }],
    });
  }
  if (otherExit.length) {
    groups.push({
      key: "other-exit",
      heading: oneOther ? "How the other side can exit" : "How other parties can exit",
      ownerLine: null,
      lists: [{ heading: null, items: otherExit }],
    });
  }

  if (!groups.length && !unclear) return null;

  const coverageGaps =
    Boolean(text(extractionWarning)) || strings(report.coverage_notices).some((notice) => notice.trim());
  return {
    party,
    cautions: [...(stale ? [YOUR_SIDE_STALE] : []), ...(coverageGaps ? [YOUR_SIDE_PARTIAL] : [])],
    groups,
    unclear,
    unclearLine: yourSideUnclearLine(unclear),
  };
}
