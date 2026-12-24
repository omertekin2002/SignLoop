import { isRecord } from "@/lib/utils";

// What a preview of a file holds, made on the server from bytes nobody trusts. Browser-safe: the page
// shows all of it as text or as a picture the server drew, never as markup.

/** Text, or text with what a spreadsheet says about it. */
export type PreviewCell = string | { text: string; bold?: true; formula?: string };
export type PreviewSheet = {
  name: string;
  hidden?: true;
  rows: PreviewCell[][];
  /** The widest row shown. */
  columns: number;
  /** Rows or columns are left out. */
  truncated?: true;
};
export type PreviewLine = { text: string; level?: number };
export type FilePreview =
  | { kind: "grid"; sheets: PreviewSheet[]; moreSheets?: number }
  | { kind: "text"; text: string; truncated?: true }
  /** The words of a document or presentation in order. Nothing of its layout. */
  | { kind: "outline"; parts: { title?: string; lines: PreviewLine[] }[]; truncated?: true }
  /** Pages the server drew, read one by one with `?page=`. */
  | { kind: "pages"; shown: number; total: number }
  | { kind: "image" }
  | { kind: "none"; reason: string };

const KINDS = ["grid", "text", "outline", "pages", "image", "none"];
export function parsePreview(value: unknown): FilePreview | null {
  return isRecord(value) && KINDS.includes(String(value.kind)) ? (value as FilePreview) : null;
}

export const cellText = (cell: PreviewCell | undefined): string =>
  cell === undefined ? "" : typeof cell === "string" ? cell : cell.text;
