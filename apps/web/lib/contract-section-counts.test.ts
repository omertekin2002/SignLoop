import { describe, expect, it } from "vitest";
import {
  NONE_IDENTIFIED_COUNT,
  contractSectionCounts,
  findingsCountLabel,
  keyDatesCountLabel,
  obligationsCountLabel,
  regionalComparisonsCountLabel,
} from "@/lib/contract-section-counts";
import { SAMPLE_ANALYSIS } from "@/lib/sample-contract";

const comparison = {
  topic: "Notice period",
  label: "typical",
  typical_range: "30 days",
  yours: "30 days",
  jurisdiction: "England and Wales",
};

describe("contractSectionCounts", () => {
  it("counts the /sample fixture's cards", () => {
    expect(contractSectionCounts(SAMPLE_ANALYSIS)).toEqual({
      obligations: 2,
      keyDates: 1,
      findings: 3,
      draftEmails: 0,
      // The sample's comparisons are withheld: a note, not a card.
      regionalComparisons: null,
    });
  });

  it("counts each card's items", () => {
    expect(
      contractSectionCounts({
        obligations: ["Deliver the site", "Pay on time", "Keep it secret"],
        key_dates: [{ type: "start", date: "2026-01-01" }, { type: "end", date: "2027-01-01" }],
        red_flags: [{ type: "Liability" }],
        next_actions: { email_templates: [{ subject: "a", body: "b" }, { subject: "c", body: "d" }] },
        comparisons_withheld: false,
        normal_in_region: [comparison, comparison],
      }),
    ).toEqual({ obligations: 3, keyDates: 2, findings: 1, draftEmails: 2, regionalComparisons: 2 });
  });

  it("counts zero for an empty report", () => {
    expect(contractSectionCounts({})).toEqual({
      obligations: 0,
      keyDates: 0,
      findings: 0,
      draftEmails: 0,
      regionalComparisons: null,
    });
    expect(
      contractSectionCounts({
        obligations: [],
        key_dates: [],
        red_flags: [],
        next_actions: { email_templates: [] },
        normal_in_region: [],
      }),
    ).toEqual({ obligations: 0, keyDates: 0, findings: 0, draftEmails: 0, regionalComparisons: null });
  });

  it.each([null, undefined, "report", 42, [], [{ obligations: ["x"] }]])(
    "counts zero for a report that is not an object (%j)",
    (report) => {
      expect(contractSectionCounts(report)).toEqual({
        obligations: 0,
        keyDates: 0,
        findings: 0,
        draftEmails: 0,
        regionalComparisons: null,
      });
    },
  );

  it("counts zero for fields that are not lists", () => {
    expect(
      contractSectionCounts({
        obligations: "Deliver the site",
        key_dates: { date: "2026-01-01" },
        red_flags: 3,
        next_actions: "email",
        normal_in_region: "England",
      }),
    ).toEqual({ obligations: 0, keyDates: 0, findings: 0, draftEmails: 0, regionalComparisons: null });
    expect(contractSectionCounts({ next_actions: { email_templates: "Dear" } }).draftEmails).toBe(0);
  });

  it("counts only the obligations the card lists: non-blank strings", () => {
    expect(
      contractSectionCounts({ obligations: ["Deliver", "  ", "", 7, null, { text: "x" }, "Pay"] })
        .obligations,
    ).toBe(2);
  });

  it("counts every key date, finding and draft email the cards render, malformed ones included", () => {
    // The cards render a fallback ("DATE", "Risk", "Untitled") for each malformed entry.
    expect(
      contractSectionCounts({
        key_dates: [null, "soon", { type: "start" }],
        red_flags: [null, { severity: "high" }],
        next_actions: { email_templates: [null, 1] },
      }),
    ).toMatchObject({ keyDates: 3, findings: 2, draftEmails: 2 });
  });

  it("counts the comparisons the card keeps, and none when they are withheld", () => {
    expect(
      contractSectionCounts({ normal_in_region: [comparison, "typical", null, comparison] })
        .regionalComparisons,
    ).toBe(2);
    expect(
      contractSectionCounts({ comparisons_withheld: true, normal_in_region: [comparison] })
        .regionalComparisons,
    ).toBeNull();
  });
});

describe("count labels", () => {
  it("says how many, in the singular for one, and None identified at zero", () => {
    expect(obligationsCountLabel(7)).toBe("7 obligations");
    expect(obligationsCountLabel(1)).toBe("1 obligation");
    expect(obligationsCountLabel(0)).toBe(NONE_IDENTIFIED_COUNT);
    expect(keyDatesCountLabel(3)).toBe("3 key dates");
    expect(keyDatesCountLabel(1)).toBe("1 key date");
    expect(keyDatesCountLabel(0)).toBe("None identified");
    expect(regionalComparisonsCountLabel(2)).toBe("2 comparisons");
    expect(regionalComparisonsCountLabel(1)).toBe("1 comparison");
    expect(regionalComparisonsCountLabel(0)).toBe("None identified");
  });

  it("names findings and draft emails together", () => {
    expect(findingsCountLabel(4, 2)).toBe("4 findings, 2 draft emails");
    expect(findingsCountLabel(1, 1)).toBe("1 finding, 1 draft email");
    expect(findingsCountLabel(3, 0)).toBe("3 findings, no draft emails");
    expect(findingsCountLabel(0, 2)).toBe("no findings, 2 draft emails");
    expect(findingsCountLabel(0, 0)).toBe("None identified");
  });
});
