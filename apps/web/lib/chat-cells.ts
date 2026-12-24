import { isRecord } from "@/lib/utils";

// The Python cells of a unified turn as its page shows them. Browser-safe: imports nothing of the
// server. Code, full output and table rows stay on the server and load through the cell's own route.

export const CELL_STATUSES = [
  "pending",
  "running",
  "ok",
  "error",
  "timeout",
  "interrupted",
  "restarted",
  "unknown",
  "refused",
  "unavailable",
] as const;
export type CellStatus = (typeof CELL_STATUSES)[number];

/** A chart or a table preview. `dataUrl` only when the values behind it are a saved file. */
export type CellDisplay =
  | {
      kind: "image";
      /** `fig:<cell>-<n>`, which an answer can embed. */
      id: string;
      url: string;
      width: number;
      height: number;
      alt: string;
      dataUrl?: string;
    }
  | {
      kind: "table";
      /** `tbl:<cell>-<n>`. */
      id: string;
      rows: number;
      columns: number;
      /** Known when the whole table was saved. */
      totalRows?: number;
      truncated: boolean;
      dataUrl?: string;
    };

export type CellFile = {
  path: string;
  change: "created" | "modified" | "deleted";
  size?: number;
  /** False: it exists only in the running workspace. */
  saved: boolean;
};

export type TurnCell = {
  id: string;
  callId: string;
  /** Its number in the chat. */
  cell: number;
  /** The step that made it. */
  step?: number;
  /** Where its code, full output and table rows are read. */
  url: string;
  status: CellStatus;
  label?: string;
  startedAt?: string;
  elapsedMs?: number;
  /** What it has printed so far, only while it runs. */
  output?: string;
  /** Lines it printed, once it has ended. */
  lines?: number;
  error?: string;
  /** Variables of earlier cells were gone when it ran, or are gone since. */
  restarted?: true;
  displays: CellDisplay[];
  files: CellFile[];
};

export type WorkspaceState = "starting" | "ready" | "restarted" | "unavailable";
export type TurnWorkspace = {
  state: WorkspaceState;
  /** Words for the owner. */
  reason?: string;
};

export type CellEvent =
  | {
      type: "cell";
      phase: "start";
      cell: Pick<TurnCell, "id" | "callId" | "cell" | "step" | "url" | "label" | "startedAt">;
    }
  | {
      type: "cell";
      phase: "output";
      id: string;
      stream: "stdout" | "stderr";
      text: string;
    }
  | {
      type: "cell";
      phase: "end";
      id: string;
      end: Pick<
        TurnCell,
        "status" | "elapsedMs" | "lines" | "error" | "restarted" | "displays" | "files"
      >;
    }
  | ({ type: "workspace" } & TurnWorkspace);

export const MAX_TURN_CELLS = 80;
const MAX_LIVE_OUTPUT = 16_000;

export function foldCells(
  cells: readonly TurnCell[] | undefined,
  event: Extract<CellEvent, { type: "cell" }>,
): TurnCell[] {
  const known = cells ?? [];
  if (event.phase === "start") {
    const cell: TurnCell = { ...event.cell, status: "running", displays: [], files: [] };
    return known.some(({ id }) => id === cell.id)
      ? known.map((item) => (item.id === cell.id ? cell : item))
      : [...known, cell].slice(-MAX_TURN_CELLS);
  }
  return known.map((item) => {
    if (item.id !== event.id) return item;
    if (event.phase === "output")
      return { ...item, output: ((item.output ?? "") + event.text).slice(-MAX_LIVE_OUTPUT) };
    const { output: _shown, ...rest } = item;
    return { ...rest, ...event.end };
  });
}

/** What the cell route returns. */
export type CellDetail = {
  id: string;
  cell: number;
  code: string;
  status: CellStatus;
  stdout: string;
  stderr: string;
  result: string | null;
  error: string | null;
  tables: { id: string; columns: string[]; rows: string[][] }[];
};

const list = (value: unknown) => (Array.isArray(value) ? value : []);

/** Cells as saved with a reply. Anything malformed is left out. */
export function parseTurnCells(value: unknown): TurnCell[] {
  return list(value).flatMap((item): TurnCell[] =>
    isRecord(item) &&
    typeof item.id === "string" &&
    typeof item.callId === "string" &&
    typeof item.cell === "number" &&
    typeof item.url === "string" &&
    item.url.startsWith("/api/chat/threads/") &&
    CELL_STATUSES.includes(item.status as CellStatus)
      ? [
          {
            ...(item as unknown as TurnCell),
            displays: list(item.displays).filter(
              (display): display is CellDisplay =>
                isRecord(display) &&
                typeof display.id === "string" &&
                (display.kind === "table" ||
                  (display.kind === "image" && typeof display.url === "string")),
            ),
            files: list(item.files).filter(isRecord) as unknown as CellFile[],
          },
        ]
      : [],
  );
}

export const FIGURE_ID = /^(?:fig|tbl):\d{1,9}-\d{1,3}$/;

/**
 * The rows of a CSV, up to `max`. For a preview: what is cut off is counted, not shown. `limits` apply
 * while it reads, so a long row or cell is never built whole; with `partial` the text itself was cut, and
 * its last record is left out.
 */
export function previewCsv(
  text: string,
  max = 50,
  separator = ",",
  limits: { columns?: number; cellCharacters?: number; partial?: boolean } = {},
): { columns: string[]; rows: string[][]; total: number; widest: number } {
  const { columns: most = Infinity, cellCharacters = Infinity, partial = false } = limits;
  const lines: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let total = 0;
  let width = 0;
  let widest = 0;
  const add = (part: string) => {
    if (width < most && cell.length < cellCharacters) cell += part;
  };
  const endCell = () => {
    if (width < most) row.push(cell);
    width += 1;
    cell = "";
  };
  const endRow = () => {
    endCell();
    if (width > 1 || row[0]) {
      total += 1;
      if (lines.length <= max) {
        lines.push(row);
        widest = Math.max(widest, width);
      }
    }
    row = [];
    width = 0;
  };
  const source = text.replace(/^\ufeff/, "");
  for (let at = 0; at < source.length; at += 1) {
    const character = source[at]!;
    if (quoted) {
      if (character !== '"') add(character);
      else if (source[at + 1] === '"') {
        add('"');
        at += 1;
      } else quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === separator) endCell();
    else if (character === "\n") endRow();
    else if (character !== "\r") add(character);
  }
  if (!partial && (cell || width)) endRow();
  const [columns = [], ...rows] = lines;
  return { columns, rows, total: Math.max(0, total - 1), widest };
}

/** "Ran in 1.4 s · 18 lines", or how else a cell stands. */
export function cellStatusText(cell: Pick<TurnCell, "status" | "elapsedMs" | "lines">): string {
  const time = `${((cell.elapsedMs ?? 0) / 1000).toFixed((cell.elapsedMs ?? 0) < 9_950 ? 1 : 0)} s`;
  const lines = cell.lines ? ` · ${cell.lines} ${cell.lines === 1 ? "line" : "lines"}` : "";
  switch (cell.status) {
    case "pending":
    case "running":
      return "Running";
    case "ok":
      return `Ran in ${time}${lines}`;
    case "error":
      return `Failed after ${time}`;
    case "timeout":
      return `Stopped at its time limit, ${time}`;
    case "interrupted":
      return "Stopped";
    case "restarted":
      return "Python restarted";
    case "unknown":
      return "Result not certain";
    default:
      return "Not run";
  }
}
