import { describe, expect, it } from "vitest";
import { attachAnalysisSources } from "./analysis-sources";
import {
  EITHER_PARTY,
  exitRightHolderFrom,
  exitRightHolderLabel,
  exitRightHolderLine,
  exitRightHoldersFrom,
  exitRightTermClaims,
  listedExitRights,
  storedExitRightHolder,
} from "./exit-rights";
import { LISTED_EXIT_RIGHTS, listedCitationRef } from "./listed-citations";

const CONTRACT_ID = "5b0f6c0e-4a8e-4f73-9a51-0f1f6f1e2a10";
const PROVIDER = "Acme Supplies Ltd";
const CUSTOMER = "The Customer";
const PARTIES = [PROVIDER, CUSTOMER];

const CUSTOMER_CLAUSE = "The Customer may terminate this agreement on 30 days' written notice.";
const EITHER_CLAUSE =
  "Either party may terminate this agreement if the other commits a material breach.";
const PROVIDER_CLAUSE = "The Provider may terminate this agreement for convenience.";
const OBLIGATION_CLAUSE = "The Provider will deliver the goods to the Customer.";
const PAYMENT_CLAUSE = "The Customer will pay the Provider 100 EUR each month.";
const TEXT = [CUSTOMER_CLAUSE, EITHER_CLAUSE, PROVIDER_CLAUSE, OBLIGATION_CLAUSE, PAYMENT_CLAUSE].join(
  "\n",
);

const CUSTOMER_RIGHT = "The Customer may end the agreement on 30 days' notice";
const EITHER_RIGHT = "Either party may end the agreement for material breach";
const PROVIDER_RIGHT = "The Provider may end the agreement for convenience";

const proposal = (
  exit_right: string,
  quote: string,
  claim: { held_by?: string | null; held_by_term?: string | null } = {},
) => ({ exit_right, quote, segment: "full", ...claim });

