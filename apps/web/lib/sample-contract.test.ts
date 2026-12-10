import { describe, expect, it } from "vitest";
import { finalizeAnalysisResult } from "@/lib/analysis-sources";
import { AnalysisResultSchema } from "@/lib/schemas";
import { keyDateCitationRef } from "@/lib/key-date-citations";
import {
  LISTED_EXIT_RIGHTS,
  LISTED_FEES,
  LISTED_OBLIGATIONS,
  LISTED_PENALTIES,
  listedCitationRef,
} from "@/lib/listed-citations";
import { sourceTextRevision } from "@/lib/local-source-page";
import {
  citationForReport,
  contractAnalysisSegments,
  NOTICE_CITATION,
  PAYMENT_CITATION,
  RENEWAL_CITATION,
  TERM_CITATION,
  type CitationRef,
} from "@/lib/source-citations";
import { renderAnalysisBriefMarkdown } from "@/lib/analysis-brief";
import {
  SAMPLE_ANALYSIS,
  SAMPLE_ANALYSIS_CREATED_AT,
  SAMPLE_ANALYZED_ON,
  SAMPLE_CONTRACT_ID,
  SAMPLE_CONTRACT_TEXT,
  SAMPLE_CONTRACT_TITLE,
  SAMPLE_EARLIER_CONTRACT_ID,
  SAMPLE_EARLIER_CONTRACT_TEXT,
} from "@/lib/sample-contract";
import { SAMPLE_COMPARISON, SAMPLE_EARLIER_ANALYSIS } from "@/lib/sample-comparison";
import {
  STUB_ANALYSIS_FLAGS,
  STUB_PAYER,
  STUB_QUESTION,
  STUB_REVISED_PAYMENT_QUOTE,
  STUB_REVISED_QUESTION,
  STUB_UNQUOTED_OBLIGATION,
  stubAnalysis,
  stubRevisedAnalysis,
} from "@/e2e/stub-model-server";

// What the analyze route would store for the sample text: the stub's analysis, parsed as the model's
// answer is (parseStrictJson), then finalized with the sample's id and text.
function recompute() {
  return finalizeAnalysisResult(AnalysisResultSchema.parse(stubAnalysis()), {
    id: SAMPLE_CONTRACT_ID,
    text: SAMPLE_CONTRACT_TEXT,
  });
}

// The same for the earlier draft: the stub's analysis of the revised e2e fixture, finalized with the
// earlier draft's id and text.
function recomputeEarlier() {
  return finalizeAnalysisResult(AnalysisResultSchema.parse(stubRevisedAnalysis()), {
    id: SAMPLE_EARLIER_CONTRACT_ID,
    text: SAMPLE_EARLIER_CONTRACT_TEXT,
  });
}

