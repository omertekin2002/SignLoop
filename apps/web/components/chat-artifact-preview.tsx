"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, X, ZoomIn, ZoomOut } from "lucide-react";
import { fileSize, refName } from "@/components/chat-artifacts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import { cellText, parsePreview, type FilePreview, type PreviewCell, type PreviewSheet } from "@/lib/chat-previews";
import { cn } from "@/lib/utils";

// A file beside the chat, as the server read it: text, tables and pictures it drew. Nothing of the file
// itself runs in the page or loads anything.

const COARSE = "[@media(pointer:coarse)]:min-h-11";
const SCROLL = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function Scroll({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    // Its content scrolls inside it, so the keyboard must reach it.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <div role="region" aria-label={label} tabIndex={0} className={cn("min-h-0 flex-1 overflow-auto overscroll-contain", SCROLL, className)}>
      {children}
    </div>
  );
}
const Note = ({ children }: { children: ReactNode }) => (
  <p className="shrink-0 border-t border-border px-4 py-2 text-xs text-muted-foreground">{children}</p>
);

/** A, B, … Z, AA */
const letters = (column: number): string =>
  (column >= 26 ? letters(Math.floor(column / 26) - 1) : "") + String.fromCharCode(65 + (column % 26));

function Cell({ cell }: { cell: PreviewCell | undefined }) {
  const rich = typeof cell === "object" ? cell : null;
  const text = cellText(cell);
  return (
    <td className={cn("max-w-64 border-b border-r border-border/60 px-2 py-1.5 align-top text-foreground", rich?.bold && "font-bold")}>
      <span className="block truncate" title={text}>{text}</span>
      {rich?.formula && rich.formula !== text ? (
        <span className="block truncate font-mono text-[11px] font-normal text-muted-foreground" title={rich.formula}>
          <span className="sr-only">Formula </span>
          {rich.formula}
        </span>
      ) : null}
    </td>
  );
}

