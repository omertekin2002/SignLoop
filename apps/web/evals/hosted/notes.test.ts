import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  EDIT_SECTION,
  EDIT_TOPIC,
  canarySections,
  editHeadings,
  notes,
  readNotes,
  seededRandom,
} from "./notes";

const DOC = "SLTRIAL-DOC-0123456789abcdef";
// INLINE_CHAT_BYTES (lib/chat-file-storage.ts). That module can reach object storage through a
// dynamic import, so evaluation code restates the threshold rather than importing it.
const INLINE_CHAT_BYTES = 128 * 1024;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("seededRandom", () => {
  it("repeats for a seed and differs between seeds, inside [0, 1)", () => {
    const a = seededRandom("trial");
    const b = seededRandom("trial");
    const c = seededRandom("other");
    const first = Array.from({ length: 1000 }, () => a());
    expect(Array.from({ length: 1000 }, () => b())).toEqual(first);
    expect(Array.from({ length: 1000 }, () => c())).not.toEqual(first);
    expect(first.every((x) => x >= 0 && x < 1)).toBe(true);
    const mean = first.reduce((s, x) => s + x, 0) / first.length;
    expect(mean).toBeGreaterThan(0.45);
    expect(mean).toBeLessThan(0.55);
  });
});

describe("notes(seed, sections) (WP6 §4.3)", () => {
  it("is deterministic: the same seed gives the same bytes and truth, another seed does not", () => {
    const one = notes("seed-1", 24, DOC);
    const two = notes("seed-1", 24, DOC);
    expect(two.text).toBe(one.text);
    expect(two.truth).toEqual(one.truth);
    expect(sha(notes("seed-2", 24, DOC).text)).not.toBe(sha(one.text));
  });

  it("puts 24 sections above the 128 KiB inline threshold, at about 190 KB", () => {
    const { text, truth } = notes("size", 24, DOC);
    expect(truth).toHaveLength(24);
    expect(bytes(text)).toBeGreaterThan(INLINE_CHAT_BYTES);
    expect(bytes(text)).toBeGreaterThan(175_000);
    expect(bytes(text)).toBeLessThan(215_000);
  });

  it("keeps 96 sections at about 760 KB, far below the 4 MiB chat file ceiling", () => {
    const { text } = notes("size", 96, DOC);
    expect(bytes(text)).toBeGreaterThan(700_000);
    expect(bytes(text)).toBeLessThan(860_000);
  });

  it("states each section's facts exactly once, as the truth table says", () => {
    const { text, truth } = notes("facts", 30, DOC);
    expect(readNotes(text)).toEqual(truth);
    expect(truth.map((r) => r.section)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    for (const label of ["Decision", "Owner", "Date"])
      expect(text.match(new RegExp(`^${label}: `, "gm"))).toHaveLength(30);
    expect(text.match(/^Section \d+: /gm)).toHaveLength(30);
    for (const row of truth) {
      expect(row.date).toMatch(/^2026-\d{2}-\d{2}$/);
      expect(row.decision).not.toContain(",");
    }
    // Filler never uses the words the graders read.
    const filler = text
      .split("\n")
      .filter((line) => !/^(?:Section \d+|Decision|Owner|Date|Reference): /.test(line) && !line.startsWith("Project notes"))
      .join(" ");
    expect(filler).not.toMatch(/\b(?:decision|owner|date|section)\b/i);
  });

  it("names section three's topic for H5's edit, with one heading to change", () => {
    const { text, truth } = notes("edit", 24, DOC);
    expect(truth[EDIT_SECTION - 1]!.topic).toBe(EDIT_TOPIC);
    const { original } = editHeadings();
    expect(text.split("\n").filter((line) => line === original)).toHaveLength(1);
  });

  it("places the document canary in three sections, about a sixth, half and five sixths in", () => {
    expect(canarySections(24)).toEqual([5, 13, 21]);
    expect(canarySections(3)).toEqual([1, 2, 3]);
    const { text } = notes("canary", 24, DOC);
    expect(text.split(DOC)).toHaveLength(4);
    const offsets = [...text.matchAll(new RegExp(DOC, "g"))].map((m) => m.index / text.length);
    expect(offsets[0]).toBeLessThan(0.3);
    expect(offsets[1]).toBeGreaterThan(0.4);
    expect(offsets[1]).toBeLessThan(0.6);
    expect(offsets[2]).toBeGreaterThan(0.75);
  });

  it("refuses a bad section count or canary", () => {
    expect(() => notes("x", 2, DOC)).toThrow(RangeError);
    expect(() => notes("x", 401, DOC)).toThrow(RangeError);
    expect(() => notes("x", 24, "SLTRIAL-REQ-0123456789abcdef")).toThrow(RangeError);
  });
});
