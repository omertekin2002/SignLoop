"use client";

import {
  memo,
  type ComponentPropsWithoutRef,
  type ReactElement,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Download } from "lucide-react";
import ReactMarkdown, {
  defaultUrlTransform,
  type Components,
  type Options,
} from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { Lexer } from "marked";
import { cn } from "@/lib/utils";
import { FigureReference, TableReference } from "@/components/chat-python-cell";
import { normalizeAssistantMarkdown } from "@/lib/assistant-markdown";
import { VisualReference } from "@/components/chat-visual";
import { FIGURE_ID } from "@/lib/chat-cells";
import { VISUAL_ID } from "@/lib/chat-visuals";
// Loaded with this lazy chunk, so the ~24KB stylesheet arrives only once assistant markdown renders.
import "katex/dist/katex.min.css";

function markdownUrlTransform(url: string): string {
  if (/^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i.test(url)) {
    return url;
  }

  if (/^blob:/i.test(url)) {
    return url;
  }

  // Charts and tables of this chat. What an id stands for is looked up when it is drawn.
  if (FIGURE_ID.test(url) || VISUAL_ID.test(url)) return url;

  return defaultUrlTransform(url);
}

function inferImageExtension(src: string): string {
  const dataUriMatch = src.match(/^data:image\/([a-z0-9.+-]+);base64,/i);
  if (dataUriMatch?.[1]) {
    const raw = dataUriMatch[1].toLowerCase();
    if (raw === "jpeg") return "jpg";
    if (raw === "svg+xml") return "svg";
    return raw.replace(/[^a-z0-9]+/g, "");
  }

  try {
    const parsed = new URL(src);
    const fileName = parsed.pathname.split("/").pop() ?? "";
    const extensionMatch = fileName.match(/\.([a-z0-9]{2,5})$/i);
    if (extensionMatch?.[1]) {
      return extensionMatch[1].toLowerCase();
    }
  } catch {
    // ignore parse failures and fall back to png
  }

  return "png";
}

function makeDownloadFileName(src: string): string {
  const extension = inferImageExtension(src);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `signloop-image-${stamp}.${extension}`;
}

function clickDownloadAnchor(href: string, fileName: string): void {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

async function downloadImageFromSrc(src: string): Promise<void> {
  const fileName = makeDownloadFileName(src);

  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(src)) {
    clickDownloadAnchor(src, fileName);
    return;
  }

  try {
    const response = await fetch(src);
    if (response.ok) {
      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);
      // A streamed image's `blob:` URL names no type; its bytes do.
      const typed = /^blob:/i.test(src) && blob.type.startsWith("image/")
        ? makeDownloadFileName(`data:${blob.type};base64,`)
        : fileName;
      clickDownloadAnchor(blobUrl, typed);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 0);
      return;
    }
  } catch {
    // fall through to direct URL download
  }

  clickDownloadAnchor(src, fileName);
}

type MarkdownImageProps = ComponentPropsWithoutRef<"img"> & {
  src?: string | Blob;
  alt?: string;
};

const MarkdownImage = ({
  src,
  alt,
  className,
  // react-markdown passes the hast node down to custom components. Pull it out of the rest so it
  // isn't spread onto the real <img>, where React would serialize it as node="[object Object]".
  node: _node,
  ...props
}: MarkdownImageProps & { node?: unknown }) => {
  if (typeof src !== "string" || !src) {
    return null;
  }
  if (FIGURE_ID.test(src)) return <FigureReference id={src} alt={alt} />;
  if (VISUAL_ID.test(src)) return <VisualReference id={src} alt={alt} />;

  const isInlineImage =
    /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i.test(src) ||
    /^blob:/i.test(src) ||
    /^\/api\/chat\/threads\/[a-f0-9-]{36}\/images\/[a-f0-9-]{36}$/.test(src);

  // Model-authored remote image URLs must not become automatic browser requests. A non-anchor
  // placeholder also stays valid when Markdown wraps the image in a link.
  if (!isInlineImage) {
    return (
      <span className="break-all text-sm text-muted-foreground">
        {alt?.trim() ? `Linked image (${alt.trim()}): ` : "Linked image: "}
        {src}
      </span>
    );
  }

  return (
    <span className="group relative my-4 block w-fit max-w-full">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={alt ?? "Generated image"}
        className={cn(
          "max-h-[32rem] w-auto max-w-full rounded-card border object-contain",
          className,
        )}
        {...props}
      />
      <button
        type="button"
        className="absolute right-3 top-3 inline-flex h-8 w-8 items-center justify-center rounded-button border bg-popover text-foreground transition-colors hover:bg-accent"
        onClick={() => {
          void downloadImageFromSrc(src);
        }}
        title="Download image"
        aria-label="Download image"
      >
        <Download className="h-4 w-4" />
      </button>
    </span>
  );
};

