import { describe, expect, it } from "vitest";
import {
  CitationSchema,
  SourceIdentitySchema,
  SourcePageSchema,
  SourceRevisionSchema,
} from "@/lib/source-citations";
import {
  citationForReport,
  isSourceRevision,
  MAX_EVIDENCE_QUOTE,
  parseSourceCitation,
  parseSourceIdentity,
  parseSourcePage,
  SOURCE_PAGE_SIZE,
} from "@/lib/source-citation-types";

const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
const REVISION = `sha256:${"a".repeat(64)}`;
const IDENTITY = {
  contract_id: CONTRACT_ID,
  revision: REVISION,
  index_unit: "unicode-code-points",
};
const CITATION = { ...IDENTITY, status: "verified", quote: "shall renew", start: 10, end: 21 };
const PAGE = {
  contractId: CONTRACT_ID,
  revision: REVISION,
  text: "The agreement shall renew automatically.",
  offset: 0,
  totalCharacters: 40,
  nextOffset: null,
  previousOffset: null,
  extractionWarning: null,
  highlight: null,
};

const UUIDS: unknown[] = [
  CONTRACT_ID,
  CONTRACT_ID.toUpperCase(),
  "00000000-0000-0000-0000-000000000000",
  "ffffffff-ffff-ffff-ffff-ffffffffffff",
  "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
  // Version 0 and 9, and a variant outside 8 to b: not RFC UUIDs.
  "11111111-2222-0333-8444-555555555555",
  "11111111-2222-9333-8444-555555555555",
  "11111111-2222-4333-c444-555555555555",
  "11111111-2222-4333-8444-55555555555",
  ` ${CONTRACT_ID}`,
  `${CONTRACT_ID}\n`,
  "not-a-uuid",
  "",
  null,
  undefined,
  42,
];
const REVISIONS: unknown[] = [
  REVISION,
  `sha256:${"0123456789abcdef".repeat(4)}`,
  `sha256:${"A".repeat(64)}`,
  `sha256:${"a".repeat(63)}`,
  `sha256:${"a".repeat(65)}`,
  `sha1:${"a".repeat(64)}`,
  `${REVISION}\n`,
  "",
  null,
  ["sha256"],
];
const NUMBERS: unknown[] = [
  0,
  -0,
  1,
  21,
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER + 1,
  "10",
  null,
  undefined,
];
const QUOTES: unknown[] = [
  "shall renew",
  "",
  "   ",
  "😀 renew",
  "a".repeat(MAX_EVIDENCE_QUOTE),
  "a".repeat(MAX_EVIDENCE_QUOTE + 1),
  "a".repeat(MAX_EVIDENCE_QUOTE * 2 + 1),
  null,
  11,
];

/** The zod schema's verdict and output, and the zod-free check's, side by side. */
function agree<T>(
  schema: { safeParse: (value: unknown) => { success: boolean; data?: unknown } },
  check: (value: unknown) => T | null,
  value: unknown,
) {
  const zod = schema.safeParse(value);
  const plain = check(value);
  expect({ value, ok: plain !== null, data: plain ?? undefined }).toEqual({
    value,
    ok: zod.success,
    data: zod.success ? zod.data : undefined,
  });
}

