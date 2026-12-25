import { extname } from "node:path";
import { previewCsv } from "@/lib/chat-cells";
import type { FilePreview, PreviewCell, PreviewLine, PreviewSheet } from "@/lib/chat-previews";
import { attribute, openZip, readXml } from "@/lib/python-workspace/archive";
import { plainText } from "@/lib/python-workspace/media";
import { clean } from "@/lib/python-workspace/receipt";
import { readWorkbook } from "@/lib/python-workspace/workbook";
import { PREVIEWS } from "./limits";

// Previews that need no machine: they read the file's own structure within limits and keep its words.
// Nothing in the file runs, and nothing outside it is loaded.

const short = (text: string, max: number = PREVIEWS.cellCharacters) => {
  // Cut first: a long text can stand in thousands of cells.
  const plain = clean(text.slice(0, max + 1));
  return plain.length > max ? `${plain.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…` : plain;
};

function grid(data: Buffer): FilePreview {
  const cells: PreviewCell[][][] = [];
  const cut = new Set<number>();
  let characters = 0;
  const sheets = readWorkbook(data, 0, ({ sheet, row, column, text, formula, bold }) => {
    if (sheet >= PREVIEWS.sheets) return;
    if (row >= PREVIEWS.rows || column >= PREVIEWS.columns || characters > PREVIEWS.bytes / 3) {
      cut.add(sheet);
      return;
    }
    const rows = (cells[sheet] ??= []);
    while (rows.length <= row) rows.push([]);
    const line = rows[row]!;
    while (line.length < column) line.push("");
    const shown = short(text);
    const code = formula ? short(`=${formula}`) : "";
    characters += shown.length + code.length + 8;
    line[column] = bold || code ? { text: shown, ...(bold ? { bold: true as const } : {}), ...(code ? { formula: code } : {}) } : shown;
  });
  return {
    kind: "grid",
    sheets: sheets.slice(0, PREVIEWS.sheets).map(({ name, hidden }, n): PreviewSheet => {
      const rows = cells[n] ?? [];
      return {
        name: short(name, 60) || `Sheet ${n + 1}`,
        ...(hidden ? { hidden: true as const } : {}),
        rows,
        columns: rows.reduce((most, row) => Math.max(most, row.length), 0),
        ...(cut.has(n) ? { truncated: true as const } : {}),
      };
    }),
    ...(sheets.length > PREVIEWS.sheets ? { moreSheets: sheets.length - PREVIEWS.sheets } : {}),
  };
}

/** The first `bytes` of a text file, never half a character. */
function beginning(data: Buffer, bytes: number): { text: string; partial: boolean } {
  let end = Math.min(data.length, bytes);
  if (end < data.length) while (end > 0 && (data[end]! & 0xc0) === 0x80) end -= 1;
  return { text: plainText(data.subarray(0, end)) ?? "", partial: end < data.length };
}

const SNIFFED_RECORDS = 50;
/** What stands between the columns: the mark that whole records have equally often. One inside
 * quotation marks belongs to a cell. */
export function separatorOf(text: string, partial = false): "," | ";" | "\t" {
  const marks = [",", ";", "\t"] as const;
  const records: number[][] = [];
  let counts = [0, 0, 0];
  let quoted = false;
  let empty = true;
  for (const character of text) {
    if (character === '"') quoted = !quoted;
    else if (!quoted && character === "\n") {
      if (!empty) records.push(counts);
      counts = [0, 0, 0];
      empty = true;
      if (records.length >= SNIFFED_RECORDS) break;
      continue;
    } else if (!quoted) {
      const at = marks.indexOf(character as ",");
      if (at >= 0) counts[at]! += 1;
    }
    if (character !== "\r") empty = false;
  }
  if (!empty && !partial && records.length < SNIFFED_RECORDS) records.push(counts);
  const [best] = marks
    .map((mark, n) => {
      const first = records[0]?.[n] ?? 0;
      return { mark, first, alike: first ? records.filter((record) => record[n] === first).length : 0 };
    })
    .sort((a, b) => b.alike - a.alike || b.first - a.first);
  return best!.mark;
}

function csv(data: Buffer, name: string): FilePreview {
  const { text, partial } = beginning(data, PREVIEWS.scanBytes);
  const { columns, rows, total, widest } = previewCsv(text, PREVIEWS.rows - 1, separatorOf(text, partial), {
    columns: PREVIEWS.columns,
    // One more, so that `short` sees that something was cut.
    cellCharacters: PREVIEWS.cellCharacters + 1,
    partial,
  });
  let characters = 0;
  const shown: string[][] = [];
  for (const row of [columns, ...rows]) {
    const line = row.map((cell) => short(cell));
    characters += line.reduce((sum, cell) => sum + cell.length + 4, 0);
    if (characters > PREVIEWS.bytes / 3) break;
    shown.push(line);
  }
  return {
    kind: "grid",
    sheets: [
      {
        name,
        rows: shown,
        columns: Math.min(widest, PREVIEWS.columns),
        ...(partial || shown.length < total + 1 || widest > PREVIEWS.columns ? { truncated: true as const } : {}),
      },
    ],
  };
}

