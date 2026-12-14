import { describe, expect, it } from "vitest";
import { documentRange } from "../chat-document-tools";
import { generateChatFile } from "../chat-file-generation";
import { exactEdit } from "./workspace";
import { digest } from "./store";
import { verifyTaskFiles } from "./verify-files";

describe("immutable file edits", () => {
  it("preserves literal replacement tokens, punctuation and line breaks outside the exact span", () => {
    expect(
      exactEdit("one\r\ntwo\nthree", { find: "two", replace: "$& $1 $'" }),
    ).toEqual({ offset: 5, text: "one\r\n$& $1 $'\nthree" });
    expect(exactEdit("aaaa", { find: "aa", replace: "b" })).toBeNull();
    expect(exactEdit("aaaa", { find: "aa", replace: "b", offset: 1 })).toEqual({
      offset: 1,
      text: "aba",
    });
  });
  it("rejects non-unique, missing, invalid, unchanged, control or overly long edits", () => {
    for (const patch of [
      { find: "a", replace: "X" },
      { find: "ab", replace: "Y", offset: 1 },
      { find: "absent", replace: "X" },
      { find: "ab", replace: "ab" },
      { find: "", replace: "new" },
      { find: "ab", replace: "a\0b" },
      { find: "ab", replace: "\ud800" },
      { find: "ab", replace: "\u001b[31m" },
      { find: "ab", replace: "x".repeat(200_000) },
      { find: "aba", replace: "" },
    ])
      expect(exactEdit("aba", patch)).toBeNull();
  });
  it("round-trips all character windows without splitting emoji", () => {
    const text = "x".repeat(11999) + "😀tail";
    const a = documentRange(text, 0);
    const b = documentRange(text, a.nextOffset!);
    expect(a.nextOffset).toBe(11999);
    expect(a.text + b.text).toBe(text);
    expect(b.nextOffset).toBeNull();
    for (const [offset, size] of [
      [12000, 2],
      [-1, 1],
      [0, 0],
      [0, 12_001],
      [11999, 1],
      [text.length + 1, 2],
    ] as const)
      expect(() => documentRange(text, offset, size)).toThrow(RangeError);
  });
  it("reopens bounded Markdown from bytes, excluding hostile binary data", async () => {
    const file = await generateChatFile({
      name: "notes.md",
      content: "# Prior\n" + "Z".repeat(155000) + "\nLast line",
      format: "md",
      workspaceText: true,
    });
    async function open(data: Buffer) {
      return verifyTaskFiles({
        request: "Write a Markdown file.",
        answer: "Done.",
        sources: [],
        files: [
          {
            ...file,
            fileId: file.id,
            revision: 1,
            data,
            digest: digest(data),
            size: data.length,
          },
        ],
      });
    }
    const valid = await open(Buffer.from(file.data, "base64"));
    expect(valid.failures).toEqual([]);
    expect(valid.opened[0]?.text).toBe(file.text);
    for (const bytes of [
      Buffer.from("PK\x03\x04archive"),
      Buffer.from("%PDF-1.0"),
      Buffer.from("invalid\0"),
      Buffer.from([255]),
      Buffer.alloc(200001, 65),
    ])
      expect((await open(bytes)).failures.length).toBeGreaterThan(0);
  });
});
