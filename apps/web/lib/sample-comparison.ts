import { compareDrafts, type DraftComparison } from "@/lib/draft-comparison";
import type { AnalysisResult } from "@/lib/schemas";
import sampleEarlierAnalysis from "@/lib/sample-earlier-analysis.json";
import {
  SAMPLE_ANALYSIS,
  SAMPLE_ANALYSIS_CREATED_AT,
  SAMPLE_CONTRACT_ID,
  SAMPLE_CONTRACT_TEXT,
  SAMPLE_EARLIER_CONTRACT_ID,
  SAMPLE_EARLIER_CONTRACT_TEXT,
} from "@/lib/sample-contract";

/**
 * `/sample`'s Compare: the fictional earlier draft's analysis, and the comparison of it with the
 * sample's own, as the contract page shows it on the later draft ("Changes since ‹earlier›").
 *
 * The earlier analysis is what the analyze route would store for `SAMPLE_EARLIER_CONTRACT_TEXT`:
 * the e2e stub model's `stubRevisedAnalysis()` run through `finalizeAnalysisResult` with
 * `SAMPLE_EARLIER_CONTRACT_ID` and that text. It is committed as `sample-earlier-analysis.json`, and
 * `lib/sample-contract.test.ts` recomputes it (`-u` rewrites it). The comparison itself is computed
 * here by `compareDrafts`, the pure function the compare route uses, so it cannot drift from the
 * real comparison. This module hashes the texts with `node:crypto`, so only server code imports it:
 * `app/sample/page.tsx` passes the comparison to the client page.
 */

export const SAMPLE_EARLIER_ANALYSIS =
  sampleEarlierAnalysis as unknown as Partial<AnalysisResult>;

/** The earlier analysis's fixed creation date: the day before the sample's. */
export const SAMPLE_EARLIER_ANALYSIS_CREATED_AT = "2026-12-04";

/** Fixed, obviously fake analysis ids. Nothing is stored under them, and no decision names them. */
export const SAMPLE_ANALYSIS_ID = "00000000-0000-4000-8000-000000000100";
export const SAMPLE_EARLIER_ANALYSIS_ID = "00000000-0000-4000-8000-000000000101";

/** The earlier draft compared with the sample, both analysed and current, with no decisions. */
export const SAMPLE_COMPARISON: DraftComparison = compareDrafts(
  {
    contractId: SAMPLE_EARLIER_CONTRACT_ID,
    text: SAMPLE_EARLIER_CONTRACT_TEXT,
    extractionWarning: null,
    status: "ANALYZED",
    analysis: {
      id: SAMPLE_EARLIER_ANALYSIS_ID,
      createdAt: SAMPLE_EARLIER_ANALYSIS_CREATED_AT,
      resultJson: SAMPLE_EARLIER_ANALYSIS,
    },
  },
  {
    contractId: SAMPLE_CONTRACT_ID,
    text: SAMPLE_CONTRACT_TEXT,
    extractionWarning: null,
    status: "ANALYZED",
    analysis: {
      id: SAMPLE_ANALYSIS_ID,
      createdAt: SAMPLE_ANALYSIS_CREATED_AT,
      resultJson: SAMPLE_ANALYSIS,
    },
  },
);