function source(data: Buffer): FilePreview {
  const { text: start, partial } = beginning(data, PREVIEWS.textCharacters * 4);
  const text = clean(start);
  return partial || text.length > PREVIEWS.textCharacters
    ? { kind: "text", text: text.slice(0, PREVIEWS.textCharacters).replace(/[\ud800-\udbff]$/, ""), truncated: true }
    : { kind: "text", text };
}

/** Paragraphs with their heading level, and tables a row a line. */
function documentOutline(data: Buffer): FilePreview {
  const lines: PreviewLine[] = [];
  let text = "";
  let level = 0;
  let row: string[] | null = null;
  let truncated = false;
  const add = (line: PreviewLine) => {
    if (!line.text.trim()) return;
    if (lines.length < PREVIEWS.outlineLines) lines.push(line);
    else truncated = true;
  };
  readXml(openZip(data).read("word/document.xml"), {
    open(tag) {
      if (tag.local === "tr") row = [];
      else if (tag.local === "tc") row?.push("");
      else if (tag.local === "p") {
        text = "";
        level = 0;
      } else if (tag.local === "pStyle") {
        const style = attribute(tag, "val") ?? "";
        level = /^title$/i.test(style) ? 1 : Number(/^(?:heading|balk)\s?(\d)$/i.exec(style)?.[1] ?? 0);
      } else if (tag.local === "tab" || tag.local === "br") text += " ";
    },
    text(value, parents) {
      if (parents.at(-1) === "t") text += value;
    },
    close(name) {
      if (name === "p") {
        const before = row?.at(-1) ?? "";
        if (row?.length) {
          if (text && before.length < 2_000) row[row.length - 1] = before ? `${before} ${text.slice(0, 2_000)}` : text.slice(0, 2_000);
        }
        else add({ text: short(text, 2_000), ...(level ? { level } : {}) });
        text = "";
      } else if (name === "tr") {
        if (row) add({ text: short(row.join(" | "), 2_000) });
        row = null;
      }
    },
  });
  return { kind: "outline", parts: [{ lines }], ...(truncated ? { truncated } : {}) };
}

function slidesOutline(data: Buffer): FilePreview {
  const archive = openZip(data);
  const targets = new Map<string, string>();
  if (archive.has("ppt/_rels/presentation.xml.rels"))
    readXml(archive.read("ppt/_rels/presentation.xml.rels"), {
      open(tag) {
        const target = attribute(tag, "Target") ?? "";
        if (tag.local === "Relationship")
          targets.set(attribute(tag, "Id") ?? "", target.startsWith("/") ? target.slice(1) : `ppt/${target.replace(/^\.\//, "")}`);
      },
    });
  // A slide stands in a presentation once, however often a file names it.
  const names = new Set<string>();
  readXml(archive.read("ppt/presentation.xml"), {
    open(tag) {
      if (tag.local !== "sldId") return;
      const id = Object.values(tag.attributes).find(({ local, prefix }) => local === "id" && prefix)?.value ?? "";
      const name = targets.get(id);
      if (name && archive.has(name)) names.add(name);
    },
  });
  let left: number = PREVIEWS.outlineLines;
  const parts = [...names].slice(0, 200).map((name, n) => {
    const lines: PreviewLine[] = [];
    let title = "";
    let text = "";
    let isTitle = false;
    readXml(archive.read(name), {
      open(tag) {
        if (tag.local === "sp") isTitle = false;
        else if (tag.local === "ph") isTitle = /^(?:title|ctrTitle)$/.test(attribute(tag, "type") ?? "");
        else if (tag.local === "p") text = "";
      },
      text(value, parents) {
        if (parents.at(-1) === "t") text += value;
      },
      close(closed) {
        if (closed !== "p" || !text.trim()) return;
        if (isTitle) {
          // Built once for every paragraph, so it stops growing when nobody would read on.
          if (title.length < 300) title = short(title ? `${title} ${text.slice(0, 300)}` : text, 300);
        }
        else if (left-- > 0) lines.push({ text: short(text, 1_000) });
        text = "";
      },
    });
    return { title: `Slide ${n + 1}${title ? `: ${title}` : ""}`, lines };
  });
  return { kind: "outline", parts, ...(left < 0 || names.size > parts.length ? { truncated: true as const } : {}) };
}

/**
 * How each type is shown. DOCX and PPTX become pictures of their pages once the separate render image is
 * approved (plan section 16, item 7): that renderer then takes the place of their two lines here and
 * draws on a machine of its own, as render.ts does for a PDF. It needs a new name in `renderer`, so that
 * outlines saved before are not taken for it.
 */
export type Reader = { renderer: string; read: (data: Buffer, name: string) => FilePreview } | "pdf" | "image" | null;
export function readerFor(name: string): Reader {
  switch (extname(name).toLowerCase()) {
    case ".xlsx":
      return { renderer: "grid-1", read: grid };
    case ".csv":
      return { renderer: "grid-1", read: csv };
    case ".docx":
      return { renderer: "outline-1", read: documentOutline };
    case ".pptx":
      return { renderer: "outline-1", read: slidesOutline };
    case ".xml":
    case ".json":
    case ".md":
    case ".txt":
    case ".py":
      return { renderer: "text-1", read: source };
    case ".pdf":
      return "pdf";
    case ".png":
    case ".jpg":
    case ".jpeg":
    case ".webp":
      return "image";
    default:
      // A page, an SVG or an archive is only ever a download.
      return null;
  }
}
