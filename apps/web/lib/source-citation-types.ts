// Zod-free: the browser reads verified quotations with these checks, so the contract, sample and
// dashboard pages never bundle zod. `lib/source-citations.ts` keeps the zod schemas the server
// composes and re-exports everything here; `lib/source-citation-types.test.ts` checks that each
// check here accepts and rejects exactly what its zod schema does.
import {
  isListedCitationRef,
  storedListedCitation,
  type ListedCitationRef,
} from "@/lib/listed-citations";
import {
  isKeyDateCitationRef,
  storedKeyDateCitation,
  type KeyDateCitationRef,
} from "@/lib/key-date-citations";
import {
  isProjectDifferenceCitationRef,
  storedProjectDifferenceCitation,
  type ProjectDifferenceCitationRef,
} from "@/lib/project-difference-citations";

export const SOURCE_PAGE_SIZE = 6000;
export const MAX_EVIDENCE_QUOTE = 2000;

/** "full" for a contract within CONTRACT_ANALYSIS_LIMIT, otherwise "section-1" to "section-N". */
export type SegmentLabel = "full" | `section-${number}`;

/**
 * How much of a contract one analysis reads, without any of its text: the contract detail page
 * shows it before analysis, and analyzeText uses the same count, so the two cannot disagree.
 * Offsets are Unicode code points; uncoveredFrom is where the unanalysed text starts, or null.
 */
export type AnalysisCoverage = {
  characterCount: number;
  sectionCount: number;
  analysedSectionCount: number;
  uncoveredFrom: number | null;
};

export type SourceIdentity = {
  contract_id: string;
  revision: string;
  index_unit: "unicode-code-points";
};

export type SourceCitation = SourceIdentity & {
  status: "verified";
  quote: string;
  start: number;
  end: number;
};

export type SourcePage = {
  contractId: string;
  revision: string;
  text: string;
  offset: number;
  totalCharacters: number;
  nextOffset: number | null;
  previousOffset: number | null;
  extractionWarning: string | null;
  highlight: SourceCitation | null;
};

// zod 4's `z.string().uuid()`: an RFC 9562 UUID (versions 1 to 8), or the nil or max UUID.
const UUID =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const SOURCE_REVISION = /^sha256:[a-f0-9]{64}$/;

// zod's object check: anything but null and arrays, read through the prototype chain as zod reads it.
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isUuid = (value: unknown): value is string =>
  typeof value === "string" && UUID.test(value);
// zod 4's `z.number().int()`: a safe integer.
const isNonNegativeInt = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const isPositiveInt = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;

/** `SourceRevisionSchema`'s check: a `sha256:` revision of 64 lowercase hex digits. */
export function isSourceRevision(value: unknown): value is string {
  return typeof value === "string" && SOURCE_REVISION.test(value);
}

/** `SourceIdentitySchema.safeParse(value).data`: the identity with only its own keys, or null. */
export function parseSourceIdentity(value: unknown): SourceIdentity | null {
  if (!isObject(value)) return null;
  const { contract_id, revision, index_unit } = value;
  if (!isUuid(contract_id) || !isSourceRevision(revision) || index_unit !== "unicode-code-points")
    return null;
  return { contract_id, revision, index_unit };
}

/** `CitationSchema.safeParse(value).data`: a verified citation with only its own keys, or null. */
export function parseSourceCitation(value: unknown): SourceCitation | null {
  const identity = parseSourceIdentity(value);
  if (!identity) return null;
  const { status, quote, start, end } = value as Record<string, unknown>;
  if (
    status !== "verified" ||
    typeof quote !== "string" ||
    quote.length < 1 ||
    quote.length > MAX_EVIDENCE_QUOTE * 2 ||
    !isNonNegativeInt(start) ||
    !isPositiveInt(end)
  )
    return null;
  if (
    !(
      quote.trim().length > 0 &&
      end > start &&
      end - start === Array.from(quote).length &&
      end - start <= MAX_EVIDENCE_QUOTE
    )
  )
    return null;
  return { ...identity, status, quote, start, end };
}

