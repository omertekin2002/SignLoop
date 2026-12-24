"use client";

import { createContext, useContext, useId, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Check,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Copy,
  Download,
  ExternalLink,
  Loader2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  cellStatusText,
  previewCsv,
  type CellDetail,
  type CellDisplay,
  type TurnCell,
} from "@/lib/chat-cells";
import { cn } from "@/lib/utils";

// Python cells of a reply: what ran, what it printed, and the charts and tables it made. Everything a
// program wrote is shown as text or as a checked picture, never as markup.

const COARSE = "[@media(pointer:coarse)]:min-h-11";
const LINK = cn(
  "inline-flex min-h-8 items-center gap-1.5 rounded-button px-2 text-[13px] text-primary-text underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
  COARSE,
);
const OUTPUT =
  "max-h-64 overflow-auto overscroll-contain whitespace-pre-wrap rounded-button border border-border bg-muted px-3 py-2 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

type Shown = { displays: ReadonlyMap<string, CellDisplay>; cells: ReadonlyMap<string, TurnCell> };
/** The charts and tables of the chat on screen, by the ids an answer can use for them. */
export const ChatDisplaysContext = createContext<Shown>({ displays: new Map(), cells: new Map() });

export function collectDisplays(cells: readonly TurnCell[]): Shown {
  const displays = new Map<string, CellDisplay>();
  const owners = new Map<string, TurnCell>();
  for (const cell of cells)
    for (const display of cell.displays) {
      displays.set(display.id, display);
      owners.set(display.id, cell);
    }
  return { displays, cells: owners };
}

async function read(url: string): Promise<Response> {
  const response = await fetch(url, { headers: { Accept: "application/json, text/csv" } });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    throw new Error(typeof body?.error === "string" ? body.error : "This is no longer available.");
  }
  return response;
}
/** A finished cell never changes, so it is read once. */
function useCellDetail(cell: TurnCell, enabled: boolean) {
  return useQuery({
    queryKey: ["python-cell", cell.id, cell.status === "running" ? "running" : "ended"],
    queryFn: async () => ((await (await read(cell.url)).json()) as { data: CellDetail }).data,
    enabled,
    staleTime: Infinity,
    retry: 1,
  });
}

const Failure = ({ error }: { error: Error }) => (
  <p role="alert" className="text-xs text-destructive">{error.message}</p>
);
const Loading = () => <p className="text-xs text-muted-foreground">Loading…</p>;

function ScrollBox({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    // Its content scrolls inside it, so the keyboard must reach it.
    <div
      role="region"
      aria-label={label}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      className={className}
    >
      {children}
    </div>
  );
}

function CopyCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn("px-2 text-muted-foreground", COARSE)}
      onClick={() => {
        void navigator.clipboard?.writeText(code).then(
          () => {
            setCopied(true);
            setTimeout(() => setCopied(false), 2_000);
          },
          () => {},
        );
      }}
    >
      {copied ? <Check aria-hidden="true" className="size-4" /> : <Copy aria-hidden="true" className="size-4" />}
      {copied ? "Copied" : "Copy code"}
    </Button>
  );
}

