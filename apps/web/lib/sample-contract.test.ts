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
} from "@/lib/sample-contract";
import {
  STUB_UNQUOTED_OBLIGATION,
  stubAnalysis,
} from "@/e2e/stub-model-server";

// What the analyze route would store for the sample text: the stub's analysis, parsed as the model's
// answer is (parseStrictJson), then finalized with the sample's id and text.
function recompute() {
  return finalizeAnalysisResult(AnalysisResultSchema.parse(stubAnalysis()), {
    id: SAMPLE_CONTRACT_ID,
    text: SAMPLE_CONTRACT_TEXT,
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
