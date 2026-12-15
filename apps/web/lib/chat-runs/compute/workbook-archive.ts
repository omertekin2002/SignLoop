import { crc32, inflateRawSync } from "node:zlib";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { checkSize, requireTable, utf8 } from "./table";

// One worksheet, no embedded objects, VBA, connections or linked workbooks.
// Open from memory only. Bound actual inflation independently of ZIP metadata.
const part =
  /^(?:\[Content_Types\]\.xml|_rels\/\.rels|docProps\/(?:core|app)\.xml|xl\/(?:_rels\/workbook\.xml\.rels|workbook\.xml|worksheets\/sheet1\.xml|sharedStrings\.xml|styles\.xml|calcChain\.xml|theme\/theme1\.xml))$/;

function parts(data: Buffer) {
  checkSize(data);
  const result = new Map<string, string>();
  const tail = data.length - 22;
  requireTable(
    tail > 0 &&
      data.readUInt32LE(tail) === 0x06054b50 &&
      data.readUInt16LE(tail + 20) === 0 &&
      data.readUInt32LE(tail + 4) === 0,
  );
  const count = data.readUInt16LE(tail + 10);
  let offset = data.readUInt32LE(tail + 16);
  const directory = offset;
  requireTable(
    count >= 5 &&
      count <= 16 &&
      data.readUInt16LE(tail + 8) === count &&
      directory + data.readUInt32LE(tail + 12) === tail,
  );
  let remaining = 4 * 1024 * 1024;
  const ranges: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    requireTable(
      offset + 46 <= tail && data.readUInt32LE(offset) === 0x02014b50,
    );
    const flags = data.readUInt16LE(offset + 8);
    const method = data.readUInt16LE(offset + 10);
    const crc = data.readUInt32LE(offset + 16);
    const compressed = data.readUInt32LE(offset + 20);
    const size = data.readUInt32LE(offset + 24);
    const nameSize = data.readUInt16LE(offset + 28);
    const pos = data.readUInt32LE(offset + 42);
    const name = utf8(data.subarray(offset + 46, offset + 46 + nameSize));
    requireTable(
      part.test(name) && !result.has(name),
      "Use a single-sheet XLSX without macros, external links or embedded objects.",
    );
    requireTable(
      (flags & ~0x80e) === 0 &&
        (method === 0 || method === 8) &&
        size > 0 &&
        size <= Math.min(2 * 1024 * 1024, remaining) &&
        compressed > 0 &&
        pos + 30 <= directory &&
        data.readUInt32LE(pos) === 0x04034b50 &&
        data.readUInt16LE(pos + 6) === flags &&
        data.readUInt16LE(pos + 8) === method &&
        data.readUInt16LE(pos + 26) === nameSize &&
        data.subarray(pos + 30, pos + 30 + nameSize).equals(Buffer.from(name)),
    );
    const start = pos + 30 + nameSize + data.readUInt16LE(pos + 28);
    let end = start + compressed;
    requireTable(end <= directory);
    // Streaming ZIP writers such as Calc put the CRC and sizes after the
    // compressed data. Validate that descriptor against the directory too.
    let metadata = pos + 14;
    if (flags & 8) {
      requireTable(
        data.readUInt32LE(metadata) === 0 &&
          data.readUInt32LE(metadata + 4) === 0 &&
          data.readUInt32LE(metadata + 8) === 0 &&
          end + 16 <= directory &&
          data.readUInt32LE(end) === 0x08074b50,
      );
      metadata = end + 4;
      end += 16;
    }
    requireTable(
      data.readUInt32LE(metadata) === crc &&
        data.readUInt32LE(metadata + 4) === compressed &&
        data.readUInt32LE(metadata + 8) === size,
    );
    ranges.push([pos, end]);
    const raw = data.subarray(start, start + compressed);
    const opened =
      method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: size });
    requireTable(opened.length === size && crc32(opened) === crc);
    remaining -= size;
    result.set(name, utf8(opened));
    offset +=
      46 +
      nameSize +
      data.readUInt16LE(offset + 30) +
      data.readUInt16LE(offset + 32);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  requireTable(
    offset === tail &&
      ranges.every(
        ([start, end], i) =>
          start === (ranges[i - 1]?.[1] ?? 0) &&
          end === (ranges[i + 1]?.[0] ?? directory),
      ),
  );
  return result;
}

type Handlers = {
  open?: (tag: SaxesTagNS, parent: string | undefined) => void;
  close?: (name: string) => void;
  text?: (value: string, parent: string | undefined) => void;
};
const sheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const docRel =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageRel =
  "http://schemas.openxmlformats.org/package/2006/relationships";