function DataTable({ columns, rows, caption }: { columns: string[]; rows: string[][]; caption: string }) {
  return (
    <figure className="min-w-0">
      <ScrollBox
        label={caption}
        className="max-h-72 overflow-auto overscroll-contain rounded-button border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <table className="w-full border-collapse text-left text-xs">
          <caption className="sr-only">{caption}</caption>
          <thead className="sticky top-0 bg-muted">
            <tr>
              {columns.map((column, index) => (
                <th key={index} scope="col" className="whitespace-nowrap border-b border-border px-3 py-2 font-medium text-foreground">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index} className="border-b border-border/50 last:border-0">
                {columns.map((_column, at) => (
                  <td key={at} className="max-w-64 truncate px-3 py-1.5 tabular-nums text-foreground" title={row[at]}>
                    {row[at] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollBox>
      <figcaption className="mt-1 text-xs text-muted-foreground">{caption}</figcaption>
    </figure>
  );
}

const count = (n: number, one: string) => `${n.toLocaleString("en")} ${one}${n === 1 ? "" : "s"}`;
const LIMITS = "A preview has at most 50 rows, 30 columns and 200 characters a cell.";

function TableDisplay({ cell, display }: { cell: TurnCell; display: Extract<CellDisplay, { kind: "table" }> }) {
  const detail = useCellDetail(cell, true);
  const table = detail.data?.tables.find(({ id }) => id === display.id);
  const whole = display.totalRows;
  const caption =
    whole !== undefined && whole > display.rows
      ? `First ${count(display.rows, "row")} of ${whole.toLocaleString("en")}. ${LIMITS}`
      : display.truncated
        ? `The first ${count(display.rows, "row")}. ${LIMITS}`
        : `${count(display.rows, "row")}, ${count(display.columns, "column")}`;
  return (
    <div className="space-y-1">
      {detail.isError ? <Failure error={detail.error} /> : table ? (
        <DataTable columns={table.columns} rows={table.rows} caption={`Table from Python cell ${cell.cell}. ${caption}`} />
      ) : <Loading />}
      {display.dataUrl ? <DownloadCsv url={display.dataUrl} /> : null}
    </div>
  );
}

function DownloadCsv({ url }: { url: string }) {
  return (
    <a href={url} download className={LINK}>
      <Download aria-hidden="true" className="size-4" />
      Download CSV
    </a>
  );
}

function ChartData({ url, cell }: { url: string; cell: TurnCell }) {
  const data = useQuery({
    queryKey: ["python-data", url],
    queryFn: async () => previewCsv(await (await read(url)).text()),
    staleTime: Infinity,
    retry: 1,
  });
  if (data.isError) return <Failure error={data.error} />;
  if (!data.data) return <Loading />;
  const { columns, rows, total } = data.data;
  return (
    <DataTable
      columns={columns}
      rows={rows}
      caption={`Values behind the chart of Python cell ${cell.cell}. ${total > rows.length ? `First ${count(rows.length, "row")} of ${total.toLocaleString("en")}.` : `${count(total, "row")}.`}`}
    />
  );
}

/** A chart. Its values can be shown only when the program attached them. */
export function ChartDisplay({ cell, display, alt }: {
  cell: TurnCell;
  display: Extract<CellDisplay, { kind: "image" }>;
  /** What the answer says it shows. */
  alt?: string;
}) {
  const dataId = useId();
  const [open, setOpen] = useState(false);
  const words = alt?.trim() ? `${alt.trim()}. ${display.alt}` : display.alt;
  return (
    <div className="not-prose my-2 max-w-full" data-display={display.id}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={display.url}
        alt={words}
        width={display.width}
        height={display.height}
        loading="lazy"
        className="!my-0 h-auto max-h-[28rem] w-auto max-w-full rounded-card border border-border object-contain"
      />
      <div className="mt-1 flex flex-wrap items-center gap-x-1">
        <a href={display.url} target="_blank" rel="noopener noreferrer" aria-label="Open the chart in a new tab" className={LINK}>
          <ExternalLink aria-hidden="true" className="size-4" />
          Open
        </a>
        <a href={display.url} download={`chart-${display.id.slice(4)}.png`} aria-label="Download the chart" className={LINK}>
          <Download aria-hidden="true" className="size-4" />
          Download
        </a>
        {display.dataUrl ? (
          <button type="button" className={LINK} aria-expanded={open} aria-controls={dataId} onClick={() => setOpen(!open)}>
            {open ? "Hide data" : "Show data"}
          </button>
        ) : null}
        {display.dataUrl ? <DownloadCsv url={display.dataUrl} /> : null}
      </div>
      <div id={dataId} hidden={!open} className="mt-1">
        {open && display.dataUrl ? <ChartData url={display.dataUrl} cell={cell} /> : null}
      </div>
    </div>
  );
}

/** `![…](fig:3-1)` in an answer: this chat's chart, or its words when there is no such chart. */
export function FigureReference({ id, alt }: { id: string; alt?: string }) {
  const { displays, cells } = useContext(ChatDisplaysContext);
  const display = displays.get(id);
  const cell = cells.get(id);
  if (display?.kind === "image" && cell) return <ChartDisplay cell={cell} display={display} alt={alt} />;
  return <span className="text-muted-foreground">{alt?.trim() || "Chart"}</span>;
}

/** `[…](tbl:3-1)` in an answer: a way to that table below the steps. */
export function TableReference({ id, children }: { id: string; children?: ReactNode }) {
  const { displays } = useContext(ChatDisplaysContext);
  return displays.has(id) ? <a href={`#${displayAnchor(id)}`}>{children}</a> : <>{children}</>;
}
const displayAnchor = (id: string) => `display-${id.replace(":", "-")}`;

/** The charts and tables of a reply, outside its folded steps. A chart the answer shows is not repeated. */
export function TurnDisplays({ cells, answer }: { cells: readonly TurnCell[]; answer: string }) {
  const items = cells.flatMap((cell) =>
    cell.displays
      .filter(({ kind, id }) => kind === "table" || !answer.includes(`](${id})`))
      .map((display) => ({ cell, display })),
  );
  if (!items.length) return null;
  return (
    <ul aria-label="Charts and tables of this reply" className="my-2 space-y-4 text-sm">
      {items.map(({ cell, display }) => (
        <li key={display.id} id={displayAnchor(display.id)} className="min-w-0 scroll-mt-4">
          {display.kind === "image" ? (
            <ChartDisplay cell={cell} display={display} />
          ) : (
            <TableDisplay cell={cell} display={display} />
          )}
        </li>
      ))}
    </ul>
  );
}

const RESTARTED = "Python restarted. Variables were cleared. Saved files are kept.";
const CHANGES = { created: "Created", modified: "Changed", deleted: "Deleted" } as const;

/** One cell among a reply's steps: its name, how it stands, and on request its code and output. */
export function ChatPythonCell({ cell, live, stop }: {
  cell: TurnCell;
  live: boolean;
  /** Stops this cell. Absent where that is not possible. */
  stop?: () => void;
}) {
  const [stopping, setStopping] = useState(false);
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const running = cell.status === "running" || cell.status === "pending";
  // A cell that still runs has its code already, and prints more; its row is read again at the end.
  const detail = useCellDetail(cell, open);
  const { data } = detail;
  const failed = cell.status === "error" || cell.status === "timeout" || cell.status === "unknown";
  const Icon = running ? (live ? Loader2 : CircleDot) : failed ? CircleAlert : cell.status === "ok" ? CircleCheck : CircleDot;
  const saved = cell.files.filter(({ path }) => path);
  return (
    <section
      aria-label={`Python cell ${cell.cell}${cell.label ? `: ${cell.label}` : ""}`}
      className="flex items-start gap-2 py-1"
    >
      <Icon
        aria-hidden="true"
        className={cn(
          "mt-[3px] size-4 shrink-0 text-muted-foreground",
          running && live && "animate-spin motion-reduce:animate-none",
          cell.status === "ok" && "text-success",
          failed && "text-highlight",
        )}
      />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
          <p className="min-w-0 text-sm text-foreground [overflow-wrap:anywhere]">
            Python
            {cell.label ? <span className="text-muted-foreground"> · {cell.label}</span> : null}
          </p>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{cellStatusText(cell)}</span>
        </div>
        {cell.error ? (
          <p className="text-xs text-foreground [overflow-wrap:anywhere]">{cell.error}</p>
        ) : null}
        {cell.restarted ? <p className="text-xs text-muted-foreground">{RESTARTED}</p> : null}
        {running && cell.output ? (
          <ScrollBox label={`Output of Python cell ${cell.cell} so far`} className={cn(OUTPUT, "max-h-40")}>
            {cell.output}
          </ScrollBox>
        ) : null}
        {saved.length ? (
          <ul aria-label="Workspace files it changed" className="text-xs text-muted-foreground">
            {saved.slice(0, 6).map((file) => (
              <li key={file.path} className="[overflow-wrap:anywhere]">
                {CHANGES[file.change] ?? "Changed"} {file.path}
                {file.saved ? "" : " (not saved)"}
              </li>
            ))}
            {saved.length > 6 ? <li>and more</li> : null}
          </ul>
        ) : null}
        <button
          type="button"
          aria-label={`${open ? "Hide" : "Show"} code of Python cell ${cell.cell}`}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen(!open)}
          className={cn(LINK, "-ml-2 text-muted-foreground")}
        >
          {open ? "Hide code" : "Show code"}
        </button>
        {running && stop ? (
          <button
            type="button"
            aria-label={`Stop cell ${cell.cell}`}
            disabled={stopping}
            onClick={() => {
              setStopping(true);
              stop();
              // A request that got lost can be made again.
              setTimeout(() => setStopping(false), 10_000);
            }}
            className={cn(LINK, "text-muted-foreground disabled:no-underline")}
          >
            {stopping ? "Stopping…" : "Stop cell"}
          </button>
        ) : null}
        <div id={panelId} hidden={!open} className="space-y-2">
          {open && detail.isError ? <Failure error={detail.error} /> : null}
          {open && detail.isPending ? <Loading /> : null}
          {open && data ? (
            <>
              <ScrollBox label={`Code of Python cell ${cell.cell}`} className={OUTPUT}>
                <code>{data.code}</code>
              </ScrollBox>
              <CopyCode code={data.code} />
              {!running && (data.stdout || data.result) ? (
                <ScrollBox label={`Output of Python cell ${cell.cell}`} className={OUTPUT}>
                  {[data.stdout.trimEnd(), data.result ?? ""].filter(Boolean).join("\n")}
                </ScrollBox>
              ) : null}
              {!running && (data.stderr || data.error) ? (
                <ScrollBox label={`Errors of Python cell ${cell.cell}`} className={OUTPUT}>
                  {[data.stderr.trimEnd(), data.error ?? ""].filter(Boolean).join("\n")}
                </ScrollBox>
              ) : null}
              {!running && !data.stdout && !data.result && !data.stderr && !data.error ? (
                <p className="text-xs text-muted-foreground">It printed nothing.</p>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}
