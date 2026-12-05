import { describe, expect, it } from "vitest";
import { clarifyBeforeSigning, type ClarifyInput } from "@/lib/analysis-clarify";
import {
  YOUR_SIDE_PARTIAL,
  YOUR_SIDE_STALE,
  buildYourSide,
  recordsAttributions,
  yourSideUnclearLine,
  yourSideUnquotedLine,
  type YourSide,
} from "@/lib/your-side";

const PROVIDER = "Example Studio Ltd";
const CLIENT = "The Client";
const HOST = "Northwind Hosting Ltd";

const BUILD = "Build the website";
const PAY = "Pay each invoice within 14 days";
const SUPPORT = "Answer support requests";
const KEEP = "Keep records";

const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
const SOURCE = {
  contract_id: CONTRACT_ID,
  revision: `sha256:${"a".repeat(64)}`,
  index_unit: "unicode-code-points" as const,
};

function citation(quote: string, start = 100) {
  return { ...SOURCE, status: "verified" as const, quote, start, end: start + quote.length };
}

/**
 * A two-party report recording every kind of attribution. Of its two Unclear items, the obligation
 * (KEEP) has a verified quotation and the Rush fee has none.
 */
function report(overrides: Record<string, unknown> = {}, summary: Record<string, unknown> = {}) {
  return {
    source: SOURCE,
    parties: [PROVIDER, CLIENT],
    obligations: [BUILD, PAY, KEEP],
    obligation_citations: [{ obligation: KEEP, citation: citation("Records are kept.") }],
    obligation_attributions: [
      { obligation: BUILD, owed_by: PROVIDER },
      { obligation: PAY, owed_by: CLIENT },
      { obligation: KEEP, owed_by: null },
    ],
    payment_parties: { paid_by: CLIENT, paid_to: PROVIDER },
    summary: {
      payments: {
        amount: "£4,000",
        frequency: "per month",
        fees: ["Late fee of 2%", "Rush fee"],
        fee_parties: [
          { fee: "Late fee of 2%", paid_by: CLIENT, paid_to: null },
          { fee: "Rush fee", paid_by: null, paid_to: null },
        ],
        ...(summary.payments as object),
      },
      cancellation: {
        penalties: ["Early exit fee"],
        penalty_parties: [{ penalty: "Early exit fee", paid_by: PROVIDER, paid_to: CLIENT }],
        exit_rights: ["Either party may end it on 30 days' notice", "The Client may end it early"],
        exit_right_holders: [
          { exit_right: "Either party may end it on 30 days' notice", held_by: "either" },
          { exit_right: "The Client may end it early", held_by: CLIENT },
        ],
        ...(summary.cancellation as object),
      },
    },
    ...overrides,
  };
}

/** Each group as its heading, owner line and its lists' headings and items "text | detail | ref". */
const shape = (side: YourSide | null) =>
  side?.groups.map((group) => ({
    key: group.key,
    heading: group.heading,
    ownerLine: group.ownerLine,
    lists: group.lists.map((list) => ({
      heading: list.heading,
      items: list.items.map((item) => `${item.text} | ${item.detail ?? "-"} | ${item.ref}`),
    })),
  }));

const group = (side: YourSide | null, key: string) =>
  side?.groups.find((candidate) => candidate.key === key);