/** `SourcePageSchema.safeParse(value).data`: one page of the source route's answer, or null. */
export function parseSourcePage(value: unknown): SourcePage | null {
  if (!isObject(value)) return null;
  const {
    contractId,
    revision,
    text,
    offset,
    totalCharacters,
    nextOffset,
    previousOffset,
    extractionWarning,
    highlight,
  } = value;
  if (
    !isUuid(contractId) ||
    !isSourceRevision(revision) ||
    typeof text !== "string" ||
    text.length > SOURCE_PAGE_SIZE * 2 ||
    !isNonNegativeInt(offset) ||
    !isNonNegativeInt(totalCharacters) ||
    (nextOffset !== null && !isNonNegativeInt(nextOffset)) ||
    (previousOffset !== null && !isNonNegativeInt(previousOffset)) ||
    (extractionWarning !== null && typeof extractionWarning !== "string")
  )
    return null;
  const parsedHighlight = highlight === null ? null : parseSourceCitation(highlight);
  if (highlight !== null && !parsedHighlight) return null;
  return {
    contractId,
    revision,
    text,
    offset,
    totalCharacters,
    nextOffset,
    previousOffset,
    extractionWarning,
    highlight: parsedHighlight,
  };
}

/** A quotation either check accepts: some non-space text, at most MAX_EVIDENCE_QUOTE code points. */
export function isQuotable(quote: string): boolean {
  return Boolean(quote.trim()) && Array.from(quote).length <= MAX_EVIDENCE_QUOTE;
}

// A lone surrogate could match half of a pair, so a quotation holding one is never found.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const DIGIT_CHAR = /\p{N}/u;
const ATTACHED_SIGN = /[-+−]/;
const ATTACHED_NUMBER_PREFIX = /(?:[-+−.]|(?:\p{N}|[-+−]),)$/u;
const NUMBER_SEP_DIGIT = /^[.,]\p{N}/u;
const DIGIT_NUMBER_SEP = /\p{N}[.,]$/u;

/** True when a match does not start or end inside a word or number (e.g. "0" in "30", "5%" in "−5%" or ".5%", ".5%" in "1.5%" or "−.5%", "200" in "1,200"). */
function atQuotationBoundary(
  haystack: string,
  start: number,
  end: number,
  needle: string,
  first: string,
  last: string,
): boolean {
  if (start > 0) {
    const before = haystack.slice(Math.max(0, start - 3), start);
    const prev = Array.from(before).at(-1);
    if (WORD_CHAR.test(first)) {
      if (prev && WORD_CHAR.test(prev)) return false;
      if (DIGIT_CHAR.test(first) && ATTACHED_NUMBER_PREFIX.test(before)) {
        return false;
      }
    } else if (
      NUMBER_SEP_DIGIT.test(needle) &&
      prev &&
      (DIGIT_CHAR.test(prev) || ATTACHED_SIGN.test(prev))
    ) {
      return false;
    }
  }
  if (end < haystack.length) {
    const after = haystack.slice(end, end + 3);
    const next = Array.from(after)[0];
    if (WORD_CHAR.test(last)) {
      if (next && WORD_CHAR.test(next)) return false;
      if (DIGIT_CHAR.test(last) && NUMBER_SEP_DIGIT.test(after)) return false;
    } else if (DIGIT_NUMBER_SEP.test(needle) && next && DIGIT_CHAR.test(next)) {
      return false;
    }
  }
  return true;
}

/**
 * The only differences the whole-text check forgives, applied alike to both sides: every run of
 * whitespace becomes one space, and curly double and single quotation marks and apostrophes become
 * straight ones. Nothing fuzzier.
 */
export function normalizeQuotation(text: string): string {
  return text
    .replace(/[“”„‟]/g, '"')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/\s+/g, " ");
}

/**
 * verifyQuote's exact match over the whole text rather than one labelled segment, for checking
 * where a quotation came from rather than where it sits: a quotation that appears more than once
 * still matches, as long as an occurrence sits on word and number boundaries (so "0 days" never
 * matches "30 days"). The text is normalised once, so one matcher can check many quotations. A
 * well-formed quotation can only match whole code points, so this agrees with a code-point search.
 */
export function createQuoteMatcher(text: string): (quote: string) => boolean {
  const haystack = normalizeQuotation(text);
  return (quote) => {
    const needle = normalizeQuotation(quote).trim();
    if (!isQuotable(needle) || LONE_SURROGATE.test(needle)) return false;
    const chars = Array.from(needle);
    const first = chars[0]!;
    const last = chars.at(-1)!;
    let at = haystack.indexOf(needle);
    while (at >= 0) {
      if (
        atQuotationBoundary(haystack, at, at + needle.length, needle, first, last)
      ) {
        return true;
      }
      at = haystack.indexOf(needle, at + 1);
    }
    return false;
  };
}

