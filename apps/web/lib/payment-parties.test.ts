import { describe, expect, it, vi } from "vitest";
import { buildAnalysisPrompt, parseStrictJson } from "./analysis";
import { finalizeAnalysisResult } from "./analysis-sources";
import { LISTED_FEES, LISTED_PENALTIES } from "./listed-citations";
import {
  anyListedPartiesLine,
  feeTermClaims,
  listedPartiesFrom,
  listedPartiesKey,
  listedPartiesLine,
  PAYMENT_PARTIES_NOTE,
  paymentParties,
  paymentPartiesNotePlacement,
  penaltyTermClaims,
  storedListedParties,
  paymentPartiesFrom,
  paymentPartiesLabel,
  paymentPartiesLine,
  storedPaymentParties,
  type PaymentParties,
} from "./payment-parties";
import type { AnalysisResult } from "./schemas";

const PROVIDER = "Example Studio Ltd";
const CLIENT = "Acme Retail plc";
const BANK = "Northern Bank plc";
const PARTIES = [PROVIDER, CLIENT];

const QUOTE = "The Client shall pay the Provider a monthly fee of 1,200 GBP.";

/** The model's claim of who pays whom, as carried on `payment_evidence`. */
const claimOf = (
  paid_by: unknown = CLIENT,
  paid_by_term: unknown = "The Client",
  paid_to: unknown = PROVIDER,
  paid_to_term: unknown = "the Provider",
) => ({ paid_by, paid_by_term, paid_to, paid_to_term });

const decide = (
  claim: unknown,
  quote: string | null = QUOTE,
  options: { parties?: string[]; otherClaims?: { party: unknown; term: unknown }[] } = {},
) =>
  paymentPartiesFrom({
    quote,
    parties: options.parties ?? PARTIES,
    claim,
    otherClaims: options.otherClaims,
  });

const UNCLEAR: PaymentParties = { paid_by: null, paid_to: null };

