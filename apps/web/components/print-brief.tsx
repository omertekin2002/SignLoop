"use client";

import { useMemo, type ReactNode } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { toast } from "sonner";
import { useIsClient } from "@/components/theme-toggle";
import { hasBriefAnalysis, type BriefSource } from "@/components/download-brief";
import { renderAnalysisBriefMarkdown } from "@/lib/analysis-brief";

function PlainText({ children }: { children?: ReactNode }) {
  return <span>{children}</span>;
}

// Paper has nothing to click, and a saved PDF should not carry links the brief never meant to make
// (GFM turns a bare URL in contract text into one). Images would be network requests.
const COMPONENTS: Components = { a: PlainText };

/**
 * Prints the analysis on screen as the decision brief, laid out for paper and "Save as PDF".
 *
 * The brief's content is the Markdown download's (`renderAnalysisBriefMarkdown`), rendered without
 * raw HTML or images into a print-only <article> directly under <body>. The print styles in
 * `app/globals.css` show only that article in print media, so Ctrl/Cmd+P prints the same brief as
 * the page's "Print brief" control. Built in the browser from data the page already holds: it calls
 * no API.
 *
 * Returns `print`, the handler for that control (null without an analysis, when the page offers
 * none), and `brief`, the portalled article. Render `brief` where it stays mounted (not inside a
 * menu that unmounts when closed), so Ctrl/Cmd+P finds it whether or not the control is on screen.
 */
export function usePrintBrief({
  contract,
  analysis,
  historical,
  decisions,
  comparison,
  party = null,
  latest = false,
  projectContextChange = null,
  sample = false,
}: BriefSource): { print: (() => void) | null; brief: ReactNode } {
  // The brief is portalled into <body>, which only exists on the client.
  const isClient = useIsClient();
  const hasAnalysis = hasBriefAnalysis(analysis);
  const { id, title, status, extractionWarning } = contract;

  const markdown = useMemo(() => {
    if (!hasAnalysis || !analysis) return null;
    try {
      return renderAnalysisBriefMarkdown({
        contract: { id, title, status, extractionWarning },
        analysis,
        historical,
        decisions,
        comparison,
        party,
        latest,
        projectContextChange,
        sample,
      }).markdown;
    } catch {
      return null;
    }
  }, [
    hasAnalysis,
    analysis,
    id,
    title,
    status,
    extractionWarning,
    historical,
    decisions,
    comparison,
    party,
    latest,
    projectContextChange,
    sample,
  ]);

  const brief = useMemo(
    () =>
      markdown === null ? null : (
        <article
          data-print-brief=""
          className="print-brief prose prose-sm hidden max-w-none print:block"
        >
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            skipHtml
            disallowedElements={["img"]}
            unwrapDisallowed
            components={COMPONENTS}
          >
            {markdown}
          </ReactMarkdown>
        </article>
      ),
    [markdown],
  );

  if (!hasAnalysis) return { print: null, brief: null };

  const print = () => {
    if (markdown === null) {
      toast.error("The brief could not be created. Please try again.");
      return;
    }
    window.print();
  };

  return {
    print,
    brief: isClient && brief ? createPortal(brief, document.body) : null,
  };
}
