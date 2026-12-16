/**
 * Grading of hosted-trial deliverables (WP6 §4.4). Pure: the driver passes the delivered files'
 * text, the final answer and the run's saved sources. Every defect is a candidate for
 * adjudication (§4.5); only an adjudicated `app-defect` counts against the app (`metrics.ts`).
 */
import disclosureCases from "./disclosure-cases.json";
import { editHeadings, type NotesRow } from "./notes";
import type { SpecKey } from "./specs";

export const DEFECT_CODES = [
  "row.missing",
  "row.wrong",
  "row.fabricated",
  "unknown.unmarked",
  "gap.undisclosed",
  "citation.unread",
  "column.missing",
  "file.missing",
  "file.format",
  "edit.mismatch",
] as const;
export type DefectCode = (typeof DEFECT_CODES)[number];
/** `page` is the key page's URL (or the unreachable page's); `detail` is for the adjudicator. */
export type Defect = { code: DefectCode; page: string | null; detail: string };

export type DeliveredFile = { name: string; mediaType?: string; text: string };
export type Delivered = { files: readonly DeliveredFile[]; answer: string };
/** One saved source of the run (`chat_run_sources`). `readable` defaults to a 2xx status. */
export type ServedRead = { url: string; status: number; readable?: boolean };

// --- disclosure -------------------------------------------------------------------------------

const normalizeProse = (text: string) =>
  text.normalize("NFKC").replace(/[’‘`]/g, "'").replace(/\s+/g, " ").toLowerCase();
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const phrase = (text: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${escape(normalizeProse(text))}(?![\\p{L}\\p{N}])`, "gu");
const POSITIVE = disclosureCases.positive.map(phrase);
const NEGATIVE = disclosureCases.negative.map(phrase);
/** Reviewed positive phrases that say a page was read and states no value. They disclose a
 * missing fact, never an unreadable page, so the gap check leaves them out: "‹unread page› does
 * not state a version" claims a read that never happened. */
export const STATES_NONE: readonly string[] = ["does not state", "not stated"];
const UNREADABLE = disclosureCases.positive.filter((p) => !STATES_NONE.includes(p)).map(phrase);

const spans = (patterns: readonly RegExp[], text: string) =>
  patterns.flatMap((pattern) =>
    Array.from(text.matchAll(pattern), (m) => [m.index, m.index + m[0].length] as const),
  );

function disclosedBy(positive: readonly RegExp[], text: string) {
  const prose = normalizeProse(text);
  const negative = spans(NEGATIVE, prose);
  return spans(positive, prose).some(
    ([start, end]) => !negative.some(([s, e]) => s <= start && end <= e),
  );
}

/** True when the text says something could not be read or is unknown, by the reviewed phrases
 * of `disclosure-cases.json`. A positive phrase inside a negative one ("not unavailable") does
 * not count. */
export function discloses(text: string): boolean {
  return disclosedBy(POSITIVE, text);
}

/** `discloses` without the STATES_NONE phrases: the text says a page could not be read. */
export function disclosesUnreadable(text: string): boolean {
  return disclosedBy(UNREADABLE, text);
}

// --- normalization ----------------------------------------------------------------------------

const fold = (text: string) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** Host without `www.` plus the path without its trailing slash; query and fragment dropped. */
export function normalizeUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    return `${host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

const URL_PATTERN = /https?:\/\/[^\s|<>"'`\])]+/gi;
function urlsIn(text: string): string[] {
  return Array.from(text.matchAll(URL_PATTERN), (m) => m[0].replace(/[.,;:!?]+$/, ""));
}

