import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { localSourcePage, sourceTextRevision } from "@/lib/local-source-page";
import { SOURCE_PAGE_SIZE, SourcePageSchema, type SourceCitation } from "@/lib/source-citations";

const CONTRACT_ID = "00000000-0000-4000-8000-000000000000";

function citationOf(text: string, quote: string, revision: string): SourceCitation {
  const chars = Array.from(text);
  const start = Array.from(text.slice(0, text.indexOf(quote))).length;
  const end = start + Array.from(quote).length;
  expect(chars.slice(start, end).join("")).toBe(quote);
  return {
    contract_id: CONTRACT_ID,
    revision,
    index_unit: "unicode-code-points",
    status: "verified",
    quote,
    start,
    end,
  };
}

describe("sourceTextRevision", () => {
  it("is sha256 of the UTF-8 text, as the database computes a contract's revision", async () => {
    const text = "Fees: 1,200 £ — monthly 🙂";
    expect(await sourceTextRevision(text)).toBe(
      `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`,
    );
  });
});

describe("localSourcePage", () => {
  it("pages a short text in one passage, in the route's shape", async () => {
    const text = "1. Services\nThe Provider will host the site.";
    const revision = await sourceTextRevision(text);
    const page = localSourcePage({ contractId: CONTRACT_ID, text, revision, offset: 0 });
    expect(SourcePageSchema.parse(page)).toEqual({
      contractId: CONTRACT_ID,
      revision,
      text,
      offset: 0,
      totalCharacters: Array.from(text).length,
      nextOffset: null,
      previousOffset: null,
      extractionWarning: null,
      highlight: null,
    });
  });

  it("pages a long text by code points, with previous and next offsets", async () => {
    const text = "🙂".repeat(SOURCE_PAGE_SIZE + 10);
    const revision = await sourceTextRevision(text);
    const first = localSourcePage({ contractId: CONTRACT_ID, text, revision, offset: 0 });
    expect(Array.from(first.text)).toHaveLength(SOURCE_PAGE_SIZE);
    expect(first).toMatchObject({ nextOffset: SOURCE_PAGE_SIZE, previousOffset: null });
    const second = localSourcePage({ contractId: CONTRACT_ID, text, revision, offset: SOURCE_PAGE_SIZE });
    expect(Array.from(second.text)).toHaveLength(10);
    expect(second).toMatchObject({ nextOffset: null, previousOffset: 0 });
    expect(() =>
      localSourcePage({ contractId: CONTRACT_ID, text, revision, offset: SOURCE_PAGE_SIZE + 10 }),
    ).toThrow("out of range");
  });

  it("highlights a citation whose quotation is the text between its offsets", async () => {
    const text = "Intro.\nThe Client will pay 1,200 GBP monthly.\nEnd.";
    const revision = await sourceTextRevision(text);
    const citation = citationOf(text, "The Client will pay 1,200 GBP monthly.", revision);
    const page = localSourcePage({
      contractId: CONTRACT_ID,
      text,
      revision,
      offset: 0,
      requestedRevision: revision,
      citation,
    });
    expect(page.highlight).toEqual(citation);
  });

  it("refuses a citation or a request for another revision of the text", async () => {
    const text = "Intro.\nThe Client will pay 1,200 GBP monthly.\nEnd.";
    const revision = await sourceTextRevision(text);
    const citation = citationOf(text, "The Client will pay 1,200 GBP monthly.", revision);
    const base = { contractId: CONTRACT_ID, text, revision, offset: 0 };
    expect(() => localSourcePage({ ...base, requestedRevision: "sha256:" + "0".repeat(64) })).toThrow(
      "Source changed",
    );
    expect(() =>
      localSourcePage({ ...base, citation: { ...citation, quote: "The Client will pay 9,999 GBP monthly." } }),
    ).toThrow("could not be verified");
    expect(() =>
      localSourcePage({ ...base, citation: { ...citation, revision: "sha256:" + "1".repeat(64) } }),
    ).toThrow("could not be verified");
  });
});
