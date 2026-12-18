import { createHash } from "node:crypto";
import { strFromU8, unzipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import {
  CHAT_FILE_TYPES,
  MAX_CHAT_GENERATED_FILE_BYTES,
  MAX_CHAT_FILE_TEXT,
  type ChatFileFormat,
} from "@/lib/chat-files-constants";
import { readTable } from "./compute/workbook";
import { requireTable, tableText, type Report } from "./compute/table";
import type { Draft } from "./artifacts";
import {
  checkComparison,
  parseComparisonRequest,
  sentences,
  type ComparisonDocument,
} from "./pricing-checks";
import type { RecordFinding } from "./records";
import { clip } from "./text";
import type { SourceCapture } from "./types";

/**
 * The production mechanical grader for a task's files. It reopens the exact bytes of each draft
 * as a reader would (strict UTF-8, a parsed PDF, the text of a DOCX), never the model's own copy
 * of the text, and checks them against the request: requested formats and counts, page limits
 * and, for a price comparison, every row against the public pages the run captured
 * (`pricing-checks.ts`). A failure is targeted feedback for the next attempt; an exception is a
 * gap the owner's own words permit. A request that asks for no file passes with no failures.
 */

/** One judged item: "file:<f>", "exclude:<f>", "pages:<f>" or a comparison subject (pricing-checks.ts). */
export type Finding = RecordFinding;

export type VerifiedFiles = {
  failures: string[];
  exceptions: string[];
  /** Text recovered from each readable file's bytes, for a reviewer. Binary data never appears. */
  opened: { id: string; text: string; pages?: number }[];
  /** What each check found, failing or passing; present only when any check judged something. */
  findings?: Finding[];
  /** The request is a comparison whose table may be in the reply, and this inline check (no
   * reply) left it to the verification: nothing here judged the comparison, so earlier comparison
   * records stand. Present only when true. */
  comparisonDeferred?: true;
};

/** Preferred shapes for files the grader can check. Short enough to add to a worker's instructions. */
export const FILE_FORMAT_GUIDANCE = [
  "Deliver each requested file in the requested format (TXT, PDF or DOCX), one file per requested deliverable.",
  "For a comparison, put a Markdown pipe table in the requested file with one row per requested product and the columns Product, Plan, Pricing basis, Monthly cost for N users, Currency, Free trial and Source.",
  "Write each cost as a number such as 96.00, the currency as a code such as USD, and in Source the exact address of the page you read for that row.",
  "Compute each cost from the page's month-to-month price, applying seat minimums, included users and flat-price limits; never use an annual-billing rate as a monthly price.",
  "Write Unknown in the cost cell only when the request allows it and the page could not be read, and say why in the reply.",
  "State the recommendation in one sentence such as: Recommendation: <product>, at <cost> <currency> per month. It must match that product's row.",
].join(" ");

const MAX_OPENED_TEXT = 60_000;
const MAX_PDF_TEXT_PAGES = 30;
const MAX_DOCX_XML_BYTES = 4 * 1024 * 1024;
const MAX_FAILURES = 24;
const MEDIA_FORMATS = Object.fromEntries(
  Object.entries(CHAT_FILE_TYPES).map(([format, media]) => [media, format]),
) as Record<string, ChatFileFormat>;
const FORMAT_LABEL: Record<ChatFileFormat, string> = {
  pdf: "PDF",
  txt: "TXT",
  md: "Markdown",
  docx: "DOCX",
  js: "JavaScript",
  py: "Python",
  xlsx: "XLSX",
  csv: "CSV",
};

type Opened = {
  file: Draft;
  format: ChatFileFormat | null;
  text: string | null;
  pages?: number;
  error: string | null;
};

const startsWith = (data: Buffer, bytes: readonly number[]) =>
  data.byteLength >= bytes.length && bytes.every((byte, i) => data[i] === byte);
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d];
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

async function pdfText(data: Buffer, pages: number): Promise<string> {
  const { getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(data));
  try {
    const parts: string[] = [];
    for (
      let number = 1;
      number <= Math.min(pages, MAX_PDF_TEXT_PAGES);
      number += 1
    ) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      parts.push(
        content.items
          .map((item) =>
            "str" in item ? `${item.str}${item.hasEOL ? "\n" : ""}` : "",
          )
          .join(""),
      );
      if (parts.join("\n").length > MAX_OPENED_TEXT) break;
    }
    return parts.join("\n");
  } finally {
    await pdf.destroy();
  }
}

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
function xmlText(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,4});/gi,
    (whole, entity: string) => {
      if (entity[0] !== "#") return XML_ENTITIES[entity.toLowerCase()] ?? whole;
      const code =
        entity[1]?.toLowerCase() === "x"
          ? parseInt(entity.slice(2), 16)
          : Number(entity.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    },
  );
}

