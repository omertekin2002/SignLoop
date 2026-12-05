import type { Metadata } from "next";
import { SampleContractPage } from "@/components/sample-contract-page";

export const metadata: Metadata = {
  title: "Sample contract · SignLoop",
  description:
    "A fictional services agreement and SignLoop's analysis of it. Nothing is uploaded or saved.",
};

/** Public and read-only: a fictional agreement's analysis, with no request to the API. */
export default function SamplePage() {
  return <SampleContractPage />;
}