const report = (
  cancellation: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({
  summary: {
    cancellation: { how: "Written notice", notice_period_days: null, penalties: [], ...cancellation },
  },
  parties: PARTIES,
  ...extra,
});

type Attached = {
  summary: { cancellation: Record<string, unknown> };
  obligation_attributions?: unknown;
  payment_parties?: unknown;
};
const attach = (input: Record<string, unknown>) =>
  attachAnalysisSources(input, CONTRACT_ID, TEXT) as unknown as Attached;

describe("exitRightHolderFrom", () => {
  const holder = (
    quote: string | null,
    claim: unknown,
    otherClaims: { party: unknown; term: unknown }[] = [],
  ) => exitRightHolderFrom({ quote, parties: PARTIES, claim, otherClaims });

  it("keeps a party its quotation names first by the claimed words", () => {
    expect(holder(CUSTOMER_CLAUSE, { held_by: CUSTOMER, held_by_term: "Customer" })).toBe(CUSTOMER);
  });

  it("keeps nothing without a verified quotation or a claim", () => {
    expect(holder(null, { held_by: CUSTOMER, held_by_term: "Customer" })).toBeNull();
    expect(holder(CUSTOMER_CLAUSE, null)).toBeNull();
    expect(holder(CUSTOMER_CLAUSE, { held_by: null, held_by_term: null })).toBeNull();
    expect(holder(CUSTOMER_CLAUSE, { held_by: CUSTOMER })).toBeNull();
  });

  it("refuses a party the analysis does not list", () => {
    expect(holder(CUSTOMER_CLAUSE, { held_by: "Customer", held_by_term: "Customer" })).toBeNull();
  });

  it("refuses words that are not in the quotation, or not as whole words", () => {
    expect(holder(CUSTOMER_CLAUSE, { held_by: CUSTOMER, held_by_term: "Client" })).toBeNull();
    expect(
      holder("The Customers may terminate this agreement.", {
        held_by: CUSTOMER,
        held_by_term: "Customer",
      }),
    ).toBeNull();
  });

  it("refuses a holder when another party is named first, by name or by words claimed for it", () => {
    const quote = "If the Provider breaches, the Customer may terminate this agreement.";
    const claim = { held_by: CUSTOMER, held_by_term: "the Customer" };
    // Without a claim for "the Provider", nothing says those words name another party.
    expect(holder(quote, claim)).toBe(CUSTOMER);
    expect(holder(quote, claim, [{ party: PROVIDER, term: "the Provider" }])).toBeNull();
    expect(
      holder(`${PROVIDER} or the Customer may terminate this agreement.`, claim),
    ).toBeNull();
  });

  it("never turns a failed claim into another party or into either", () => {
    // The quotation names the Customer, but the claim gives its words to the Provider.
    expect(holder(CUSTOMER_CLAUSE, { held_by: PROVIDER, held_by_term: "Customer" })).toBeNull();
    // The quotation gives the right to either party, but the claim names one.
    expect(holder(EITHER_CLAUSE, { held_by: CUSTOMER, held_by_term: "Customer" })).toBeNull();
  });

  it("refuses a named holder when an either-party phrase comes before its words", () => {
    expect(
      holder("Either party, and in particular the Customer, may terminate this agreement.", {
        held_by: CUSTOMER,
        held_by_term: "the Customer",
      }),
    ).toBeNull();
  });

  it("keeps either for each whole-word either-party phrase", () => {
    for (const quote of [
      EITHER_CLAUSE,
      "Each party may end this agreement on 90 days' notice.",
      "Both parties may stop the renewal by written notice.",
      "Either of the parties may terminate on 30 days' notice.",
      "This agreement renews unless EITHER  PARTY gives notice.",
    ]) {
      expect(holder(quote, { held_by: "either", held_by_term: null })).toBe(EITHER_PARTY);
    }
    // The claim's own spelling of "either" does not matter; the stored value is always "either".
    expect(holder(EITHER_CLAUSE, { held_by: " Either " })).toBe(EITHER_PARTY);
  });

  it("refuses either when the quotation gives the right to one party", () => {
    expect(holder(PROVIDER_CLAUSE, { held_by: "either", held_by_term: null })).toBeNull();
    expect(
      holder("A party may terminate this agreement on notice.", { held_by: "either" }),
    ).toBeNull();
    // "neither party" and "either partys" are not the phrase as whole words.
    expect(holder("Neither party may terminate this agreement early.", { held_by: "either" })).toBeNull();
  });

  it("refuses either when the matched phrase does not name who can exercise the right", () => {
    expect(
      holder("Either party’s material breach gives the Customer the right to terminate.", {
        held_by: "either",
        held_by_term: null,
      }),
    ).toBeNull();
    expect(
      holder("Upon breach by either party, the Customer may terminate this agreement.", {
        held_by: "either",
      }),
    ).toBeNull();
    expect(
      holder("If either party commits a material breach, the Customer may terminate.", {
        held_by: "either",
      }),
    ).toBeNull();
    expect(
      holder("Nothing in this agreement grants either party the right to terminate for convenience.", {
        held_by: "either",
      }),
    ).toBeNull();
    expect(
      holder("This agreement does not grant either party a right to cancel.", {
        held_by: "either",
      }),
    ).toBeNull();
    expect(
      holder("This agreement doesn’t grant either party a right to cancel.", {
        held_by: "either",
      }),
    ).toBeNull();
    expect(
      holder("Nothing in Section 4.2 grants either party a right to cancel.", {
        held_by: "either",
      }),
    ).toBeNull();
    expect(
      holder("Nothing in the U.S. Terms grants either party a right to cancel.", {
        held_by: "either",
      }),
    ).toBeNull();
    expect(
      holder("Under no circumstances may either party terminate this agreement.", {
        held_by: "either",
      }),
    ).toBeNull();
    expect(
      holder("Either party has a right to terminate this agreement on 30 days' written notice.", {
        held_by: "either",
      }),
    ).toBe(EITHER_PARTY);
    expect(
      holder("This agreement may be terminated by either party on 30 days' notice.", {
        held_by: "either",
      }),
    ).toBe(EITHER_PARTY);
    // Possessive or non-exercising named parties are refused too.
    expect(
      holder("The Provider's material breach gives the Customer the right to terminate.", {
        held_by: PROVIDER,
        held_by_term: "The Provider",
      }),
    ).toBeNull();
    expect(
      holder("This agreement may be terminated on 30 days' notice to the Provider.", {
        held_by: PROVIDER,
        held_by_term: "the Provider",
      }),
    ).toBeNull();
  });

  it("refuses either when a party's name or words claimed for a party come before the phrase", () => {
    expect(
      holder("If the Customer moves premises, either party may terminate this agreement.", {
        held_by: "either",
      }),
    ).toBeNull();
    const quote = "If the Supplier is acquired, either party may terminate this agreement.";
    expect(holder(quote, { held_by: "either" })).toBe(EITHER_PARTY);
    expect(
      holder(quote, { held_by: "either" }, [{ party: PROVIDER, term: "the Supplier" }]),
    ).toBeNull();
  });

  it("refuses words claimed for two parties anywhere in the analysis", () => {
    expect(
      holder(CUSTOMER_CLAUSE, { held_by: CUSTOMER, held_by_term: "Customer" }, [
        { party: PROVIDER, term: "customer" },
      ]),
    ).toBeNull();
  });
});

describe("exitRightHoldersFrom and exitRightTermClaims", () => {
  it("gives one entry per distinct right, from its own claim", () => {
    expect(
      exitRightHoldersFrom({
        items: [
          { item: CUSTOMER_RIGHT, quote: CUSTOMER_CLAUSE, claim: { held_by: CUSTOMER, held_by_term: "Customer" } },
          { item: CUSTOMER_RIGHT, quote: CUSTOMER_CLAUSE, claim: { held_by: PROVIDER, held_by_term: "Customer" } },
          { item: EITHER_RIGHT, quote: EITHER_CLAUSE, claim: { held_by: "either" } },
        ],
        parties: PARTIES,
      }),
    ).toEqual([
      { exit_right: CUSTOMER_RIGHT, held_by: CUSTOMER },
      { exit_right: EITHER_RIGHT, held_by: EITHER_PARTY },
    ]);
  });

  it("claims the words of a named holder for that party, and an either claim's for nobody", () => {
    expect(
      exitRightTermClaims([
        { held_by: CUSTOMER, held_by_term: "Customer" },
        { held_by: "either", held_by_term: "Either party" },
        "not a claim",
      ]),
    ).toEqual([
      { party: CUSTOMER, term: "Customer" },
      { party: null, term: "Either party" },
    ]);
    expect(exitRightTermClaims(undefined)).toEqual([]);
  });
});

describe("exit rights in attachAnalysisSources", () => {
  it("cites only rights whose proposal verifies, and records a holder only for those", () => {
    const stored = attach(
      report({
        exit_rights: [CUSTOMER_RIGHT, EITHER_RIGHT, "The Customer may end it at any time"],
        exit_right_evidence: [
          proposal(CUSTOMER_RIGHT, CUSTOMER_CLAUSE, { held_by: CUSTOMER, held_by_term: "Customer" }),
          proposal(EITHER_RIGHT, EITHER_CLAUSE, { held_by: "either", held_by_term: null }),
          proposal("The Customer may end it at any time", "The Customer may end it at any time.", {
            held_by: CUSTOMER,
            held_by_term: "Customer",
          }),
        ],
      }),
    );
    const cancellation = stored.summary.cancellation;
    expect(cancellation).not.toHaveProperty("exit_right_evidence");
    expect(cancellation.exit_rights).toEqual([
      CUSTOMER_RIGHT,
      EITHER_RIGHT,
      "The Customer may end it at any time",
    ]);
    expect(cancellation.exit_right_citations).toEqual([
      {
        exit_right: CUSTOMER_RIGHT,
        citation: expect.objectContaining({ status: "verified", quote: CUSTOMER_CLAUSE }),
      },
      {
        exit_right: EITHER_RIGHT,
        citation: expect.objectContaining({ status: "verified", quote: EITHER_CLAUSE }),
      },
    ]);
    expect(cancellation.exit_right_holders).toEqual([
      { exit_right: CUSTOMER_RIGHT, held_by: CUSTOMER },
      { exit_right: EITHER_RIGHT, held_by: EITHER_PARTY },
    ]);
  });

  it("finds a right claimed for either but stated for one party Unclear", () => {
    const stored = attach(
      report({
        exit_rights: [PROVIDER_RIGHT],
        exit_right_evidence: [proposal(PROVIDER_RIGHT, PROVIDER_CLAUSE, { held_by: "either" })],
      }),
    );
    expect(stored.summary.cancellation.exit_right_holders).toEqual([
      { exit_right: PROVIDER_RIGHT, held_by: null },
    ]);
  });

  it("never keeps a model-sent exit_right_citations or exit_right_holders", () => {
    const forged = {
      exit_right_citations: [
        { exit_right: PROVIDER_RIGHT, citation: { status: "verified", quote: "forged" } },
      ],
      exit_right_holders: [{ exit_right: PROVIDER_RIGHT, held_by: CUSTOMER }],
    };
    const stored = attach(
      report({
        exit_rights: [PROVIDER_RIGHT],
        exit_right_evidence: [proposal(PROVIDER_RIGHT, "Not in the contract.", { held_by: "either" })],
        ...forged,
      }),
    );
    expect(stored.summary.cancellation.exit_right_citations).toEqual([]);
    expect(stored.summary.cancellation.exit_right_holders).toEqual([]);
    // A forged list with nothing else is dropped too.
    const alone = attach(report(forged));
    expect(alone.summary.cancellation.exit_right_citations).toEqual([]);
    expect(alone.summary.cancellation.exit_right_holders).toEqual([]);
  });

  it("adds no exit-right keys to a result without them, as reports stored before them are", () => {
    const stored = attach(report({}));
    expect(Object.keys(stored.summary.cancellation).filter((key) => key.startsWith("exit_right"))).toEqual(
      [],
    );
  });

  it("counts exit-right claims in term ownership across obligations, the payment and itself", () => {
    const stored = attach(
      report(
        {
          exit_rights: [PROVIDER_RIGHT, CUSTOMER_RIGHT],
          exit_right_evidence: [
            // "The Provider" claimed for the Customer, while the obligation claims it for the Provider.
            proposal(PROVIDER_RIGHT, PROVIDER_CLAUSE, { held_by: CUSTOMER, held_by_term: "The Provider" }),
            // "The Customer" claimed for the Provider, while the payment claims it for the Customer.
            proposal(CUSTOMER_RIGHT, CUSTOMER_CLAUSE, { held_by: PROVIDER, held_by_term: "The Customer" }),
          ],
        },
        {
          summary: {
            payments: {
              amount: "100 EUR",
              frequency: "monthly",
              fees: [],
              payment_evidence: {
                quote: PAYMENT_CLAUSE,
                segment: "full",
                paid_by: CUSTOMER,
                paid_by_term: "The Customer",
                paid_to: PROVIDER,
                paid_to_term: "the Provider",
              },
            },
            cancellation: {
              how: "Written notice",
              notice_period_days: null,
              penalties: [],
              exit_rights: [PROVIDER_RIGHT, CUSTOMER_RIGHT],
              exit_right_evidence: [
                proposal(PROVIDER_RIGHT, PROVIDER_CLAUSE, { held_by: CUSTOMER, held_by_term: "The Provider" }),
                proposal(CUSTOMER_RIGHT, CUSTOMER_CLAUSE, { held_by: PROVIDER, held_by_term: "The Customer" }),
              ],
            },
          },
          obligations: ["Deliver the goods"],
          obligation_evidence: [
            {
              obligation: "Deliver the goods",
              quote: OBLIGATION_CLAUSE,
              segment: "full",
              owed_by: PROVIDER,
              owed_by_term: "The Provider",
            },
          ],
        },
      ),
    );
    expect(stored.summary.cancellation.exit_right_holders).toEqual([
      { exit_right: PROVIDER_RIGHT, held_by: null },
      { exit_right: CUSTOMER_RIGHT, held_by: null },
    ]);
    // The exit rights' claims make the same words untrusted for the obligation and the payment.
    expect(stored.obligation_attributions).toEqual([
      { obligation: "Deliver the goods", owed_by: null },
    ]);
    expect(stored.payment_parties).toEqual({ paid_by: null, paid_to: null });
  });

  it("leaves the obligation and payment alone when exit-right claims agree with them", () => {
    const stored = attach({
      ...report({
        exit_rights: [CUSTOMER_RIGHT],
        exit_right_evidence: [
          proposal(CUSTOMER_RIGHT, CUSTOMER_CLAUSE, { held_by: CUSTOMER, held_by_term: "The Customer" }),
        ],
      }),
      obligations: ["Deliver the goods"],
      obligation_evidence: [
        {
          obligation: "Deliver the goods",
          quote: OBLIGATION_CLAUSE,
          segment: "full",
          owed_by: PROVIDER,
          owed_by_term: "The Provider",
        },
      ],
    });
    expect(stored.summary.cancellation.exit_right_holders).toEqual([
      { exit_right: CUSTOMER_RIGHT, held_by: CUSTOMER },
    ]);
    expect(stored.obligation_attributions).toEqual([
      { obligation: "Deliver the goods", owed_by: PROVIDER },
    ]);
  });
});

describe("stored exit-right holders and their labels", () => {
  const stored = {
    parties: PARTIES,
    summary: {
      cancellation: {
        exit_rights: [CUSTOMER_RIGHT, EITHER_RIGHT, PROVIDER_RIGHT, "Unquoted right", "  "],
        exit_right_holders: [
          { exit_right: CUSTOMER_RIGHT, held_by: CUSTOMER },
          { exit_right: EITHER_RIGHT, held_by: EITHER_PARTY },
          { exit_right: PROVIDER_RIGHT, held_by: "Somebody Else" },
        ],
      },
    },
  };

  it("lists the substantive rights with their stored positions", () => {
    expect(listedExitRights(stored)).toEqual([
      { item: CUSTOMER_RIGHT, index: 0 },
      { item: EITHER_RIGHT, index: 1 },
      { item: PROVIDER_RIGHT, index: 2 },
      { item: "Unquoted right", index: 3 },
    ]);
    expect(listedExitRights({ summary: { cancellation: { penalties: [] } } })).toEqual([]);
    expect(listedCitationRef(LISTED_EXIT_RIGHTS, 1)).toBe("exit-right-1");
  });

  it("reads a listed party, either, Unclear for an unlisted party, and nothing without an entry", () => {
    expect(storedExitRightHolder(stored, CUSTOMER_RIGHT)).toEqual({ held_by: CUSTOMER });
    expect(storedExitRightHolder(stored, EITHER_RIGHT)).toEqual({ held_by: EITHER_PARTY });
    expect(storedExitRightHolder(stored, PROVIDER_RIGHT)).toEqual({ held_by: null });
    expect(storedExitRightHolder(stored, "Unquoted right")).toBeNull();
    expect(
      storedExitRightHolder({ summary: { cancellation: { exit_rights: [CUSTOMER_RIGHT] } } }, CUSTOMER_RIGHT),
    ).toBeUndefined();
  });

  it("labels each holder without a confirmed party", () => {
    expect(exitRightHolderLine(stored, CUSTOMER_RIGHT)).toBe(`Held by ${CUSTOMER}`);
    expect(exitRightHolderLine(stored, EITHER_RIGHT)).toBe("Either party");
    expect(exitRightHolderLine(stored, PROVIDER_RIGHT)).toBe("Unclear who holds this right");
    expect(exitRightHolderLine(stored, "Unquoted right")).toBeNull();
  });

  it("speaks to the confirmed party", () => {
    expect(exitRightHolderLine(stored, CUSTOMER_RIGHT, CUSTOMER)).toBe("You hold this right");
    expect(exitRightHolderLine(stored, CUSTOMER_RIGHT, PROVIDER)).toBe(`${CUSTOMER} holds this right`);
    expect(exitRightHolderLine(stored, EITHER_RIGHT, PROVIDER)).toBe("Either party, including you");
    expect(exitRightHolderLine(stored, PROVIDER_RIGHT, PROVIDER)).toBe("Unclear who holds this right");
    expect(exitRightHolderLabel(CUSTOMER, "")).toBe(`Held by ${CUSTOMER}`);
  });
});
