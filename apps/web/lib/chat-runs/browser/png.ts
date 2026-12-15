import { crc32, inflateSync } from "node:zlib";

export const MAX_SCREENSHOT = 512 * 1024;
export const VIEWPORT = { width: 960, height: 640 } as const;

// The only producer is Chromium. Accept its non-interlaced, 8-bit PNG
// subset and bound decompression to one scanline filter byte plus pixels.
export function validScreenshot(bytes: Buffer, exact = false): boolean {
  if (
    bytes.length < 57 ||
    bytes.length > MAX_SCREENSHOT ||
    bytes.subarray(0, 16).toString("hex") !== "89504e470d0a1a0a0000000d49484452"
  )
    return false;
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20);
  const channels = new Map([
    [0, 1],
    [2, 3],
    [6, 4],
  ]).get(bytes[25]!);
  if (
    !width ||
    !height ||
    width > VIEWPORT.width ||
    height > VIEWPORT.height ||
    (exact && (width !== VIEWPORT.width || height !== VIEWPORT.height)) ||
    !channels ||
    bytes[24] !== 8 ||
    bytes[26] ||
    bytes[27] ||
    bytes[28]
  )
    return false;
  const data: Buffer[] = [];
  let chunks = 0;
  for (let i = 8; i + 12 <= bytes.length;) {
    const end = i + 8 + bytes.readUInt32BE(i);
    if (
      ++chunks > 256 ||
      end + 4 > bytes.length ||
      bytes.readUInt32BE(end) !== crc32(bytes.subarray(i + 4, end))
    )
      return false;
    const type = bytes.toString("latin1", i + 4, i + 8);
    if (type === "IDAT") data.push(bytes.subarray(i + 8, end));
    else if (type === "IEND") {
      if (end !== i + 8 || end + 4 !== bytes.length || !data.length)
        return false;
      const stride = 1 + width * channels;
      const size = height * stride;
      try {
        const pixels = inflateSync(Buffer.concat(data), {
          maxOutputLength: size,
        });
        if (pixels.length !== size) return false;
        for (let row = 0; row < height; row++)
          if (pixels[row * stride]! > 4) return false;
        return true;
      } catch {
        return false;
      }
    } else if (
      i > 8 &&
      !["sRGB", "cHRM", "gAMA", "tEXt", "pHYs"].includes(type)
    )
      return false;
    i = end + 4;
  }
  return false;
}
