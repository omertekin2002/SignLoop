import { describe, expect, it } from "vitest";
import {
  attributeObligations,
  attributeObligationsFrom,
  obligationOwnerLabel,
  recordsObligationOwners,
  storedObligationOwner,
  wholeWordIndex,
} from "@/lib/obligation-attribution";

const PROVIDER = "Example Studio Ltd";
const CLIENT = "Acme Retail plc";
const PARTIES = [PROVIDER, CLIENT];

const BUILD = "Build the website";
const BUILD_QUOTE =
  "The Provider will build the website described in the order form for the Client.";
const PAY = "Pay each invoice";
const PAY_QUOTE = "The Client shall pay each invoice within 14 days.";

/** One obligation's report fields with its verified quotation and the model's claim. */
function report(
  claims: Record<string, unknown>[],
  quotes: Record<string, string> = { [BUILD]: BUILD_QUOTE, [PAY]: PAY_QUOTE },
  fields: Record<string, unknown> = {},
) {
  return {
    obligations: [BUILD, PAY],
    parties: PARTIES,
    obligation_evidence: claims,
    obligation_citations: Object.entries(quotes).map(([obligation, quote]) => ({
      obligation,
      citation: { status: "verified", quote },
    })),
    ...fields,
  };
}

const buildBy = (owed_by: unknown, owed_by_term: unknown, quote = BUILD_QUOTE) => ({
  obligation: BUILD,
  quote,
  segment: "full",
  owed_by,
  owed_by_term,
});
const payBy = (owed_by: unknown, owed_by_term: unknown, quote = PAY_QUOTE) => ({
  obligation: PAY,
  quote,
  segment: "full",
  owed_by,
  owed_by_term,
});

const ownerOf = (attributions: { obligation: string; owed_by: string | null }[], obligation: string) =>
  attributions.find((entry) => entry.obligation === obligation)?.owed_by;

describe("wholeWordIndex", () => {
  it("finds whole words ignoring case and spacing, never inside a longer word", () => {
    expect(wholeWordIndex("Upon the Client's request", "the client")).toBe(5);
    expect(wholeWordIndex("The  Provider   shall", "the provider")).toBe(0);
    expect(wholeWordIndex("Clientele services", "Client")).toBe(-1);
    expect(wholeWordIndex("Subprovider", "provider")).toBe(-1);
    // Regular-expression characters are matched literally.
    expect(wholeWordIndex("Party a.b shall", "a.b")).toBe(6);
    expect(wholeWordIndex("Party axb shall", "a.b")).toBe(-1);
    expect(wholeWordIndex("Anything", "  ")).toBe(-1);
  });
});

