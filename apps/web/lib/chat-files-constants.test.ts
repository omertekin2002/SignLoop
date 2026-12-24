import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as constants from "./chat-files-constants";
import * as shared from "./chat-files-shared";

const ID = "11111111-1111-4111-8111-111111111111";
const THREAD = "22222222-2222-4222-8222-222222222222";
const PDF = constants.CHAT_FILE_TYPES.pdf;

const base = { id: ID, name: "brief.pdf", mediaType: PDF, size: 10 };
const image = {
  id: ID,
  name: "photo.png",
  mediaType: "image/png",
  size: 3,
  data: "AAAA",
};
const document = { ...base, text: "Hello" };

/** Inputs that probe each rule the zod schemas enforce. */
const items: unknown[] = [
  base,
  { ...base, extra: "stripped" },
  { ...base, url: `/api/chat/threads/${THREAD}/files/${ID}` },
  { ...base, url: "/elsewhere" },
  { ...base, url: `/api/chat/threads/${THREAD}/files/${THREAD}` },
  { ...base, url: `/api/chat/threads/${"-".repeat(36)}/files/${ID}` },
  { ...base, mediaType: "text/markdown", name: "notes.md", text: "# Heading" },
  { ...base, url: undefined, warning: undefined },
  { ...base, url: null },
  { ...base, warning: "Large file" },
  { ...base, warning: "w".repeat(2000) },
  { ...base, warning: "w".repeat(2001) },
  { ...base, id: "not-a-uuid" },
  { ...base, id: "00000000-0000-0000-0000-000000000000" },
  { ...base, id: "11111111-1111-9111-8111-111111111111" },
  { ...base, name: "" },
  { ...base, name: "n".repeat(180) },
  { ...base, name: "n".repeat(181) },
  { ...base, mediaType: "image/gif" },
  { ...base, mediaType: "image/webp" },
  { ...base, size: 0 },
  { ...base, size: 1.5 },
  { ...base, size: Number.NaN },
  { ...base, size: Number.POSITIVE_INFINITY },
  { ...base, size: 4 * 1024 * 1024 },
  { ...base, size: 4 * 1024 * 1024 + 1 },
  { ...base, size: "10" },
  document,
  { ...document, text: "" },
  { ...document, text: "t".repeat(constants.MAX_CHAT_FILE_TEXT + 1) },
  { ...document, url: `/api/chat/threads/${THREAD}/files/${ID}` },
  { ...document, mediaType: "image/png" },
  image,
  { ...image, data: "AAA" },
  { ...image, data: "AAAAAA==" },
  { ...image, data: "AAAAAAA=" },
  { ...image, data: "AAAAA===" },
  { ...image, data: "AA AA" },
  { ...image, size: constants.MAX_CHAT_IMAGE_BYTES + 1 },
  { ...image, mediaType: PDF },
  { ...base, version: 3, basedOn: 1, check: "checked" },
  { ...base, version: undefined, basedOn: undefined, check: undefined },
  { ...base, version: 0 },
  { ...base, version: "1" },
  { ...base, basedOn: 1.5 },
  { ...base, version: 1_000_001 },
  { ...base, check: "safe" },
  { ...base, mediaType: "text/html", name: "page.html" },
  { ...base, mediaType: "image/svg+xml", name: "logo.svg" },
  { ...base, data: "QUJD" },
  { ...base, data: "QUJD==" },
  { ...base, data: "" },
  { ...base, data: "QU=JD" },
  { ...base, data: 12 },
  null,
  [],
  "file",
  42,
];

const batches: unknown[] = [
  undefined,
  null,
  {},
  "x",
  [],
  ...items.map((item) => [item]),
  [base, document],
  [document, document, document, document],
  [document, document, document, document, document],
  [image, image, image, image, image],
  Array.from({ length: 8 }, () => base),
  Array.from({ length: 12 }, () => base),
  Array.from({ length: 13 }, () => base),
  [base, { ...base, size: 0 }],
];

describe("chat-files-constants parsers", () => {
  it("parse document batches exactly as the zod schema does", () => {
    for (const batch of batches)
      expect(constants.parseChatDocuments(batch)).toStrictEqual(
        shared.parseChatDocuments(batch),
      );
  });

  it("parse saved file descriptors exactly as the zod schema does", () => {
    for (const batch of batches)
      expect(constants.parseChatFileInfos(batch)).toStrictEqual(
        shared.parseChatFileInfos(batch),
      );
  });

  it("parse download descriptors exactly as the zod schema does", () => {
    for (const batch of batches)
      expect(constants.parseChatDownloads(batch)).toStrictEqual(
        shared.parseChatDownloads(batch),
      );
  });

  it("parse temporary uploads exactly as the zod union does", () => {
    for (const item of items) {
      const parsed = shared.chatUploadSchema.safeParse(item);
      expect(constants.parseChatUpload(item)).toStrictEqual(
        parsed.success ? parsed.data : null,
      );
    }
  });

  it("keeps the shared module's constants identical", () => {
    expect(shared.CHAT_FILE_ACCEPT).toBe(constants.CHAT_FILE_ACCEPT);
    expect(shared.CHAT_FILE_TYPES).toBe(constants.CHAT_FILE_TYPES);
    expect(shared.MAX_CHAT_IMAGE_BYTES).toBe(constants.MAX_CHAT_IMAGE_BYTES);
    expect(shared.savedChatFile).toBe(constants.savedChatFile);
    expect(shared.isChatImage).toBe(constants.isChatImage);
  });

  it("does not import zod", () => {
    const source = readFileSync(
      new URL("./chat-files-constants.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/from\s+["']zod/);
  });
});
