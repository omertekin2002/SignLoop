"use client";

import { Download } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  renderAnalysisBriefMarkdown,
  type AnalysisBriefInput,
  type BriefComparison,
  type BriefDecisions,
} from "@/lib/analysis-brief";

/**
 * Downloads the analysis on screen as a Markdown decision brief. The file is built in the browser
 * from data the page already holds, so it calls no API: the decisions come from the checklist's
 * cached list. Renders nothing without an analysis.
 */
export function DownloadBriefButton({
  contract,
  analysis,
  historical,
  decisions,
  comparison,
  party = null,
  latest = false,
}: {
  contract: AnalysisBriefInput["contract"];
  analysis: AnalysisBriefInput["analysis"] | null;
  historical?: boolean;
  /** The person's own decisions (`useBriefDecisions`), listed under "Your decisions". */
  decisions?: BriefDecisions;
  /** What changed since an earlier draft (`useBriefComparison`), under "Changes from the earlier draft". */
  comparison?: BriefComparison;
  /** The confirmed party the latest analysis still lists (`listedConfirmedParty`), or null. */
  party?: string | null;
  /** The analysis is the contract's latest, so the brief may add "Your side" for `party`. */
  latest?: boolean;
}) {
  if (!analysis?.resultJson || typeof analysis.resultJson !== "object") {
    return null;
  }

  const download = () => {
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

  return (
    <Button variant="outline" onClick={download}>
      <Download className="mr-2 h-4 w-4" aria-hidden />
      Download brief
    </Button>
  );
}