describe("buildYourSide", () => {
  it("puts the confirmed party's side of a two-party report together, as payer", () => {
    const side = buildYourSide({ contractId: CONTRACT_ID, report: report(), party: CLIENT });
    expect(shape(side)).toEqual([
      {
        key: "deliver",
        heading: "What you deliver",
        ownerLine: null,
        lists: [{ heading: null, items: [`${PAY} | - | obligation-1`] }],
      },
      {
        key: "receive",
        heading: "What you receive",
        ownerLine: `Owed by ${PROVIDER}`,
        lists: [{ heading: null, items: [`${BUILD} | - | obligation-0`] }],
      },
      {
        key: "pay",
        heading: "What you pay",
        ownerLine: null,
        lists: [
          {
            heading: null,
            items: [
              `Payment: £4,000, per month | You pay ${PROVIDER} | payment`,
              "Late fee of 2% | You pay this | fee-0",
            ],
          },
        ],
      },
      {
        key: "paid",
        heading: "What you're paid",
        ownerLine: null,
        lists: [{ heading: null, items: [`Early exit fee | ${PROVIDER} pays you | penalty-0`] }],
      },
      {
        key: "exit",
        heading: "How you can exit",
        ownerLine: null,
        lists: [
          {
            heading: null,
            items: [
              "Either party may end it on 30 days' notice | Either party, including you | exit-right-0",
              "The Client may end it early | You hold this right | exit-right-1",
            ],
          },
        ],
      },
    ]);
    // The quoted Unclear obligation is Unclear; the unquoted Unclear fee is only unchecked.
    expect(side?.unclear).toBe(1);
    expect(side?.unclearLine).toBe(
      "1 item doesn't say clearly who owes, pays or holds it; see the sections below.",
    );
    expect(side?.unquoted).toBe(1);
    expect(side?.unquotedLine).toBe(
      "1 item has no verified quotation, so who owes, pays or holds it wasn't checked; see Before you sign.",
    );
    expect(side?.cautions).toEqual([]);
    expect(side?.party).toBe(CLIENT);
  });

  it("lists the payment under what you're paid for the payee, and the other side's exits", () => {
    const side = buildYourSide({ contractId: CONTRACT_ID, report: report(), party: PROVIDER });
    expect(group(side, "paid")?.lists[0]?.items.map((item) => item.detail)).toEqual([
      `${CLIENT} pays you`,
    ]);
    expect(group(side, "pay")?.lists[0]?.items.map((item) => item.text)).toEqual([
      "Early exit fee",
    ]);
    expect(group(side, "other-exit")).toMatchObject({
      heading: "How the other side can exit",
      lists: [{ items: [{ text: "The Client may end it early", detail: `${CLIENT} holds this right` }] }],
    });
    expect(group(side, "exit")?.lists[0]?.items.map((item) => item.detail)).toEqual([
      "Either party, including you",
    ]);
    // The fee the Client pays with no stored payee is neither paid by nor to the Provider.
    expect(
      side?.groups.flatMap((g) => g.lists.flatMap((l) => l.items)).some((i) => i.ref === "fee-0"),
    ).toBe(false);
  });

  it("leaves a party that neither pays nor is paid out of the money groups", () => {
    const side = buildYourSide({
      contractId: CONTRACT_ID,
      report: report({ parties: [PROVIDER, CLIENT, HOST] }),
      party: HOST,
    });
    expect(group(side, "pay")).toBeUndefined();
    expect(group(side, "paid")).toBeUndefined();
    expect(group(side, "deliver")).toBeUndefined();
    expect(group(side, "exit")?.lists[0]?.items.map((item) => item.ref)).toEqual(["exit-right-0"]);
  });

  it("never shows a payee that is not stored", () => {
    const side = buildYourSide({
      contractId: CONTRACT_ID,
      report: report({ payment_parties: { paid_by: CLIENT, paid_to: null } }),
      party: CLIENT,
    });
    const items = group(side, "pay")?.lists[0]?.items ?? [];
    expect(items.map((item) => item.detail)).toEqual(["You pay this", "You pay this"]);
    expect(items.some((item) => item.detail?.includes(PROVIDER))).toBe(false);
  });

  it("uses what other parties owe, one sub-list per party, in a three-party report", () => {
    const side = buildYourSide({
      contractId: CONTRACT_ID,
      report: report({
        parties: [PROVIDER, CLIENT, HOST],
        obligations: [BUILD, PAY, SUPPORT],
        obligation_attributions: [
          { obligation: BUILD, owed_by: PROVIDER },
          { obligation: PAY, owed_by: CLIENT },
          { obligation: SUPPORT, owed_by: HOST },
        ],
      }),
      party: CLIENT,
    });
    expect(group(side, "receive")).toBeUndefined();
    expect(group(side, "others")).toEqual({
      key: "others",
      heading: "What other parties owe",
      ownerLine: null,
      lists: [
        {
          heading: `Owed by ${PROVIDER}`,
          items: [expect.objectContaining({ text: BUILD, ref: "obligation-0" })],
        },
        {
          heading: `Owed by ${HOST}`,
          items: [expect.objectContaining({ text: SUPPORT, ref: "obligation-2" })],
        },
      ],
    });
  });

  it("uses what other parties owe even when only one of several other parties owes something", () => {
    const side = buildYourSide({
      contractId: CONTRACT_ID,
      report: report({ parties: [PROVIDER, CLIENT, HOST] }),
      party: CLIENT,
    });
    expect(group(side, "receive")).toBeUndefined();
    expect(group(side, "others")?.lists.map((list) => list.heading)).toEqual([
      `Owed by ${PROVIDER}`,
    ]);
    expect(group(side, "other-exit")).toBeUndefined();
  });

  it("names other parties' exits as such when there are several other parties", () => {
    const side = buildYourSide({
      contractId: CONTRACT_ID,
      report: report({ parties: [PROVIDER, CLIENT, HOST] }),
      party: PROVIDER,
    });
    expect(group(side, "other-exit")?.heading).toBe("How other parties can exit");
  });

  it("returns null without a confirmed party or for a party the report does not list", () => {
    expect(buildYourSide({ contractId: CONTRACT_ID, report: report(), party: null })).toBeNull();
    expect(buildYourSide({ contractId: CONTRACT_ID, report: report(), party: "" })).toBeNull();
    expect(buildYourSide({ contractId: CONTRACT_ID, report: report(), party: HOST })).toBeNull();
    expect(buildYourSide({ contractId: CONTRACT_ID, report: report(), party: ` ${CLIENT}` })).toBeNull();
    expect(buildYourSide({ contractId: CONTRACT_ID, report: null, party: CLIENT })).toBeNull();
  });

  it("returns null for a legacy report that records no attributions", () => {
    const legacy = {
      parties: [PROVIDER, CLIENT],
      obligations: [BUILD],
      summary: {
        payments: { amount: "£4,000", fees: ["Rush fee"] },
        cancellation: { penalties: ["Early exit fee"], exit_rights: ["Either party may end it"] },
      },
    };
    expect(recordsAttributions(legacy)).toBe(false);
    expect(buildYourSide({ contractId: CONTRACT_ID, report: legacy, party: CLIENT })).toBeNull();
  });

  it("returns null when nothing is attributed to the party and nothing is Unclear", () => {
    const side = buildYourSide({
      contractId: CONTRACT_ID,
      report: {
        parties: [PROVIDER, CLIENT, HOST],
        obligations: [BUILD],
        obligation_attributions: [{ obligation: BUILD, owed_by: PROVIDER }],
        payment_parties: { paid_by: PROVIDER, paid_to: null },
        summary: { payments: { amount: "£4,000" } },
      },
      party: CLIENT,
    });
    // The Provider's obligation is still what another party owes.
    expect(group(side, "others")).toBeDefined();
    expect(
      buildYourSide({
      contractId: CONTRACT_ID,
        report: {
          parties: [PROVIDER, CLIENT],
          obligations: [],
          obligation_attributions: [],
          payment_parties: { paid_by: PROVIDER, paid_to: null },
          summary: { payments: { amount: "£4,000" } },
        },
        party: CLIENT,
      }),
    ).toBeNull();
  });

  it("counts Unclear attributions across all five kinds", () => {
    const allUnclear = report({
        obligation_attributions: [
          { obligation: BUILD, owed_by: null },
          { obligation: PAY, owed_by: null },
          { obligation: KEEP, owed_by: null },
        ],
        payment_parties: { paid_by: null, paid_to: null },
        obligation_citations: [],
      }, {
        cancellation: {
          penalty_parties: [{ penalty: "Early exit fee", paid_by: null, paid_to: null }],
          exit_right_holders: [
            { exit_right: "Either party may end it on 30 days' notice", held_by: null },
          ],
        },
      });
    const quoted = {
      ...allUnclear,
      obligation_citations: [BUILD, PAY, KEEP].map((obligation) => ({
        obligation,
        citation: citation(obligation),
      })),
      summary: {
        payments: {
          ...allUnclear.summary.payments,
          payment_citation: citation("£4,000 per month"),
          fee_citations: [{ fee: "Rush fee", citation: citation("a rush fee") }],
        },
        cancellation: {
          ...allUnclear.summary.cancellation,
          penalty_citations: [{ penalty: "Early exit fee", citation: citation("an early exit fee") }],
          exit_right_citations: allUnclear.summary.cancellation.exit_rights.map((exit_right) => ({
            exit_right,
            citation: citation(exit_right),
          })),
        },
      },
    };
    const side = buildYourSide({ contractId: CONTRACT_ID, report: quoted, party: CLIENT });
    // 3 obligations, the payment, 1 fee (Rush fee), the penalty, and 2 exit rights (one has no entry).
    expect(side?.unclear).toBe(8);
    expect(side?.unquoted).toBe(0);
    expect(side?.unquotedLine).toBeNull();
    expect(side?.groups.map((g) => g.key)).toEqual(["pay"]);
    expect(side?.unclearLine).toMatch(/^8 items don't say clearly/);
    expect(side?.unclear).toBe(
      clarifyBeforeSigning({ contractId: CONTRACT_ID, resultJson: quoted as ClarifyInput["resultJson"] }).unclear.length,
    );

    // Without verified quotations, none is called Unclear; all eight are unchecked.
    const unquoted = buildYourSide({ contractId: CONTRACT_ID, report: allUnclear, party: CLIENT });
    expect(unquoted?.unclear).toBe(0);
    expect(unquoted?.unclearLine).toBeNull();
    expect(unquoted?.unquoted).toBe(8);
    expect(unquoted?.unquotedLine).toBe(
      "8 items have no verified quotation, so who owes, pays or holds them wasn't checked; see Before you sign.",
    );
    // Quotations naming another contract do not verify.
    expect(
      buildYourSide({ contractId: "99999999-2222-4333-8444-555555555555", report: quoted, party: CLIENT })
        ?.unquoted,
    ).toBe(8);
  });

  it("counts as Unclear exactly the items Before you sign lists as Unclear", () => {
    // Quoted: KEEP (obligation) and the penalty. Unquoted: the Rush fee and the exit right.
    const mixed = report(
      {},
      {
        cancellation: {
          penalty_parties: [{ penalty: "Early exit fee", paid_by: null, paid_to: null }],
          penalty_citations: [{ penalty: "Early exit fee", citation: citation("an early exit fee") }],
          exit_right_holders: [
            { exit_right: "Either party may end it on 30 days' notice", held_by: "either" },
            { exit_right: "The Client may end it early", held_by: null },
          ],
        },
      },
    );
    for (const party of [CLIENT, PROVIDER]) {
      const side = buildYourSide({ contractId: CONTRACT_ID, report: mixed, party });
      const checklist = clarifyBeforeSigning({ contractId: CONTRACT_ID, resultJson: mixed as ClarifyInput["resultJson"] });
      expect(checklist.unclear.map((item) => item.ref)).toEqual(["obligation-2", "penalty-0"]);
      expect(side?.unclear).toBe(checklist.unclear.length);
      expect(side?.unquoted).toBe(2);
      // The unquoted ones are each listed as having no verified quotation.
      expect(checklist.unverified.map((fact) => fact.ref)).toEqual(
        expect.arrayContaining(["fee-1", "exit-right-1"]),
      );
    }
  });

  it("shows a summary with only the Unclear count when nothing else is attributed", () => {
    const only = {
      source: SOURCE,
      parties: [PROVIDER, CLIENT],
      obligations: [KEEP],
      obligation_citations: [{ obligation: KEEP, citation: citation("Records are kept.") }],
      obligation_attributions: [{ obligation: KEEP, owed_by: null }],
    };
    const side = buildYourSide({ contractId: CONTRACT_ID, report: only, party: CLIENT });
    expect(side?.groups).toEqual([]);
    expect(side?.unclearLine).toBe(
      "1 item doesn't say clearly who owes, pays or holds it; see the sections below.",
    );
    expect(side?.unquotedLine).toBeNull();
    // Unquoted, it is still shown, as unchecked rather than Unclear.
    const unquoted = buildYourSide({
      contractId: CONTRACT_ID,
      report: { ...only, obligation_citations: [] },
      party: CLIENT,
    });
    expect(unquoted?.groups).toEqual([]);
    expect(unquoted?.unclearLine).toBeNull();
    expect(unquoted?.unquotedLine).toMatch(/^1 item has no verified quotation/);
  });

  it("opens with caution lines for a stale analysis and one with coverage gaps", () => {
    expect(buildYourSide({ contractId: CONTRACT_ID, report: report(), party: CLIENT, stale: true })?.cautions).toEqual([
      YOUR_SIDE_STALE,
    ]);
    expect(
      buildYourSide({ contractId: CONTRACT_ID, report: report(), party: CLIENT, extractionWarning: "Page 3 was blank." })
        ?.cautions,
    ).toEqual([YOUR_SIDE_PARTIAL]);
    expect(
      buildYourSide({
      contractId: CONTRACT_ID,
        report: report({ coverage_notices: ["Only the first 40 pages were analysed."] }),
        party: CLIENT,
        stale: true,
      })?.cautions,
    ).toEqual([YOUR_SIDE_STALE, YOUR_SIDE_PARTIAL]);
    expect(
      buildYourSide({
      contractId: CONTRACT_ID,
        report: report({
          coverage_notices: [
            "Project context was bounded for analysis; some context text or documents were omitted.",
          ],
        }),
        party: CLIENT,
      })?.cautions,
    ).toEqual([YOUR_SIDE_PARTIAL]);
    expect(
      buildYourSide({ contractId: CONTRACT_ID, report: report(), party: CLIENT, extractionWarning: "  " })?.cautions,
    ).toEqual([]);
  });

  it("omits an empty group rather than saying there is nothing in it", () => {
    const side = buildYourSide({
      contractId: CONTRACT_ID,
      report: report({
        obligation_attributions: [
          { obligation: BUILD, owed_by: PROVIDER },
          { obligation: PAY, owed_by: PROVIDER },
          { obligation: KEEP, owed_by: PROVIDER },
        ],
      }),
      party: CLIENT,
    });
    expect(group(side, "deliver")).toBeUndefined();
    expect(side?.groups.every((g) => g.lists.every((l) => l.items.length > 0))).toBe(true);
  });

  it("leaves out an unstated payment and an exit-right list stored before holders", () => {
    const side = buildYourSide({
      contractId: CONTRACT_ID,
      report: report({}, {
        payments: { amount: "Not specified", frequency: null },
        cancellation: { exit_right_holders: undefined },
      }),
      party: CLIENT,
    });
    expect(side?.groups.flatMap((g) => g.lists.flatMap((l) => l.items)).map((i) => i.ref)).toEqual([
      "obligation-1",
      "obligation-0",
      "fee-0",
      "penalty-0",
    ]);
  });

  it("is pure: the same report and party give the same summary", () => {
    const stored = report();
    const before = JSON.stringify(stored);
    expect(buildYourSide({ contractId: CONTRACT_ID, report: stored, party: CLIENT })).toEqual(
      buildYourSide({ contractId: CONTRACT_ID, report: stored, party: CLIENT }),
    );
    expect(JSON.stringify(stored)).toBe(before);
  });
});

describe("yourSideUnclearLine", () => {
  it("is null for none", () => {
    expect(yourSideUnclearLine(0)).toBeNull();
  });
});

describe("yourSideUnquotedLine", () => {
  it("is null for none and never calls the items Unclear", () => {
    expect(yourSideUnquotedLine(0)).toBeNull();
    expect(yourSideUnquotedLine(1)).toBe(
      "1 item has no verified quotation, so who owes, pays or holds it wasn't checked; see Before you sign.",
    );
    expect(yourSideUnquotedLine(3)).toBe(
      "3 items have no verified quotation, so who owes, pays or holds them wasn't checked; see Before you sign.",
    );
    for (const count of [1, 3]) expect(yourSideUnquotedLine(count)).not.toMatch(/unclear/i);
  });
});
