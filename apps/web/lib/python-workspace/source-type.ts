import { extname } from "node:path";
import { chatFileName } from "@/lib/chat-files-shared";
import { mediaTypeOf, plainText, UNKNOWN_TYPE } from "./media";
import { clean } from "./receipt";

// What a downloaded file is, judged by its bytes. Its server's word, in the address or a header, only
// chooses between kinds of text. What it calls the file is data: it never becomes a path.

const HEADER_ENDINGS: Record<string, string> = {
  "text/csv": ".csv",
  "application/csv": ".csv",
  "text/tab-separated-values": ".tsv",
  "text/markdown": ".md",
  "application/json": ".json",
  "text/json": ".json",
  "application/xml": ".xml",
  "text/xml": ".xml",
  "text/html": ".html",
  "application/xhtml+xml": ".html",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "application/zip": ".zip",
};
/** Endings of text that nothing in the bytes contradicts. */
const PLAIN = new Set([".csv", ".tsv", ".txt", ".log", ".md", ".py"]);
const BINARY = [".pdf", ".png", ".jpg", ".webp"];
const OFFICE = { "xl/workbook.xml": ".xlsx", "word/document.xml": ".docx", "ppt/presentation.xml": ".pptx" };
const MAX_JSON_BYTES = 8 * 1024 * 1024;

export type Judged = {
  /** Also the ending of its path. */
  ending: string;
  mediaType: string;
  /** Its text as far as `head` goes, or null for a file that is no text. */
  text: string | null;
  /** That is all of it. */
  whole: boolean;
  /** In our own words, when the bytes are not what the server says or not UTF-8. */
  note?: string;
};
type Said = { url: string; contentType: string | null; contentDisposition: string | null };

const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** What the file is called where it came from, fit to be shown. */
export function sourceName({ url, contentDisposition }: Said): string {
  const { pathname, hostname } = new URL(url);
  const header = contentDisposition ?? "";
  const star = /filename\*\s*=\s*(?:utf-8|iso-8859-1)?'[^']*'([^;\s]+)/i.exec(header)?.[1];
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(header);
  const named = (star && decoded(star)) || plain?.[1] || plain?.[2] || decoded(pathname.split("/").at(-1)!) || hostname;
  // Marks that reorder or hide text go, and so do the folders of a path.
  const name = clean(chatFileName(named.split(/[/\\]/).at(-1) || hostname)).replaceAll("\ufffd", "").replace(/\s+/g, " ").trim();
  return (name || hostname).slice(0, 180);
}

function claimedEnding(said: Said): string {
  const ending = extname(sourceName(said)).toLowerCase();
  const header = HEADER_ENDINGS[(said.contentType ?? "").split(";")[0]!.trim().toLowerCase()];
  return PLAIN.has(ending) || Object.values(HEADER_ENDINGS).includes(ending) || Object.values(OFFICE).includes(ending)
    ? ending === ".jpeg" ? ".jpg" : ending
    : (header ?? "");
}

function isJson(data: Buffer): boolean {
  if (data.length > MAX_JSON_BYTES) return true;
  try {
    JSON.parse(data.toString("utf8"));
    return true;
  } catch {
    return false;
  }
}

function textEnding(data: Buffer, claimed: string): string {
  const start = data.subarray(0, 2_048).toString("utf8").replace(/^\ufeff/, "").trimStart();
  if (/^(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html|html|head|body)\b/i.test(start)) return ".html";
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+svg[^>]*>\s*)?<svg\b/i.test(start)) return ".svg";
  if (/^<\?xml\b/i.test(start)) return ".xml";
  if (claimed === ".html") return start.startsWith("<") ? ".html" : ".txt";
  if (claimed === ".xml" || claimed === ".svg") return start.startsWith("<") ? ".xml" : ".txt";
  if (claimed === ".json" || (!claimed && /^[[{]/.test(start))) return isJson(data) ? ".json" : ".txt";
  return PLAIN.has(claimed) ? claimed : ".txt";
}

/** Printable in some eight-bit encoding, such as Windows-1254. */
const looksWritten = (data: Buffer) => !data.some((byte) => byte < 9 || (byte > 13 && byte < 32) || byte === 127);

export function judge(data: Buffer, said: Said, head: number): Judged {
  const claimed = claimedEnding(said);
  let ending: string;
  let text: string | null = null;
  const notes: string[] = [];
  const known = BINARY.find((item) => mediaTypeOf(`x${item}`, data) !== UNKNOWN_TYPE);
  if (known) ending = known;
  else if (mediaTypeOf("x.zip", data) !== UNKNOWN_TYPE)
    ending = Object.entries(OFFICE).find(([part]) => data.includes(part))?.[1] ?? ".zip";
  else if (plainText(data) !== null) {
    ending = textEnding(data, claimed);
    text = data.subarray(0, head).toString("utf8").replace(/\ufffd+$/, "");
  } else if (PLAIN.has(claimed) && looksWritten(data)) {
    ending = claimed;
    text = data.subarray(0, head).toString("latin1");
    notes.push("Its text is not UTF-8, so name its encoding when you read it, for example cp1254 or latin-1.");
  } else ending = ".bin";
  const mediaType = mediaTypeOf(`x${ending}`, data);
  if (claimed && claimed !== ending)
    notes.unshift(`Its server calls it ${claimed}, but its content is ${ending === ".bin" ? "of no known type" : ending}.`);
  return { ending, mediaType, text, whole: data.length <= head, ...(notes.length ? { note: notes.join(" ") } : {}) };
}