/** The body text of a DOCX: one line per paragraph, from `word/document.xml` only. */
function docxText(data: Buffer): string {
  let oversized = false;
  const entries = unzipSync(new Uint8Array(data), {
    filter: (entry) => {
      if (entry.name !== "word/document.xml") return false;
      if (entry.originalSize > MAX_DOCX_XML_BYTES) oversized = true;
      return !oversized;
    },
  });
  if (oversized) throw new Error("its document part is too large to check");
  const xml = entries["word/document.xml"];
  if (!xml) throw new Error("it has no Word document part");
  const lines: string[] = [];
  for (const paragraph of strFromU8(xml).split("</w:p>")) {
    let line = "";
    for (const match of paragraph.matchAll(
      /<w:t(?:\s[^>]{0,200})?>([^<]{0,20000})<\/w:t>|<w:tab\/>|<w:br\/>/g,
    )) {
      line +=
        match[1] !== undefined
          ? xmlText(match[1])
          : match[0] === "<w:tab/>"
            ? "\t"
            : "\n";
    }
    lines.push(line);
  }
  return lines.join("\n");
}

/** Reopen one draft from its stored bytes, as its declared format. */
async function openFile(file: Draft): Promise<Opened> {
  const opened: Opened = {
    file,
    format: MEDIA_FORMATS[file.mediaType] ?? null,
    text: null,
    error: null,
  };
  const raw: unknown = file.data;
  const data = Buffer.isBuffer(raw)
    ? raw
    : raw instanceof Uint8Array
      ? Buffer.from(raw)
      : null;
  const extension = file.name.toLowerCase().match(/\.([a-z0-9]{1,8})$/)?.[1];
  try {
    if (!data || data.byteLength !== file.size)
      throw new Error("its stored bytes do not match its recorded size");
    if (createHash("sha256").update(data).digest("hex") !== file.digest)
      throw new Error("its stored bytes do not match its recorded digest");
    if (data.byteLength > MAX_CHAT_GENERATED_FILE_BYTES)
      throw new Error("it is larger than 1 MB");
    if (!opened.format)
      throw new Error(
        `its type ${clip(file.mediaType, 80)} cannot be delivered`,
      );
    if (extension !== opened.format)
      throw new Error(
        `it is saved as ${FORMAT_LABEL[opened.format]} but named .${extension ?? "(none)"}`,
      );
    if (opened.format === "csv" || opened.format === "xlsx") {
      opened.text = tableText(readTable(data, opened.format));
    } else if (
      opened.format === "txt" ||
      opened.format === "md" ||
      opened.format === "py" ||
      opened.format === "js"
    ) {
      if (startsWith(data, PDF_MAGIC) || startsWith(data, ZIP_MAGIC))
        throw new Error("it holds binary data, not text");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (text.includes("\u0000"))
        throw new Error("it holds binary data, not text");
      if (text.length > MAX_CHAT_FILE_TEXT)
        throw new Error("its text exceeds the chat limit");
      opened.text = text;
    } else if (opened.format === "pdf") {
      if (!startsWith(data, PDF_MAGIC))
        throw new Error("it is not a PDF (no PDF header)");
      const pages = (
        await PDFDocument.load(new Uint8Array(data), { updateMetadata: false })
      ).getPageCount();
      opened.pages = pages;
      opened.text = await pdfText(data, pages);
    } else {
      if (!startsWith(data, ZIP_MAGIC))
        throw new Error("it is not a DOCX (no ZIP header)");
      opened.text = docxText(data);
    }
    if (!opened.text.trim()) throw new Error("it holds no readable text");
    if (opened.format === "pdf" || opened.format === "docx")
      opened.text = clip(opened.text, MAX_OPENED_TEXT);
  } catch (error) {
    opened.text = null;
    opened.error =
      error instanceof Error && error.message
        ? clip(error.message, 200)
        : "it could not be opened";
  }
  return opened;
}

// ---------------------------------------------------------------------------------------------
// What the request asks to receive