describe("attributeObligations", () => {
  it("keeps a party the verified quotation names first, even when another party is named after it", () => {
    const attributions = attributeObligations(
      report([buildBy(PROVIDER, "The Provider"), payBy(CLIENT, "the Client")]),
    );
    expect(attributions).toEqual([
      { obligation: BUILD, owed_by: PROVIDER },
      { obligation: PAY, owed_by: CLIENT },
    ]);
  });

  it("is Unclear for an obligation with no verified quotation", () => {
    const attributions = attributeObligations(
      report([buildBy(PROVIDER, "The Provider"), payBy(CLIENT, "the Client")], {
        [PAY]: PAY_QUOTE,
      }),
    );
    expect(ownerOf(attributions, BUILD)).toBeNull();
    expect(ownerOf(attributions, PAY)).toBe(CLIENT);
  });

  it("is Unclear for a party not exactly in parties", () => {
    for (const owner of ["Example Studio", "example studio ltd", "The Provider", 42, ""]) {
      expect(
        ownerOf(attributeObligations(report([buildBy(owner, "The Provider")])), BUILD),
      ).toBeNull();
    }
  });

  it("is Unclear when the naming words are missing from the quotation or only part of a word", () => {
    for (const term of ["The Supplier", "Provid", null, undefined, "", 7]) {
      expect(ownerOf(attributeObligations(report([buildBy(PROVIDER, term)])), BUILD)).toBeNull();
    }
  });

  it("is Unclear when another party is named before the naming words (a swapped subject)", () => {
    const swapped = "Upon the Client's request, the Provider shall restore the backup.";
    const attributions = attributeObligations(
      report(
        [buildBy(PROVIDER, "the Provider", swapped), payBy(CLIENT, "the Client")],
        { [BUILD]: swapped, [PAY]: PAY_QUOTE },
      ),
    );
    // "the Client" is claimed for the Client elsewhere in this analysis, and comes first.
    expect(ownerOf(attributions, BUILD)).toBeNull();
    expect(ownerOf(attributions, PAY)).toBe(CLIENT);

    // Another party's own name coming first is enough too, with no other claim at all.
    const named = `At ${CLIENT}'s request, the Provider shall restore the backup.`;
    expect(
      ownerOf(
        attributeObligations(report([buildBy(PROVIDER, "the Provider", named)], { [BUILD]: named })),
        BUILD,
      ),
    ).toBeNull();
  });

  it("is Unclear when the naming words name the other party", () => {
    const swapped = "Upon the Client's request, the Provider shall restore the backup.";
    // The model swapped the subject: it says the Client owes this, naming the Provider's words.
    const attributions = attributeObligations(
      report(
        [buildBy(CLIENT, "the Provider", swapped), payBy(PROVIDER, "The Provider")],
        { [BUILD]: swapped, [PAY]: PAY_QUOTE },
      ),
    );
    expect(ownerOf(attributions, BUILD)).toBeNull();
    // Naming words that contain another party's name are refused too.
    const named = `${CLIENT} as purchaser shall pay each invoice within 14 days.`;
    expect(
      ownerOf(
        attributeObligations(
          report([payBy(PROVIDER, `${CLIENT} as purchaser`, named)], { [PAY]: named }),
        ),
        PAY,
      ),
    ).toBeNull();
  });

  it("is Unclear for both obligations when one set of words is claimed for two parties", () => {
    const attributions = attributeObligations(
      report([buildBy(PROVIDER, "The Provider"), payBy(CLIENT, "the provider")], {
        [BUILD]: BUILD_QUOTE,
        [PAY]: "The Provider will invoice; the Client shall pay each invoice within 14 days.",
      }),
    );
    expect(ownerOf(attributions, BUILD)).toBeNull();
    expect(ownerOf(attributions, PAY)).toBeNull();
  });

  it("is Unclear when claims about one obligation disagree, as sections can", () => {
    const attributions = attributeObligations(
      report([buildBy(PROVIDER, "The Provider"), buildBy(CLIENT, "the Client")]),
    );
    expect(ownerOf(attributions, BUILD)).toBeNull();
    // A joint-duty claim beside a party claim disagrees too.
    expect(
      ownerOf(
        attributeObligations(report([buildBy(PROVIDER, "The Provider"), buildBy(null, null)])),
        BUILD,
      ),
    ).toBeNull();
    // A proposal that says nothing about the party does not disagree.
    expect(
      ownerOf(
        attributeObligations(
          report([buildBy(PROVIDER, "The Provider"), { obligation: BUILD, quote: BUILD_QUOTE, segment: "full" }]),
        ),
        BUILD,
      ),
    ).toBe(PROVIDER);
  });

  it("is Unclear for a joint duty, and a joint duty's words do not unsettle other obligations", () => {
    const joint = "Each party shall keep the other's confidential information secret.";
    const attributions = attributeObligations({
      ...report([buildBy(PROVIDER, "The Provider"), payBy(null, "Each party", joint)], {
        [BUILD]: BUILD_QUOTE,
        [PAY]: joint,
      }),
    });
    expect(ownerOf(attributions, PAY)).toBeNull();
    expect(ownerOf(attributions, BUILD)).toBe(PROVIDER);
  });

  it("is Unclear when the cited clause names both parties as the joint subject of the same duty", () => {
    const shared = "The Provider and the Client shall share the cost.";
    expect(
      ownerOf(
        attributeObligations(
          report(
            [buildBy(PROVIDER, "The Provider", shared), payBy(CLIENT, "the Client")],
            { [BUILD]: shared, [PAY]: PAY_QUOTE },
          ),
        ),
        BUILD,
      ),
    ).toBeNull();

    // Direct party names joined as compound subject, with no other obligation claims at all.
    for (const quote of [
      "The Provider and the Client shall share the cost.",
      "The Provider, and the Client, shall share the cost.",
      "The Provider & the Client shall share the cost.",
      "Provider and Client shall share the cost.",
    ]) {
      expect(
        ownerOf(
          attributeObligations({
            obligations: [BUILD],
            parties: ["Provider", "Client"],
            obligation_evidence: [buildBy("Provider", "Provider", quote)],
            obligation_citations: [{ obligation: BUILD, citation: { status: "verified", quote } }],
          }),
          BUILD,
        ),
      ).toBeNull();
    }

    // A single-party duty whose object mentions the other party still keeps its owner.
    const single = "The Provider shall indemnify the Client against third-party claims.";
    expect(
      ownerOf(
        attributeObligations(
          report(
            [buildBy(PROVIDER, "The Provider", single), payBy(CLIENT, "the Client")],
            { [BUILD]: single, [PAY]: PAY_QUOTE },
          ),
        ),
        BUILD,
      ),
    ).toBe(PROVIDER);
  });

  it("returns one entry per distinct obligation, in list order, and nothing for an empty report", () => {
    expect(
      attributeObligations({ ...report([buildBy(PROVIDER, "The Provider")]), obligations: [PAY, BUILD, PAY] }),
    ).toEqual([
      { obligation: PAY, owed_by: null },
      { obligation: BUILD, owed_by: PROVIDER },
    ]);
    expect(attributeObligations({})).toEqual([]);
    expect(
      attributeObligations({ obligations: "x", parties: null, obligation_evidence: {}, obligation_citations: [null] }),
    ).toEqual([]);
  });

  it("never turns an attribution into the other party", () => {
    // Every claim either keeps its own party or becomes Unclear.
    const claims = [
      buildBy(PROVIDER, "The Provider"),
      buildBy(CLIENT, "the Client"),
      payBy(PROVIDER, "the Client"),
      payBy(CLIENT, "The Provider"),
    ];
    for (const claim of claims) {
      const owner = ownerOf(attributeObligations(report([claim])), claim.obligation);
      expect([claim.owed_by, null]).toContain(owner);
    }
  });
});

