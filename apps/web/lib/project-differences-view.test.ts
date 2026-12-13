import { describe, expect, it } from "vitest";
import { clarifyBeforeSigning } from "./analysis-clarify";
import { contractSectionCounts, projectDifferencesCountLabel } from "./contract-section-counts";
import {
  isProjectDifferenceCitationRef,
  projectDifferenceCitationIndex,
  projectDifferenceCitationRef,
} from "./project-difference-citations";
import {
  PROJECT_DIFFERENCES_EMPTY,
  PROJECT_DIFFERENCES_NOTE,
  projectDifferencesUnverifiedLine,
  projectDifferencesView,
} from "./project-differences-view";
import { citationForReport } from "./source-citations";
import { buildYourSide } from "./your-side";
import type { AnalysisResult } from "./schemas";

const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
const REVISION = `sha256:${"a".repeat(64)}`;
const SOURCE = {
  contract_id: CONTRACT_ID,
  revision: REVISION,
  index_unit: "unicode-code-points" as const,
};

function citation(quote: string, start = 100) {
  return {
    ...SOURCE,
    status: "verified" as const,
    quote,
    start,
    end: start + Array.from(quote).length,
  };
}

const FEE = {
  topic: "Fee",
  contract_says: "The contract sets a monthly fee of 1,200 GBP.",
  project_says: "The client brief budgets 1,000 GBP a month.",
  contract_citation: citation("a monthly fee of 1,200 GBP"),
  project_citation: {
    document_id: "brief-id",
    title: "Client brief",
    quote: "The budget is 1,000 GBP a month.",
  },
};
const DEADLINE = {
  topic: "Delivery date",
  contract_says: "The contract sets delivery for 1 June.",
  project_says: "The proposal promises delivery in May.",
  contract_citation: citation("Delivery is due on 1 June.", 400),
  project_citation: { document_id: null, title: "Proposal", quote: "Delivery in May." },
};
// What the model proposed, before finalizeAnalysisResult verified it: no citations.
const PROPOSAL = {
  topic: "Revisions",
  contract_says: "One round of revisions.",
  project_says: "Two rounds of revisions.",
  contract_evidence: { quote: "one round of revisions", segment: "full" },
  project_evidence: { quote: "two rounds of revisions", document: "project-context-1" },
};

const BASE: Partial<AnalysisResult> = {
  source: SOURCE,
  risk_badge: "MEDIUM",
  key_points: ["Monthly fee."],
  summary: {
    what_it_is: "A design services agreement.",
    payments: {
      amount: "1,200 GBP",
      frequency: "Monthly",
      fees: [],
      payment_citation: citation("a monthly fee of 1,200 GBP"),
    },
    term: { start: null, end: null, minimum_term: null },
    renewal: { auto_renew: false, renewal_period: null },
    cancellation: { how: "Write to the studio.", notice_period_days: null, notice_period_text: null, penalties: [] },
  },
  red_flags: [
    {
      type: "Fee",
      severity: 5,
      explanation: "A monthly fee applies.",
      where: null,
      evidence: null,
      citation: citation("a monthly fee of 1,200 GBP"),
      confidence: 80,
    },
  ],
  next_actions: { questions_to_ask: ["Is the fee fixed?"], email_templates: [] },
  obligations: ["Deliver the designs"],
  parties: ["Example Studio Ltd", "The Client"],
};

describe("projectDifferencesView", () => {
  it("is null without a stored list: no project, an older analysis, or a value that isn't a list", () => {
    for (const result of [
      null,
      "report",
      {},
      { project_differences: null },
      { project_differences: { 0: FEE } },
      { project_differences_unverified: 2 },
    ]) {
      expect(projectDifferencesView(result)).toBeNull();
    }
  });

  it("keeps an empty list, so the card can say it found none", () => {
    expect(projectDifferencesView({ project_differences: [] })).toEqual({ items: [], unverified: 0 });
  });

  it("keeps each verified difference with its stored index, and skips malformed entries without counting them", () => {
    const view = projectDifferencesView({
      project_differences: [
        PROPOSAL,
        FEE,
        { ...FEE, contract_citation: null },
        { ...FEE, project_citation: undefined },
        { ...FEE, topic: "   " },
        "Fee",
        DEADLINE,
      ],
      project_differences_unverified: 3,
    });
    expect(view).toEqual({
      items: [
        { index: 1, difference: FEE },
        { index: 6, difference: DEADLINE },
      ],
      unverified: 3,
    });
    expect(projectDifferencesCountLabel(view!.items.length)).toBe("2 differences");
  });

  it("reads only a positive whole unverified count", () => {
    for (const unverified of [undefined, null, -1, 1.5, "2", Number.NaN, Infinity]) {
      expect(
        projectDifferencesView({ project_differences: [FEE], project_differences_unverified: unverified })
          ?.unverified,
      ).toBe(0);
    }
  });
});