export type RequestedFiles = {
  counts: Partial<Record<ChatFileFormat, number>>;
  /** Page limit for the requested PDF, when one is stated and applies unambiguously. */
  pdfMaxPages: number | null;
  /** Formats the request withdrew or excludes, sorted; present only when there are any. */
  excluded?: ChatFileFormat[];
};

const FILE_MENTION =
  /(?<![\w.-])(?:[\w-]{1,80}\.)?(pdf|txt|docx|csv|xlsx|md|markdown(?= (?:files?|documents?|downloads?)\b))s?\b|\b(?:plain[- ]text|text) (?:files?|documents?)\b|\bword (?:documents?|docs?|files?)\b|\b(?:excel (?:workbooks?|spreadsheets?)|workbooks?)\b|\b(?:python|javascript|js) (?:files?|scripts?)\b|(?<![\w.-])(?:[\w-]{1,80})?\.(py|js)\b/gi;
const PRODUCE =
  /\b(?:give|create|make|produce|export|generate|save|saved|put|write|prepare|deliver|send|return|provide|output|turn|convert|draft|attach|build|compile|want|need|like|include|render|format|share|email|summari[sz]e|use|add|keep|redo|regenerate)\b/i;
const DETERMINERS = new Set([
  "a",
  "an",
  "one",
  "single",
  "two",
  "2",
  "1",
  "both",
  "as",
  "into",
  "in",
  "to",
  "new",
  "separate",
  "another",
  "additional",
]);
const REFERENCES = new Set([
  "the",
  "this",
  "that",
  "these",
  "those",
  "my",
  "your",
  "our",
  "their",
  "his",
  "her",
  "its",
  "attached",
  "uploaded",
  "enclosed",
  "following",
  "above",
  "existing",
  "same",
  "current",
  "previous",
  "earlier",
  "sent",
  "shared",
]);
const PAGE_LIMIT =
  /\b(one|single|1|two|2|three|3|four|4|five|5)[- ]pages?\b|\b(?:no more than|at most|max(?:imum)?(?: of)?|under|within|fits? on|on|to|in) (one|a single|1|two|2|three|3|four|4|five|5) pages?\b|\bone[- ]pager\b/i;
const CONSTRAIN =
  /\b(?:keep|make|limit|shorten|cut|fit|trim|reduce|restrict|condense)\b/i;
const PAGE_WORDS: Record<string, number> = {
  one: 1,
  single: 1,
  "a single": 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
};

function formatOf(match: RegExpMatchArray): ChatFileFormat {
  const word = (match[1] ?? match[0]).toLowerCase();
  if (match[2]) return match[2].toLowerCase() === "js" ? "js" : "py";
  if (word.startsWith("python")) return "py";
  if (word.startsWith("javascript") || word.startsWith("js ")) return "js";
  if (word.startsWith("excel") || word.startsWith("workbook")) return "xlsx";
  if (word === "csv" || word === "xlsx") return word;
  if (word === "md" || word === "markdown") return "md";
  return word === "pdf"
    ? "pdf"
    : word === "docx" || word.startsWith("word")
      ? "docx"
      : "txt";
}

/** null for a reference to an existing file, else how many new files the mention asks for. */
function productionCount(before: string): number | null {
  const tokens = before
    .trim()
    .split(/\s+/)
    .slice(-5)
    .map((t) => t.toLowerCase().replace(/[^\p{L}\p{N}-]/gu, ""));
  for (let i = tokens.length - 1; i >= Math.max(0, tokens.length - 4); i -= 1) {
    const token = tokens[i]!;
    if (REFERENCES.has(token)) return null;
    if (DETERMINERS.has(token)) {
      if (REFERENCES.has(tokens[i - 1] ?? "")) return null;
      return token === "two" || token === "2" || token === "both" ? 2 : 1;
    }
  }
  // Direct requests often omit a determiner ("Create PDF", "Export PDF and TXT").
  return /\b(?:create|make|produce|export|generate|save|prepare|deliver|provide|output|draft|attach|build|include|render)\b(?:\s+(?:me|one-page|pdf|docx|txt|and)){0,4}\s*$/i.test(
    before,
  )
    ? 1
    : null;
}

function pageLimit(text: string): number | null {
  const match = text.match(PAGE_LIMIT);
  if (!match) return null;
  if (!match[1] && !match[2]) return 1;
  const word = (match[1] ?? match[2]!).toLowerCase();
  return PAGE_WORDS[word] ?? Number(word);
}