describe("paymentPartiesFrom", () => {
  it("keeps a payer named first and a payee named after it", () => {
    expect(decide(claimOf())).toEqual({ paid_by: CLIENT, paid_to: PROVIDER });
    // Case and whitespace in the naming words do not matter.
    expect(decide(claimOf(CLIENT, "the  client", PROVIDER, "THE PROVIDER"))).toEqual({
      paid_by: CLIENT,
      paid_to: PROVIDER,
    });
  });

  it("keeps the payer alone when the claim names no payee", () => {
    expect(decide(claimOf(CLIENT, "The Client", null, null))).toEqual({
      paid_by: CLIENT,
      paid_to: null,
    });
  });

  describe("leaves the payee unclear", () => {
    it("when it is named before the payer (and then the payer is unclear too)", () => {
      expect(
        decide(claimOf(), "To the Provider, the Client shall pay a monthly fee of 1,200 GBP."),
      ).toEqual(UNCLEAR);
    });

    it("when it is the payer", () => {
      expect(decide(claimOf(CLIENT, "The Client", CLIENT, "the Client"))).toEqual({
        paid_by: CLIENT,
        paid_to: null,
      });
    });

    it("when it is not in parties", () => {
      expect(decide(claimOf(CLIENT, "The Client", "The Provider", "the Provider"))).toEqual({
        paid_by: CLIENT,
        paid_to: null,
      });
    });

    it("when its words are not in the quotation", () => {
      expect(decide(claimOf(CLIENT, "The Client", PROVIDER, "the Supplier"))).toEqual({
        paid_by: CLIENT,
        paid_to: null,
      });
    });

    it("when a third party is named in the quotation, by name or by words claimed for it", () => {
      const parties = [...PARTIES, BANK];
      expect(
        decide(
          claimOf(),
          "The Client shall pay the Provider through Northern Bank plc each month.",
          { parties },
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      expect(
        decide(claimOf(), "The Client shall pay the Provider through the Bank each month.", {
          parties,
          otherClaims: [{ party: BANK, term: "the Bank" }],
        }),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      // A party that is listed but not named in the quotation is no third party.
      expect(decide(claimOf(), QUOTE, { parties })).toEqual({
        paid_by: CLIENT,
        paid_to: PROVIDER,
      });
    });

    it("when its words are claimed for another party elsewhere in the analysis", () => {
      expect(
        decide(claimOf(), QUOTE, { otherClaims: [{ party: CLIENT, term: "The Provider" }] }),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
    });

    it("when its words also name the payer", () => {
      expect(
        decide(
          claimOf(CLIENT, "The Client", PROVIDER, "the Client's Provider"),
          "The Client shall pay the Client's Provider 1,200 GBP.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
    });

    it("when the quotation does not use the claimed payee in a recipient role", () => {
      expect(
        decide(
          claimOf(),
          "The Client shall pay GBP 100 in monthly expenses without reimbursement from the Provider.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      expect(
        decide(
          claimOf(),
          "The Client shall pay GBP 100 without payment to the Provider.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      expect(
        decide(
          claimOf(),
          "The Client shall pay a 500 GBP cancellation fee upon written notice to the Provider.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      expect(
        decide(
          claimOf(),
          "The Client shall pay expenses subject to the Provider's approval.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      expect(
        decide(
          claimOf(),
          "The Client shall pay a 50 GBP late fee for invoices issued by the Provider.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      expect(
        decide(
          claimOf(),
          "The Client shall pay GBP 100 in storage costs due to the Provider delaying delivery.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      expect(
        decide(
          claimOf(),
          "The Client shall pay GBP 100 to third parties rather than to the Provider.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      // Explicit recipient wording after the payer is still kept.
      expect(
        decide(
          claimOf(),
          "The Client shall pay a monthly fee of 1,200 GBP to the Provider.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: PROVIDER });
      expect(
        decide(
          claimOf(),
          "The monthly fees are payable by the Client to the Provider.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: PROVIDER });
    });
  });

  describe("leaves the payer unclear", () => {
    it("for passive wording with no named payer", () => {
      const passive = "Fees are payable monthly in advance to the Provider.";
      expect(decide(claimOf(null, null), passive)).toEqual(UNCLEAR);
      // Even when the model names a payer the quotation does not.
      expect(decide(claimOf(), passive)).toEqual(UNCLEAR);
      // Or when the model claims the named payee of a passive clause as the payer.
      expect(
        decide(
          claimOf(PROVIDER, "the Provider", null, null),
          "The monthly fees are payable to the Provider.",
        ),
      ).toEqual(UNCLEAR);
      expect(decide(claimOf(PROVIDER, "the Provider", null, null), passive)).toEqual(UNCLEAR);
      expect(
        decide(
          claimOf(PROVIDER, "The Provider", null, null),
          "The Provider may charge a late fee of 50 GBP.",
        ),
      ).toEqual(UNCLEAR);
      expect(
        decide(
          claimOf(PROVIDER, "The Provider", null, null),
          "The Provider's monthly fee is billed on the first of each month.",
        ),
      ).toEqual(UNCLEAR);
      expect(
        decide(
          claimOf(PROVIDER, "the Provider", null, null),
          "All fees are payable within 30 days of invoice by the Provider.",
        ),
      ).toEqual(UNCLEAR);
      expect(
        decide(
          claimOf(PROVIDER, "The Provider", null, null),
          "The Provider is responsible for collecting the monthly fees.",
        ),
      ).toEqual(UNCLEAR);
      expect(
        decide(
          claimOf(PROVIDER, "The Provider", null, null),
          "The Provider is responsible for invoice processing and fee collection.",
        ),
      ).toEqual(UNCLEAR);
      expect(
        decide(
          claimOf(CLIENT, "The Client", null, null),
          "The Client is responsible for paying all monthly fees.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      expect(
        decide(
          claimOf(CLIENT, "The Client", null, null),
          "The Client shall be liable for payment of all monthly fees.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      // Fees and penalties share the same check.
      expect(
        listedPartiesFrom({
          fact: LISTED_FEES,
          items: [
            {
              item: "Late fee of 50 GBP",
              quote: "A late fee of 50 GBP is payable to the Provider.",
              claim: claimOf(PROVIDER, "the Provider", null, null),
            },
          ],
          parties: PARTIES,
        }),
      ).toEqual([{ fee: "Late fee of 50 GBP", paid_by: null, paid_to: null }]);
      expect(
        listedPartiesFrom({
          fact: LISTED_PENALTIES,
          items: [
            {
              item: "Early exit fee of 200 GBP",
              quote: "An early exit fee of 200 GBP is payable to the Provider.",
              claim: claimOf(PROVIDER, "the Provider", null, null),
            },
          ],
          parties: PARTIES,
        }),
      ).toEqual([{ penalty: "Early exit fee of 200 GBP", paid_by: null, paid_to: null }]);
    });

    it("keeps a payer named in passive by/from wording", () => {
      expect(
        decide(
          claimOf(CLIENT, "the Client", null, null),
          "The monthly fees are payable in advance by the Client.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
      expect(
        decide(
          claimOf(CLIENT, "the Client", null, null),
          "A late fee of 50 GBP is due from the Client.",
        ),
      ).toEqual({ paid_by: CLIENT, paid_to: null });
    });

    it("for a joint subject", () => {
      expect(
        decide(
          claimOf(),
          "The Client and the Provider shall share the hosting cost of 100 GBP each month.",
        ),
      ).toEqual(UNCLEAR);
      expect(
        decide(
          claimOf(),
          "The Client, together with the Provider, shall pay the hosting cost of 100 GBP each month.",
        ),
      ).toEqual(UNCLEAR);
    });

    it("when another party is named first", () => {
      expect(
        decide(
          claimOf(),
          "Once the Provider invoices it, the Client shall pay the Provider 1,200 GBP.",
        ),
      ).toEqual(UNCLEAR);
      // By name too, not only by claimed words.
      expect(
        decide(
          claimOf(),
          "Example Studio Ltd invoices monthly and the Client shall pay the Provider 1,200 GBP.",
        ),
      ).toEqual(UNCLEAR);
    });

    it("when its words are claimed for two parties", () => {
      // By an obligation elsewhere in the analysis.
      expect(
        decide(claimOf(), QUOTE, { otherClaims: [{ party: PROVIDER, term: "the client" }] }),
      ).toEqual(UNCLEAR);
      // By the payee's own claim.
      expect(decide(claimOf(CLIENT, "The Client", PROVIDER, "The Client"))).toEqual(UNCLEAR);
    });

    it("when it is not exactly one parties entry", () => {
      expect(decide(claimOf("The Client"))).toEqual(UNCLEAR);
      expect(decide(claimOf("acme retail plc"))).toEqual(UNCLEAR);
    });

    it("for an unverified or missing quotation", () => {
      expect(decide(claimOf(), null)).toEqual(UNCLEAR);
      expect(decide(claimOf(), "")).toEqual(UNCLEAR);
    });

    it("for a missing or malformed claim", () => {
      expect(decide(undefined)).toEqual(UNCLEAR);
      expect(decide(null)).toEqual(UNCLEAR);
      expect(decide("The Client")).toEqual(UNCLEAR);
      expect(decide(claimOf(7, { words: "The Client" }))).toEqual(UNCLEAR);
      expect(decide(claimOf(CLIENT, "  "))).toEqual(UNCLEAR);
    });
  });

  it("never turns a failed check into another party", () => {
    const quotes = [
      QUOTE,
      "To the Provider, the Client shall pay 1,200 GBP.",
      "The Provider shall pay the Client a refund of 100 GBP.",
      "The Client and the Provider shall share the cost.",
      "Fees are payable monthly.",
      "The Client shall pay the Provider via Northern Bank plc.",
    ];
    const claims = [
      claimOf(),
      claimOf(PROVIDER, "The Provider", CLIENT, "the Client"),
      claimOf(CLIENT, "The Provider", PROVIDER, "the Client"),
      claimOf(PROVIDER, "The Client", CLIENT, "the Provider"),
      claimOf(CLIENT, "The Client", null, "the Provider"),
      claimOf(null, null, PROVIDER, "the Provider"),
    ];
    for (const quote of quotes) {
      for (const claim of claims) {
        const decided = decide(claim, quote, { parties: [...PARTIES, BANK] });
        expect([claim.paid_by, null]).toContain(decided.paid_by);
        expect([claim.paid_to, null]).toContain(decided.paid_to);
        if (!decided.paid_by) expect(decided.paid_to).toBeNull();
      }
    }
  });
});

describe("paymentParties", () => {
  const verified = (quote = QUOTE) => ({ status: "verified", quote });
  const payments = (fields: Record<string, unknown> = {}) => ({
    amount: "1,200 GBP",
    frequency: "Monthly",
    fees: [],
    payment_evidence: { quote: QUOTE, segment: "full", ...claimOf() },
    payment_citation: verified(),
    ...fields,
  });

  it("reads the claim from payment_evidence and the quotation from payment_citation", () => {
    expect(paymentParties({ payments: payments(), parties: PARTIES })).toEqual({
      paid_by: CLIENT,
      paid_to: PROVIDER,
    });
  });

  it("counts the words fees claim", () => {
    expect(
      paymentParties({
        payments: payments(),
        parties: PARTIES,
        fee_evidence: [{ fee: "Setup fee", ...claimOf(PROVIDER, "The Client", null, null) }],
      }),
    ).toEqual(UNCLEAR);
  });

  it("counts the words obligations claim", () => {
    expect(
      paymentParties({
        payments: payments(),
        parties: PARTIES,
        obligation_evidence: [
          { obligation: "Host the site", owed_by: PROVIDER, owed_by_term: "The Client" },
        ],
      }),
    ).toEqual(UNCLEAR);
  });

  it("is unclear for an unstated payment, an unverified citation or none", () => {
    expect(
      paymentParties({
        payments: payments({ amount: "Not specified", frequency: null }),
        parties: PARTIES,
      }),
    ).toEqual(UNCLEAR);
    expect(
      paymentParties({
        payments: payments({ payment_citation: { status: "unverified", quote: QUOTE } }),
        parties: PARTIES,
      }),
    ).toEqual(UNCLEAR);
    expect(
      paymentParties({ payments: payments({ payment_citation: null }), parties: PARTIES }),
    ).toEqual(UNCLEAR);
    expect(paymentParties({ payments: null, parties: PARTIES })).toEqual(UNCLEAR);
  });
});

describe("finalizing who pays whom", () => {
  const id = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
  const contract = {
    id,
    text: `1. Services 😀. The Provider builds the website.\n2. Fees. ${QUOTE} Late fees apply.\n`,
  };
  const strict = (payments: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    risk_badge: "LOW",
    key_points: ["The Client pays monthly."],
    summary: {
      what_it_is: "A services agreement",
      payments: { amount: "1,200 GBP", frequency: "Monthly", fees: [], ...payments },
      term: { start: null, end: null, minimum_term: null },
      renewal: { auto_renew: null, renewal_period: null },
      cancellation: {
        how: "In writing",
        notice_period_days: null,
        notice_period_text: null,
        penalties: [],
      },
    },
    red_flags: [],
    normal_in_region: [],
    next_actions: { questions_to_ask: [], email_templates: [] },
    key_dates: [],
    obligations: [],
    parties: PARTIES,
    disclaimer: "This is an AI analysis, not legal advice.",
    ...extra,
  });
  const parse = (payload: Record<string, unknown>) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      return parseStrictJson<AnalysisResult>(JSON.stringify(payload));
    } finally {
      warn.mockRestore();
    }
  };
  const finalize = (payments: Record<string, unknown>, extra?: Record<string, unknown>) =>
    finalizeAnalysisResult(parse(strict(payments, extra)), contract);
  const evidence = (claim: Record<string, unknown> = claimOf(), quote = QUOTE) => ({
    payment_evidence: { quote, segment: "full", ...claim },
  });

  it("stores the payer and payee a verified quotation names, beside the unchanged citation", () => {
    const stored = finalize(evidence());
    expect(stored.payment_parties).toEqual({ paid_by: CLIENT, paid_to: PROVIDER });
    expect(stored.summary.payments).not.toHaveProperty("payment_evidence");
    const plain = finalize({ payment_evidence: { quote: QUOTE, segment: "full" } });
    expect(stored.summary.payments).toEqual(plain.summary.payments);
    expect(plain.payment_parties).toEqual(UNCLEAR);
  });

  it("stores unclear when the quotation does not verify", () => {
    const stored = finalize(evidence(claimOf(), "The Client shall pay the Provider 9 GBP."));
    expect(stored.summary.payments.payment_citation).toBeNull();
    expect(stored.payment_parties).toEqual(UNCLEAR);
  });

  it("stores unclear when the payment is not stated, even with a verified quotation", () => {
    const stored = finalize({ amount: null, frequency: null, ...evidence() });
    expect(stored.payment_parties).toEqual(UNCLEAR);
  });

  it("never keeps a model-sent payment_parties", () => {
    const sent = { payment_parties: { paid_by: PROVIDER, paid_to: CLIENT } };
    expect(finalize({ payment_evidence: { quote: QUOTE, segment: "full" } }, sent).payment_parties)
      .toEqual(UNCLEAR);
    expect(finalize(evidence(), sent).payment_parties).toEqual({
      paid_by: CLIENT,
      paid_to: PROVIDER,
    });
    // Nor one sent with no payment group to decide it from.
    const bare = finalizeAnalysisResult(
      { coverage_notices: [], payment_parties: { paid_by: CLIENT, paid_to: PROVIDER } },
      contract,
    );
    expect(bare).not.toHaveProperty("payment_parties");
  });

  it("checks the claim against the words obligations claim", () => {
    const stored = finalize(evidence(), {
      obligations: ["Build the website"],
      obligation_evidence: [
        {
          obligation: "Build the website",
          quote: "The Provider builds the website.",
          segment: "full",
          owed_by: CLIENT,
          owed_by_term: "the Provider",
        },
      ],
    });
    expect(stored.payment_parties).toEqual({ paid_by: CLIENT, paid_to: null });
  });

  it("drops a malformed claim without rejecting its quotation", () => {
    const parsed = parse(
      strict({
        payment_evidence: {
          quote: QUOTE,
          segment: "full",
          paid_by: 7,
          paid_by_term: { words: "The Client" },
          paid_to: PROVIDER,
          paid_to_term: "",
        },
      }),
    );
    expect(parsed.summary.payments.payment_evidence).toEqual({
      quote: QUOTE,
      segment: "full",
      paid_to: PROVIDER,
    });
    const stored = finalizeAnalysisResult(parsed, contract);
    expect(stored.payment_parties).toEqual(UNCLEAR);
    expect(finalizeAnalysisResult(parsed, contract).summary.payments.payment_citation).toMatchObject({
      status: "verified",
      quote: QUOTE,
    });
  });

  it("asks the section model for the payer, the payee and their naming words, with null when unclear", () => {
    const { prompt } = buildAnalysisPrompt("Contract body");
    expect(prompt).toContain('"paid_by" names the party that pays, copied exactly from one entry of "parties"');
    expect(prompt).toContain('"paid_to" and "paid_to_term" do the same for the party that is paid');
    expect(prompt).toContain("Use null for \"paid_to\" and \"paid_to_term\" when the quote does not name who is paid. Never guess.");
    expect(prompt).toContain('"paid_by": "the party that pays, exactly as listed in parties, or null"');
  });
});

describe("storedPaymentParties", () => {
  const report = (payment_parties: unknown, parties: unknown = PARTIES) => ({
    parties,
    payment_parties,
  });

  it("is undefined for a report stored before payment_parties", () => {
    expect(storedPaymentParties({ parties: PARTIES })).toBeUndefined();
    expect(storedPaymentParties(report(null))).toBeUndefined();
    expect(storedPaymentParties(report([CLIENT]))).toBeUndefined();
    expect(storedPaymentParties(null)).toBeUndefined();
  });

  it("keeps only listed parties, and a payee only with a different payer", () => {
    expect(storedPaymentParties(report({ paid_by: CLIENT, paid_to: PROVIDER }))).toEqual({
      paid_by: CLIENT,
      paid_to: PROVIDER,
    });
    expect(storedPaymentParties(report({ paid_by: "Someone", paid_to: PROVIDER }))).toEqual(
      UNCLEAR,
    );
    expect(storedPaymentParties(report({ paid_by: null, paid_to: PROVIDER }))).toEqual(UNCLEAR);
    expect(storedPaymentParties(report({ paid_by: CLIENT, paid_to: CLIENT }))).toEqual({
      paid_by: CLIENT,
      paid_to: null,
    });
    expect(storedPaymentParties(report({ paid_by: CLIENT, paid_to: 3 }))).toEqual({
      paid_by: CLIENT,
      paid_to: null,
    });
  });
});

describe("paymentPartiesLabel", () => {
  const both = { paid_by: CLIENT, paid_to: PROVIDER };
  const payerOnly = { paid_by: CLIENT, paid_to: null };

  it("names the parties without a confirmed party", () => {
    expect(paymentPartiesLabel(both)).toBe(`Paid by ${CLIENT} to ${PROVIDER}`);
    expect(paymentPartiesLabel(payerOnly)).toBe(`Paid by ${CLIENT}`);
    expect(paymentPartiesLabel(UNCLEAR)).toBe("Unclear who pays this");
    expect(paymentPartiesLabel(UNCLEAR, CLIENT)).toBe("Unclear who pays this");
  });

  it("says You for the confirmed party, never inferring a payee", () => {
    expect(paymentPartiesLabel(both, CLIENT)).toBe(`You pay ${PROVIDER}`);
    expect(paymentPartiesLabel(payerOnly, CLIENT)).toBe("You pay this");
    expect(paymentPartiesLabel(both, PROVIDER)).toBe(`${CLIENT} pays you`);
    // The payer is someone else and no payee is named: no "you".
    expect(paymentPartiesLabel(payerOnly, PROVIDER)).toBe(`Paid by ${CLIENT}`);
    // A confirmed party that is neither keeps the names.
    expect(paymentPartiesLabel(both, BANK)).toBe(`Paid by ${CLIENT} to ${PROVIDER}`);
    // Matching is exact.
    expect(paymentPartiesLabel(both, ` ${CLIENT}`)).toBe(`Paid by ${CLIENT} to ${PROVIDER}`);
  });
});

describe("paymentPartiesLine", () => {
  const report = (fields: Record<string, unknown> = {}) => ({
    parties: PARTIES,
    summary: { payments: { amount: "1,200 GBP", frequency: "Monthly" } },
    payment_parties: { paid_by: CLIENT, paid_to: PROVIDER },
    ...fields,
  });

  it("labels a stated payment of a report recording who pays", () => {
    expect(paymentPartiesLine(report())).toBe(`Paid by ${CLIENT} to ${PROVIDER}`);
    expect(paymentPartiesLine(report(), CLIENT)).toBe(`You pay ${PROVIDER}`);
    expect(
      paymentPartiesLine(report({ payment_parties: { paid_by: null, paid_to: null } })),
    ).toBe("Unclear who pays this");
  });

  it("shows nothing for a report stored before payment_parties, or an unstated payment", () => {
    const { payment_parties: _unused, ...legacy } = report();
    expect(paymentPartiesLine(legacy, CLIENT)).toBeNull();
    expect(
      paymentPartiesLine(
        report({ summary: { payments: { amount: "Not specified", frequency: null } } }),
      ),
    ).toBeNull();
    expect(paymentPartiesLine(report({ summary: {} }))).toBeNull();
  });

  it("explains the reading once", () => {
    expect(PAYMENT_PARTIES_NOTE).toBe(
      "Who pays is this analysis's reading of the quoted clause; check it against the quotation.",
    );
  });
});

describe("who pays each extra fee", () => {
  const id = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
  const LATE = "Late payment fee of 50 GBP";
  const LATE_QUOTE = "The Client must pay the Provider a late payment fee of 50 GBP.";
  const SETUP = "Setup fee of 300 GBP";
  const SETUP_QUOTE = "A setup fee of 300 GBP applies.";
  const OVERAGE = "Overage charge of 2 GBP per GB";
  const contract = {
    id,
    text: `1. Services. The Provider builds the website.\n2. Fees. ${QUOTE} ${LATE_QUOTE} ${SETUP_QUOTE}\n`,
  };
  const strict = (payments: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    risk_badge: "LOW",
    key_points: ["The Client pays monthly."],
    summary: {
      what_it_is: "A services agreement",
      payments: {
        amount: "1,200 GBP",
        frequency: "Monthly",
        fees: [LATE, SETUP, OVERAGE],
        payment_evidence: { quote: QUOTE, segment: "full", ...claimOf() },
        ...payments,
      },
      term: { start: null, end: null, minimum_term: null },
      renewal: { auto_renew: null, renewal_period: null },
      cancellation: {
        how: "In writing",
        notice_period_days: null,
        notice_period_text: null,
        penalties: [],
      },
    },
    red_flags: [],
    normal_in_region: [],
    next_actions: { questions_to_ask: [], email_templates: [] },
    key_dates: [],
    obligations: [],
    parties: PARTIES,
    disclaimer: "This is an AI analysis, not legal advice.",
    ...extra,
  });
  const finalize = (payments: Record<string, unknown>, extra?: Record<string, unknown>) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const parsed = parseStrictJson<AnalysisResult>(JSON.stringify(strict(payments, extra)));
      return finalizeAnalysisResult(parsed, contract) as ReturnType<
        typeof finalizeAnalysisResult<AnalysisResult>
      > & { summary: { payments: { fee_parties?: unknown } } };
    } finally {
      warn.mockRestore();
    }
  };
  const proposal = (fee: string, quote: string, claim: Record<string, unknown> = {}) => ({
    fee,
    quote,
    segment: "full",
    ...claim,
  });
  // The late fee names its payer and payee; the setup fee is passive; the overage charge's
  // quotation is not in the contract.
  const evidence = (late: Record<string, unknown> = claimOf()) => ({
    fee_evidence: [
      proposal(LATE, LATE_QUOTE, late),
      proposal(SETUP, SETUP_QUOTE, claimOf(null, null, null, null)),
      proposal(OVERAGE, "The Client pays 2 GBP per GB of overage.", claimOf()),
    ],
  });

  it("keeps a payer and payee the fee's verified quotation names, and an unclear passive fee", () => {
    const stored = finalize(evidence());
    expect(stored.summary.payments.fee_parties).toEqual([
      { fee: LATE, paid_by: CLIENT, paid_to: PROVIDER },
      { fee: SETUP, paid_by: null, paid_to: null },
    ]);
    // The citations are unchanged, and the proposals' claims are not stored.
    expect(stored.summary.payments.fee_citations).toEqual([
      { fee: LATE, citation: expect.objectContaining({ status: "verified", quote: LATE_QUOTE }) },
      { fee: SETUP, citation: expect.objectContaining({ status: "verified", quote: SETUP_QUOTE }) },
    ]);
    expect(stored.summary.payments).not.toHaveProperty("fee_evidence");
    // The payment's own check is unchanged.
    expect(stored.payment_parties).toEqual({ paid_by: CLIENT, paid_to: PROVIDER });
  });

  it("gives a fee without a verified quotation no entry", () => {
    const stored = finalize(evidence());
    const entries = stored.summary.payments.fee_parties as { fee: string }[];
    expect(entries.map((entry) => entry.fee)).not.toContain(OVERAGE);
    expect(finalize({ fee_evidence: [] }).summary.payments.fee_parties).toEqual([]);
  });

  it("never keeps a model-sent fee_parties", () => {
    const sent = {
      fee_parties: [
        { fee: LATE, paid_by: PROVIDER, paid_to: CLIENT },
        { fee: OVERAGE, paid_by: CLIENT, paid_to: PROVIDER },
      ],
    };
    expect(finalize({ ...evidence(), ...sent }).summary.payments.fee_parties).toEqual([
      { fee: LATE, paid_by: CLIENT, paid_to: PROVIDER },
      { fee: SETUP, paid_by: null, paid_to: null },
    ]);
    expect(
      finalize({ ...sent, fee_evidence: [proposal(LATE, LATE_QUOTE)] }).summary.payments
        .fee_parties,
    ).toEqual([{ fee: LATE, paid_by: null, paid_to: null }]);
  });

  it("does not trust words a fee and an obligation claim for different parties", () => {
    const stored = finalize(evidence(), {
      obligations: ["Build the website"],
      obligation_evidence: [
        {
          obligation: "Build the website",
          quote: "The Provider builds the website.",
          segment: "full",
          owed_by: PROVIDER,
          owed_by_term: "The Client",
        },
      ],
    });
    expect(stored.summary.payments.fee_parties).toEqual([
      { fee: LATE, paid_by: null, paid_to: null },
      { fee: SETUP, paid_by: null, paid_to: null },
    ]);
  });

  it("does not trust words a fee and the payment claim for different parties, on either", () => {
    const stored = finalize({
      ...evidence(claimOf(CLIENT, "The Client", PROVIDER, "the Provider")),
      payment_evidence: {
        quote: QUOTE,
        segment: "full",
        ...claimOf(PROVIDER, "The Client", CLIENT, "the Provider"),
      },
    });
    expect(stored.payment_parties).toEqual(UNCLEAR);
    expect(stored.summary.payments.fee_parties).toEqual([
      { fee: LATE, paid_by: null, paid_to: null },
      { fee: SETUP, paid_by: null, paid_to: null },
    ]);
  });

  it("does not trust words two fees claim for different parties", () => {
    const stored = finalize({
      fee_evidence: [
        proposal(LATE, LATE_QUOTE, claimOf()),
        // Unverified, but its claim still counts as words the analysis claims.
        proposal(OVERAGE, "The Client is the Provider.", claimOf(PROVIDER, "The Client")),
      ],
    });
    expect(stored.summary.payments.fee_parties).toEqual([
      { fee: LATE, paid_by: null, paid_to: null },
    ]);
  });

  it("uses only the claim on the proposal that verified, even when another proposal for the fee did", () => {
    const unverified = proposal(LATE, "The Client must pay 50 GBP.", claimOf());
    const verifiedBare = proposal(LATE, LATE_QUOTE);
    for (const fee_evidence of [
      [unverified, verifiedBare],
      [verifiedBare, unverified],
    ]) {
      expect(finalize({ fee_evidence }).summary.payments.fee_parties).toEqual([
        { fee: LATE, paid_by: null, paid_to: null },
      ]);
    }
    // The first proposal that verifies is the one used.
    expect(
      finalize({
        fee_evidence: [proposal(LATE, LATE_QUOTE, claimOf()), verifiedBare],
      }).summary.payments.fee_parties,
    ).toEqual([{ fee: LATE, paid_by: CLIENT, paid_to: PROVIDER }]);
  });

  it("never turns a failed check on a fee into the other party", () => {
    // The Provider is not named first, so no payer, and never the Client instead.
    expect(
      finalize(evidence(claimOf(PROVIDER, "the Provider", CLIENT, "The Client"))).summary.payments
        .fee_parties,
    ).toEqual([
      { fee: LATE, paid_by: null, paid_to: null },
      { fee: SETUP, paid_by: null, paid_to: null },
    ]);
    // A payee that fails its check leaves only the payer.
    expect(
      finalize(evidence(claimOf(CLIENT, "The Client", PROVIDER, "the Supplier"))).summary.payments
        .fee_parties,
    ).toEqual([
      { fee: LATE, paid_by: CLIENT, paid_to: null },
      { fee: SETUP, paid_by: null, paid_to: null },
    ]);
  });

  it("drops a malformed fee claim without rejecting its quotation", () => {
    const stored = finalize({
      fee_evidence: [
        proposal(LATE, LATE_QUOTE, { paid_by: 7, paid_by_term: ["The Client"], paid_to: "" }),
      ],
    });
    expect(stored.summary.payments.fee_citations).toEqual([
      { fee: LATE, citation: expect.objectContaining({ status: "verified", quote: LATE_QUOTE }) },
    ]);
    expect(stored.summary.payments.fee_parties).toEqual([
      { fee: LATE, paid_by: null, paid_to: null },
    ]);
  });

  it("asks the model for each fee's payer, payee and naming words, with null for passive wording", () => {
    const { prompt } = buildAnalysisPrompt("Contract body");
    expect(prompt).toContain(
      'In each "summary.payments.fee_evidence" entry, "paid_by", "paid_by_term", "paid_to" and "paid_to_term" say who pays that fee to whom',
    );
    expect(prompt).toContain('null for passive wording with no named payer (for example "A late payment fee applies")');
    expect(prompt).toContain('"paid_by": "the party that pays this fee, exactly as listed in parties, or null"');
  });

  it("decides one entry per distinct fee, from listedPartiesFrom", () => {
    expect(
      listedPartiesFrom({
        fact: LISTED_FEES,
        items: [
          { item: LATE, quote: LATE_QUOTE, claim: claimOf() },
          { item: LATE, quote: LATE_QUOTE, claim: claimOf(PROVIDER, "the Provider") },
        ],
        parties: PARTIES,
      }),
    ).toEqual([{ fee: LATE, paid_by: CLIENT, paid_to: PROVIDER }]);
    expect(feeTermClaims([claimOf(), null, "x"])).toEqual([
      { party: CLIENT, term: "The Client" },
      { party: PROVIDER, term: "the Provider" },
    ]);
  });
});

describe("who pays each cancellation penalty", () => {
  const id = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
  const EARLY = "Early termination fee of 500 GBP";
  const EARLY_QUOTE =
    "If the Client ends this agreement early, the Client must pay the Provider an early termination fee of 500 GBP.";
  const CHARGE = "Cancellation charge of 100 GBP";
  const CHARGE_QUOTE = "A cancellation charge of 100 GBP applies.";
  const BREAK = "Break fee of 2,000 GBP";
  const LATE = "Late payment fee of 50 GBP";
  const LATE_QUOTE = "The Client must pay the Provider a late payment fee of 50 GBP.";
  const OBLIGATION = "Build the website";
  const OBLIGATION_QUOTE = "The Provider builds the website.";
  const contract = {
    id,
    text: `1. Services. ${OBLIGATION_QUOTE}\n2. Fees. ${QUOTE} ${LATE_QUOTE}\n3. Ending. ${EARLY_QUOTE} ${CHARGE_QUOTE}\n`,
  };
  type Finalized = ReturnType<typeof finalizeAnalysisResult<AnalysisResult>> & {
    obligation_attributions?: unknown;
    summary: {
      payments: { fee_parties?: unknown };
      cancellation: { penalty_parties?: unknown; penalty_citations?: unknown };
    };
  };
  const strict = (
    cancellation: Record<string, unknown>,
    extra: Record<string, unknown> = {},
    payments: Record<string, unknown> = {},
  ) => ({
    risk_badge: "LOW",
    key_points: ["The Client pays monthly."],
    summary: {
      what_it_is: "A services agreement",
      payments: {
        amount: "1,200 GBP",
        frequency: "Monthly",
        fees: [LATE],
        payment_evidence: { quote: QUOTE, segment: "full", ...claimOf() },
        fee_evidence: [{ fee: LATE, quote: LATE_QUOTE, segment: "full", ...claimOf() }],
        ...payments,
      },
      term: { start: null, end: null, minimum_term: null },
      renewal: { auto_renew: null, renewal_period: null },
      cancellation: {
        how: "In writing",
        notice_period_days: null,
        notice_period_text: null,
        penalties: [EARLY, CHARGE, BREAK],
        ...cancellation,
      },
    },
    red_flags: [],
    normal_in_region: [],
    next_actions: { questions_to_ask: [], email_templates: [] },
    key_dates: [],
    obligations: [OBLIGATION],
    obligation_evidence: [
      {
        obligation: OBLIGATION,
        quote: OBLIGATION_QUOTE,
        segment: "full",
        owed_by: PROVIDER,
        owed_by_term: "The Provider",
      },
    ],
    parties: PARTIES,
    disclaimer: "This is an AI analysis, not legal advice.",
    ...extra,
  });
  const finalize = (
    cancellation: Record<string, unknown>,
    extra?: Record<string, unknown>,
    payments?: Record<string, unknown>,
  ) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const parsed = parseStrictJson<AnalysisResult>(
        JSON.stringify(strict(cancellation, extra, payments)),
      );
      return finalizeAnalysisResult(parsed, contract) as Finalized;
    } finally {
      warn.mockRestore();
    }
  };
  const proposal = (penalty: string, quote: string, claim: Record<string, unknown> = {}) => ({
    penalty,
    quote,
    segment: "full",
    ...claim,
  });
  // The early termination fee names its payer and payee; the cancellation charge is passive; the
  // break fee's quotation is not in the contract.
  const evidence = (early: Record<string, unknown> = claimOf()) => ({
    penalty_evidence: [
      proposal(EARLY, EARLY_QUOTE, early),
      proposal(CHARGE, CHARGE_QUOTE, claimOf(null, null, null, null)),
      proposal(BREAK, "The Client pays a break fee of 2,000 GBP.", claimOf()),
    ],
  });
  const PAID = [
    { penalty: EARLY, paid_by: CLIENT, paid_to: PROVIDER },
    { penalty: CHARGE, paid_by: null, paid_to: null },
  ];
  const NOBODY = [
    { penalty: EARLY, paid_by: null, paid_to: null },
    { penalty: CHARGE, paid_by: null, paid_to: null },
  ];

  it("keeps a payer and payee the penalty's verified quotation names, and an unclear passive penalty", () => {
    const stored = finalize(evidence());
    expect(stored.summary.cancellation.penalty_parties).toEqual(PAID);
    // The citations are unchanged, and the proposals' claims are not stored.
    expect(stored.summary.cancellation.penalty_citations).toEqual([
      { penalty: EARLY, citation: expect.objectContaining({ status: "verified", quote: EARLY_QUOTE }) },
      { penalty: CHARGE, citation: expect.objectContaining({ status: "verified", quote: CHARGE_QUOTE }) },
    ]);
    expect(stored.summary.cancellation).not.toHaveProperty("penalty_evidence");
    // The payment's, the fee's and the obligation's own checks are unchanged.
    expect(stored.payment_parties).toEqual({ paid_by: CLIENT, paid_to: PROVIDER });
    expect(stored.summary.payments.fee_parties).toEqual([
      { fee: LATE, paid_by: CLIENT, paid_to: PROVIDER },
    ]);
    expect(stored.obligation_attributions).toEqual([{ obligation: OBLIGATION, owed_by: PROVIDER }]);
  });

  it("gives a penalty without a verified quotation no entry", () => {
    const entries = finalize(evidence()).summary.cancellation.penalty_parties as {
      penalty: string;
    }[];
    expect(entries.map((entry) => entry.penalty)).not.toContain(BREAK);
    expect(finalize({ penalty_evidence: [] }).summary.cancellation.penalty_parties).toEqual([]);
    expect(finalize({}).summary.cancellation.penalty_parties).toEqual([]);
  });

  it("parses an older penalty proposal without a claim, with an unclear entry", () => {
    const stored = finalize({ penalty_evidence: [proposal(EARLY, EARLY_QUOTE)] });
    expect(stored.summary.cancellation.penalty_citations).toEqual([
      { penalty: EARLY, citation: expect.objectContaining({ status: "verified" }) },
    ]);
    expect(stored.summary.cancellation.penalty_parties).toEqual([
      { penalty: EARLY, paid_by: null, paid_to: null },
    ]);
  });

  it("never keeps a model-sent penalty_parties", () => {
    const sent = {
      penalty_parties: [
        { penalty: EARLY, paid_by: PROVIDER, paid_to: CLIENT },
        { penalty: BREAK, paid_by: CLIENT, paid_to: PROVIDER },
      ],
    };
    expect(finalize({ ...evidence(), ...sent }).summary.cancellation.penalty_parties).toEqual(PAID);
    expect(
      finalize({ ...sent, penalty_evidence: [proposal(EARLY, EARLY_QUOTE)] }).summary.cancellation
        .penalty_parties,
    ).toEqual([{ penalty: EARLY, paid_by: null, paid_to: null }]);
  });

  it("uses only the claim on the proposal that verified the penalty", () => {
    const unverified = proposal(EARLY, "The Client must pay 500 GBP.", claimOf());
    const verifiedBare = proposal(EARLY, EARLY_QUOTE);
    for (const penalty_evidence of [
      [unverified, verifiedBare],
      [verifiedBare, unverified],
    ]) {
      expect(finalize({ penalty_evidence }).summary.cancellation.penalty_parties).toEqual([
        { penalty: EARLY, paid_by: null, paid_to: null },
      ]);
    }
    expect(
      finalize({ penalty_evidence: [proposal(EARLY, EARLY_QUOTE, claimOf()), verifiedBare] })
        .summary.cancellation.penalty_parties,
    ).toEqual([{ penalty: EARLY, paid_by: CLIENT, paid_to: PROVIDER }]);
    // A fee's claim on the same words never stands in for the penalty's own.
    expect(
      finalize({ penalty_evidence: [verifiedBare] }).summary.payments.fee_parties,
    ).toEqual([{ fee: LATE, paid_by: CLIENT, paid_to: PROVIDER }]);
  });

  it("trusts words claimed for two parties across obligations, the payment, fees and penalties nowhere", () => {
    // A penalty claims "The Client" for the Provider; everything else claims it for the Client.
    const conflicting = finalize({
      penalty_evidence: [
        proposal(EARLY, EARLY_QUOTE, claimOf()),
        proposal(BREAK, "unverified", claimOf(PROVIDER, "The Client")),
      ],
    });
    expect(conflicting.summary.cancellation.penalty_parties).toEqual([
      { penalty: EARLY, paid_by: null, paid_to: null },
    ]);
    expect(conflicting.payment_parties).toEqual(UNCLEAR);
    expect(conflicting.summary.payments.fee_parties).toEqual([
      { fee: LATE, paid_by: null, paid_to: null },
    ]);
    // The payment claims "The Client" for the Provider: the penalty is unclear too.
    const viaPayment = finalize(evidence(), undefined, {
      payment_evidence: { quote: QUOTE, segment: "full", ...claimOf(PROVIDER, "The Client") },
    });
    expect(viaPayment.summary.cancellation.penalty_parties).toEqual(NOBODY);
    // A fee claims "The Client" for the Provider: likewise.
    const viaFee = finalize(evidence(), undefined, {
      fee_evidence: [{ fee: LATE, quote: LATE_QUOTE, segment: "full", ...claimOf(PROVIDER, "The Client") }],
    });
    expect(viaFee.summary.cancellation.penalty_parties).toEqual(NOBODY);
    // An obligation claims "The Client" for the Provider: likewise.
    const viaObligation = finalize(evidence(), {
      obligation_evidence: [
        {
          obligation: OBLIGATION,
          quote: OBLIGATION_QUOTE,
          segment: "full",
          owed_by: PROVIDER,
          owed_by_term: "The Client",
        },
      ],
    });
    expect(viaObligation.summary.cancellation.penalty_parties).toEqual(NOBODY);
    // A penalty claims the obligation's words for the Client: the obligation is Unclear.
    const ownedTwice = finalize({
      penalty_evidence: [proposal(EARLY, EARLY_QUOTE, claimOf(CLIENT, "The Provider"))],
    });
    expect(ownedTwice.obligation_attributions).toEqual([{ obligation: OBLIGATION, owed_by: null }]);
    expect(ownedTwice.summary.cancellation.penalty_parties).toEqual([
      { penalty: EARLY, paid_by: null, paid_to: null },
    ]);
  });

  it("never turns a failed check on a penalty into the other party", () => {
    // The Provider is not named first, so no payer, and never the Client instead.
    expect(
      finalize(evidence(claimOf(PROVIDER, "the Provider", CLIENT, "the Client"))).summary
        .cancellation.penalty_parties,
    ).toEqual(NOBODY);
    // A payee that fails its check leaves only the payer.
    expect(
      finalize(evidence(claimOf(CLIENT, "the Client", PROVIDER, "the Supplier"))).summary
        .cancellation.penalty_parties,
    ).toEqual([
      { penalty: EARLY, paid_by: CLIENT, paid_to: null },
      { penalty: CHARGE, paid_by: null, paid_to: null },
    ]);
  });

  it("drops a malformed penalty claim without rejecting its quotation", () => {
    const stored = finalize({
      penalty_evidence: [
        proposal(EARLY, EARLY_QUOTE, { paid_by: 7, paid_by_term: ["The Client"], paid_to: "" }),
      ],
    });
    expect(stored.summary.cancellation.penalty_citations).toEqual([
      { penalty: EARLY, citation: expect.objectContaining({ status: "verified" }) },
    ]);
    expect(stored.summary.cancellation.penalty_parties).toEqual([
      { penalty: EARLY, paid_by: null, paid_to: null },
    ]);
  });

  it("asks the model for each penalty's payer, payee and naming words, with null for passive wording", () => {
    const { prompt } = buildAnalysisPrompt("Contract body");
    expect(prompt).toContain(
      'In each "summary.cancellation.penalty_evidence" entry, "paid_by", "paid_by_term", "paid_to" and "paid_to_term" say who pays that penalty to whom',
    );
    expect(prompt).toContain('null for passive wording with no named payer (for example "An early termination fee applies")');
    expect(prompt).toContain('"paid_by": "the party that pays this penalty, exactly as listed in parties, or null"');
  });

  it("decides one entry per distinct penalty, from listedPartiesFrom", () => {
    expect(
      listedPartiesFrom({
        fact: LISTED_PENALTIES,
        items: [
          { item: EARLY, quote: EARLY_QUOTE, claim: claimOf(CLIENT, "the Client") },
          { item: EARLY, quote: EARLY_QUOTE, claim: claimOf(PROVIDER, "the Provider") },
        ],
        parties: PARTIES,
      }),
    ).toEqual([{ penalty: EARLY, paid_by: CLIENT, paid_to: PROVIDER }]);
    expect(penaltyTermClaims([claimOf(), null, "x"])).toEqual([
      { party: CLIENT, term: "The Client" },
      { party: PROVIDER, term: "the Provider" },
    ]);
    expect(listedPartiesKey(LISTED_PENALTIES)).toBe("penalty_parties");
    expect(listedPartiesKey(LISTED_FEES)).toBe("fee_parties");
  });
});

describe("listedPartiesLine for penalties", () => {
  const EARLY = "Early termination fee of 500 GBP";
  const CHARGE = "Cancellation charge of 100 GBP";
  const report = (cancellation: Record<string, unknown> = {}) => ({
    parties: PARTIES,
    summary: {
      payments: { amount: null, frequency: null, fees: [] },
      cancellation: {
        how: "In writing",
        penalties: [EARLY, CHARGE],
        penalty_parties: [{ penalty: EARLY, paid_by: CLIENT, paid_to: PROVIDER }],
        ...cancellation,
      },
    },
  });
  const line = (
    cancellation: Record<string, unknown>,
    penalty: unknown = EARLY,
    party: string | null = null,
  ) => listedPartiesLine(LISTED_PENALTIES, report(cancellation), penalty, party);

  it("labels a penalty the report records, by its exact text", () => {
    expect(line({})).toBe(`Paid by ${CLIENT} to ${PROVIDER}`);
    expect(line({}, EARLY, CLIENT)).toBe(`You pay ${PROVIDER}`);
    expect(line({}, EARLY, PROVIDER)).toBe(`${CLIENT} pays you`);
    const payerOnly = { penalty_parties: [{ penalty: EARLY, paid_by: CLIENT, paid_to: null }] };
    expect(line(payerOnly)).toBe(`Paid by ${CLIENT}`);
    expect(line(payerOnly, EARLY, CLIENT)).toBe("You pay this");
    expect(line({ penalty_parties: [{ penalty: EARLY, paid_by: null, paid_to: null }] })).toBe(
      "Unclear who pays this",
    );
  });

  it("shows nothing for a penalty without an entry or a report stored before penalty_parties", () => {
    expect(line({}, CHARGE)).toBeNull();
    expect(line({}, `${EARLY} `)).toBeNull();
    expect(line({ penalty_parties: undefined }, EARLY, CLIENT)).toBeNull();
    expect(storedListedParties(LISTED_PENALTIES, report({ penalty_parties: undefined }), EARLY)).toBeUndefined();
    expect(storedListedParties(LISTED_PENALTIES, { parties: PARTIES }, EARLY)).toBeUndefined();
    expect(storedListedParties(LISTED_PENALTIES, report(), CHARGE)).toBeNull();
    // A fee entry never answers for a penalty, nor a penalty entry for a fee.
    expect(
      storedListedParties(LISTED_FEES, { parties: PARTIES, summary: report().summary }, EARLY),
    ).toBeUndefined();
  });

  it("keeps only listed parties, and a payee only with a different payer", () => {
    const stored = (paid_by: unknown, paid_to: unknown) =>
      storedListedParties(
        LISTED_PENALTIES,
        report({ penalty_parties: [{ penalty: EARLY, paid_by, paid_to }] }),
        EARLY,
      );
    expect(stored("Someone", PROVIDER)).toEqual(UNCLEAR);
    expect(stored(CLIENT, CLIENT)).toEqual({ paid_by: CLIENT, paid_to: null });
    expect(stored(CLIENT, BANK)).toEqual({ paid_by: CLIENT, paid_to: null });
  });

  it("says whether any listed penalty shows a line, which the note follows", () => {
    expect(anyListedPartiesLine(LISTED_PENALTIES, report())).toBe(true);
    expect(anyListedPartiesLine(LISTED_PENALTIES, report({ penalty_parties: [] }))).toBe(false);
    expect(anyListedPartiesLine(LISTED_PENALTIES, report({ penalty_parties: undefined }))).toBe(false);
    // An entry for a penalty no longer listed shows no line.
    expect(anyListedPartiesLine(LISTED_PENALTIES, report({ penalties: [CHARGE] }))).toBe(false);
    // Penalty lines never move the Payments and fees note.
    expect(paymentPartiesNotePlacement(report())).toBeNull();
  });
});

describe("listedPartiesLine for fees", () => {
  const LATE = "Late payment fee of 50 GBP";
  const SETUP = "Setup fee of 300 GBP";
  const report = (payments: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) => ({
    parties: PARTIES,
    summary: {
      payments: {
        amount: null,
        frequency: null,
        fees: [LATE, SETUP],
        fee_parties: [{ fee: LATE, paid_by: CLIENT, paid_to: PROVIDER }],
        ...payments,
      },
    },
    ...fields,
  });

  it("labels a fee the report records, by its exact text", () => {
    expect(listedPartiesLine(LISTED_FEES, report(), LATE)).toBe(`Paid by ${CLIENT} to ${PROVIDER}`);
    expect(listedPartiesLine(LISTED_FEES, report(), LATE, CLIENT)).toBe(`You pay ${PROVIDER}`);
    expect(listedPartiesLine(LISTED_FEES, report(), LATE, PROVIDER)).toBe(`${CLIENT} pays you`);
    expect(
      listedPartiesLine(LISTED_FEES, report({ fee_parties: [{ fee: LATE, paid_by: null, paid_to: null }] }), LATE),
    ).toBe("Unclear who pays this");
    expect(
      listedPartiesLine(LISTED_FEES, report({ fee_parties: [{ fee: LATE, paid_by: CLIENT, paid_to: null }] }), LATE, CLIENT),
    ).toBe("You pay this");
  });

  it("shows nothing for a fee without an entry or a report stored before fee_parties", () => {
    expect(listedPartiesLine(LISTED_FEES, report(), SETUP)).toBeNull();
    expect(listedPartiesLine(LISTED_FEES, report(), `${LATE} `)).toBeNull();
    expect(listedPartiesLine(LISTED_FEES, report({ fee_parties: undefined }), LATE, CLIENT)).toBeNull();
    expect(storedListedParties(LISTED_FEES, report({ fee_parties: undefined }), LATE)).toBeUndefined();
    expect(storedListedParties(LISTED_FEES, { parties: PARTIES }, LATE)).toBeUndefined();
    expect(storedListedParties(LISTED_FEES, report(), SETUP)).toBeNull();
  });

  it("keeps only listed parties, and a payee only with a different payer", () => {
    const stored = (paid_by: unknown, paid_to: unknown) =>
      storedListedParties(LISTED_FEES, report({ fee_parties: [{ fee: LATE, paid_by, paid_to }] }), LATE);
    expect(stored("Someone", PROVIDER)).toEqual(UNCLEAR);
    expect(stored(null, PROVIDER)).toEqual(UNCLEAR);
    expect(stored(CLIENT, CLIENT)).toEqual({ paid_by: CLIENT, paid_to: null });
    expect(stored(CLIENT, BANK)).toEqual({ paid_by: CLIENT, paid_to: null });
  });

  it("places the reading note once: with the payment's line, else with the fees, else nowhere", () => {
    const payment = { amount: "1,200 GBP", frequency: "Monthly" };
    const paid = { payment_parties: { paid_by: CLIENT, paid_to: PROVIDER } };
    expect(paymentPartiesNotePlacement(report(payment, paid))).toBe("payment");
    expect(paymentPartiesNotePlacement(report(payment))).toBe("fees");
    expect(paymentPartiesNotePlacement(report())).toBe("fees");
    expect(anyListedPartiesLine(LISTED_FEES, report())).toBe(true);
    expect(paymentPartiesNotePlacement(report({ fee_parties: [] }))).toBeNull();
    expect(paymentPartiesNotePlacement(report({ fee_parties: undefined }))).toBeNull();
    // A fee entry for a fee no longer listed shows no line.
    expect(paymentPartiesNotePlacement(report({ fees: [SETUP] }))).toBeNull();
  });
});