const WORKSPACE_ADDRESS = /^(?:sandbox:|\/mnt\/data\/|\/work\/|(?:\.\/)?outputs\/)/i;
const SAVED_FILE = /^\/api\/chat\/threads\/[\da-f-]{36}\/files\/[\da-f-]{36}$/i;
const markdownComponents: Components = {
  // A chart brings its own controls and table, which cannot stand inside a paragraph.
  p: ({ node, ...props }) =>
    node?.children.some(
      (child) => child.type === "element" && child.tagName === "img" && (FIGURE_ID.test(String(child.properties.src)) || VISUAL_ID.test(String(child.properties.src))),
    ) ? (
      <div className="my-4">{props.children}</div>
    ) : (
      <p {...props}>{props.children}</p>
    ),
  img: (props) => <MarkdownImage {...props} />,
  a: ({ node: _node, ...props }) =>
    props.href && FIGURE_ID.test(props.href) ? (
      <TableReference id={props.href}>{props.children}</TableReference>
    ) : !props.href || WORKSPACE_ADDRESS.test(props.href) ? (
      // A path of the machine that wrote it leads nowhere. Once the reply ends, one to a shared file is
      // a real link (lib/turn-files/links.ts).
      <span>{props.children}</span>
    ) : SAVED_FILE.test(props.href) ? (
      <a {...props} download>{props.children}</a>
    ) : (
      <a {...props}>{props.children}</a>
    ),
};

// Hoisted so the plugin arrays keep a stable identity across every block render.
const remarkPlugins = [remarkGfm, remarkMath];
const rehypePlugins = [rehypeKatex];

/** A small least-recently-used map, bounded by entry count and total weight (characters). */
class LruCache<V> {
  private readonly entries = new Map<string, { value: V; weight: number }>();
  private weight = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxWeight: number,
  ) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, weight: number): void {
    if (weight > this.maxWeight) return;
    const previous = this.entries.get(key);
    if (previous) {
      this.weight -= previous.weight;
      this.entries.delete(key);
    }
    this.entries.set(key, { value, weight });
    this.weight += weight;
    for (const [oldest, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.weight <= this.maxWeight)
        break;
      this.entries.delete(oldest);
      this.weight -= entry.weight;
    }
  }
}

// Module caches hold message text, so keep them to the browser: this chunk is client-only
// (`ssr: false`), and a server process must never share one user's text with another.
const browserCaches = typeof window !== "undefined";
// Settled messages' blocks, so returning to a thread does not re-normalize and re-lex them.
const messageBlocks = new LruCache<string[]>(200, 4_000_000);
// Rendered blocks, so returning to a thread does not re-run remark, rehype and KaTeX.
const blockElements = new LruCache<ReactElement>(200, 2_000_000);

function recalledMessageBlocks(raw: string): string[] | undefined {
  return browserCaches ? messageBlocks.get(raw) : undefined;
}

function rememberMessageBlocks(raw: string, blocks: string[]): void {
  if (browserCaches && raw) messageBlocks.set(raw, blocks, raw.length);
}

// Split the accumulated markdown into top-level blocks (paragraphs, headings, fenced code,
// tables, whole lists, …). marked's block lexer keeps each block's source in `token.raw`, and the
// raw strings of completed leading blocks stay byte-for-byte identical as more text streams
// in — only the trailing, still-growing block changes. That's what makes per-block memoization
// avoid the O(n²) re-parse of the whole string on every NDJSON delta.
//
// Tradeoff (inherent to block-level memoization): a reference-style link/footnote whose
// definition lands in a different block won't resolve, since each block is parsed in isolation.
// Chat models emit inline links, so this practically never bites; everything else — GFM tables,
// loose/ordered lists, fenced code with blank lines, KaTeX `$...$`/`$$...$$` — stays intact
// because the lexer never splits inside those constructs.
const CARRIAGE_RETURNS = /\r\n|\r/g;
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]\n]+\]:/m;

type BlockToken = { type: string; raw: string };

// `marked.lexer` is `Lexer.lex`: it normalizes line endings, lexes blocks, then lexes inline
// tokens inside every block. Only the block sources are used here, so skip the inline pass,
// which never changes a block token's `raw`.
function lexBlockTokens(lexable: string): BlockToken[] {
  return new Lexer().blockTokens(lexable);
}