describe("Against your project wording", () => {
  it("counts differences, and says when there are none", () => {
    expect(projectDifferencesCountLabel(0)).toBe("No differences found");
    expect(projectDifferencesCountLabel(1)).toBe("1 difference");
    expect(projectDifferencesCountLabel(2)).toBe("2 differences");
  });

  it("counts unverified differences in the singular and plural", () => {
    expect(projectDifferencesUnverifiedLine(1)).toBe(
      "1 more possible difference wasn't shown because its quotations couldn't be verified.",
    );
    expect(projectDifferencesUnverifiedLine(3)).toBe(
      "3 more possible differences weren't shown because their quotations couldn't be verified.",
    );
  });

  it("never says which side is right, or that the contract matches the project", () => {
    for (const text of [PROJECT_DIFFERENCES_NOTE, PROJECT_DIFFERENCES_EMPTY]) {
      expect(text).not.toMatch(/\bmatch(es)?\b|\bcorrect\b|\bwrong\b|\bagrees?\b/i);
    }
    expect(PROJECT_DIFFERENCES_NOTE).toContain("it doesn't say which version is right");
    expect(PROJECT_DIFFERENCES_NOTE).toContain("(see Project context used)");
  });
});

describe("project-difference citation references", () => {
  it("names a difference by its index in the stored list", () => {
    expect(projectDifferenceCitationRef(0)).toBe("project-difference-0");
    expect(projectDifferenceCitationIndex("project-difference-12")).toBe(12);
    for (const other of [
      "project-difference",
      "project-difference-",
      "project-difference-1000",
      "project-difference--1",
      "Project-difference-0",
      "project-differences-0",
      "key-date-0",
      0,
      null,
    ]) {
      expect(isProjectDifferenceCitationRef(other)).toBe(false);
    }
  });

  it("resolves only a stored difference's contract quotation, never its project quotation", () => {
    const report = { ...BASE, project_differences: [PROPOSAL, FEE] };
    expect(citationForReport(report, CONTRACT_ID, "project-difference-1")).toEqual(
      FEE.contract_citation,
    );
    // A leftover proposal has no verified citation; an index past the end has none either.
    expect(citationForReport(report, CONTRACT_ID, "project-difference-0")).toBeNull();
    expect(citationForReport(report, CONTRACT_ID, "project-difference-2")).toBeNull();
    // A model-sent "citation" on a proposal, without a project citation, is not read.
    expect(
      citationForReport(
        { ...BASE, project_differences: [{ ...PROPOSAL, contract_citation: FEE.contract_citation }] },
        CONTRACT_ID,
        "project-difference-0",
      ),
    ).toBeNull();
    // The project quotation is not contract text, even shaped like a citation.
    expect(
      citationForReport(
        {
          ...BASE,
          project_differences: [
            { ...FEE, contract_citation: null, project_citation: { ...FEE.contract_citation, title: "Brief" } },
          ],
        },
        CONTRACT_ID,
        "project-difference-0",
      ),
    ).toBeNull();
    // Another contract's report names none.
    expect(
      citationForReport(report, "22222222-2222-4333-8444-555555555555", "project-difference-1"),
    ).toBeNull();
  });
});

describe("project differences stay out of the decision outputs", () => {
  const withDifferences: Partial<AnalysisResult> = {
    ...BASE,
    project_differences: [FEE, DEADLINE],
    project_differences_unverified: 2,
  };

  // The risk badge is the model's own; nothing here computes one from the differences.
  it("leaves Before you sign, Your side and the card counts unchanged", () => {
    expect(clarifyBeforeSigning({ contractId: CONTRACT_ID, resultJson: withDifferences })).toEqual(
      clarifyBeforeSigning({ contractId: CONTRACT_ID, resultJson: BASE }),
    );
    for (const party of [null, "The Client", "Example Studio Ltd"]) {
      expect(buildYourSide({ report: withDifferences, contractId: CONTRACT_ID, party })).toEqual(
        buildYourSide({ report: BASE, contractId: CONTRACT_ID, party }),
      );
    }
    expect(contractSectionCounts(withDifferences)).toEqual(contractSectionCounts(BASE));
  });
});