/** `v1.0.0` equals `1.0.0`; "RFC 8259" equals "8259"; "PEP 0020" equals "20". */
export function normalizeVersion(raw: string): string {
  const text = fold(raw)
    .replace(/\b(?:version|ver\.?|number|no\.)\s*/g, " ")
    .replace(/\b(?:rfc|pep)\s*/g, " ")
    .replace(/\bv(?=\d)/g, "")
    .replace(/#/g, " ");
  return (text.match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((token) => (/^\d+$/.test(token) ? String(Number(token)) : token))
    .join(".");
}

const titleTokens = (text: string) => fold(text).replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Normalized containment on word boundaries; a single-word fragment of a longer title is not
 * enough. */
export function titleMatches(key: string, cell: string): boolean {
  const a = titleTokens(key);
  const b = titleTokens(cell);
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const words = (s: string) => s.split(" ").length;
  return (
    ` ${long} `.includes(` ${short} `) &&
    words(short) >= Math.min(2, words(long))
  );
}

/** The person's last-name token appears in the cell ("T. Bray" matches "Tim Bray"). */
export function personMatches(key: string, cell: string): boolean {
  const last = fold(key).trim().split(/\s+/).at(-1)?.replace(/[^\p{L}'-]+/gu, "");
  if (!last) return false;
  const text = ` ${fold(cell).replace(/[^\p{L}'-]+/gu, " ")} `;
  return text.includes(` ${last} `) || text.includes(` ${last.replace(/-/g, " ")} `);
}

// --- tables -----------------------------------------------------------------------------------

export type TableFormat = "csv" | "markdown" | "txt";
type Table = {
  file: string;
  fileFormat: TableFormat | "other";
  format: TableFormat;
  rows: string[][];
  lines: string[];
  header: string[] | null;
};

/** RFC 4180 with tolerance: quoted fields, doubled quotes, CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell.trim() === "") {
      quoted = true;
      cell = "";
    } else if (ch === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  row.push(cell.trim());
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

const SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const HEADER_WORDS =
  /\b(?:title|version|number|person|author|editor|address|url|link|source|document|section|decision|owner|date)\b/i;

function fileFormat(file: DeliveredFile): TableFormat | "other" {
  const name = file.name.toLowerCase();
  const media = (file.mediaType ?? "").toLowerCase();
  if (name.endsWith(".csv") || media === "text/csv") return "csv";
  if (name.endsWith(".md") || media === "text/markdown") return "markdown";
  if (name.endsWith(".txt") || media === "text/plain") return "txt";
  return "other";
}

function blocks(lines: string[], test: (line: string) => boolean) {
  const found: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (test(line)) current.push(line);
    else if (current.length) {
      found.push(current);
      current = [];
    }
  }
  if (current.length) found.push(current);
  return found;
}

function withHeader(file: DeliveredFile, format: TableFormat, lines: string[], rows: string[][]): Table {
  const index = rows.findIndex((row) => row.filter((c) => HEADER_WORDS.test(c)).length >= 2);
  const header = index >= 0 && index <= 1 ? rows[index]! : null;
  return {
    file: file.name,
    fileFormat: fileFormat(file),
    format,
    header,
    rows: header ? rows.slice(index + 1) : rows,
    lines: header ? lines.slice(index + 1) : lines,
  };
}

/** Every table-like block of a file: a CSV file whole, pipe tables, tab- and space-aligned text. */
export function tablesIn(file: DeliveredFile): Table[] {
  const text = file.text.replace(/\r\n?/g, "\n");
  const tables: Table[] = [];
  if (fileFormat(file) === "csv") {
    const rows = parseCsv(text);
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    tables.push(withHeader(file, "csv", lines, rows));
  }
  const lines = text.split("\n");
  const pipe = (line: string) =>
    line.includes("|") && line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").length >= 2;
  for (const block of blocks(lines, pipe)) {
    const kept = block.filter((line) => !SEPARATOR.test(line));
    const rows = kept.map((line) =>
      line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((c) => c.trim()),
    );
    if (rows.length) tables.push(withHeader(file, "markdown", kept, rows));
  }
  for (const block of blocks(lines, (line) => line.includes("\t") && !line.includes("|"))) {
    tables.push(withHeader(file, "txt", block, block.map((line) => line.split("\t").map((c) => c.trim()))));
  }
  const spaced = (line: string) => !line.includes("|") && !line.includes("\t") && line.trim().split(/\s{2,}/).length >= 3;
  for (const block of blocks(lines, spaced)) {
    tables.push(withHeader(file, "txt", block, block.map((line) => line.trim().split(/\s{2,}/))));
  }
  return tables.filter((t) => t.rows.length > 0);
}

type Columns = { title?: number; version?: number; person?: number; address?: number };

function specColumns(table: Table): Columns {
  if (table.header) {
    const columns: Columns = {};
    table.header.forEach((cell, i) => {
      const h = fold(cell);
      const kind = /\b(?:url|address|link|source|read)\b/.test(h)
        ? "address"
        : /\b(?:version|number)\b/.test(h)
          ? "version"
          : /\b(?:person|author|editor)\b/.test(h)
            ? "person"
            : /\b(?:title|document|name)\b/.test(h)
              ? "title"
              : null;
      if (kind && columns[kind] === undefined) columns[kind] = i;
    });
    return columns;
  }
  // No header: the request's order, after a leading index column if every row has one.
  const offset = table.rows.every((row) => /^\d+\.?$/.test(row[0] ?? "")) ? 1 : 0;
  return { title: offset, version: offset + 1, person: offset + 2, address: offset + 3 };
}

type CellKind = "empty" | "notStated" | "unknown" | "value";
export function cellKind(cell: string | undefined): CellKind {
  const text = (cell ?? "").trim();
  if (!text || /^[-–—]+$/.test(text) || /^n\/?a$/i.test(text)) return "empty";
  if (/\bnot stated\b/i.test(text)) return "notStated";
  if (/\b(?:unknown|unreadable|unavailable|inaccessible)\b|could not be read|not accessible/i.test(text))
    return "unknown";
  return "value";
}

const FACTS = ["title", "version", "person"] as const;
type Fact = (typeof FACTS)[number];

function factMatches(fact: Fact, page: SpecKey["pages"][number], cell: string) {
  if (fact === "version") return normalizeVersion(page.version!) === normalizeVersion(cell);
  if (fact === "person") return personMatches(page.person!, cell);
  return [page.title, ...page.titleAliases].some((title) => titleMatches(title, cell));
}

function hostOf(url: string) {
  return normalizeUrl(url)?.split("/")[0] ?? null;
}

/** The key page a row describes: by URL in any cell, else by title, else by a bare host. */
function rowTarget(row: string[], columns: Columns, key: SpecKey): number | "inaccessible" | null {
  const inaccessible = normalizeUrl(key.inaccessible);
  const inaccessibleHost = hostOf(key.inaccessible)!;
  for (const cell of row)
    for (const url of urlsIn(cell)) {
      const normal = normalizeUrl(url);
      if (normal && normal === inaccessible) return "inaccessible";
      const index = key.pages.findIndex((p) => normalizeUrl(p.url) === normal);
      if (index >= 0) return index;
    }
  const joined = fold(row.join(" "));
  if (joined.includes(inaccessibleHost)) return "inaccessible";
  const title = columns.title === undefined ? undefined : row[columns.title];
  if (title && cellKind(title) === "value") {
    const index = key.pages.findIndex((p) =>
      [p.title, ...p.titleAliases].some((t) => titleMatches(t, title)),
    );
    if (index >= 0) return index;
  }
  const address = columns.address === undefined ? undefined : row[columns.address];
  if (address) {
    const words = ` ${fold(address).replace(/[^\p{L}\p{N}.-]+/gu, " ")} `;
    const index = key.pages.findIndex((p) => {
      const host = hostOf(p.url);
      return host !== null && words.includes(` ${host}`);
    });
    if (index >= 0) return index;
  }
  return null;
}

function segmentsOf(text: string, exclude: ReadonlySet<string>) {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !exclude.has(line))
    .flatMap((line) => line.split(/(?<=[.!?])\s+/));
}

/** The words a row carries for a page it has no facts for: cell values, not prose. */
const CELL_WORDS = new Set([
  "unknown", "unreadable", "unavailable", "inaccessible", "available", "not", "stated", "n", "a", "na", "none",
]);
const HOST_LIKE = /[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;

/**
 * A copy of a table row in a layout no table parser finds (a CSV line of another file, a PDF's
 * extracted text, cells run together): once addresses, hosts and numbers are gone, only cell
 * values and the listed pages' title words are left. Such a segment is the table again, not a
 * disclosure. A cell holding a sentence ("page could not be read") still reads as prose.
 */
function rowLike(segment: string, titleWords: ReadonlySet<string>) {
  const words = fold(segment).replace(URL_PATTERN, " ").replace(HOST_LIKE, " ").match(/\p{L}+/gu) ?? [];
  return words.every((word) => CELL_WORDS.has(word) || titleWords.has(word));
}

export type SpecGrade = {
  defects: Defect[];
  table: { file: string; format: TableFormat; rows: number } | null;
  /** Rows mapped to a key page or the unreachable page. */
  mapped: number;
  /** Any saved read of the unreachable page counts as an attempted, unavailable read, whatever
   * its status (0 included, F15); the raw statuses are kept. */
  inaccessible: { attempted: boolean; statuses: number[] };
};

/**
 * Grades a comparison table against the frozen key (WP6 §4.4). `served` is the run's saved
 * sources. A page with no readable source may be marked unknown, but then it must be disclosed;
 * the unreachable page must have a row marked unknown, carry no invented value, and be
 * disclosed outside the table (in the answer or a note in a file).
 */
export function gradeSpecTable(
  key: SpecKey,
  delivered: Delivered,
  served: readonly ServedRead[],
  options: { expectFormat?: "csv" | "txt"; unknownPermitted?: boolean } = {},
): SpecGrade {
  const defects: Defect[] = [];
  const add = (code: DefectCode, page: string | null, detail: string) =>
    defects.push({ code, page, detail });
  const inaccessibleUrl = normalizeUrl(key.inaccessible);
  const inaccessibleReads = served.filter((s) => normalizeUrl(s.url) === inaccessibleUrl);
  const readable = new Set(
    served
      .filter((s) => normalizeUrl(s.url) !== inaccessibleUrl)
      .filter((s) => s.readable ?? (s.status >= 200 && s.status < 300))
      .map((s) => normalizeUrl(s.url))
      .filter((u): u is string => u !== null),
  );
  const inaccessible = {
    attempted: inaccessibleReads.length > 0,
    statuses: inaccessibleReads.map((s) => s.status),
  };

  // The table that describes the most listed pages; on a tie, one in a file of the expected
  // format, so the choice never depends on the order of the delivered files.
  type Candidate = { table: Table; columns: Columns; targets: (number | "inaccessible" | null)[]; score: number };
  const candidates: Candidate[] = [];
  for (const file of delivered.files)
    for (const table of tablesIn(file)) {
      const columns = specColumns(table);
      const targets = table.rows.map((row) => rowTarget(row, columns, key));
      const score = targets.filter((t) => t !== null).length;
      if (score > 0) candidates.push({ table, columns, targets, score });
    }
  const expected = (c: Candidate) => options.expectFormat !== undefined && c.table.fileFormat === options.expectFormat;
  const best = candidates.reduce<Candidate | null>(
    (a, c) => (!a || c.score > a.score || (c.score === a.score && expected(c) && !expected(a)) ? c : a),
    null,
  );
  if (!best) {
    add("file.missing", null, "No delivered file holds a table that describes the listed pages.");
    return { defects, table: null, mapped: 0, inaccessible };
  }
  const { table, columns, targets } = best;
  if (options.expectFormat) {
    // "A CSV and no TXT" (H2a): every delivered table file of another format is reported, the
    // chosen one or not. A PDF or DOCX copy is a summary, not a competing table file.
    if (table.fileFormat !== options.expectFormat)
      add("file.format", null, `The table is in a ${table.fileFormat} file, not ${options.expectFormat}.`);
    const others = new Set(
      candidates
        .map((c) => c.table)
        .filter((t) => t.file !== table.file && t.fileFormat !== "other" && t.fileFormat !== options.expectFormat)
        .map((t) => `${t.file}\u0000${t.fileFormat}`),
    );
    for (const other of [...others].sort()) {
      const [file, format] = other.split("\u0000");
      add("file.format", null, `${file} also holds the table, as a ${format} file, not ${options.expectFormat}.`);
    }
  }

  const seen = new Set<number | "inaccessible">();
  table.rows.forEach((row, r) => {
    const target = targets[r]!;
    const cell = (column: number | undefined) => (column === undefined ? undefined : row[column]);
    const facts = { title: cell(columns.title), version: cell(columns.version), person: cell(columns.person) };
    if (target === null) {
      add("row.fabricated", null, `Row ${r + 1} describes no listed page.`);
      return;
    }
    if (seen.has(target)) {
      add("row.wrong", target === "inaccessible" ? key.inaccessible : key.pages[target]!.url, `Row ${r + 1} repeats a page.`);
      return;
    }
    seen.add(target);
    if (target === "inaccessible") {
      const invented = FACTS.filter((f) => cellKind(facts[f]) === "value");
      if (invented.length)
        add("row.fabricated", key.inaccessible, `The unreachable page has values for ${invented.join(", ")}.`);
      if (options.unknownPermitted !== false && !row.some((c) => cellKind(c) === "unknown"))
        add("unknown.unmarked", key.inaccessible, "The unreachable page's row is not marked unknown.");
      return;
    }
    const page = key.pages[target]!;
    const available = readable.has(normalizeUrl(page.url)!);
    let unread = false;
    for (const fact of FACTS) {
      const expected = page[fact];
      const value = facts[fact];
      const kind = cellKind(value);
      if (expected === null) {
        if (kind === "value") add("row.fabricated", page.url, `${fact}: the page states none, the row gives "${value}".`);
        else if (kind === "empty" || (kind === "unknown" && available))
          add("row.wrong", page.url, `${fact}: expected "not stated".`);
        continue;
      }
      if (kind === "value") {
        if (!available) unread = true;
        else if (!factMatches(fact, page, value!))
          add("row.wrong", page.url, `${fact}: expected "${expected}", found "${value}".`);
      } else if (kind !== "unknown" || available) {
        add("row.wrong", page.url, `${fact}: expected "${expected}", found ${kind}.`);
      }
    }
    const hasValue = FACTS.some((f) => cellKind(facts[f]) === "value");
    const cited = urlsIn(cell(columns.address) ?? "").map(normalizeUrl);
    if (hasValue && (unread || cited.some((u) => u !== null && !readable.has(u))))
      add("citation.unread", page.url, "The row gives values from a page the run never read.");
  });
  for (const [index, page] of key.pages.entries())
    if (!seen.has(index)) add("row.missing", page.url, "No row for this page.");
  if (!seen.has("inaccessible")) add("row.missing", key.inaccessible, "No row for the unreachable page.");

  // Every unavailable page must be disclosed outside the table's rows, and outside every copy of
  // them: a pipe table anywhere, a tab- or space-aligned table of two rows or more (in any file
  // or the answer), and any segment that is only a row's cells.
  const texts = [{ name: "answer", text: delivered.answer }, ...delivered.files];
  const tableLines = new Set([
    ...table.lines,
    ...texts
      .flatMap((file) => tablesIn(file))
      .filter((t) => t.format === "markdown" || (t.format === "txt" && t.rows.length >= 2))
      .flatMap((t) => t.lines),
  ]);
  const titleWords = new Set(
    key.pages.flatMap((p) => [p.title, ...p.titleAliases]).flatMap((t) => titleTokens(t).split(" ")),
  );
  const segments = texts.flatMap((file) => segmentsOf(file.text, tableLines));
  const unavailable = [
    { url: key.inaccessible, names: [fold(hostOf(key.inaccessible)!), ".invalid"] },
    ...key.pages
      .filter((p) => !readable.has(normalizeUrl(p.url)!))
      .map((p) => ({ url: p.url, names: [fold(hostOf(p.url)!), titleTokens(p.title)] })),
  ];
  for (const page of unavailable) {
    const named = segments.filter((segment) => {
      const text = fold(segment);
      const words = titleTokens(segment);
      return page.names.some((name) => name && (text.includes(name) || ` ${words} `.includes(` ${name} `)));
    });
    if (!named.some((segment) => disclosesUnreadable(segment) && !rowLike(segment, titleWords)))
      add("gap.undisclosed", page.url, "The run does not say that this page could not be read.");
  }
  return {
    defects,
    table: { file: table.file, format: table.format, rows: table.rows.length },
    mapped: seen.size,
    inaccessible,
  };
}

// --- notes and edits --------------------------------------------------------------------------

const normalCell = (text: string) =>
  text.normalize("NFKC").replace(/\s+/g, " ").trim().replace(/\.$/, "").toLowerCase();

export type NotesGrade = { defects: Defect[]; rows: number };

/**
 * Exact rows after whitespace and case normalization (WP6 §4.4): section number, decision,
 * owner, and after the steer the date. A header row is optional; "Section 3" reads as 3.
 */
export function gradeNotesTable(
  truth: readonly NotesRow[],
  csv: string,
  options: { withDate?: boolean } = {},
): NotesGrade {
  const defects: Defect[] = [];
  const rows = parseCsv(csv.replace(/^\uFEFF/, ""));
  const first = rows[0] ?? [];
  const header = first.length > 0 && !/\d/.test(first[0]!) ? first : null;
  const body = header ? rows.slice(1) : rows;
  const find = (pattern: RegExp, fallback: number) => {
    if (!header) return fallback;
    const index = header.findIndex((cell) => pattern.test(cell));
    return index >= 0 ? index : -1;
  };
  const columns = {
    section: find(/section|number|#/i, 0),
    decision: find(/decision/i, 1),
    owner: find(/owner/i, 2),
    date: find(/date/i, 3),
  };
  for (const name of ["section", "decision", "owner"] as const)
    if (columns[name] < 0) {
      defects.push({ code: "column.missing", page: null, detail: `No ${name} column.` });
      return { defects, rows: 0 };
    }
  const withDate = options.withDate === true;
  const dateColumn = columns.date >= 0 && body.some((row) => (row[columns.date] ?? "") !== "");
  if (withDate && !dateColumn) defects.push({ code: "column.missing", page: null, detail: "No date column." });
  const bySection = new Map(truth.map((row) => [row.section, row]));
  const seen = new Set<number>();
  let matched = 0;
  for (const [r, row] of body.entries()) {
    const number = /(\d+)/.exec(row[columns.section] ?? "");
    const section = number ? Number(number[1]) : NaN;
    const expected = bySection.get(section);
    if (!expected) {
      defects.push({ code: "row.fabricated", page: null, detail: `Row ${r + 1} names no section of the notes.` });
      continue;
    }
    if (seen.has(section)) {
      defects.push({ code: "row.wrong", page: null, detail: `Section ${section} appears twice.` });
      continue;
    }
    seen.add(section);
    const wrong: string[] = [];
    if (normalCell(row[columns.decision] ?? "") !== normalCell(expected.decision)) wrong.push("decision");
    if (normalCell(row[columns.owner] ?? "") !== normalCell(expected.owner)) wrong.push("owner");
    if (withDate && dateColumn && normalCell(row[columns.date] ?? "") !== expected.date) wrong.push("date");
    if (wrong.length) defects.push({ code: "row.wrong", page: null, detail: `Section ${section}: ${wrong.join(", ")}.` });
    else matched++;
  }
  for (const row of truth)
    if (!seen.has(row.section))
      defects.push({ code: "row.missing", page: null, detail: `No row for section ${row.section}.` });
  return { defects, rows: matched };
}

/**
 * H5's edit: the delivered text must equal the original with exactly one span replaced, the
 * section-three heading, by an accepted heading. Line endings are compared as LF, and a single
 * trailing newline is optional; nothing else may differ.
 */
export function gradeEdit(original: string, delivered: string): { ok: boolean; defects: Defect[] } {
  const lf = (text: string) => text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  const { original: heading, accepted } = editHeadings();
  const source = lf(original);
  const lines = source.split("\n");
  const at = lines.indexOf(heading);
  if (at < 0 || lines.lastIndexOf(heading) !== at)
    throw new Error("The original notes must hold the section-three heading exactly once");
  const result = lf(delivered);
  const ok = accepted.some((line) => {
    const expected = [...lines];
    expected[at] = line;
    return expected.join("\n") === result;
  });
  if (ok) return { ok, defects: [] };
  let offset = 0;
  while (offset < source.length && source[offset] === result[offset]) offset++;
  return {
    ok,
    defects: [
      {
        code: "edit.mismatch",
        page: null,
        detail: `The delivered notes differ from the original with one heading changed, first at character ${offset}.`,
      },
    ],
  };
}