/**
 * A cited passage in a stored report: a red flag by index, the jurisdiction proposal, the
 * cancellation notice period, renewal, the payment amount and frequency, the term, or a cancellation
 * penalty, an extra fee, an obligation or an exit right by its index in the stored `penalties`
 * (`penalty-<n>`), `fees` (`fee-<n>`), `obligations` (`obligation-<n>`) or `exit_rights`
 * (`exit-right-<n>`), a key date by its index in the stored `key_dates` (`key-date-<n>`), or the
 * contract quotation of a project difference by its index in the stored `project_differences`
 * (`project-difference-<n>`; never its project quotation).
 */
export type CitationRef =
  | number
  | "jurisdiction"
  | "notice"
  | "renewal"
  | "payment"
  | "term"
  | ListedCitationRef
  | KeyDateCitationRef
  | ProjectDifferenceCitationRef;
export const JURISDICTION_CITATION = "jurisdiction";
export const NOTICE_CITATION = "notice";
export const RENEWAL_CITATION = "renewal";
export const PAYMENT_CITATION = "payment";
export const TERM_CITATION = "term";

function storedCitation(report: Record<string, unknown>, ref: CitationRef): unknown {
  const field = (value: unknown, key: string) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)[key]
      : null;
  if (ref === JURISDICTION_CITATION)
    return field(report.proposed_jurisdiction, "citation");
  if (ref === NOTICE_CITATION)
    return field(field(report.summary, "cancellation"), "notice_citation");
  if (ref === RENEWAL_CITATION)
    return field(field(report.summary, "renewal"), "renewal_citation");
  if (ref === PAYMENT_CITATION)
    return field(field(report.summary, "payments"), "payment_citation");
  if (ref === TERM_CITATION)
    return field(field(report.summary, "term"), "term_citation");
  if (isListedCitationRef(ref)) return storedListedCitation(report, ref);
  if (isKeyDateCitationRef(ref)) return storedKeyDateCitation(report, ref);
  if (isProjectDifferenceCitationRef(ref))
    return storedProjectDifferenceCitation(report, ref);
  return Array.isArray(report.red_flags)
    ? field(report.red_flags[ref], "citation")
    : null;
}

function checkedCitation(
  source: unknown,
  stored: unknown,
  contractId: string,
): SourceCitation | null {
  const identity = parseSourceIdentity(source);
  const citation = parseSourceCitation(stored);
  if (
    !identity ||
    !citation ||
    identity.contract_id.toLowerCase() !== contractId.toLowerCase() ||
    citation.contract_id.toLowerCase() !== contractId.toLowerCase() ||
    identity.revision !== citation.revision
  )
    return null;
  return citation;
}

type CheckedCitation = { source: unknown; stored: unknown; citation: SourceCitation | null };

/**
 * Checked citations per report object, by contract and reference. A page renders the same report
 * many times and each section looks its quotations up again, so each is checked once. An entry is
 * reused only while the report still holds the very same `source` and citation values it was
 * checked against; a report given new values is checked again.
 */
const checkedCitations = new WeakMap<object, Map<string, CheckedCitation>>();

/**
 * The verified citation `ref` names in a stored report, or null: the report's own source identity
 * and the citation must both be well formed, name `contractId`, and share one revision.
 */
export function citationForReport(
  result: unknown,
  contractId: string,
  ref: CitationRef,
): SourceCitation | null {
  if (!result || typeof result !== "object") return null;
  const report = result as Record<string, unknown>;
  const source = report.source;
  const stored = storedCitation(report, ref);
  const key = `${contractId}\u0000${typeof ref}\u0000${String(ref)}`;
  let checked = checkedCitations.get(report);
  const hit = checked?.get(key);
  if (hit && hit.source === source && hit.stored === stored) return hit.citation;
  const citation = checkedCitation(source, stored, contractId);
  if (!checked) {
    checked = new Map();
    checkedCitations.set(report, checked);
  }
  checked.set(key, { source, stored, citation });
  return citation;
}
