import { extname } from "node:path";

// The type a workspace file is kept under: what its name says, when its first bytes agree.

const TYPES: Record<string, { type: string; magic?: "zip" | "pdf" | "png" | "jpeg" | "webp" | "text" }> = {
  ".csv": { type: "text/csv", magic: "text" },
  ".tsv": { type: "text/tab-separated-values", magic: "text" },
  ".txt": { type: "text/plain", magic: "text" },
  ".log": { type: "text/plain", magic: "text" },
  ".md": { type: "text/markdown", magic: "text" },
  ".json": { type: "application/json", magic: "text" },
  ".xml": { type: "application/xml", magic: "text" },
  ".html": { type: "text/html", magic: "text" },
  ".svg": { type: "image/svg+xml", magic: "text" },
  ".py": { type: "text/x-python", magic: "text" },
  ".pdf": { type: "application/pdf", magic: "pdf" },
  ".png": { type: "image/png", magic: "png" },
  ".jpg": { type: "image/jpeg", magic: "jpeg" },
  ".jpeg": { type: "image/jpeg", magic: "jpeg" },
  ".webp": { type: "image/webp", magic: "webp" },
  ".zip": { type: "application/zip", magic: "zip" },
  ".docx": { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", magic: "zip" },
  ".xlsx": { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", magic: "zip" },
  ".pptx": { type: "application/vnd.openxmlformats-officedocument.presentationml.presentation", magic: "zip" },
};
export const UNKNOWN_TYPE = "application/octet-stream";

/** Whole UTF-8 without control characters. */
export function plainText(data: Buffer): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    // eslint-disable-next-line no-control-regex -- Control characters are what it refuses.
    return /[\u0000-\u0008\u000e-\u001f\u007f]/.test(text) ? null : text;
  } catch {
    return null;
  }
}

function agrees(data: Buffer, magic: NonNullable<(typeof TYPES)[string]["magic"]>): boolean {
  switch (magic) {
    case "text":
      return plainText(data) !== null;
    case "pdf":
      return data.subarray(0, 1_024).includes("%PDF-");
    case "png":
      return data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
    case "jpeg":
      return data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
    case "webp":
      return data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP";
    case "zip":
      return data.subarray(0, 4).equals(Buffer.from("504b0304", "hex"));
  }
}

export function mediaTypeOf(name: string, data: Buffer): string {
  const known = TYPES[extname(name).toLowerCase()];
  return known && (!known.magic || agrees(data, known.magic)) ? known.type : UNKNOWN_TYPE;
}

/** Types whose bytes are readable text. */
export const isTextType = (type: string) =>
  type.startsWith("text/") || type === "application/json" || type === "application/xml" || type === "image/svg+xml";