describe("attributeObligationsFrom", () => {
  it("weighs claims from every section, so a section that disagrees makes the merged item Unclear", () => {
    const section1 = [buildBy(PROVIDER, "The Provider")];
    const section2 = [buildBy(CLIENT, "the Client")];
    const quoteOf = (obligation: string) => (obligation === BUILD ? BUILD_QUOTE : null);
    expect(
      attributeObligationsFrom({ obligations: [BUILD], parties: PARTIES, claims: section1, quoteOf }),
    ).toEqual([{ obligation: BUILD, owed_by: PROVIDER }]);
    expect(
      attributeObligationsFrom({
        obligations: [BUILD],
        parties: PARTIES,
        claims: [...section1, ...section2],
        quoteOf,
      }),
    ).toEqual([{ obligation: BUILD, owed_by: null }]);
  });
});

describe("stored attributions", () => {
  const stored = {
    obligations: [BUILD, PAY],
    parties: PARTIES,
    obligation_attributions: [
      { obligation: BUILD, owed_by: PROVIDER },
      { obligation: PAY, owed_by: null },
    ],
  };

  it("reads each obligation's party, Unclear for null, unknown parties and unlisted items", () => {
    expect(recordsObligationOwners(stored)).toBe(true);
    expect(storedObligationOwner(stored, BUILD)).toBe(PROVIDER);
    expect(storedObligationOwner(stored, PAY)).toBeNull();
    expect(storedObligationOwner(stored, "Something else")).toBeNull();
    expect(storedObligationOwner(stored, 3)).toBeNull();
    expect(
      storedObligationOwner(
        { ...stored, obligation_attributions: [{ obligation: BUILD, owed_by: "Somebody" }] },
        BUILD,
      ),
    ).toBeNull();
  });

  it("leaves a report stored before attributions unattributed (legacy input)", () => {
    const legacy = { obligations: [BUILD], parties: PARTIES };
    expect(recordsObligationOwners(legacy)).toBe(false);
    expect(storedObligationOwner(legacy, BUILD)).toBeUndefined();
    expect(recordsObligationOwners(null)).toBe(false);
    expect(storedObligationOwner("x", BUILD)).toBeUndefined();
  });

  it("labels a party or Unclear, never \"you\"", () => {
    expect(obligationOwnerLabel(PROVIDER)).toBe(`Owed by ${PROVIDER}`);
    expect(obligationOwnerLabel(null)).toBe("Unclear who owes this");
  });
});
