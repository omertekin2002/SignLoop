"use client";

import {
  memo,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import dynamic from "next/dynamic";
import { createPortal, flushSync } from "react-dom";
import { toast } from "sonner";
import { useIsClient } from "@/components/theme-toggle";
import { hasBriefAnalysis, type BriefSource } from "@/components/download-brief";
import { renderAnalysisBriefMarkdown } from "@/lib/analysis-brief";

// The Markdown renderer is a chunk of its own. The article below mounts it as soon as an analysis
// exists, so the chunk has loaded long before anyone prints, and printing makes no request.
const PrintBriefContent = dynamic(() => import("@/components/print-brief-content"), {
  ssr: false,
});

/**
 * The print-only <article> under <body>. It renders the brief's Markdown a beat after it changes
 * (`useDeferredValue`), so picking a party or saving a decision answers at once and the hidden brief
 * catches up straight after. Before printing (`beforeprint`, or the page's own Print brief via
 * `flushRef`) it renders the latest Markdown synchronously, so paper never shows an older brief.
 */
const PrintBriefArticle = memo(function PrintBriefArticle({
  markdown,
  flushRef,
}: {
  markdown: string;
  flushRef: RefObject<(() => void) | null>;
}) {
  const [printing, setPrinting] = useState(false);
  const deferred = useDeferredValue(markdown);

  useEffect(() => {
    const flush = () => flushSync(() => setPrinting(true));
    const done = () => setPrinting(false);
    flushRef.current = flush;
    window.addEventListener("beforeprint", flush);
    window.addEventListener("afterprint", done);
    return () => {
      window.removeEventListener("beforeprint", flush);
      window.removeEventListener("afterprint", done);
      if (flushRef.current === flush) flushRef.current = null;
    };
  }, [flushRef]);

  return (
    <article
      data-print-brief=""
      className="print-brief prose prose-sm hidden max-w-none print:block"
    >
      <PrintBriefContent markdown={printing ? markdown : deferred} />
    </article>
  );
});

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
  // Set by the mounted article: renders the latest Markdown now, ahead of window.print().
  const flushRef = useRef<(() => void) | null>(null);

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

  if (!hasAnalysis) return { print: null, brief: null };

  const print = () => {
    if (markdown === null) {
      toast.error("The brief could not be created. Please try again.");
      return;
    }
    flushRef.current?.();
    window.print();
  };

  return {
    print,
    brief:
      isClient && markdown !== null
        ? createPortal(<PrintBriefArticle markdown={markdown} flushRef={flushRef} />, document.body)
        : null,
  };
}
