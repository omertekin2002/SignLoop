import { z } from "zod";
import {
  isQuotable,
  MAX_EVIDENCE_QUOTE,
  SOURCE_PAGE_SIZE,
  type AnalysisCoverage,
  type SegmentLabel,
  type SourceCitation,
  type SourceIdentity,
  type SourcePage,
} from "@/lib/source-citation-types";

// The checks the browser uses, without zod, live in `lib/source-citation-types.ts`; every name it
// exports is exported here too, so server code keeps one import for the schemas and the checks.
export {
  citationForReport,
  createQuoteMatcher,
  isSourceRevision,
  JURISDICTION_CITATION,
  MAX_EVIDENCE_QUOTE,
  normalizeQuotation,
  NOTICE_CITATION,
  parseSourceCitation,
  parseSourceIdentity,
  parseSourcePage,
  PAYMENT_CITATION,
  RENEWAL_CITATION,
  SOURCE_PAGE_SIZE,
  TERM_CITATION,
  type AnalysisCoverage,
  type CitationRef,
  type SegmentLabel,
  type SourceCitation,
  type SourceIdentity,
  type SourcePage,
} from "@/lib/source-citation-types";

/**
 * Code points one analysis call reads. A longer contract is split into consecutive sections of at
 * most this length that together cover the whole text; each is analysed separately and the
 * results are merged (analyzeText in lib/analysis.ts).
 */
export const CONTRACT_ANALYSIS_LIMIT = 15000;
// One analysis is admitted and charged as one request, so it makes at most this many section calls
// plus one merge call however long the contract is (a 2,000,000-character upload would otherwise
// be over 130 sections). At SECTION_CONCURRENCY (lib/analysis.ts) calls at a time this is about
// what the section deadline leaves room for. Later sections are named in a coverage notice.
export const MAX_ANALYSED_SECTIONS = 16;
/** Shorter passages, such as a section heading, join the passage that follows them. */
const PASSAGE_MIN_LENGTH = 80;
export const SegmentLabelSchema = z.custom<SegmentLabel>(
  (value) =>
    typeof value === "string" && /^(?:full|section-[1-9]\d*)$/.test(value),
);
export const sectionLabel = (index: number): SegmentLabel =>
  `section-${index + 1}`;
export const SourceRevisionSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const SourceIdentitySchema = z.object({
  contract_id: z.string().uuid(),
  revision: SourceRevisionSchema,
  index_unit: z.literal("unicode-code-points"),
});
export const CitationSchema = SourceIdentitySchema.extend({
  status: z.literal("verified"),
  quote: z
    .string()
    .min(1)
    .max(MAX_EVIDENCE_QUOTE * 2),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
}).refine(
  (value) =>
    value.quote.trim().length > 0 &&
    value.end > value.start &&
    value.end - value.start === Array.from(value.quote).length &&
    value.end - value.start <= MAX_EVIDENCE_QUOTE,
);

// Only this proposal is requested from the model. Identity, revision, and offsets are server-owned.
export const EvidenceProposalSchema = z.object({
  quote: z
    .string()
    .min(1)
    .max(MAX_EVIDENCE_QUOTE * 2),
  segment: SegmentLabelSchema,
});
export type ContractSegment = {
  label: SegmentLabel;
  start: number;
  end: number;
  text: string;
};

/** Unicode code points throughout, matching PostgreSQL substring/char_length (not JS UTF-16). */
export function contractAnalysisSegments(text: string): ContractSegment[] {
  const chars = Array.from(text);
  if (chars.length <= CONTRACT_ANALYSIS_LIMIT)
    return [{ label: "full", start: 0, end: chars.length, text }];
  // Each passage fits the limit, so packing whole passages greedily covers the text with no gaps.
  const sections: Passage[] = [];
  for (const passage of splitPassages(chars, CONTRACT_ANALYSIS_LIMIT)) {
    const current = sections.at(-1);
    if (current && passage.end - current.start <= CONTRACT_ANALYSIS_LIMIT)
      current.end = passage.end;
    else sections.push({ ...passage });
  }
  return sections.map(({ start, end }, index) => ({
    label: sectionLabel(index),
    start,
    end,
    text: chars.slice(start, end).join(""),
  }));
}

export function analysisCoverageOf(
  segments: readonly Pick<ContractSegment, "start" | "end">[],
): AnalysisCoverage {
  const analysedSectionCount = Math.min(segments.length, MAX_ANALYSED_SECTIONS);
  return {
    characterCount: segments.at(-1)?.end ?? 0,
    sectionCount: segments.length,
    analysedSectionCount,
    uncoveredFrom: segments[analysedSectionCount]?.start ?? null,
  };
}

