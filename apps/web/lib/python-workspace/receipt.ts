import { fenceUntrusted } from "@repo/chat-engine/chat-tools";
import type { CellDisplay, CellFile, CellStatus } from "@/lib/chat-cells";
import { GUEST_LIMITS, RECEIPT_MAX_BYTES, receiptSchema, type Receipt } from "./guest-protocol";
import { CELLS } from "./limits";

// A cell's receipt on this side: checked again field by field, cleaned, and put into the words the
// model and the owner read. What the supervisor observed is trusted. What the interpreter reported
// may have been written by the model's own code, so it is only ever shown as program output.

/** Control and formatting characters could hide or reorder what is shown. */
export const clean = (text: string) =>
  text.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, (character) =>
    "\r\n\t".includes(character) ? character : "\ufffd",
  );
const cleanLine = (text: string) => clean(text).replace(/\s+/g, " ").trim();

/** The receipt, or null for anything that is not exactly one for this cell. */
export function parseReceipt(data: Buffer, cellId: string): Receipt | null {
  if (data.length > RECEIPT_MAX_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
  } catch {
    return null;
  }
  const parsed = receiptSchema.safeParse(value);
  if (!parsed.success || parsed.data.cellId !== cellId) return null;
  const { displays } = parsed.data.reported;
  const count = (kind: string) => displays.filter((item) => item.kind === kind).length;
  return count("image") <= GUEST_LIMITS.images && count("table") <= GUEST_LIMITS.tables
    ? parsed.data
    : null;
}

export function statusOf({ observed, reported }: Receipt): CellStatus {
  if (observed.outcome === "interrupted" && !observed.kernelReplaced) return "interrupted";
  if (observed.kernelReplaced) return "restarted";
  // Only a program the code had started was ended. Python and its variables are still there.
  if (observed.outcome === "oom") return "error";
  if (observed.outcome === "timeout") return "timeout";
  return reported.status;
}

const REASONS: Partial<Record<Receipt["observed"]["outcome"], string>> = {
  oom: "The code used more memory than the workspace has, so Python was restarted.",
  timeout: "The code ran longer than its time limit.",
  interrupted: "The cell was stopped.",
  killed: "Python was stopped and restarted.",
};

/** One line for the owner, and what the model reads with the last frames of the traceback. */
export function errorOf({ observed, reported }: Receipt): { line: string; detail: string } | null {
  const reason =
    observed.outcome === "oom" && !observed.kernelReplaced
      ? "A program the code started used more memory than the workspace has and was ended. Python and its variables are still there."
      : (REASONS[observed.outcome] ?? null);
  const { error } = reported;
  if (!error) return reason ? { line: reason, detail: reason } : null;
  const line = cleanLine(`${error.name}: ${error.message}`).replace(/: $/, "").slice(0, 300);
  const frames = clean(error.traceback).trim().split(/\n(?= {2}File )/).slice(-3).join("\n");
  return reason
    ? { line: reason, detail: reason }
    : { line, detail: (frames.includes(line) ? frames : `${line}\n${frames}`).slice(0, 4_000) };
}

/** Never leaves half a character at either cut. */
function clipBytes(text: string, head: number, tail: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= head + tail) return text;
  const start = bytes.subarray(0, head).toString("utf8").replace(/\ufffd$/, "");
  const end = tail ? bytes.subarray(-tail).toString("utf8").replace(/^\ufffd+/, "") : "";
  const left = bytes.length - head - tail;
  return `${start}\n[… ${left} bytes left out …]\n${end}`;
}

export const countLines = (text: string) =>
  text ? text.replace(/\n$/, "").split("\n").length : 0;

export type CellResult = {
  /** First, so that it is still there when a later step shortens the result. The engine reads it. */
  private?: true;
  cell: number;
  status: CellStatus;
  sessionRestarted?: true;
  note?: string;
  files?: string;
  displays?: string[];
  result?: string;
  stdout?: string;
  stderr?: string;
  error?: string;
  elapsedMs?: number;
};

const size = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** The cell as saved, in either form it is read from: a new receipt or its row. */
export type FinishedCell = {
  seq: number;
  status: CellStatus;
  stdout: string;
  stderr: string;
  result: string | null;
  error: { line: string; detail: string } | null;
  displays: StoredDisplay[];
  files: CellFile[];
  elapsedMs: number;
  restarted: boolean;
  notes: string[];
};

/** chat_python_cells.displays_json: the page's descriptor, with the rows of a table preview. */
export type StoredDisplay = CellDisplay & {
  preview?: { columns: string[]; rows: string[][] };
};

/** What the model reads. Everything the program wrote, file names included, is fenced as data. */
export function modelResult(cell: FinishedCell, isPrivate: boolean): CellResult {
  const { modelHeadBytes: head, modelTailBytes: tail } = CELLS;
  const stdout = cell.stdout ? clipBytes(cell.stdout, head, tail) : "";
  const room = Math.max(1_024, head + tail - Buffer.byteLength(stdout));
  const stderr = cell.stderr ? clipBytes(cell.stderr, room - 512, 512) : "";
  const files = cell.files.slice(0, 80).map(
    ({ path, change, size: bytes, saved }) =>
      `${change} ${path}${bytes === undefined ? "" : ` (${size(bytes)})`}${saved ? "" : " — not saved"}`,
  );
  return {
    ...(isPrivate ? { private: true as const } : {}),
    cell: cell.seq,
    status: cell.status,
    ...(cell.restarted ? { sessionRestarted: true as const } : {}),
    ...(cell.notes.length ? { note: cell.notes.join(" ") } : {}),
    ...(files.length ? { files: fenceUntrusted(files.join("\n")) } : {}),
    ...(cell.displays.length
      ? {
          displays: cell.displays.map((item) =>
            item.kind === "image"
              ? `${item.id} chart ${item.width}×${item.height}, shown to the user`
              : `${item.id} table ${item.totalRows ?? `${item.rows}${item.truncated ? "+" : ""}`}×${item.columns}, shown to the user`,
          ),
        }
      : {}),
    ...(cell.result ? { result: fenceUntrusted(cell.result) } : {}),
    ...(stdout ? { stdout: fenceUntrusted(stdout) } : {}),
    ...(stderr ? { stderr: fenceUntrusted(stderr) } : {}),
    ...(cell.error ? { error: fenceUntrusted(cell.error.detail) } : {}),
    elapsedMs: cell.elapsedMs,
  };
}

/** Text of a cell that a later outside request must not repeat. */
export const privateTexts = (cell: FinishedCell): string[] => [
  cell.stdout,
  cell.stderr,
  cell.result ?? "",
  cell.error?.detail ?? "",
  ...cell.files.map(({ path }) => path),
  ...cell.displays.flatMap(({ preview }) =>
    preview ? [[preview.columns, ...preview.rows].map((row) => row.join(" ")).join("\n")] : [],
  ),
];