// The lexer emits a `space` token for every blank line between blocks — roughly half of all
// tokens. Each one would otherwise mount a full ReactMarkdown instance (remark-parse →
// remark-gfm → remark-math → rehype-katex → rehype-react) to render nothing. Blocks are parsed
// in isolation anyway, so dropping the blank ones changes no output.
function visibleBlocks(tokens: readonly BlockToken[]): string[] {
  return tokens
    .map((token) => token.raw)
    .filter((raw) => raw.trim().length > 0);
}

/** Split normalized markdown in one pass; the incremental splitter must always equal this. */
export function parseMarkdownIntoBlocks(markdown: string): string[] {
  if (!markdown) return [];
  // Reference definitions need one document scope (including GFM footnotes).
  if (REFERENCE_DEFINITION.test(markdown)) return [markdown];

  try {
    return visibleBlocks(
      lexBlockTokens(markdown.replace(CARRIAGE_RETURNS, "\n")),
    );
  } catch {
    // The lexer is tolerant of partial markdown, but never let a hiccup break rendering.
    return [markdown];
  }
}

/** The offset just after the last whitespace-only line in `text`, or -1. */
function afterLastBlankLine(text: string): number {
  // A leading newline lets the first line match like any other; every match is
  // "\n<spaces>\n", so resuming on its closing newline finds runs of blank lines.
  const lines = `\n${text}`;
  const blankLine = /\n[ \t]*\n/g;
  let end = -1;
  for (let match = blankLine.exec(lines); match; match = blankLine.exec(lines)) {
    end = match.index + match[0].length - 1;
    blankLine.lastIndex = end;
  }
  return end;
}

// `normalizeAssistantMarkdown` turns a prose `<br>` into a newline but copies fenced code
// verbatim, so normalizing this line after a segment shows whether a fence is still open where
// the segment ends.
const NORMALIZE_PROBE = "<br>\n";
const NORMALIZED_PROBE = "\n\n";

/**
 * Split streaming assistant markdown into exactly the blocks of
 * `parseMarkdownIntoBlocks(normalizeAssistantMarkdown(raw))` without normalizing and lexing the
 * whole message again on every append.
 *
 * Two settled prefixes make that safe:
 * - Normalization restarts after a blank line outside any fence. `normalizeAssistantMarkdown`
 *   works line by line and carries only fence and pending-prose state across lines, both empty
 *   there, so the prefix's output is final and the rest normalizes on its own.
 * - Lexing restarts at a block that follows a blank-line `space` token and whose first line is
 *   complete inside the settled normalized prefix. marked ends every earlier block at that blank
 *   line or decides from that first line whether to continue it (a list, say), so appended text
 *   cannot change them, and a block after a `space` token is never merged into the one before.
 *
 * A rewrite rather than an append, a possible reference definition, or a token run whose sources
 * do not add up to the text falls back to splitting the whole message.
 */
export class MarkdownBlockSplitter {
  private raw = "";
  private lastBlocks: string[] = [];
  // Normalization: `normalizedPrefix` is normalizeAssistantMarkdown(raw.slice(0, rawSettled)).
  private rawSettled = 0;
  private normalizedPrefix = "";
  private lexablePrefix = "";
  private prefixMayDefine = false;
  private rejectedProbe = -1;
  // Lexing: `settledBlocks` are the visible blocks of lexablePrefix.slice(0, lexSettled).
  private lexSettled = 0;
  private settledBlocks: string[] = [];

  split(raw: string): string[] {
    if (raw === this.raw) return this.lastBlocks;
    if (!raw.startsWith(this.raw)) this.reset();
    this.raw = raw;
    this.lastBlocks =
      (!this.rawSettled && recalledMessageBlocks(raw)) || this.splitAppended(raw);
    return this.lastBlocks;
  }

  /** Remember the latest split so a remount of the same message skips the work. */
  remember(): void {
    rememberMessageBlocks(this.raw, this.lastBlocks);
  }

  private reset(): void {
    this.raw = "";
    this.lastBlocks = [];
    this.rawSettled = 0;
    this.normalizedPrefix = "";
    this.lexablePrefix = "";
    this.prefixMayDefine = false;
    this.rejectedProbe = -1;
    this.lexSettled = 0;
    this.settledBlocks = [];
  }

  private splitAppended(raw: string): string[] {
    const rawTail = raw.slice(this.rawSettled);
    const tail = normalizeAssistantMarkdown(rawTail);
    const lexableTail = tail.replace(CARRIAGE_RETURNS, "\n");
    const lexInput = this.lexablePrefix.slice(this.lexSettled) + lexableTail;
    const mayDefine =
      this.prefixMayDefine ||
      (this.lexablePrefix.slice(-1) + lexableTail).includes("]:");

    let tokens: BlockToken[] | null = null;
    if (!mayDefine) {
      try {
        tokens = lexBlockTokens(lexInput);
      } catch {
        tokens = null;
      }
    }
    const blocks = tokens
      ? this.settledBlocks.concat(visibleBlocks(tokens))
      : parseMarkdownIntoBlocks(this.normalizedPrefix + tail);

    this.settleNormalization(raw, rawTail);
    if (tokens) this.settleLexing(lexInput, tokens);
    return blocks;
  }

