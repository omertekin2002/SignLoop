import { extname } from "node:path";
import { ARCHIVE_LIMITS, attribute, must, openZip, readXml, RefusedFile, type Archive } from "./archive";
import { mediaTypeOf, plainText, UNKNOWN_TYPE } from "./media";
import { readImage } from "./png";
import { readWorkbook } from "./workbook";

// Opens a file that code wrote before its owner may download it, and refuses what could act on their
// machine or call out from it (plan section 8.6). A refusal says what to change. Passing says that the
// file is sound and inert, not that what it states is right.

export type Checked =
  | { ok: true; mediaType: string; text: string; /** Opens as a page or picture with code of its own. */ active: boolean }
  | { ok: false; reason: string };

type Room = { bytes: number };
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_TEXT = 200_000;
const MAX_IMAGE_PIXELS = 4_096;

const webLink = (target: string) => /^(?:https?:\/\/[^\s/@]+(?:[/?#]|$)|mailto:[^\s?]+)/i.test(target);

/** Every relationship of an Office file. Only a plain web link may lead out of it. */
function checkRelations(archive: Archive, allowLinks: boolean) {
  for (const name of archive.names.filter((item) => item.endsWith(".rels")))
    readXml(archive.read(name), {
      open(tag) {
        if (tag.local !== "Relationship") return;
        const type = (attribute(tag, "Type") ?? "").split("/").at(-1)!;
        const target = attribute(tag, "Target") ?? "";
        const external = /^external$/i.test(attribute(tag, "TargetMode") ?? "") || /^[a-z][a-z0-9+.-]*:/i.test(target);
        must(!/^(?:attachedTemplate|aFChunk|oleObject|package|control|vbaProject|externalLink(?:Path)?|frame|subDocument)$/i.test(type),
          `The file contains a ${type} part, which is not allowed. Save it without embedded objects, templates or macros.`);
        if (!external) return;
        must(type === "hyperlink", "The file loads something from outside itself. Embed it instead.");
        must(allowLinks && webLink(target), "The file has a link that is not allowed. Write the address as text.");
      },
    });
}

function openOffice(data: Buffer, main: string, allowLinks: boolean, room: Room): Archive {
  const archive = openZip(data, room);
  must(archive.has("[Content_Types].xml") && archive.has(main), "The file is not a complete Office document.");
  must(
    !archive.names.some((name) => /vbaProject\.bin$|\/externalLinks\/|\/embeddings\/|\/activeX\/|\.(?:bin|exe|dll|js|vbs|ocx)$/i.test(name) && !/printerSettings\d*\.bin$/i.test(name)),
    "The file contains macros, external links or embedded objects. Save it without them.",
  );
  readXml(archive.read("[Content_Types].xml"), {
    open: (tag) => must(!/macro|vba|activex|oleobject/i.test(attribute(tag, "ContentType") ?? ""), "The file is of a type that can hold macros."),
  });
  checkRelations(archive, allowLinks);
  // Parts nothing else reads must still be plain XML.
  for (const name of archive.names.filter((item) => /\.(?:xml|vml)$/.test(item) && !/^xl\/worksheets\//.test(item)))
    readXml(archive.read(name), {
      open: ({ local }) => must(!/^(?:altChunk|oleObject|OLEObject|control|externalReference)$/.test(local), "The file contains an embedded object. Save it without one."),
    });
  return archive;
}

/** Lines of text, up to a little more than anyone keeps, whatever the file holds. */
function lineList() {
  const lines: string[] = [];
  let left = MAX_TEXT + 1;
  return {
    /** As much of a line as there is room for. */
    grow: (line: string, value: string) => (line.length < left ? line + value.slice(0, left - line.length) : line),
    add(line: string) {
      if (left <= 0) return;
      lines.push(line);
      left -= line.length + 1;
    },
    text: () => lines.join("\n"),
  };
}

const LOADS = /\b(?:DDE|DDEAUTO|INCLUDETEXT|INCLUDEPICTURE|IMPORT|LINK)\b/i;
function partText(archive: Archive, name: string, paragraph: string, strict = true, lines = lineList()): string {
  let line = "";
  const safe = (instruction: string) =>
    must(!strict || !LOADS.test(instruction), "The document has a field that loads something from outside. Remove it.");
  readXml(archive.read(name), {
    text: (value, parents) => {
      if (parents.at(-1) === "t") line = lines.grow(line, value);
      if (parents.at(-1) === "instrText") safe(value);
    },
    open: (tag) => {
      if (tag.local === "fldSimple") safe(attribute(tag, "instr") ?? "");
    },
    close: (closed) => {
      if (closed !== paragraph) return;
      lines.add(line);
      line = "";
    },
  });
  return lines.text();
}

/** The words of an uploaded document. Only its structure is checked: it is its owner's own file. */
export function officeText(data: Buffer, ending: ".docx" | ".pptx"): string {
  const archive = openZip(data);
  return ending === ".docx" ? partText(archive, "word/document.xml", "p", false) : slideText(archive, false);
}

function checkDocx(data: Buffer, room: Room): string {
  const archive = openOffice(data, "word/document.xml", true, room);
  for (const name of archive.names.filter((item) => /^word\/(?:header|footer|footnotes|endnotes|comments)\d*\.xml$/.test(item)))
    partText(archive, name, "p");
  return partText(archive, "word/document.xml", "p");
}

const checkPptx = (data: Buffer, room: Room): string =>
  slideText(openOffice(data, "ppt/presentation.xml", false, room));

function slideText(archive: Archive, strict = true): string {
  const slides = archive.names
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0]));
  must(slides.length, "The presentation has no slides.");
  const lines = lineList();
  for (const [n, name] of slides.entries()) {
    if (n) lines.add("");
    partText(archive, name, "p", strict, lines);
  }
  return lines.text();
}

function checkXlsx(data: Buffer, room: Room): string {
  openOffice(data, "xl/workbook.xml", true, room);
  return readWorkbook(data)
    .map(({ name, rows }) => [name, ...rows.map((row) => row.join("\t"))].join("\n"))
    .join("\n\n");
}

/** A spreadsheet would run these as formulas, whatever stands before them. Text that starts like one is
 * written with one apostrophe as the very first character of its cell, as the image's kernel does
 * (csv_cell in sandbox-image/jail/kernel.py): a cell that starts with it is text to every spreadsheet.
 * An apostrophe after a space or a sign protects nothing. */
const RISKY_CELL = /^[\s\p{Cf}\p{Zs}"']*[=+\-@\t\r]/u;
/** Numbers as people and Python write them: `-1.5e3`, `+90 555 123`, `-12 %`, `-inf`, `-1/3`, `-1j`. */
const NUMBER_CELL = /^[+-]?(?:[\d.,][\d., ]*(?:e[+-]?\d+)?j?%?|inf(?:inity)?|\d+\/\d+)$/i;
function checkCsv(data: Buffer): string {
  const text = plainText(data);
  must(text !== null, "CSV must be UTF-8 text.");
  let quoted = false;
  let cell = "";
  const check = () => {
    const plain = cell.normalize("NFKC");
    must(cell.startsWith("'") || !RISKY_CELL.test(plain) || NUMBER_CELL.test(plain.trim()) || /^\s*-+\s*$/.test(plain),
      "A cell starts with =, +, - or @, which a spreadsheet would run as a formula. Put an apostrophe (') before it.");
    cell = "";
  };
  for (const character of text.replace(/^\ufeff/, "")) {
    if (character === '"') quoted = !quoted;
    else if (!quoted && /[,;\t\r\n]/.test(character)) check();
    else cell += character;
  }
  must(!quoted, "The CSV has a quotation mark that never closes.");
  check();
  return text;
}

const PDF_FORBIDDEN = new Set([
  "JavaScript", "JS", "Launch", "SubmitForm", "ImportData", "GoToR", "GoToE", "EmbeddedFile", "EmbeddedFiles", "RichMedia", "AA", "XFA",
]);
async function checkPdf(data: Buffer): Promise<string> {
  const { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFStream, PDFString } = await import("pdf-lib");
  let document: Awaited<ReturnType<typeof PDFDocument.load>>;
  let pages: number;
  try {
    document = await PDFDocument.load(data, { updateMetadata: false, throwOnInvalidObject: true });
    pages = document.getPageCount();
  } catch {
    throw new RefusedFile("The PDF is damaged or encrypted and cannot be opened.");
  }
  must(pages > 0, "The PDF has no pages.");
  const refuse = (what: string) =>
    new RefusedFile(`The PDF contains ${what}, which can act when it is opened. Make it without that.`);
  const look = (value: unknown, depth: number) => {
    if (depth > 200) throw new RefusedFile("The PDF is nested too deeply.");
    if (value instanceof PDFStream) look(value.dict, depth);
    else if (value instanceof PDFArray) for (const item of value.asArray()) look(item, depth + 1);
    else if (value instanceof PDFDict)
      for (const [key, item] of value.entries()) {
        const name = key.decodeText();
        if (PDF_FORBIDDEN.has(name)) throw refuse(`/${name}`);
        if (item instanceof PDFName && PDF_FORBIDDEN.has(item.decodeText())) throw refuse(`/${item.decodeText()}`);
        // A plain page to open at is an array. Anything with an action is not.
        if (name === "OpenAction" && !(document.context.lookup(item) instanceof PDFArray)) throw refuse("/OpenAction");
        if (name === "URI" && (item instanceof PDFString || item instanceof PDFHexString))
          must(webLink(item.decodeText()), "The PDF has a link that is not allowed. Write the address as text.");
        look(item, depth + 1);
      }
  };
  for (const [, object] of document.context.enumerateIndirectObjects()) look(object, 0);
  return "";
}

const ACTIVE_MARKUP =
  /<\s*(?:script|iframe|object|embed|link|base|form|foreignObject|animate|set)\b|\son[a-z]+\s*=|javascript:|url\(\s*["']?\s*(?!#|data:image)|@import/i;

const ADDRESS = /(?:src|href|srcset|poster|data|action)\s*=\s*["']?\s*(?!#|data:image\/(?:png|jpeg|webp);)/gi;
/** Markup that runs, loads or sends something. What reaches to the end of a tag or a value is read once,
 * not again from every place where one could begin. */
function isActive(markup: string): boolean {
  if (ACTIVE_MARKUP.test(markup)) return true;
  for (const part of markup.split(">")) {
    const meta = part.search(/<\s*meta/i);
    if (meta >= 0 && /http-equiv/i.test(part.slice(meta + 5))) return true;
  }
  const rest = /[\s"'>]/g;
  let end = -1;
  let mark = -1;
  for (const { index, 0: start } of markup.matchAll(ADDRESS)) {
    const from = index + start.length;
    if (from > end) {
      rest.lastIndex = from;
      end = rest.exec(markup)?.index ?? markup.length;
      const value = markup.slice(from, end);
      mark = from + Math.max(value.lastIndexOf(":"), value.lastIndexOf("/"));
      if (mark < from) mark = -1;
    }
    if (mark >= from) return true;
  }
  return false;
}

function checkWebp(data: Buffer) {
  must(data.length >= 20 && data.readUInt32LE(4) + 8 === data.length, "The picture is damaged.");
  let at = 12;
  while (at + 8 <= data.length) at += 8 + data.readUInt32LE(at + 4) + (data.readUInt32LE(at + 4) % 2);
  must(at === data.length, "The picture is damaged.");
}

function text(data: Buffer, what: string): string {
  const value = plainText(data);
  must(value !== null, `${what} must be UTF-8 text.`);
  return value;
}

async function check(name: string, data: Buffer, depth: number, room: Room): Promise<{ mediaType: string; text: string; active: boolean }> {
  must(data.length > 0, "The file is empty.");
  must(data.length <= MAX_BYTES, "The file is larger than 64 MB.");
  must(!/[\u202a-\u202e\u2066-\u2069\u200e\u200f]/.test(name), "The file name contains invisible direction marks.");
  const ending = extname(name).toLowerCase();
  const mediaType = mediaTypeOf(name, data);
  must(mediaType !== UNKNOWN_TYPE, `The file's content does not match a type that can be shared (${ending || "no ending"}).`);
  const done = (value: string, active = false) => ({ mediaType, text: value.slice(0, MAX_TEXT), active });
  switch (ending) {
    case ".xlsx": return done(checkXlsx(data, room));
    case ".docx": return done(checkDocx(data, room));
    case ".pptx": return done(checkPptx(data, room));
    case ".csv":
    case ".tsv": return done(checkCsv(data));
    case ".pdf": return done(await checkPdf(data));
    case ".png":
    case ".jpg":
    case ".jpeg":
      must(readImage(data, MAX_IMAGE_PIXELS), "The picture is damaged or larger than 4,096 pixels.");
      return done("");
    case ".webp":
      checkWebp(data);
      return done("");
    case ".xml":
      readXml(data);
      return done(text(data, "XML"));
    case ".json":
      try {
        JSON.parse(text(data, "JSON"));
      } catch {
        throw new RefusedFile("The JSON is not valid.");
      }
      return done(data.toString("utf8"));
    case ".svg":
    case ".html": {
      const markup = text(data, "The page");
      must(!isActive(markup), "The page runs code or loads something from outside itself. Make it static and self-contained.");
      if (ending === ".svg") readXml(data);
      return done(markup, true);
    }
    case ".zip": {
      must(depth < 2, "An archive inside an archive inside an archive is not allowed.");
      const archive = openZip(data, room);
      let active = false;
      for (const member of archive.names) {
        const inner = await check(member.split("/").at(-1)!, archive.read(member), depth + 1, room).catch((error: unknown) => {
          throw error instanceof RefusedFile ? new RefusedFile(`${member}: ${error.message}`) : error;
        });
        active ||= inner.active;
      }
      return done(archive.names.join("\n"), active);
    }
    default:
      return done(text(data, "The file"));
  }
}

export async function sanitizeFile(name: string, data: Buffer): Promise<Checked> {
  try {
    return { ok: true, ...(await check(name, data, 0, { bytes: ARCHIVE_LIMITS.bytes })) };
  } catch (error) {
    // A parser's own complaint is a refusal too, without its details.
    return { ok: false, reason: error instanceof RefusedFile ? error.message : "The file could not be checked." };
  }
}
