import { crc32, deflateSync, inflateSync } from "node:zlib";

// Checks of chart images before anyone is shown one, by the file's own structure.

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const MAX_CHUNKS = 10_000;

export type ImageSize = { width: number; height: number; mediaType: "image/png" | "image/jpeg" };

/** Every chunk in order with its checksum, and pixel data of exactly the size the header states. */
function pngSize(data: Buffer, maxPixels: number): ImageSize | null {
  if (!data.subarray(0, 8).equals(SIGNATURE)) return null;
  let at = 8;
  let header: { width: number; height: number; row: number; interlaced: boolean } | null = null;
  const pixels: Buffer[] = [];
  let palette = false;
  for (let chunk = 0; chunk < MAX_CHUNKS && at + 12 <= data.length; chunk += 1) {
    const size = data.readUInt32BE(at);
    const end = at + 12 + size;
    if (end > data.length) return null;
    const type = data.toString("latin1", at + 4, at + 8);
    const body = data.subarray(at + 8, at + 8 + size);
    if (!/^[A-Za-z]{4}$/.test(type)) return null;
    if (crc32(data.subarray(at + 4, at + 8 + size)) !== data.readUInt32BE(end - 4)) return null;
    if ((type === "IHDR") !== (chunk === 0)) return null;
    if (type === "IHDR") {
      if (size !== 13) return null;
      const width = body.readUInt32BE(0);
      const height = body.readUInt32BE(4);
      const [depth, color, compression, filter, interlace] = body.subarray(8);
      const channels = CHANNELS[color!];
      if (
        !width || !height || width > maxPixels || height > maxPixels || !channels ||
        ![1, 2, 4, 8, 16].includes(depth!) || compression || filter || interlace! > 1
      )
        return null;
      palette = color === 3;
      header = { width, height, row: Math.ceil((width * channels * depth!) / 8), interlaced: interlace === 1 };
    } else if (type === "PLTE") palette = false;
    else if (type === "IDAT") pixels.push(body);
    else if (type === "IEND") {
      if (size || end !== data.length || !header || palette || !pixels.length) return null;
      const { width, height, row, interlaced } = header;
      try {
        const plain = (row + 1) * height;
        // An interlaced image has a filter byte per row of each of its passes.
        const limit = interlaced ? plain * 2 + 4_096 : plain;
        const opened = inflateSync(Buffer.concat(pixels), { maxOutputLength: limit });
        if (!interlaced && opened.length !== plain) return null;
      } catch {
        return null;
      }
      return { width, height, mediaType: "image/png" };
    } else if (type[0] === type[0]!.toUpperCase()) return null;
    at = end;
  }
  return null;
}

/** Walks the segments to the frame header. The scan must be closed by the end marker. */
function jpegSize(data: Buffer, maxPixels: number): ImageSize | null {
  if (data.length < 4 || data.readUInt16BE(0) !== 0xffd8) return null;
  if (data.readUInt16BE(data.length - 2) !== 0xffd9) return null;
  let at = 2;
  let size: ImageSize | null = null;
  while (at + 4 <= data.length) {
    if (data[at] !== 0xff) return null;
    const marker = data[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    const length = data.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > data.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) return null;
      const height = data.readUInt16BE(at + 5);
      const width = data.readUInt16BE(at + 7);
      if (!width || !height || width > maxPixels || height > maxPixels) return null;
      size = { width, height, mediaType: "image/jpeg" };
    }
    if (marker === 0xda) return size;
    at += 2 + length;
  }
  return null;
}

/** The image's size, or null for anything that is not one whole PNG or JPEG within the limit. */
export const readImage = (data: Buffer, maxPixels: number): ImageSize | null =>
  pngSize(data, maxPixels) ?? jpegSize(data, maxPixels);

/** An RGB image as a PNG. For the fake machine's charts and for tests. */
export function encodePng(
  width: number,
  height: number,
  color: (x: number, y: number) => readonly [number, number, number],
): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const named = Buffer.concat([Buffer.from(type, "latin1"), body]);
    const out = Buffer.alloc(named.length + 8);
    out.writeUInt32BE(body.length, 0);
    named.copy(out, 4);
    out.writeUInt32BE(crc32(named), named.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1)
      rows.set(color(x, y), y * (width * 3 + 1) + 1 + x * 3);
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
