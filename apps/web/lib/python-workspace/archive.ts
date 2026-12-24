import { crc32, inflateRawSync } from "node:zlib";
import { SaxesParser, type SaxesTagNS } from "saxes";

// Opens ZIP files and the XML inside them from memory, within limits that hold whatever the file
// claims about itself. Nothing is written, resolved or fetched.

/** Why a file was refused, in words the model can act on. */
export class RefusedFile extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "RefusedFile";
  }
}
export function must(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new RefusedFile(reason);
}

export const ARCHIVE_LIMITS = {
  entries: 10_000,
  bytes: 256 * 1024 * 1024,
  ratio: 100,
  /** How often a sound file's parts are read while it is checked, at most. */
  reads: 4,
} as const;
const BROKEN = "The file is damaged and cannot be opened.";
const BOMB = "The archive unpacks to far more than its size.";

export type Archive = {
  names: string[];
  /** A part can be named by many others. All reads together stay within a few times what the archive holds. */
  read: (name: string) => Buffer;
  has: (name: string) => boolean;
};

const END = 0x06054b50;
const DIRECTORY = 0x02014b50;
const LOCAL = 0x04034b50;

/** `room` is what archives inside one another may unpack to together. */
export function openZip(data: Buffer, room?: { bytes: number }): Archive {
  must(data.length >= 22 && data.readUInt32LE(0) === LOCAL, BROKEN);
  let tail = data.length - 22;
  const first = Math.max(0, tail - 65_535);
  while (tail > first && data.readUInt32LE(tail) !== END) tail -= 1;
  must(data.readUInt32LE(tail) === END, BROKEN);
  const count = data.readUInt16LE(tail + 10);
  must(count <= ARCHIVE_LIMITS.entries && count !== 0xffff, "The archive has too many entries.");
  must(data.readUInt16LE(tail + 4) === 0 && data.readUInt16LE(tail + 8) === count, BROKEN);
  type Entry = { at: number; method: number; crc: number; packed: number; size: number };
  const entries = new Map<string, Entry>();
  let offset = data.readUInt32LE(tail + 16);
  let claimed = 0;
  for (let index = 0; index < count; index += 1) {
    must(offset + 46 <= tail && data.readUInt32LE(offset) === DIRECTORY, BROKEN);
    const flags = data.readUInt16LE(offset + 8);
    const method = data.readUInt16LE(offset + 10);
    const crc = data.readUInt32LE(offset + 16);
    const packed = data.readUInt32LE(offset + 20);
    const size = data.readUInt32LE(offset + 24);
    const length = data.readUInt16LE(offset + 28);
    const mode = data.readUInt32LE(offset + 38) >>> 16;
    const at = data.readUInt32LE(offset + 42);
    const name = data.toString("utf8", offset + 46, offset + 46 + length);
    must(!(flags & 1), "The archive is encrypted.");
    must(method === 0 || method === 8, "The archive uses an unsupported compression.");
    must((mode & 0o170000) !== 0o120000, "The archive contains a link.");
    must(
      name &&
        !/^[/\\]|^[A-Za-z]:|\\|\0/.test(name) &&
        !name.split("/").includes("..") &&
        !entries.has(name) &&
        ![...entries.keys()].some((other) => count < 200 && other.toLowerCase() === name.toLowerCase()),
      "The archive contains an unsafe or repeated path.",
    );
    must(size <= ARCHIVE_LIMITS.bytes && (size < 1_024 * 1_024 || size <= packed * ARCHIVE_LIMITS.ratio), BOMB);
    claimed += size;
    must(claimed <= ARCHIVE_LIMITS.bytes, BOMB);
    entries.set(name, { at, method, crc, packed, size });
    offset += 46 + length + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
  }
  must(claimed <= Math.max(1024 * 1024, data.length * ARCHIVE_LIMITS.ratio), BOMB);
  if (room) {
    room.bytes -= claimed;
    must(room.bytes >= 0, BOMB);
  }
  let left = claimed * ARCHIVE_LIMITS.reads + 1024 * 1024;
  return {
    names: [...entries.keys()].filter((name) => !name.endsWith("/")),
    has: (name) => entries.has(name),
    read(name) {
      const entry = entries.get(name);
      must(entry, `The file lacks its part ${name}.`);
      const { at, method, crc, packed, size } = entry;
      left -= size;
      must(left >= 0, "The file uses one of its parts too often.");
      must(at + 30 <= data.length && data.readUInt32LE(at) === LOCAL, BROKEN);
      const start = at + 30 + data.readUInt16LE(at + 26) + data.readUInt16LE(at + 28);
      must(start + packed <= data.length, BROKEN);
      const raw = data.subarray(start, start + packed);
      let opened: Buffer;
      try {
        opened = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(1, size) });
      } catch {
        throw new RefusedFile(BROKEN);
      }
      must(opened.length === size && crc32(opened) === crc, BROKEN);
      return opened;
    },
  };
}

export type Tag = SaxesTagNS;
export type XmlHandlers = {
  open?: (tag: Tag, parents: readonly string[]) => void;
  close?: (name: string) => void;
  text?: (value: string, parents: readonly string[]) => void;
};

/** Reads XML without a document type, entities of its own or anything outside it. */
export function readXml(data: Buffer | string, handlers: XmlHandlers = {}) {
  let text: string;
  try {
    text = typeof data === "string" ? data : new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new RefusedFile("XML must be UTF-8.");
  }
  const parser = new SaxesParser({ xmlns: true });
  const parents: string[] = [];
  parser.on("doctype", () => {
    throw new RefusedFile("XML with a document type or entities is not allowed.");
  });
  parser.on("opentag", (tag) => {
    must(parents.length < 256, "The XML is nested too deeply.");
    handlers.open?.(tag, parents);
    parents.push(tag.local);
  });
  parser.on("closetag", (tag) => {
    parents.pop();
    handlers.close?.(tag.local);
  });
  parser.on("text", (value) => handlers.text?.(value, parents));
  parser.on("cdata", (value) => handlers.text?.(value, parents));
  try {
    parser.write(text).close();
  } catch (error) {
    throw error instanceof RefusedFile ? error : new RefusedFile("The XML is not well formed.");
  }
}

export const attribute = (tag: Tag, name: string): string | undefined =>
  Object.values(tag.attributes).find((item) => item.local === name || item.name === name)?.value;
