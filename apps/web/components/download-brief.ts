"use client";

import { toast } from "sonner";
import {
  renderAnalysisBriefMarkdown,
  type AnalysisBriefInput,
} from "@/lib/analysis-brief";

/**
 * What the contract page (or `/sample`) holds for its decision brief: the Markdown download and the printed brief
 * are built from the same input. `analysis` is null before the first analysis.
 */
export type BriefSource = Omit<AnalysisBriefInput, "analysis" | "timeZone"> & {
  analysis: AnalysisBriefInput["analysis"] | null;
};

/** The analysis has a result a brief can be built from. */
export function hasBriefAnalysis(
  analysis: BriefSource["analysis"],
): analysis is AnalysisBriefInput["analysis"] {
  return Boolean(analysis?.resultJson && typeof analysis.resultJson === "object");
}

/**
 * Downloads the analysis on screen as a Markdown decision brief. The file is built in the browser
 * from data the page already holds, so it calls no API: the decisions come from the checklist's
 * cached list. Returns the handler for the page's "Download brief" control, or null without an
 * analysis, when the page offers none.
 */
export function useDownloadBrief({
  contract,
  analysis,
  historical,
  decisions,
  comparison,
  party = null,
  latest = false,
  projectContextChange = null,
  sample = false,
}: BriefSource): (() => void) | null {
  if (!hasBriefAnalysis(analysis)) return null;

  return () => {
    let url: string;
    let filename: string;
    try {
      const brief = renderAnalysisBriefMarkdown({
        contract,
        analysis,
        historical,
        decisions,
        comparison,
        party,
        latest,
        projectContextChange,
        sample,
      });
      filename = brief.filename;
      url = URL.createObjectURL(
        new Blob([brief.markdown], { type: "text/markdown;charset=utf-8" }),
      );
    } catch {
      toast.error("The brief could not be created. Please try again.");
      return;
    }
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    // Give the browser time to start saving before releasing the file.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };
}