/**
 * Coverage for a contract of `characterCount` code points. A contract within
 * CONTRACT_ANALYSIS_LIMIT is always one section, so `loadText` is called only for a longer one.
 */
export async function contractAnalysisCoverage(
  characterCount: number,
  loadText: () => string | Promise<string>,
): Promise<AnalysisCoverage> {
  if (characterCount <= CONTRACT_ANALYSIS_LIMIT)
    return analysisCoverageOf([{ start: 0, end: characterCount }]);
  return analysisCoverageOf(contractAnalysisSegments(await loadText()));
}

type Passage = { start: number; end: number };

const NUMBERED_CLAUSE = /^[ \t]*\d{1,3}(?:\.\d{1,3})*\.?[ \t]/;

/**
 * Splits chars into consecutive passages that together cover it. A passage starts at a line that
 * opens a numbered clause ("9.", "9.1") or follows a blank line. A passage shorter than
 * PASSAGE_MIN_LENGTH joins the next one, and one longer than maxLength is cut.
 */
function splitPassages(chars: readonly string[], maxLength: number): Passage[] {
  const to = chars.length;
  const starts = [0];
  let previousBlank = false;
  for (let lineStart = 0; lineStart < to;) {
    const newline = chars.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? to : newline + 1;
    const line = chars.slice(lineStart, lineEnd).join("");
    const blank = !line.trim();
    if (
      lineStart > 0 &&
      !blank &&
      (previousBlank || NUMBERED_CLAUSE.test(line))
    )
      starts.push(lineStart);
    previousBlank = blank;
    lineStart = lineEnd;
  }
  const blocks = starts.map((start, index) => ({
    start,
    end: starts[index + 1] ?? to,
  }));
  const merged: Passage[] = [];
  let pending: Passage | null = null;
  for (const block of blocks) {
    const current: Passage = pending
      ? { start: pending.start, end: block.end }
      : block;
    pending = current.end - current.start < PASSAGE_MIN_LENGTH ? current : null;
    if (!pending) merged.push(current);
  }
  if (pending) merged.push(pending);
  return merged.flatMap((passage) => capPassage(chars, passage, maxLength));
}

/** Cuts an over-long passage at its last line break, else last space, before the cap. */
function capPassage(
  chars: readonly string[],
  passage: Passage,
  maxLength: number,
): Passage[] {
  const pieces: Passage[] = [];
  let { start } = passage;
  while (passage.end - start > maxLength) {
    const limit = start + maxLength;
    const window = chars.slice(start, limit);
    const breakAt = [window.lastIndexOf("\n"), window.lastIndexOf(" ")].find(
      (at) => at >= maxLength / 2,
    );
    const end = breakAt === undefined ? limit : start + breakAt + 1;
    pieces.push({ start, end });
    start = end;
  }
  pieces.push({ start, end: passage.end });
  return pieces;
}

export function verifyQuote(
  proposal: unknown,
  segments: readonly ContractSegment[],
): { quote: string; start: number; end: number } | null {
  const parsed = EvidenceProposalSchema.safeParse(proposal);
  if (!parsed.success) return null;
  const { quote, segment: label } = parsed.data;
  const length = Array.from(quote).length;
  if (!isQuotable(quote)) return null;
  const segment = segments.find((part) => part.label === label);
  if (!segment) return null;
  const at = segment.text.indexOf(quote);
  // An overlapping duplicate is still ambiguous. Never guess which occurrence the model meant.
  if (at < 0 || segment.text.indexOf(quote, at + 1) >= 0) return null;
  const prefix = segment.text.slice(0, at);
  // A quotation cannot start/end inside a surrogate pair.
  const start = segment.start + Array.from(prefix).length;
  const end = start + length;
  if (
    Array.from(segment.text)
      .slice(start - segment.start, end - segment.start)
      .join("") !== quote
  )
    return null;
  return { quote, start, end };
}

export const SourcePageSchema = z.object({
  contractId: z.string().uuid(),
  revision: SourceRevisionSchema,
  text: z.string().max(SOURCE_PAGE_SIZE * 2),
  offset: z.number().int().nonnegative(),
  totalCharacters: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  previousOffset: z.number().int().nonnegative().nullable(),
  extractionWarning: z.string().nullable(),
  highlight: CitationSchema.nullable(),
});

// The zod-free types are exactly the shapes the schemas parse to; this fails to compile otherwise.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type SourceSchemasMatchTypes = [
  Assert<Same<z.infer<typeof SourceIdentitySchema>, SourceIdentity>>,
  Assert<Same<z.infer<typeof CitationSchema>, SourceCitation>>,
  Assert<Same<z.infer<typeof SourcePageSchema>, SourcePage>>,
];