describe("zod-free source checks", () => {
  it("accept and reject exactly the revisions SourceRevisionSchema does", () => {
    for (const value of REVISIONS) {
      expect(isSourceRevision(value)).toBe(SourceRevisionSchema.safeParse(value).success);
    }
  });

  it("parse source identities exactly as SourceIdentitySchema does, unknown keys dropped", () => {
    const values: unknown[] = [
      IDENTITY,
      { ...IDENTITY, extra: "dropped" },
      Object.assign(Object.create({ inherited: true }), IDENTITY),
      { ...IDENTITY, index_unit: "utf-16" },
      { contract_id: CONTRACT_ID, revision: REVISION },
      [],
      null,
      "identity",
      ...UUIDS.map((contract_id) => ({ ...IDENTITY, contract_id })),
      ...REVISIONS.map((revision) => ({ ...IDENTITY, revision })),
    ];
    for (const value of values) agree(SourceIdentitySchema, parseSourceIdentity, value);
  });

  it("parse citations exactly as CitationSchema does, refinement included", () => {
    const values: unknown[] = [
      CITATION,
      { ...CITATION, extra: "dropped" },
      { ...CITATION, status: "proposed" },
      { ...CITATION, contract_id: "nope" },
      { ...CITATION, end: 10 },
      { ...CITATION, end: 22 },
      // Code points, not UTF-16 units: one emoji, a space and five letters are seven.
      { ...CITATION, quote: "😀 renew", start: 0, end: 7 },
      { ...CITATION, quote: "😀 renew", start: 0, end: 8 },
      { ...CITATION, quote: "   ", start: 0, end: 3 },
      {
        ...CITATION,
        quote: "a".repeat(MAX_EVIDENCE_QUOTE),
        start: 0,
        end: MAX_EVIDENCE_QUOTE,
      },
      {
        ...CITATION,
        quote: "a".repeat(MAX_EVIDENCE_QUOTE + 1),
        start: 0,
        end: MAX_EVIDENCE_QUOTE + 1,
      },
      ...QUOTES.map((quote) => ({ ...CITATION, quote })),
      ...NUMBERS.map((start) => ({ ...CITATION, start })),
      ...NUMBERS.map((end) => ({ ...CITATION, start: 0, end })),
      ...UUIDS.map((contract_id) => ({ ...CITATION, contract_id })),
      ...REVISIONS.map((revision) => ({ ...CITATION, revision })),
      null,
      [CITATION],
    ];
    for (const value of values) agree(CitationSchema, parseSourceCitation, value);
  });

  it("parse source pages exactly as SourcePageSchema does", () => {
    const values: unknown[] = [
      PAGE,
      { ...PAGE, extra: true },
      { ...PAGE, highlight: CITATION },
      { ...PAGE, highlight: { ...CITATION, end: 99 } },
      { ...PAGE, highlight: undefined },
      { ...PAGE, extractionWarning: "Scanned." },
      { ...PAGE, extractionWarning: undefined },
      { ...PAGE, extractionWarning: 3 },
      { ...PAGE, text: "a".repeat(SOURCE_PAGE_SIZE * 2) },
      { ...PAGE, text: "a".repeat(SOURCE_PAGE_SIZE * 2 + 1) },
      { ...PAGE, text: null },
      ...NUMBERS.map((offset) => ({ ...PAGE, offset })),
      ...NUMBERS.map((totalCharacters) => ({ ...PAGE, totalCharacters })),
      ...NUMBERS.map((nextOffset) => ({ ...PAGE, nextOffset })),
      ...NUMBERS.map((previousOffset) => ({ ...PAGE, previousOffset })),
      ...UUIDS.map((contractId) => ({ ...PAGE, contractId })),
      ...REVISIONS.map((revision) => ({ ...PAGE, revision })),
      Object.fromEntries(Object.entries(PAGE).filter(([key]) => key !== "nextOffset")),
      null,
      [],
    ];
    for (const value of values) agree(SourcePageSchema, parseSourcePage, value);
  });
});

describe("citationForReport's per-report cache", () => {
  const report = () => ({
    source: { ...IDENTITY },
    red_flags: [{ citation: { ...CITATION } }],
  });

  it("checks a report's citation once and returns the same answer while it is unchanged", () => {
    const stored = report();
    const first = citationForReport(stored, CONTRACT_ID, 0);
    expect(first).toEqual(CITATION);
    expect(citationForReport(stored, CONTRACT_ID, 0)).toBe(first);
    // Another contract id is its own lookup.
    expect(citationForReport(stored, "22222222-3333-4444-8555-666666666666", 0)).toBeNull();
  });

  it("checks again once the report holds a different citation or source", () => {
    const stored = report();
    expect(citationForReport(stored, CONTRACT_ID, 0)).not.toBeNull();
    stored.red_flags[0]!.citation = { ...CITATION, end: 99 };
    expect(citationForReport(stored, CONTRACT_ID, 0)).toBeNull();
    stored.red_flags[0]!.citation = { ...CITATION };
    expect(citationForReport(stored, CONTRACT_ID, 0)).toEqual(CITATION);
    stored.source = { ...IDENTITY, revision: `sha256:${"b".repeat(64)}` };
    expect(citationForReport(stored, CONTRACT_ID, 0)).toBeNull();
  });
});

describe("citationForReport on project differences", () => {
  const difference = (extra: Record<string, unknown>) => ({
    topic: "Renewal",
    contract_says: "The contract renews automatically.",
    project_says: "The brief asks for a fixed term.",
    ...extra,
  });

  it("resolves a stored difference's contract quotation, never its project quotation", () => {
    const stored = {
      source: { ...IDENTITY },
      project_differences: [
        // A leftover proposal: no `project_citation`, so nothing to resolve.
        difference({ contract_citation: { ...CITATION } }),
        difference({
          contract_citation: { ...CITATION },
          project_citation: { document_id: "doc-1", title: "Client brief", quote: "A fixed term." },
        }),
      ],
    };
    expect(citationForReport(stored, CONTRACT_ID, "project-difference-1")).toEqual(CITATION);
    expect(citationForReport(stored, CONTRACT_ID, "project-difference-0")).toBeNull();
    expect(citationForReport(stored, CONTRACT_ID, "project-difference-2")).toBeNull();
  });
});