/** Every object in `value` that looks like a stored citation (it has a `quote` and offsets). */
function storedCitations(value: unknown, path = "$"): { path: string; citation: Record<string, unknown> }[] {
  if (Array.isArray(value))
    return value.flatMap((item, index) => storedCitations(item, `${path}[${index}]`));
  if (!value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const own =
    typeof record.quote === "string" && typeof record.start === "number"
      ? [{ path, citation: record }]
      : [];
  return [
    ...own,
    ...Object.entries(record).flatMap(([key, child]) => storedCitations(child, `${path}.${key}`)),
  ];
}

describe("the /sample page's fixture", () => {
  it("is what the analyze route stores for the stub's analysis of the sample text", async () => {
    // One "full" segment, so the stub's evidence labels match it.
    expect(contractAnalysisSegments(SAMPLE_CONTRACT_TEXT).map((segment) => segment.label)).toEqual([
      "full",
    ]);
    const recomputed = recompute();
    // `-u` rewrites the committed data file from the stub; without it a stale file fails here.
    await expect(`${JSON.stringify(recomputed, null, 2)}\n`).toMatchFileSnapshot(
      "./sample-analysis.json",
    );
    expect(SAMPLE_ANALYSIS).toEqual(JSON.parse(JSON.stringify(recomputed)));
    expect(SAMPLE_ANALYSIS.source).toMatchObject({
      contract_id: SAMPLE_CONTRACT_ID,
      revision: await sourceTextRevision(SAMPLE_CONTRACT_TEXT),
    });
  });

  it("verifies every citation against the sample text", () => {
    const chars = Array.from(SAMPLE_CONTRACT_TEXT);
    const citations = storedCitations(SAMPLE_ANALYSIS);
    // Findings, notice, renewal, payment, term, penalty, fee, obligation, three exit rights, key date.
    expect(citations.length).toBeGreaterThanOrEqual(14);
    for (const { path, citation } of citations) {
      expect(citation.status, path).toBe("verified");
      expect(citation.contract_id, path).toBe(SAMPLE_CONTRACT_ID);
      expect(SAMPLE_CONTRACT_TEXT, path).toContain(citation.quote);
      expect(
        chars.slice(citation.start as number, citation.end as number).join(""),
        path,
      ).toBe(citation.quote);
    }
  });

  it("gives the page a verified quotation for each fact the stub quotes", () => {
    const report = SAMPLE_ANALYSIS;
    const summary = report.summary!;
    const refs: CitationRef[] = [
      ...(report.red_flags ?? []).map((_, index) => index),
      NOTICE_CITATION,
      RENEWAL_CITATION,
      PAYMENT_CITATION,
      TERM_CITATION,
      ...(summary.cancellation.penalties ?? []).map((_, index) =>
        listedCitationRef(LISTED_PENALTIES, index),
      ),
      ...(summary.payments.fees ?? []).map((_, index) => listedCitationRef(LISTED_FEES, index)),
      ...(summary.cancellation.exit_rights ?? []).map((_, index) =>
        listedCitationRef(LISTED_EXIT_RIGHTS, index),
      ),
      ...(report.key_dates ?? []).map((_, index) => keyDateCitationRef(index)),
    ];
    expect(report.red_flags).toHaveLength(3);
    expect(summary.cancellation.exit_rights).toHaveLength(3);
    for (const ref of refs) {
      const citation = citationForReport(report, SAMPLE_CONTRACT_ID, ref);
      expect(citation, String(ref)).toMatchObject({ status: "verified" });
      expect(SAMPLE_CONTRACT_TEXT, String(ref)).toContain(citation!.quote);
    }
    // The stub's quoted obligation has one; its second obligation is stated without a quotation.
    const obligations = report.obligations ?? [];
    expect(obligations).toContain(STUB_UNQUOTED_OBLIGATION);
    obligations.forEach((obligation, index) => {
      const citation = citationForReport(
        report,
        SAMPLE_CONTRACT_ID,
        listedCitationRef(LISTED_OBLIGATIONS, index),
      );
      if (obligation === STUB_UNQUOTED_OBLIGATION) expect(citation).toBeNull();
      else expect(citation, obligation).toMatchObject({ status: "verified" });
    });
  });

  it("names no real-looking party beyond the stub's invented ones", () => {
    expect(SAMPLE_ANALYSIS.parties).toEqual(["Example Studio Ltd", "The Client"]);
    expect(SAMPLE_CONTRACT_TEXT).toContain("fictional");
  });
});

describe("the /sample page's earlier draft", () => {
  it("is the sample text with the 1,500 GBP fee and no late-payment interest line, and nothing else", () => {
    const later = SAMPLE_CONTRACT_TEXT.split("\n");
    const earlier = SAMPLE_EARLIER_CONTRACT_TEXT.split("\n");
    const interest = "Late payments accrue interest at 4% per month until paid in full.";
    expect(later).toContain(interest);
    expect(earlier).not.toContain(interest);
    expect(earlier).toContain(STUB_REVISED_PAYMENT_QUOTE);
    expect(earlier).toEqual(
      later
        .filter((line) => line !== interest)
        .map((line) => (line.includes("monthly fee of 1,200 GBP") ? STUB_REVISED_PAYMENT_QUOTE : line)),
    );
    expect(SAMPLE_EARLIER_CONTRACT_TEXT).toContain("fictional");
    expect(SAMPLE_EARLIER_CONTRACT_ID).not.toBe(SAMPLE_CONTRACT_ID);
  });

  it("is what the analyze route stores for the stub's analysis of the revised draft", async () => {
    expect(
      contractAnalysisSegments(SAMPLE_EARLIER_CONTRACT_TEXT).map((segment) => segment.label),
    ).toEqual(["full"]);
    const recomputed = recomputeEarlier();
    await expect(`${JSON.stringify(recomputed, null, 2)}\n`).toMatchFileSnapshot(
      "./sample-earlier-analysis.json",
    );
    expect(SAMPLE_EARLIER_ANALYSIS).toEqual(JSON.parse(JSON.stringify(recomputed)));
    expect(SAMPLE_EARLIER_ANALYSIS.source).toMatchObject({
      contract_id: SAMPLE_EARLIER_CONTRACT_ID,
      revision: await sourceTextRevision(SAMPLE_EARLIER_CONTRACT_TEXT),
    });
  });

  it("verifies every citation against the earlier draft's text", () => {
    const chars = Array.from(SAMPLE_EARLIER_CONTRACT_TEXT);
    const citations = storedCitations(SAMPLE_EARLIER_ANALYSIS);
    // One finding fewer than the sample: the late-payment interest clause is not in this draft.
    expect(citations.length).toBeGreaterThanOrEqual(13);
    for (const { path, citation } of citations) {
      expect(citation.status, path).toBe("verified");
      expect(citation.contract_id, path).toBe(SAMPLE_EARLIER_CONTRACT_ID);
      expect(SAMPLE_EARLIER_CONTRACT_TEXT, path).toContain(citation.quote);
      expect(
        chars.slice(citation.start as number, citation.end as number).join(""),
        path,
      ).toBe(citation.quote);
    }
  });
});

describe("the /sample page's comparison", () => {
  const comparison = SAMPLE_COMPARISON;

  it("compares the earlier draft with the sample, both current and fully sourced", () => {
    expect(comparison.earlier).toMatchObject({
      contractId: SAMPLE_EARLIER_CONTRACT_ID,
      stale: false,
      coverageGaps: [],
    });
    expect(comparison.later).toMatchObject({
      contractId: SAMPLE_CONTRACT_ID,
      stale: false,
      coverageGaps: [],
    });
    expect(comparison.earlier.sourceRevision).not.toBeNull();
    expect(comparison.later.sourceRevision).not.toBeNull();
    expect(comparison.revisionsDiffer).toBe(true);
    expect(comparison.partial).toBe(false);
  });

  it("changes the payment from 1,500 GBP to 1,200 GBP and nothing else among the facts", () => {
    const changed = comparison.facts.filter((fact) => fact.status !== "unchanged");
    expect(changed).toEqual([
      {
        kind: "payment",
        status: "changed",
        before: {
          value: { amount: "1,500 GBP", frequency: "Monthly" },
          quotation: STUB_REVISED_PAYMENT_QUOTE,
        },
        after: {
          value: { amount: "1,200 GBP", frequency: "Monthly" },
          quotation: expect.stringContaining("monthly fee of 1,200 GBP"),
        },
      },
    ]);
  });

  it("adds the late-payment interest finding and keeps the others", () => {
    const interest = STUB_ANALYSIS_FLAGS.find((flag) => flag.type === "Late payment interest")!;
    expect(comparison.findings.new).toEqual([
      expect.objectContaining({ type: interest.type, quotation: interest.quote, decision: null }),
    ]);
    expect(comparison.findings.textRemoved).toEqual([]);
    expect(comparison.findings.notReflagged).toEqual([]);
    expect(comparison.findings.ambiguous).toEqual([]);
    expect(comparison.findings.paired).toHaveLength(STUB_ANALYSIS_FLAGS.length - 1);
    expect(comparison.findings.paired.every((pair) => pair.status === "unchanged")).toBe(true);
  });

  it("changes the question to ask", () => {
    expect(comparison.questions).toEqual({
      unchanged: [],
      new: [STUB_QUESTION],
      noLongerAsked: [STUB_REVISED_QUESTION],
    });
  });

  it("moves the payment's party: the earlier draft names no payee, the sample names the Provider", () => {
    expect(comparison.attributionMoves).toEqual([
      expect.objectContaining({
        kind: "payment",
        move: "toOtherParty",
        earlier: expect.objectContaining({ reading: { paid_by: STUB_PAYER, paid_to: null } }),
        later: expect.objectContaining({
          reading: { paid_by: STUB_PAYER, paid_to: "Example Studio Ltd" },
        }),
      }),
    ]);
  });

  it("carries no decisions", () => {
    const items = [
      ...comparison.findings.paired.flatMap((pair) => [pair.earlier, pair.later]),
      ...comparison.findings.new,
      ...comparison.unclear.paired.flatMap((pair) => [pair.earlier, pair.later]),
      ...comparison.questionItems.new,
      ...comparison.questionItems.noLongerAsked,
    ];
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(item.decision).toBeNull();
  });
});

describe("the /sample page's decision brief", () => {
  // What `sampleBrief` in `components/sample-contract-page.tsx` builds, with the party picked there.
  function sampleBrief(party: string | null) {
    return renderAnalysisBriefMarkdown({
      contract: { id: SAMPLE_CONTRACT_ID, title: SAMPLE_CONTRACT_TITLE, status: "ANALYZED" },
      analysis: {
        createdAt: SAMPLE_ANALYSIS_CREATED_AT,
        riskBadge: SAMPLE_ANALYSIS.risk_badge ?? null,
        resultJson: SAMPLE_ANALYSIS,
      },
      party,
      latest: true,
      sample: true,
    });
  }

  it("is dated the day the page says it was analysed, in every zone", () => {
    expect(SAMPLE_ANALYZED_ON.startsWith("Dec 5, 2026")).toBe(true);
    for (const timeZone of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "UTC"]) {
      const { filename, markdown } = renderAnalysisBriefMarkdown({
        contract: { id: SAMPLE_CONTRACT_ID, title: SAMPLE_CONTRACT_TITLE, status: "ANALYZED" },
        analysis: { createdAt: SAMPLE_ANALYSIS_CREATED_AT, resultJson: SAMPLE_ANALYSIS },
        timeZone,
        sample: true,
      });
      expect(filename).toBe(
        "signloop-sample-brief-website-services-agreement-fictional-sample-2026-12-05.md",
      );
      expect(markdown).toContain("- **Analyzed:** Dec 5, 2026");
    }
  });

  it("says it is a fictional sample, keeps the disclaimer and claims no stored analysis or confirmation", () => {
    const { markdown } = sampleBrief(null);
    expect(markdown).toContain("**Fictional sample.** Every name and clause is invented.");
    expect(markdown).toContain(
      "Exported from SignLoop's fixed sample analysis. No model ran to produce this brief.",
    );
    expect(markdown).toContain(`**Disclaimer:** `);
    expect(markdown).not.toContain("confirmed by you");
    expect(markdown).not.toContain("stored analysis");
    expect(markdown).not.toContain("Your party");
    expect(markdown).not.toContain("## Your side");
  });

  it("adds the party picked on the page and Your side, and neither without one", () => {
    const party = SAMPLE_ANALYSIS.parties![0]!;
    const { markdown } = sampleBrief(party);
    expect(markdown).toContain(`- **Your party:** ${party} (chosen on the sample page)\n`);
    expect(markdown).toContain("\n## Your side\n");
    expect(markdown).not.toContain("confirmed by you");
  });
});
