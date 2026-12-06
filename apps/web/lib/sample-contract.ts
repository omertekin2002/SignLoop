import type { AnalysisResult } from "@/lib/schemas";
import sampleAnalysis from "@/lib/sample-analysis.json";

/**
 * The public `/sample` page's fictional agreement and its analysis. The text is the e2e fixture
 * (`e2e/fixtures/e2e-services-agreement.txt`) with its purpose line reworded; it names only invented
 * parties. The analysis is what the analyze route would store for it: the e2e stub model's
 * `stubAnalysis()` run through `finalizeAnalysisResult` with `SAMPLE_CONTRACT_ID` and this text.
 * App code must not import from `e2e/`, so it is committed as `sample-analysis.json`, and
 * `lib/sample-contract.test.ts` recomputes it, failing when the stub or the stored shape changes
 * (`bun run test lib/sample-contract.test.ts -u` rewrites it).
 */

/** A fixed, obviously fake contract id. Citations name it, and nothing is stored under it. */
export const SAMPLE_CONTRACT_ID = "00000000-0000-4000-8000-000000000000";

export const SAMPLE_CONTRACT_TITLE = "Website Services Agreement (fictional sample)";

/** The fixed "Analyzed on" line: the sample is never analysed again. */
export const SAMPLE_ANALYZED_ON = "Dec 5, 2026 (sample)";

/**
 * The analysis's fixed creation date, for the sample's decision brief: the same day as
 * `SAMPLE_ANALYZED_ON`. A date-only string, so the brief shows that calendar date in every zone.
 */
export const SAMPLE_ANALYSIS_CREATED_AT = "2026-12-05";

/** The Overview's model line, which says that no model ran for this page. */
export const SAMPLE_MODEL_LINE = "Sample analysis, fixed for this page (no model ran)";

export const SAMPLE_CONTRACT_TEXT = `WEBSITE SERVICES AGREEMENT

This agreement is between Example Studio Ltd (the "Provider") and the client named in the order form (the "Client"). It is a fictional contract that SignLoop shows as a sample; it names no real person or organisation.

1. Services
The Provider will design, host and maintain the Client's website as described in the order form.

2. Fees
The Client will pay the Provider a monthly fee of 1,200 GBP, invoiced on the first day of each month.
Late payments accrue interest at 4% per month until paid in full.
The Client must pay the Provider a late payment fee of 50 GBP for any invoice paid more than 14 days after its due date.
The Provider may review the monthly fee once a year, on 1 April.

3. Term and renewal
This agreement starts on the date of the order form and lasts for twelve months.
This agreement renews automatically for successive twelve-month terms unless either party gives 60 days' written notice before the end of the current term.
If the Client ends this agreement before the end of the current term, the Client must pay an early termination fee equal to two months' fees.
This agreement may be terminated by written notice if the services are suspended for more than 30 days.

4. Liability
The Provider's total liability under this agreement is limited to the fees paid in the previous month.

5. Governing law
This agreement is governed by the laws of England and Wales.`;

/**
 * The sample's fictional earlier draft, which `/sample` compares the agreement against (Compare):
 * `SAMPLE_CONTRACT_TEXT` with the monthly fee at 1,500 GBP and without the late-payment interest
 * line, the edit `e2e/fixtures/e2e-services-agreement-revised.txt` makes to the e2e fixture.
 * Every other clause is word for word. Its analysis and the comparison are server-side
 * (`lib/sample-comparison.ts`), since the comparison hashes the texts with `node:crypto`.
 */
export const SAMPLE_EARLIER_CONTRACT_ID = "00000000-0000-4000-8000-000000000001";

export const SAMPLE_EARLIER_CONTRACT_TITLE =
  "Website Services Agreement, earlier draft (fictional sample)";

/** The sample's monthly fee clause, and the earlier draft's. */
const SAMPLE_FEE_LINE =
  "The Client will pay the Provider a monthly fee of 1,200 GBP, invoiced on the first day of each month.";
const SAMPLE_EARLIER_FEE_LINE =
  "The Client will pay the Provider a monthly fee of 1,500 GBP, invoiced on the first day of each month.";
/** The late-payment interest line, which the earlier draft does not have. */
const SAMPLE_INTEREST_LINE = "Late payments accrue interest at 4% per month until paid in full.\n";

export const SAMPLE_EARLIER_CONTRACT_TEXT = SAMPLE_CONTRACT_TEXT.replace(
  SAMPLE_FEE_LINE,
  SAMPLE_EARLIER_FEE_LINE,
).replace(SAMPLE_INTEREST_LINE, "");

/** The stored-shape analysis of `SAMPLE_CONTRACT_TEXT`, with verified citations of its clauses. */
export const SAMPLE_ANALYSIS = sampleAnalysis as unknown as Partial<AnalysisResult>;
