import type { Metadata } from "next";
import { SampleContractPage } from "@/components/sample-contract-page";
import { SAMPLE_COMPARISON } from "@/lib/sample-comparison";

export const metadata: Metadata = {
  title: "Sample contract · SignLoop",
  description:
    "A fictional services agreement and SignLoop's analysis of it. Nothing is uploaded or saved.",
};

/**
 * Public and read-only: a fictional agreement's analysis, with no request to the API. The comparison
 * with its fictional earlier draft is computed here, on the server (`compareDrafts` hashes with
 * `node:crypto`), and passed to the page as data.
 */
export default function SamplePage() {
  return <SampleContractPage comparison={SAMPLE_COMPARISON} />;
}