/** The files a request (original text plus later steering) asks to receive, and the PDF's page limit. */
function deliverables(request: string) {
  const excluded = new Set<ChatFileFormat>();
  const counts: RequestedFiles["counts"] = {};
  const produced: (number | null)[] = [];
  let referenced: number | null = null;
  for (const sentence of sentences(clip(request, 60_000))) {
    const producing = PRODUCE.test(sentence);
    const replacing = /\binstead\b/i.test(sentence);
    const previous = Object.keys(counts) as ChatFileFormat[];
    for (const match of sentence.matchAll(FILE_MENTION)) {
      const format = formatOf(match);
      const before = sentence.slice(0, match.index);
      const withdrawn =
        /\b(?:instead of|rather than|without|omit|skip|drop|remove|cancel|no(?: longer (?:need|want))?|do not (?:send|include|create|make|produce))\s+(?:(?:the|a|that|any|one-page)\s+){0,2}$/i.test(
          before,
        );
      if (withdrawn) {
        delete counts[format];
        excluded.add(format);
        continue;
      }
      // Using a workbook or a script to produce another file is not a
      // request for a second download. A program normally stays private.
      if (
        ["csv", "xlsx", "js", "py"].includes(format) &&
        /\b(?:use|using|read|parse|process|from|take|load|import|analy[sz]e|start with)\s+(?:(?:an?|one|the|my|input|source|original|uploaded|attached|existing|sample)\s+){0,4}$/i.test(
          before.slice(-100),
        )
      )
        continue;
      if (
        (format === "py" || format === "js") &&
        !/\b(?:downloadable|give|send|deliver|provide|share|return|include|attach|export|save|output)\b/i.test(
          before,
        ) &&
        !/^\s+for download\b/i.test(
          sentence.slice(match.index + match[0].length),
        )
      )
        continue;
      const direct =
        !before.trim() &&
        /^\s*please[.!]?$/i.test(sentence.slice(match.index + match[0].length));
      const count = direct
        ? 1
        : (producing || /\bdownloadable\b/i.test(before)) &&
            !/\b(?:do not|don['’]t|never|skip|without|no)\b[^.,;]{0,60}$/i.test(
              before,
            )
          ? productionCount(before)
          : null;
      if (count !== null) {
        // A change to the table's format leaves a separate PDF brief intact.
        const replacement =
          previous.length === 1
            ? previous[0]
            : /\btable\b/i.test(sentence)
              ? previous.find((f) => f === "txt" || f === "docx")
              : undefined;
        if (
          replacing &&
          replacement &&
          replacement !== format &&
          !/\binstead of\b/i.test(sentence)
        ) {
          delete counts[replacement];
          excluded.add(replacement);
        }
        excluded.delete(format);
        counts[format] = Math.max(counts[format] ?? 0, count);
      }
      if (format !== "pdf") continue;
      if (count !== null) {
        const near = `${sentence.slice(Math.max(0, match.index - 40), match.index)} ${sentence.slice(match.index, match.index + match[0].length + 40)}`;
        produced.push(pageLimit(near));
      } else if (CONSTRAIN.test(sentence)) {
        referenced = pageLimit(sentence) ?? referenced;
      }
    }
  }
  let pdfMaxPages: number | null = null;
  if (counts.pdf === 1) {
    pdfMaxPages =
      referenced ??
      [...produced].reverse().find((limit) => limit !== null) ??
      null;
  } else if (
    counts.pdf &&
    produced.length &&
    produced.every((limit) => limit !== null && limit === produced[0])
  ) {
    pdfMaxPages = referenced ?? produced[0]!;
  } else if (!counts.pdf) {
    // "Keep the PDF to one page" about a PDF this request did not itself ask for.
    pdfMaxPages = referenced;
  }
  return { counts, pdfMaxPages, excluded };
}

/** A calculated line total is independent of a final sum row. */
export function isItemTotal(before: string) {
  return /\b(?:line|row|sub|unit|running|item|order|product|category|group|partial)[- ]+$/i.test(
    before,
  );
}

/** An unrelated amendment does not withdraw an earlier total. Only an
 * explicit instruction about the total changes that part of the report. */
function requestedTotal(request: string) {
  let total: boolean | undefined;
  for (const match of request.matchAll(
    /\b(?:grand totals?|total rows?|sum of|totals?)\b/gi,
  )) {
    const before = request.slice(Math.max(0, match.index - 64), match.index);
    if (isItemTotal(before)) continue;
    total =
      !/\b(?:no|without|omit|remove|drop|skip|exclude|do not (?:add|include)|don['’]t (?:add|include))\s+(?:(?:the|a|any|that|final)\s+){0,2}$/i.test(
        before,
      );
  }
  return total;
}

/** Testing fixes the report specification for subsequent attempts. Detect
 * a missing or mismatched deliverable while the worker can still change it. */
export function requireRequestedReport(request: string, report?: Report) {
  const { counts } = requestedFiles(request);
  for (const format of ["xlsx", "csv"] as const) {
    requireTable(
      !counts[format] || report?.name.endsWith("." + format),
      `Use run_code to generate the requested ${FORMAT_LABEL[format]} report before testing.`,
    );
  }
  if (!report) return;
  const total = requestedTotal(request);
  if (total !== undefined)
    requireTable(
      !!report.totalColumn === total,
      total
        ? "Include and verify the requested total."
        : "Remove the total row as requested.",
    );
}

export function requestedFiles(request: string): RequestedFiles {
  const { counts, pdfMaxPages, excluded } = deliverables(request);
  return {
    counts,
    pdfMaxPages,
    ...(excluded.size ? { excluded: [...excluded].sort() } : {}),
  };
}

// ---------------------------------------------------------------------------------------------

const ARTICLE: Record<ChatFileFormat, string> = {
  pdf: "a PDF",
  txt: "a TXT file",
  md: "a Markdown file",
  docx: "a DOCX file",
  js: "a JavaScript file",
  py: "a Python file",
  xlsx: "an XLSX file",
  csv: "a CSV file",
};

/** The format a draft is saved as, for its finding's subject ("other" when it cannot be delivered). */
const formatOfFile = (file: Opened) =>
  file.format ??
  ((file.file.name.toLowerCase().match(/\.([a-z0-9]{1,8})$/)?.[1] ??
    "other") as ChatFileFormat | "other");

/**
 * Check the drafts against the request. `answer` is the submitted reply, or null for an inline
 * check of the drafts alone: then the reply is never read as a table or brief, the reply's own
 * disclosure check is skipped, and the comparison runs only when the request names the table's
 * file format.
 */
export async function verifyTaskFiles(input: {
  request: string;
  answer: string | null;
  files: readonly Draft[];
  sources: readonly SourceCapture[];
}): Promise<VerifiedFiles> {
  const failures: string[] = [];
  const exceptions: string[] = [];
  const findings: Finding[] = [];
  const opened: Opened[] = [];
  const outputOf = (file: Opened) =>
    `${file.file.name}@${file.file.digest.slice(0, 16)}`;
  /** Push a failure and its finding together, so the failure order never changes. */
  const fail = (
    subject: string,
    kind: string,
    message: string,
    outputs?: string[],
  ) => {
    failures.push(message);
    findings.push({
      subject,
      kind,
      result: "failed",
      message,
      ...(outputs?.length ? { outputs } : {}),
    });
  };
  for (const file of input.files) opened.push(await openFile(file));
  for (const file of opened)
    if (file.error)
      fail(
        `file:${formatOfFile(file)}`,
        "file:unreadable",
        `${file.file.name} cannot be delivered: ${file.error}. Export it again.`,
        [outputOf(file)],
      );
  const readable = opened.filter((file) => file.text !== null);
  const ofFormat = (format: ChatFileFormat) =>
    readable.filter((file) => file.format === format);

  const requested = deliverables(input.request);
  for (const format of requested.excluded) {
    const present = ofFormat(format);
    if (present.length)
      fail(
        `exclude:${format}`,
        "exclude:present",
        `The latest request excludes the ${FORMAT_LABEL[format]} file. Use discard_draft to remove it from delivery.`,
        present.map(outputOf),
      );
    else
      findings.push({
        subject: `exclude:${format}`,
        result: "passed",
        message: `No ${FORMAT_LABEL[format]} file is current.`,
      });
  }
  for (const [format, count] of Object.entries(requested.counts) as [
    ChatFileFormat,
    number,
  ][]) {
    const files = ofFormat(format);
    const label = FORMAT_LABEL[format];
    const subject = `file:${format}`;
    const outputs = files.map(outputOf);
    if (!files.length)
      fail(
        subject,
        "file:missing",
        `The request asks for ${count > 1 ? `${count} ${label} files` : ARTICLE[format]}, and no readable ${label} file was created. Create it.`,
      );
    else if (files.length < count)
      fail(
        subject,
        "file:count",
        `The request asks for ${count} ${label} files, and only ${files.length} exists (${files.map((f) => f.file.name).join(", ")}).`,
        outputs,
      );
    else if (files.length > count)
      fail(
        subject,
        "file:extra",
        `The request asks for ${count === 1 ? `one ${label} file` : `${count} ${label} files`}, but ${files.length} ${label} drafts are current (${files.map((f) => f.file.name).join(", ")}). Deliver ${count === 1 ? "a single file" : "only the requested files"}.`,
        outputs,
      );
    else
      findings.push({
        subject,
        result: "passed",
        message: `${count} readable ${label} ${count === 1 ? "file" : "files"}: ${files.map((f) => f.file.name).join(", ")}.`,
        outputs,
      });
  }
  if (requested.pdfMaxPages !== null) {
    const pdfs = ofFormat("pdf");
    for (const file of pdfs)
      if (file.pages !== undefined && file.pages > requested.pdfMaxPages)
        fail(
          "pages:pdf",
          "pages:over",
          `${file.file.name} has ${file.pages} pages; the request asks for at most ${requested.pdfMaxPages === 1 ? "one page" : `${requested.pdfMaxPages} pages`}. Shorten it and export it again.`,
          [outputOf(file)],
        );
    if (
      pdfs.length &&
      !findings.some((f) => f.subject === "pages:pdf" && f.result === "failed")
    )
      findings.push({
        subject: "pages:pdf",
        result: "passed",
        message: `Each PDF is within ${requested.pdfMaxPages === 1 ? "one page" : `${requested.pdfMaxPages} pages`}.`,
        outputs: pdfs.map(outputOf),
      });
  }

  const spec = parseComparisonRequest(input.request);
  let comparisonDeferred = false;
  if (spec && (spec.pricing || spec.wantsTable)) {
    const asDocument = (file: Opened): ComparisonDocument => ({
      label: file.file.name,
      text: file.text!,
      kind: "file",
    });
    const reply: ComparisonDocument[] =
      input.answer === null
        ? []
        : [{ label: "the reply", text: input.answer, kind: "answer" }];
    const wanted = (format: ChatFileFormat) =>
      Boolean(requested.counts[format]);
    // The table belongs in the requested text file; the recommendation in the requested PDF.
    const tableFormat: ChatFileFormat | null = wanted("txt")
      ? "txt"
      : wanted("md")
        ? "md"
        : wanted("docx")
          ? "docx"
          : null;
    const tableDocuments = tableFormat
      ? ofFormat(tableFormat).map(asDocument)
      : [
          ...ofFormat("txt"),
          ...ofFormat("md"),
          ...ofFormat("docx"),
          ...ofFormat("pdf"),
        ]
          .map(asDocument)
          .concat(reply);
    const briefFormat: ChatFileFormat | null = wanted("pdf")
      ? "pdf"
      : wanted("docx") && tableFormat !== "docx"
        ? "docx"
        : null;
    const briefDocuments = briefFormat
      ? ofFormat(briefFormat).map(asDocument)
      : reply;
    const tableMissing = tableFormat !== null && !tableDocuments.length;
    // An inline check judges a table only in the file format the request names for it.
    if (input.answer === null && tableFormat === null) comparisonDeferred = true;
    else if (!tableMissing) {
      const result = checkComparison({
        spec,
        tableDocuments,
        briefDocuments,
        answer: input.answer,
        sources: input.sources,
      });
      failures.push(...result.failures);
      exceptions.push(...result.exceptions);
      findings.push(...result.findings);
    }
  }

  return {
    failures: [...new Set(failures)]
      .slice(0, MAX_FAILURES)
      .map((failure) => clip(failure, 900)),
    exceptions: [...new Set(exceptions)],
    opened: readable.map((file) => ({
      id: file.file.id,
      text: file.text!,
      ...(file.pages !== undefined ? { pages: file.pages } : {}),
    })),
    ...(findings.length ? { findings } : {}),
    ...(comparisonDeferred ? { comparisonDeferred: true as const } : {}),
  };
}
