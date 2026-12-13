"use client";

import { memo, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

function PlainText({ children }: { children?: ReactNode }) {
  return <span>{children}</span>;
}

// Paper has nothing to click, and a saved PDF should not carry links the brief never meant to make
// (GFM turns a bare URL in contract text into one). Images would be network requests.
const COMPONENTS: Components = { a: PlainText };
const REMARK_PLUGINS = [remarkGfm];
const DISALLOWED = ["img"];

/**
 * The printed decision brief's body: its Markdown rendered without raw HTML or images. A chunk of
 * its own (`usePrintBrief` loads it with `next/dynamic`), so the Markdown renderer never weighs on
 * the contract page's first load. Memoised: a re-render with the same Markdown changes nothing.
 */
function PrintBriefContent({ markdown }: { markdown: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      skipHtml
      disallowedElements={DISALLOWED}
      unwrapDisallowed
      components={COMPONENTS}
    >
      {markdown}
    </ReactMarkdown>
  );
}

export default memo(PrintBriefContent);