// Calc declares default image and font types even in a text-only workbook.
// The archive part allowlist still rejects actual media or embedded fonts.
const defaultTypes = new Map([
  ["xml", "application/xml"],
  ["rels", "application/vnd.openxmlformats-package.relationships+xml"],
  ["fntdata", "application/x-fontdata"],
  ["jpeg", "image/jpeg"],
  ["png", "image/png"],
]);
export function parseXml(
  xml: string,
  root: string,
  handlers: Handlers,
  namespace = sheetNs,
) {
  const parser = new SaxesParser({ xmlns: true });
  const stack: string[] = [];
  let nodes = 0;
  parser.on("doctype", () =>
    requireTable(false, "Document declarations are unsupported."),
  );
  parser.on("processinginstruction", () => requireTable(false));
  parser.on("opentag", (tag) => {
    requireTable(
      ++nodes <= 80_000 &&
        stack.length < 32 &&
        Object.keys(tag.attributes).length < 64,
    );
    if (!stack.length)
      requireTable(tag.local === root && tag.uri === namespace);
    requireTable(
      ![
        "externalReference",
        "externalLink",
        "oleObject",
        "control",
        "hyperlink",
        "drawing",
        "definedName",
        "dataValidation",
        "conditionalFormatting",
        "formula",
        "formula1",
        "formula2",
        "mergeCell",
        "AlternateContent",
      ].includes(tag.local),
    );
    if (
      ["sheet", "sheetData", "row", "c", "v", "f", "t", "si", "is"].includes(
        tag.local,
      )
    )
      requireTable(tag.uri === sheetNs);
    handlers.open?.(tag, stack.at(-1));
    stack.push(tag.local);
  });
  parser.on("closetag", (tag) => {
    handlers.close?.(tag.local);
    stack.pop();
  });
  parser.on("text", (value) => handlers.text?.(value, stack.at(-1)));
  parser.on("cdata", () => requireTable(false));
  parser.write(xml).close();
}

export function openArchive(data: Buffer) {
  const files = parts(data);
  const file = (path: string) => {
    const xml = files.get(path);
    requireTable(xml);
    return xml;
  };
  const types = new Map<string, string>();
  parseXml(
    file("[Content_Types].xml"),
    "Types",
    {
      open({ attributes: a, local }) {
        if (local === "Types") return;
        const type = a.ContentType?.value;
        requireTable(
          type && !/macro|vba|activex|oleobject|binary|external/i.test(type),
        );
        if (local === "Override") {
          const path = a.PartName?.value;
          requireTable(path && files.has(path.slice(1)) && !types.has(path));
          types.set(path, type);
        } else
          requireTable(
            local === "Default" &&
              defaultTypes.get(a.Extension?.value ?? "") === type,
          );
      },
    },
    "http://schemas.openxmlformats.org/package/2006/content-types",
  );
  for (const [path, kind] of [
    ["/xl/workbook.xml", "sheet.main"],
    ["/xl/worksheets/sheet1.xml", "worksheet"],
  ] as const)
    requireTable(
      types.get(path) ===
        "application/vnd.openxmlformats-officedocument.spreadsheetml." +
          kind +
          "+xml",
    );

  const links = new Map<string, string>();
  for (const path of ["_rels/.rels", "xl/_rels/workbook.xml.rels"]) {
    const ids = new Set<string>();
    parseXml(
      file(path),
      "Relationships",
      {
        open({ local, attributes: a }) {
          if (local === "Relationships") return;
          const target = a.Target?.value;
          const id = a.Id?.value;
          const type = a.Type?.value;
          requireTable(
            local === "Relationship" &&
              !a.TargetMode &&
              target &&
              type &&
              id &&
              !ids.has(id),
          );
          ids.add(id);
          const key = target.startsWith("/")
            ? target.slice(1)
            : (path.startsWith("xl/") ? "xl/" : "") + target;
          const expected: Record<string, string> = {
            "xl/workbook.xml": docRel + "/officeDocument",
            "xl/worksheets/sheet1.xml": docRel + "/worksheet",
            "xl/styles.xml": docRel + "/styles",
            "xl/calcChain.xml": docRel + "/calcChain",
            "xl/sharedStrings.xml": docRel + "/sharedStrings",
            "xl/theme/theme1.xml": docRel + "/theme",
            "docProps/app.xml": docRel + "/extended-properties",
            "docProps/core.xml": packageRel + "/metadata/core-properties",
          };
          requireTable(
            files.has(key) &&
              expected[key] === type &&
              !links.has(key) &&
              path.startsWith("xl/") ===
                (key.startsWith("xl/") && key !== "xl/workbook.xml"),
          );
          links.set(key, id);
        },
      },
      packageRel,
    );
  }
  requireTable(
    links.has("xl/workbook.xml") && links.has("xl/worksheets/sheet1.xml"),
  );
  // Recompute directly from sheet values. Never use a producer's cached
  // calculation order as authority or copy it into a new workbook.
  if (files.has("xl/calcChain.xml")) {
    requireTable(
      links.has("xl/calcChain.xml") &&
        types.get("/xl/calcChain.xml") ===
          "application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml",
    );
    parseXml(file("xl/calcChain.xml"), "calcChain", {
      open({ local }, parent) {
        if (parent) requireTable(parent === "calcChain" && local === "c");
      },
    });
  }
  let sheets = 0;
  parseXml(file("xl/workbook.xml"), "workbook", {
    open({ local, attributes: a }, parent) {
      if (local !== "sheet") return;
      const id = Object.values(a).find(
        (attr) => attr.uri === docRel && attr.local === "id",
      );
      requireTable(
        parent === "sheets" &&
          id?.value === links.get("xl/worksheets/sheet1.xml") &&
          (!a.state || a.state.value === "visible"),
        "Use one visible worksheet.",
      );
      sheets++;
    },
  });
  requireTable(sheets === 1);
  // Optional metadata is never executed, interpreted as a formula or forwarded
  // into a new archive. Refuse declarations there too.
  for (const xml of files.values())
    requireTable(!/<!DOCTYPE|<!ENTITY/i.test(xml));
  return {
    sheet: file("xl/worksheets/sheet1.xml"),
    shared: files.get("xl/sharedStrings.xml"),
    styles: files.get("xl/styles.xml"),
  };
}
