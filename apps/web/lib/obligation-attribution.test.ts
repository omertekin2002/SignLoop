import { describe, expect, it } from "vitest";
import {
  attributeObligations,
  attributeObligationsFrom,
  groupObligationsByParty,
  otherListedParties,
  obligationGroupsNote,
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

describe("groupObligationsByParty", () => {
  const AGENCY = "Northwind Hosting Ltd";
  const HOST = "Host the website";
  const REVIEW = "Review the designs";
  const INSURE = "Keep insurance in force";

  const report = (attributions: { obligation: string; owed_by: string | null }[], extra = {}) => ({
    parties: PARTIES,
    obligations: attributions.map((entry) => entry.obligation),
    obligation_attributions: attributions,
    ...extra,
  });

  /** Each group as its heading, owner line, and its lists' headings and items with their indexes. */
  const shape = (groups: ReturnType<typeof groupObligationsByParty>) =>
    groups?.map((group) => ({
      heading: group.heading,
      ownerLine: group.ownerLine,
      lists: group.lists.map((list) => ({
        heading: list.heading,
        items: list.items.map(({ item, index }) => `${index}:${item}`),
      })),
    }));

  const flatCount = (groups: ReturnType<typeof groupObligationsByParty>) =>
    (groups ?? []).flatMap((group) => group.lists.flatMap((list) => list.items)).length;

  it("groups two parties into what you deliver, what you receive and unclear, in list order", () => {
    const groups = groupObligationsByParty(
      report([
        { obligation: PAY, owed_by: CLIENT },
        { obligation: BUILD, owed_by: PROVIDER },
        { obligation: REVIEW, owed_by: null },
        { obligation: HOST, owed_by: PROVIDER },
      ]),
      PROVIDER,
    );
    expect(shape(groups)).toEqual([
      {
        heading: "What you deliver",
        ownerLine: null,
        lists: [{ heading: null, items: [`1:${BUILD}`, `3:${HOST}`] }],
      },
      {
        heading: "What you receive",
        ownerLine: `Owed by ${CLIENT}`,
        lists: [{ heading: null, items: [`0:${PAY}`] }],
      },
      {
        heading: "Unclear who owes this",
        ownerLine: null,
        lists: [{ heading: null, items: [`2:${REVIEW}`] }],
      },
    ]);
    expect(flatCount(groups)).toBe(4);
    // The other side's view of the same report.
    expect(shape(groupObligationsByParty(report([
      { obligation: PAY, owed_by: CLIENT },
      { obligation: BUILD, owed_by: PROVIDER },
    ]), CLIENT))?.map((group) => [group.heading, group.ownerLine])).toEqual([
      ["What you deliver", null],
      ["What you receive", `Owed by ${PROVIDER}`],
    ]);
  });

  it("lists each other party's duties under its own heading when there are three parties", () => {
    const groups = groupObligationsByParty(
      report(
        [
          { obligation: HOST, owed_by: AGENCY },
          { obligation: PAY, owed_by: CLIENT },
          { obligation: BUILD, owed_by: PROVIDER },
          { obligation: INSURE, owed_by: AGENCY },
        ],
        { parties: [PROVIDER, CLIENT, AGENCY] },
      ),
      PROVIDER,
    );
    expect(shape(groups)).toEqual([
      {
        heading: "What you deliver",
        ownerLine: null,
        lists: [{ heading: null, items: [`2:${BUILD}`] }],
      },
      {
        heading: "What the other parties owe",
        ownerLine: null,
        // In the report's `parties` order, each keeping its obligations' list order.
        lists: [
          { heading: `Owed by ${CLIENT}`, items: [`1:${PAY}`] },
          { heading: `Owed by ${AGENCY}`, items: [`0:${HOST}`, `3:${INSURE}`] },
        ],
      },
    ]);
    // With three parties listed but only one other owing anything, it is still "What the other
    // parties owe", with that party's sub-list: "What you receive" needs exactly one other listed party.
    expect(
      shape(
        groupObligationsByParty(
          report(
            [
              { obligation: BUILD, owed_by: PROVIDER },
              { obligation: HOST, owed_by: AGENCY },
            ],
            { parties: [PROVIDER, CLIENT, AGENCY] },
          ),
          PROVIDER,
        ),
      ),
    ).toEqual([
      { heading: "What you deliver", ownerLine: null, lists: [{ heading: null, items: [`0:${BUILD}`] }] },
      {
        heading: "What the other parties owe",
        ownerLine: null,
        lists: [{ heading: `Owed by ${AGENCY}`, items: [`1:${HOST}`] }],
      },
    ]);
    // Every obligation owed by one of two other listed parties: never "What you receive".
    expect(
      groupObligationsByParty(
        report(
          [
            { obligation: BUILD, owed_by: CLIENT },
            { obligation: PAY, owed_by: CLIENT },
          ],
          { parties: [PROVIDER, CLIENT, AGENCY] },
        ),
        PROVIDER,
      )?.map((group) => [group.heading, group.ownerLine, group.lists.map((list) => list.heading)]),
    ).toEqual([["What the other parties owe", null, [`Owed by ${CLIENT}`]]]);
  });

  it("keeps the flat list for a report whose parties do not list the confirmed party exactly", () => {
    // An earlier analysis that named the same side differently.
    const earlier = {
      parties: ["Example Studio Limited", CLIENT],
      obligations: [BUILD, PAY],
      obligation_attributions: [
        { obligation: BUILD, owed_by: "Example Studio Limited" },
        { obligation: PAY, owed_by: CLIENT },
      ],
    };
    expect(groupObligationsByParty(earlier, PROVIDER)).toBeNull();
    expect(groupObligationsByParty({ ...earlier, parties: undefined }, PROVIDER)).toBeNull();
    expect(groupObligationsByParty({ ...earlier, parties: [] }, CLIENT)).toBeNull();
    // Listed with other spacing is not listed exactly.
    expect(
      groupObligationsByParty({ ...earlier, parties: [` ${PROVIDER}`, CLIENT] }, PROVIDER),
    ).toBeNull();
    // The same report, read as the party it does list, is grouped.
    expect(groupObligationsByParty(earlier, CLIENT)?.map((group) => group.heading)).toEqual([
      "What you deliver",
      "What you receive",
    ]);
  });

  it("puts everything under Unclear when nothing is attributed, never under you", () => {
    const groups = groupObligationsByParty(
      report([
        { obligation: BUILD, owed_by: null },
        { obligation: PAY, owed_by: null },
      ]),
      PROVIDER,
    );
    expect(shape(groups)).toEqual([
      {
        heading: "Unclear who owes this",
        ownerLine: null,
        lists: [{ heading: null, items: [`0:${BUILD}`, `1:${PAY}`] }],
      },
    ]);
  });

  it("puts nothing under deliver for a confirmed party the attributions never name", () => {
    const groups = groupObligationsByParty(
      report(
        [
          { obligation: BUILD, owed_by: PROVIDER },
          { obligation: PAY, owed_by: CLIENT },
          { obligation: REVIEW, owed_by: null },
        ],
        { parties: [PROVIDER, CLIENT, AGENCY] },
      ),
      AGENCY,
    );
    expect(groups?.map((group) => group.heading)).toEqual([
      "What the other parties owe",
      "Unclear who owes this",
    ]);
    expect(flatCount(groups)).toBe(3);
    // Matching is exact: another case or spacing of the confirmed party is never "you".
    for (const near of [PROVIDER.toUpperCase(), ` ${PROVIDER}`, "Example Studio"]) {
      expect(
        groupObligationsByParty(report([{ obligation: BUILD, owed_by: PROVIDER }]), near)?.[0]
          ?.heading,
      ).not.toBe("What you deliver");
    }
  });

  it("treats an obligation missing from the attributions, or owed by an unlisted party, as Unclear", () => {
    const groups = groupObligationsByParty(
      {
        parties: PARTIES,
        obligations: [BUILD, PAY, REVIEW],
        obligation_attributions: [
          { obligation: BUILD, owed_by: PROVIDER },
          { obligation: REVIEW, owed_by: "Someone else" },
        ],
      },
      PROVIDER,
    );
    expect(shape(groups)).toEqual([
      {
        heading: "What you deliver",
        ownerLine: null,
        lists: [{ heading: null, items: [`0:${BUILD}`] }],
      },
      {
        heading: "Unclear who owes this",
        ownerLine: null,
        lists: [{ heading: null, items: [`1:${PAY}`, `2:${REVIEW}`] }],
      },
    ]);
  });

  it("keeps a party named with other spacing out of the other parties, as Unclear", () => {
    const spaced = ` ${PROVIDER}`;
    const groups = groupObligationsByParty(
      {
        parties: [PROVIDER, spaced, CLIENT],
        obligations: [BUILD, PAY],
        obligation_attributions: [
          { obligation: BUILD, owed_by: spaced },
          { obligation: PAY, owed_by: CLIENT },
        ],
      },
      PROVIDER,
    );
    // The spaced entry is listed as another party, so the Client is not "the other side".
    expect(groups?.map((group) => [group.heading, group.lists.map((list) => list.heading)])).toEqual([
      ["What the other parties owe", [`Owed by ${CLIENT}`]],
      ["Unclear who owes this", [null]],
    ]);
  });

  it("lists a duplicated obligation once per entry, each with its own position", () => {
    const groups = groupObligationsByParty(
      {
        parties: PARTIES,
        obligations: [BUILD, PAY, BUILD],
        obligation_attributions: [
          { obligation: BUILD, owed_by: PROVIDER },
          { obligation: PAY, owed_by: CLIENT },
        ],
      },
      PROVIDER,
    );
    expect(shape(groups)?.[0]).toEqual({
      heading: "What you deliver",
      ownerLine: null,
      lists: [{ heading: null, items: [`0:${BUILD}`, `2:${BUILD}`] }],
    });
    expect(flatCount(groups)).toBe(3);
  });

  it("skips blank entries and keeps the flat list when there is nothing to group", () => {
    const attributed = report([{ obligation: BUILD, owed_by: PROVIDER }]);
    expect(
      shape(
        groupObligationsByParty(
          { ...attributed, obligations: ["", BUILD, "  ", 7, null] },
          PROVIDER,
        ),
      ),
    ).toEqual([
      {
        heading: "What you deliver",
        ownerLine: null,
        lists: [{ heading: null, items: [`1:${BUILD}`] }],
      },
    ]);
    // No party, a report stored before attributions, or no obligations: the flat list.
    expect(groupObligationsByParty(attributed, null)).toBeNull();
    expect(groupObligationsByParty(attributed, undefined)).toBeNull();
    expect(groupObligationsByParty(attributed, "")).toBeNull();
    expect(groupObligationsByParty({ parties: PARTIES, obligations: [BUILD] }, PROVIDER)).toBeNull();
    expect(groupObligationsByParty({ ...attributed, obligations: [] }, PROVIDER)).toBeNull();
    expect(groupObligationsByParty({ ...attributed, obligations: "x" }, PROVIDER)).toBeNull();
    expect(groupObligationsByParty(null, PROVIDER)).toBeNull();
  });

  it("shares the one-other-listed-party rule", () => {
    expect(otherListedParties({ parties: [PROVIDER, CLIENT] }, PROVIDER)).toEqual([CLIENT]);
    expect(otherListedParties({ parties: [PROVIDER, CLIENT, PROVIDER, CLIENT] }, PROVIDER)).toEqual([
      CLIENT,
    ]);
    expect(otherListedParties({ parties: [CLIENT] }, PROVIDER)).toBeNull();
    expect(otherListedParties({ parties: [` ${PROVIDER}`, CLIENT] }, PROVIDER)).toBeNull();
    expect(otherListedParties(null, PROVIDER)).toBeNull();
    expect(otherListedParties({ parties: [PROVIDER, CLIENT, "Third"] }, PROVIDER)).toEqual([
      CLIENT,
      "Third",
    ]);
    expect(otherListedParties({ parties: [PROVIDER] }, PROVIDER)).toEqual([]);
  });

  it("names the confirmed party in its note", () => {
    expect(obligationGroupsNote(PROVIDER)).toBe(`Grouped by the party you confirmed: ${PROVIDER}.`);
  });
});