function Grid({ preview, name }: { preview: Extract<FilePreview, { kind: "grid" }>; name: string }) {
  const [at, setAt] = useState(0);
  const { sheets, moreSheets } = preview;
  const sheet: PreviewSheet | undefined = sheets[at];
  const label = sheets.length > 1 ? `${name}, sheet ${sheet?.name}` : name;
  return (
    <>
      {sheets.length > 1 ? (
        <div role="group" aria-label="Sheets" className="flex shrink-0 gap-1 overflow-x-auto border-b border-border px-2 py-1.5">
          {sheets.map(({ name: title, hidden }, n) => (
            <Button
              key={n}
              type="button"
              variant={n === at ? "secondary" : "ghost"}
              size="sm"
              aria-pressed={n === at}
              className={cn("shrink-0 px-2.5", COARSE)}
              onClick={() => setAt(n)}
            >
              {hidden ? `${title} (hidden)` : title}
            </Button>
          ))}
        </div>
      ) : null}
      <Scroll label={label}>
        {sheet?.rows.length ? (
          <table className="border-separate border-spacing-0 text-left text-xs tabular-nums">
            <caption className="sr-only">{label}</caption>
            <thead>
              <tr>
                <th scope="col" className="sticky left-0 top-0 z-20 border-b border-r border-border bg-muted px-2 py-1">
                  <span className="sr-only">Row</span>
                </th>
                {Array.from({ length: sheet.columns }, (_, n) => (
                  <th key={n} scope="col" className="sticky top-0 z-10 border-b border-r border-border bg-muted px-2 py-1 text-center font-normal text-muted-foreground">
                    {letters(n)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sheet.rows.map((row, y) => (
                <tr key={y}>
                  <th scope="row" className="sticky left-0 z-10 border-b border-r border-border bg-muted px-2 py-1.5 text-right font-normal text-muted-foreground">
                    {y + 1}
                  </th>
                  {Array.from({ length: sheet.columns }, (_, x) => <Cell key={x} cell={row[x]} />)}
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="p-4 text-sm text-muted-foreground">This sheet is empty.</p>
        )}
      </Scroll>
      <Note>
        {sheet?.truncated ? "Not all of this sheet is shown: at most 500 rows and 50 columns. " : ""}
        {moreSheets ? `${moreSheets} more sheets are not shown. ` : ""}
        Long cells are cut at 200 characters. The download has everything.
      </Note>
    </>
  );
}

function Outline({ preview, name }: { preview: Extract<FilePreview, { kind: "outline" }>; name: string }) {
  return (
    <>
      <Scroll label={`Outline of ${name}`} className="space-y-5 px-4 py-4 text-sm">
        {preview.parts.map(({ title, lines }, n) => (
          <section key={n} className="space-y-2">
            {title ? <h3 className="font-medium text-foreground [overflow-wrap:anywhere]">{title}</h3> : null}
            {lines.map(({ text, level }, at) =>
              level ? (
                <p key={at} role="heading" aria-level={Math.min(6, level + 2)} className={cn("pt-1 font-medium text-foreground [overflow-wrap:anywhere]", level === 1 && "text-base")}>
                  {text}
                </p>
              ) : (
                <p key={at} className="text-subtle-foreground [overflow-wrap:anywhere]">{text}</p>
              ),
            )}
            {!title && !lines.length ? <p className="text-muted-foreground">There are no words in it.</p> : null}
          </section>
        ))}
      </Scroll>
      <Note>
        This is an outline of the words. Layout, pictures and charts show only in the download.
        {preview.truncated ? " It is cut off, because the file is long." : ""}
      </Note>
    </>
  );
}

const ZOOMS = [100, 150, 200, 300];

function Pages({ preview, file }: { preview: Extract<FilePreview, { kind: "pages" }>; file: ChatFileInfo }) {
  const [zoom, setZoom] = useState(0);
  const [page, setPage] = useState(1);
  const list = useRef<HTMLOListElement>(null);
  // The page that takes up the middle of the view is the one being read.
  useEffect(() => {
    const root = list.current?.parentElement;
    if (!root || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const seen = entries.find(({ isIntersecting }) => isIntersecting);
        if (seen) setPage(Number((seen.target as HTMLElement).dataset.page));
      },
      { root, rootMargin: "-45% 0px -45% 0px" },
    );
    for (const item of list.current!.children) observer.observe(item);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
        <span className="tabular-nums" aria-live="polite">Page {page} of {preview.total}</span>
        <span className="flex items-center gap-1">
          <Button type="button" variant="ghost" size="icon" className={cn("size-8 [@media(pointer:coarse)]:min-w-11", COARSE)} aria-label="Zoom out" disabled={!zoom} onClick={() => setZoom(zoom - 1)}>
            <ZoomOut aria-hidden="true" />
          </Button>
          <span className="w-10 text-center tabular-nums">{ZOOMS[zoom]}%</span>
          <Button type="button" variant="ghost" size="icon" className={cn("size-8 [@media(pointer:coarse)]:min-w-11", COARSE)} aria-label="Zoom in" disabled={zoom === ZOOMS.length - 1} onClick={() => setZoom(zoom + 1)}>
            <ZoomIn aria-hidden="true" />
          </Button>
        </span>
      </div>
      <Scroll label={`Pages of ${file.name}`} className="bg-muted p-3">
        <ol ref={list} className="space-y-3" style={{ width: `${ZOOMS[zoom]}%` }}>
          {Array.from({ length: preview.shown }, (_, n) => (
            <li key={n} data-page={n + 1}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`${file.url}/preview?page=${n + 1}`}
                alt={`Page ${n + 1} of ${file.name}. Its text can be read in the download.`}
                loading="lazy"
                className="min-h-40 w-full border border-border bg-white"
              />
            </li>
          ))}
        </ol>
      </Scroll>
      {preview.shown < preview.total ? <Note>The first {preview.shown} of {preview.total} pages. The download has them all.</Note> : null}
    </>
  );
}

function Body({ file }: { file: ChatFileInfo }) {
  const query = useQuery({
    queryKey: ["file-preview", file.url],
    queryFn: async () => {
      const response = await fetch(`${file.url}/preview`);
      const body = (await response.json().catch(() => null)) as { data?: unknown; error?: unknown } | null;
      if (!response.ok) throw new Error(typeof body?.error === "string" ? body.error : "The preview could not be loaded.");
      const preview = parsePreview(body?.data);
      if (!preview) throw new Error("The preview could not be loaded.");
      return preview;
    },
    // A version never changes, but one that could not be shown now may be later.
    staleTime: ({ state }) => (state.data?.kind === "none" ? 0 : Infinity),
    retry: false,
  });
  if (query.isPending)
    return (
      <p role="status" className="p-4 text-sm text-muted-foreground">
        {file.name.toLowerCase().endsWith(".pdf") ? "Drawing the pages. This can take a few seconds." : "Opening the file…"}
      </p>
    );
  if (query.isError || query.data.kind === "none")
    return (
      <div className="space-y-3 p-4 text-sm">
        <p role="alert" className="text-foreground">
          {query.isError ? query.error.message : query.data.kind === "none" ? query.data.reason : ""}
        </p>
        <Button type="button" variant="outline" size="sm" className={COARSE} disabled={query.isFetching} onClick={() => void query.refetch()}>
          {query.isFetching ? "Trying…" : "Try again"}
        </Button>
      </div>
    );
  const preview = query.data;
  switch (preview.kind) {
    case "grid":
      return <Grid preview={preview} name={file.name} />;
    case "outline":
      return <Outline preview={preview} name={file.name} />;
    case "pages":
      return <Pages preview={preview} file={file} />;
    case "image":
      return (
        <Scroll label={`Picture ${file.name}`} className="bg-muted p-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`${file.url}/preview?page=1`} alt={file.name} className="mx-auto max-w-full border border-border" />
        </Scroll>
      );
    case "text":
      return (
        <>
          <Scroll label={`Text of ${file.name}`} className="whitespace-pre-wrap px-4 py-4 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]">
            {preview.text}
          </Scroll>
          {preview.truncated ? <Note>Only the first part is shown. The download has everything.</Note> : null}
        </>
      );
  }
}

const WIDE = "(min-width: 1280px)";
function useWide(): boolean {
  const [wide, setWide] = useState(() => typeof window !== "undefined" && window.matchMedia?.(WIDE).matches === true);
  useEffect(() => {
    const query = window.matchMedia?.(WIDE);
    if (!query) return;
    const change = () => setWide(query.matches);
    change();
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return wide;
}

/** Beside the chat on a wide screen, over it on a smaller one. Closing gives the focus back. */
export function ChatArtifactPreview({ file, onClose }: { file: ChatFileInfo; onClose: () => void }) {
  const wide = useWide();
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (wide) heading.current?.focus();
  }, [wide, file.id]);
  const panel = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    const leave = (event: KeyboardEvent) => {
      if (event.key === "Escape" && panel.current?.contains(document.activeElement)) close.current();
    };
    document.addEventListener("keydown", leave);
    return () => document.removeEventListener("keydown", leave);
  }, []);
  const name = file.version && file.version > 1 ? refName(file) : file.name;
  const about = `${fileSize(file.size)}. A preview made by SignLoop; nothing in the file runs.`;
  const download = (
    <Button asChild variant="outline" size="sm" className={cn("shrink-0", COARSE)}>
      <a href={file.url} download={file.name} aria-label={`Download ${name}`}>
        <Download aria-hidden="true" />
        Download
      </a>
    </Button>
  );
  if (!wide)
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="flex h-[calc(100dvh-2rem)] max-w-3xl flex-col gap-0 overflow-hidden p-0 sm:p-0" onCloseAutoFocus={(event) => event.preventDefault()}>
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border py-3 pl-4 pr-14">
            <div className="min-w-0 flex-1 basis-40">
              <DialogTitle className="text-sm font-medium [overflow-wrap:anywhere]">{name}</DialogTitle>
              <DialogDescription className="text-xs">{about}</DialogDescription>
            </div>
            {download}
          </div>
          <Body key={file.id} file={file} />
        </DialogContent>
      </Dialog>
    );
  return (
    <aside
      ref={panel}
      aria-labelledby={titleId}
      className="flex min-h-0 w-[28rem] shrink-0 flex-col border-l border-border bg-card"
    >
      <div className="flex shrink-0 items-start gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 id={titleId} ref={heading} tabIndex={-1} className="text-sm font-medium text-foreground [overflow-wrap:anywhere] focus-visible:outline-none">
            {name}
          </h2>
          <p className="text-xs text-muted-foreground">{about}</p>
        </div>
        {download}
        <Button type="button" variant="ghost" size="icon" className="size-8 shrink-0" aria-label="Close preview" onClick={onClose}>
          <X aria-hidden="true" />
        </Button>
      </div>
      <Body key={file.id} file={file} />
    </aside>
  );
}