  /** Move the normalization restart point to the last blank line outside a fence. */
  private settleNormalization(raw: string, rawTail: string): void {
    const afterBlank = afterLastBlankLine(rawTail);
    if (afterBlank <= 0) return;
    const candidate = this.rawSettled + afterBlank;
    if (candidate === this.rejectedProbe) return;
    const probed = normalizeAssistantMarkdown(
      raw.slice(this.rawSettled, candidate) + NORMALIZE_PROBE,
    );
    if (
      !probed.endsWith(NORMALIZED_PROBE) ||
      probed.endsWith(NORMALIZE_PROBE)
    ) {
      this.rejectedProbe = candidate;
      return;
    }
    const segment = probed.slice(0, -NORMALIZED_PROBE.length);
    const lexableSegment = segment.replace(CARRIAGE_RETURNS, "\n");
    this.prefixMayDefine ||= (
      this.lexablePrefix.slice(-1) + lexableSegment
    ).includes("]:");
    this.normalizedPrefix += segment;
    this.lexablePrefix += lexableSegment;
    this.rawSettled = candidate;
  }

  /** Move the lexing restart point to the last block that can no longer change. */
  private settleLexing(lexInput: string, tokens: readonly BlockToken[]): void {
    const stableLength = this.lexablePrefix.length - this.lexSettled;
    let offset = 0;
    let settle = 0;
    let settleOffset = 0;
    for (let index = 0; index < tokens.length; index += 1) {
      if (
        index > 0 &&
        tokens[index - 1]!.type === "space" &&
        tokens[index]!.type !== "space"
      ) {
        const firstLineEnd = lexInput.indexOf("\n", offset);
        if (firstLineEnd < 0 || firstLineEnd >= stableLength) break;
        settle = index;
        settleOffset = offset;
      }
      offset += tokens[index]!.raw.length;
      if (offset >= stableLength) break;
    }
    if (!settle) return;
    const settled = tokens.slice(0, settle);
    // Merged tokens could in principle stop adding up to the text; never settle on those.
    if (settled.map((token) => token.raw).join("") !== lexInput.slice(0, settleOffset))
      return;
    this.settledBlocks = this.settledBlocks.concat(visibleBlocks(settled));
    this.lexSettled += settleOffset;
  }
}

// One block of already-split markdown. Memoized on its raw source so a block only re-parses
// (remark/rehype/KaTeX) when its own text changes — settled blocks are skipped entirely.
const renderMarkdown: (options: Options) => ReactElement = ReactMarkdown;
const MarkdownBlock = memo(function MarkdownBlock({
  content,
}: {
  content: string;
}) {
  const element = useMemo(
    () =>
      (browserCaches && blockElements.get(content)) ||
      renderMarkdown({
        remarkPlugins,
        rehypePlugins,
        urlTransform: markdownUrlTransform,
        components: markdownComponents,
        children: content,
      }),
    [content],
  );
  // Cache only what a block shows when it unmounts (leaving the thread), not every
  // intermediate version of a streaming block.
  const latest = useRef({ content, element });
  useEffect(() => {
    latest.current = { content, element };
  });
  useEffect(
    () => () => {
      if (browserCaches)
        blockElements.set(
          latest.current.content,
          latest.current.element,
          latest.current.content.length,
        );
    },
    [],
  );
  return element;
});

export default function ChatMarkdownBlocks({ markdown }: { markdown: string }) {
  // While streaming, `markdown` is the cumulative message text, so it changes on every delta.
  // The splitter re-normalizes and re-lexes only the unsettled tail, and deferring lets React
  // skip intermediate splits under load and keep the newest text; settled messages are
  // unaffected because the value stops changing.
  const deferredMarkdown = useDeferredValue(markdown);
  const [splitter] = useState(() => new MarkdownBlockSplitter());
  const blocks = useMemo(
    () => splitter.split(deferredMarkdown),
    [splitter, deferredMarkdown],
  );
  useEffect(() => () => splitter.remember(), [splitter]);

  return blocks.map((block, index) => (
    // Blocks are append-only while streaming (earlier blocks never reorder), so the index
    // is a stable key.
    <MarkdownBlock key={index} content={block} />
  ));
}
