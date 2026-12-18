import {
  extractQuotations,
  MAX_QUOTE_CHECKS,
  MIN_INLINE_QUOTE_WORDS,
  type ChatQuoteChecks,
} from "@/lib/chat-quote-checks";
import { checkReplyQuotations } from "@/lib/check-reply-quotations";
import type { ChatFocusContractRecord } from "@/lib/server-db";
import { MAX_EVIDENCE_QUOTE } from "@/lib/source-citation-types";
import { clip } from "./text";

/**
 * The final quotation check for a saved task about one contract. It runs the saved chat's own
 * check (checkReplyQuotations: every blockquote passage and every inline quotation of at least
 * MIN_INLINE_QUOTE_WORDS words, matched word for word against the contract's whole text) and turns
 * its result into a gate. A chat reply is saved whatever the check finds. A task answer is
 * rejected when any quotation is missing from the contract, cannot be checked, or was checked
 * against a different text revision from the one the task read. It is also rejected when the
 * owner asked for a quotation and none was verified, or asked for none and the answer quotes.
 * It makes no model call and reads the contract only when the answer quotes something.
 */

export type QuotationRule = "required" | "forbidden" | "optional";

export type TaskQuotationResult = {
  /** Present only when the answer quotes something and was checked at exactly `revision`. */
  checks: ChatQuoteChecks | null;
  /** One specific correction per problem; empty when the answer passes. */
  failures: string[];
};

// --- What the owner asked for -------------------------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const BLOCKQUOTE = /^(?:[ \t]*>[ \t]?)+/;

/** The owner's own instructions: quoted passages, blockquotes and code are material under
 * discussion, not instructions, so "what does "quote the price" mean?" asks for nothing. */
function ownerWording(request: string): string {
  let fence: string | null = null;
  const lines = request
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const match = FENCE.exec(line);
      if (fence !== null) {
        if (
          match &&
          match[1]![0] === fence[0] &&
          match[1]!.length >= fence.length &&
          !match[2]!.trim()
        )
          fence = null;
        return "";
      }
      if (match) {
        fence = match[1]!;
        return "";
      }
      return BLOCKQUOTE.test(line) ? "" : line;
    });
  return lines
    .join("\n")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/“[^“”\n]*”|"[^"\n]*"/g, " ");
}

// A word that negates what follows it in the same part of a sentence.
const NEGATION =
  /\b(?:no|not|never|without|avoid|stop|refrain|don['’]?t|doesn['’]?t|didn['’]?t|won['’]?t|can['’]?t|cannot|shouldn['’]?t|mustn['’]?t|needn['’]?t|isn['’]?t|aren['’]?t|wasn['’]?t)\b/i;
// Where a negation stops applying: "Don't quote the whole clause, just quote the notice period."
const SCOPE_BREAK =
  /[,:()]|\b(?:but|instead|rather|then|just|only|also|and|so)\b/i;
// A request that only applies when something exists or is possible: "Quote it if there is one."
const CONDITIONAL =
  /\b(?:if|unless|in case|where(?:ver)? (?:possible|relevant|applicable|available)|when(?:ever)? (?:possible|relevant|applicable|available)|as (?:needed|relevant|appropriate))\b/i;

const QUOTE_TARGET = String.raw`(?:me|us|back|it|them|this|that|these|those|each|every|all|any|anything|both|the|its|their|his|her|our|my|your|relevant|from|directly|exactly|verbatim|word|clauses?|sections?|articles?|paragraphs?|schedules?|annex|where|what|which|whichever|only|in|out|\d+)`;
const IMPERATIVE = String.raw`(?:^|[,(:]\s*|\b(?:please|kindly|and|then|also|you|to|must|should|always|just|only|still|now|again|first|but|or)\s+)`;
const NOUN_LEAD = String.raw`(?:include|includes|including|add|adding|give|giving|provide|providing|show|showing|list|with|use|using|by|want|need|needs|require|requires|requiring|cite|citing|attach|share|supply|back(?:ed)?\s+(?:\w+\s+){0,3}?up\s+with)`;
const QUOTE_ADJECTIVE = String.raw`(?:relevant|supporting|direct|exact|verbatim|precise|short|brief|key|actual|full|clear)`;
// "a quote for £2,000", "the quote from the supplier": a price quote, not a quotation.
const NOT_PRICE = String.raw`(?!\s+(?:for|of)\s+(?:[$£€¥]|\d)|\s+from\s+(?:the\s+|a\s+|an\s+|my\s+|our\s+|their\s+)?(?:vendors?|suppliers?|contractors?|builders?|sellers?|providers?|insurers?|compan(?:y|ies)|firms?|agenc(?:y|ies))\b)`;

/** Asking for the contract's own words. Each match is ignored when negated in its scope. */
const REQUIRE = new RegExp(
  [
    String.raw`${IMPERATIVE}quote\s+${QUOTE_TARGET}\b`,
    String.raw`(?:^|\b(?:please|kindly|and|then|also|you|to|must|should|always)\s+)quote\s*$`,
    String.raw`\bquoting\s+${QUOTE_TARGET}\b`,
    String.raw`\b${NOUN_LEAD}\s+(?:(?:me|us)\s+)?(?:(?:a|an|the|some|any|one|two|three|four|five|\d+)\s+)?(?:${QUOTE_ADJECTIVE}\s+)*(?:quotes?|quotations?)\b${NOT_PRICE}`,
    String.raw`\b(?:quote|copy|give|show|reproduce|paste|include|list|cite|provide|repeat|print|write|say|says|state|states)\b[^,]{0,60}?\b(?:verbatim|word[- ]for[- ]word)\b`,
    String.raw`\b(?:verbatim|word[- ]for[- ]word)\s+(?:quotes?|quotations?|text|wording|copy|extracts?|excerpts?)\b`,
    String.raw`\b(?:exact|precise|actual|literal|original)\s+(?:wording|words|language|text|phrasing|sentences?)\b`,
  ].join("|"),
  "gi",
);

const NO_QUOTE_OBJECT = String.raw`(?:\s+(?:it|them|this|that|anything|any\s+of\s+(?:it|them)|the\s+(?:contract|agreement|document|text|clauses?|wording)|from\s+(?:it|them|the\s+(?:contract|agreement|document|text))|directly|verbatim|word\s+for\s+word|at\s+all|please))*`;
const CLAUSE_END = String.raw`(?=\s*(?:$|[,:)]|\b(?:and|but|just|only|instead|thanks|thank\s+you|so|because|rather|simply|explain|summari[sz]e|paraphrase|describe|tell)\b))`;

/** Forbidding quotations outright. A narrower negation ("don't quote the whole clause", "no long
 * quotes") forbids nothing here; whether it was respected is the reviewer's question. */
const FORBID = new RegExp(
  String.raw`(?:\b(?:please\s+)?(?:do\s+not|don['’]?t|never|avoid|stop|refrain\s+from|must\s+not|mustn['’]t|should\s+not|shouldn['’]t|without)\s+(?:(?:use|using|include|including|add|adding|give|giving|put|putting)\s+)?(?:any\s+)?(?:direct(?:ly)?\s+|verbatim\s+)?(?:quot(?:e|es|ing|ations?)|quotation\s+marks)|\bno\s+(?:direct\s+|verbatim\s+|exact\s+)?(?:quotes|quotations|quoting|quotation\s+marks)|\b(?:i\s+)?(?:don['’]?t|do\s+not)\s+want\s+(?:any\s+)?(?:direct\s+|verbatim\s+)?(?:quotes|quotations)|\bparaphrase\s+only|\bonly\s+paraphrase|\b(?:quotes|quotations|quoting)\s+(?:are\s+|is\s+)?not\s+(?:allowed|permitted|wanted))${NO_QUOTE_OBJECT}${CLAUSE_END}`,
  "gi",
);

/** Releasing an earlier request without forbidding quotations: "No need to quote it." */
const WAIVE = new RegExp(
  String.raw`(?:\bno\s+need\s+(?:to|for)|\b(?:you\s+)?(?:don['’]?t|do\s+not|doesn['’]?t|does\s+not)\s+(?:need|have)\s+to|\bneedn['’]t|\bnot\s+necessary\s+to|\b(?:i\s+)?(?:don['’]?t|do\s+not)\s+need\s+(?:any\s+)?)\s*(?:(?:use|include|add|give)\s+(?:any\s+)?)?(?:direct(?:ly)?\s+|verbatim\s+)?(?:quot(?:e|es|ing|ations?)|cite)\b|\b(?:quotes|quotations|quoting)\s+(?:are\s+|is\s+)?(?:optional|not\s+(?:needed|necessary|required))\b`,
  "gi",
);

/**
 * Whether the owner's English request asks for the contract's own words, forbids quoting, or
 * leaves it open. Sentences are read in order and the last explicit instruction wins, so an owner
 * amendment (joined after the original by requestFor) can add, lift or forbid a quotation. A
 * conditional request ("quote it if there is one") lifts an earlier prohibition but never makes a
 * quotation mandatory, and a negated or merely scoped one ("don't quote the whole clause") decides
 * nothing. Ambiguous wording stays "optional": the reviewer judges it, and every quotation is
 * still checked word for word.
 */
export function quotationRule(request: string): QuotationRule {
  let rule: QuotationRule = "optional";
  for (const sentence of ownerWording(request).split(/(?:[!?;\n]|\.(?!\w))+/)) {
    const clause = sentence.trim();
    if (!clause) continue;
    const found: { at: number; rule: QuotationRule | "conditional" }[] = [];
    for (const match of clause.matchAll(WAIVE))
      found.push({ at: match.index, rule: "optional" });
    for (const match of clause.matchAll(FORBID))
      found.push({ at: match.index, rule: "forbidden" });
    for (const match of clause.matchAll(REQUIRE)) {
      const scope = clause.slice(0, match.index).split(SCOPE_BREAK).at(-1)!;
      if (NEGATION.test(scope)) continue;
      found.push({
        at: match.index,
        rule: CONDITIONAL.test(clause) ? "conditional" : "required",
      });
    }
    found.sort((a, b) => a.at - b.at);
    for (const item of found)
      rule =
        item.rule !== "conditional"
          ? item.rule
          : rule === "forbidden"
            ? "optional"
            : rule;
  }
  return rule;
}

// --- Passages too long to check -----------------------------------------------------------------

const LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+/;
const NEW_BLOCK =
  /^ {0,3}(?:[-*+][ \t]|\d{1,9}[.)][ \t]|#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$|<)/;
const BLANK_LINE = /\n[^\S\n]*\n/;

/**
 * Whether the answer holds a quoted passage longer than MAX_EVIDENCE_QUOTE, which
 * extractQuotations skips without a word. Passages are split as that extractor splits them
 * (blockquote paragraphs and list items, and inline quotations within one prose paragraph, fenced
 * code ignored), but measured before Markdown is rendered, so one just over the limit may count.
 */
function hasOversizedQuotation(markdown: string): boolean {
  let fence: string | null = null;
  const lines = markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const match = FENCE.exec(line);
      if (fence !== null) {
        if (
          match &&
          match[1]![0] === fence[0] &&
          match[1]!.length >= fence.length &&
          !match[2]!.trim()
        )
          fence = null;
        return "";
      }
      if (match && !(match[1]![0] === "`" && match[2]!.includes("`"))) {
        fence = match[1]!;
        return "";
      }
      return line;
    });
  const passages: string[] = [];
  let quoted: string[] = [];
  let prose: string[] = [];
  const endQuoted = () => {
    if (quoted.length) passages.push(quoted.join(" "));
    quoted = [];
  };
  const endProse = () => {
    for (const paragraph of prose.join("\n").split(BLANK_LINE))
      for (const match of paragraph
        .replace(/`[^`\n]*`/g, " ")
        .matchAll(/“([^“”]+)”|"([^"]+)"/g))
        passages.push(match[1] ?? match[2] ?? "");
    prose = [];
  };
  let inQuote = false;
  for (const line of lines) {
    if (BLOCKQUOTE.test(line)) {
      endProse();
      inQuote = true;
      const inner = line.replace(BLOCKQUOTE, "");
      if (!inner.trim()) endQuoted();
      else if (LIST_ITEM.test(inner)) {
        endQuoted();
        quoted.push(inner.replace(LIST_ITEM, ""));
      } else quoted.push(inner);
    } else if (
      inQuote &&
      quoted.length &&
      line.trim() &&
      !NEW_BLOCK.test(line)
    ) {
      quoted.push(line);
    } else {
      endQuoted();
      inQuote = false;
      prose.push(line);
    }
  }
  endQuoted();
  endProse();
  return passages.some(
    (passage) =>
      Array.from(passage.replace(/\s+/g, " ").trim()).length >
      MAX_EVIDENCE_QUOTE,
  );
}

// --- The gate -----------------------------------------------------------------------------------

/** The start of a quotation for feedback, cut at a word. Feedback is stored as JSONB, which
 * refuses NUL and lone surrogates. */
function shown(quote: string): string {
  let start = clip(quote, 64);
  if (start.length < quote.length) {
    const space = start.lastIndexOf(" ");
    start = `${space > 32 ? start.slice(0, space) : start}…`;
  }
  return start.replace(/\0/g, "").replace(/\p{Cs}/gu, "�");
}

export const QUOTE_FAILURES = {
  unchecked:
    "The answer's quotations could not be checked. Check them again before answering.",
  unreadable:
    "The answer's quotations could not be checked: the contract is missing, has no readable text or could not be read. Remove quotations that cannot be checked, or wait until the contract can be read.",
  changed:
    "The contract's text changed after this task read it, so the answer's quotations cannot be checked against the text the task used. Read the contract again and rewrite the answer from its current text.",
  required: `The owner asked for a quotation from the contract, and the answer has no quotation that was found in it word for word. Quote the relevant wording exactly, in a blockquote or in quotation marks (at least ${MIN_INLINE_QUOTE_WORDS} words inline). If the contract has no such wording, say so and quote the passage that shows what it does provide.`,
  forbidden:
    "The owner asked for no quotations, and the answer quotes text. Explain the contract in plain words, without blockquotes or quoted passages.",
  tooLong: `A quoted passage is longer than ${MAX_EVIDENCE_QUOTE.toLocaleString("en-US")} characters, so it cannot be checked. Quote shorter passages, or remove stray quotation marks if it is not a quotation.`,
  tooMany: `The answer has ${MAX_QUOTE_CHECKS} or more quotations, the most one answer can have checked. Use fewer than ${MAX_QUOTE_CHECKS} so every quotation is checked.`,
  notFound: (quote: string) =>
    `A quotation starting “${shown(quote)}” is not in the contract word for word. Copy the contract's exact words, or make the point without quotation marks. Put only the contract's own words in quotation marks or blockquotes.`,
} as const;

/**
 * Check a candidate task answer's quotations against the focused contract's whole text at exactly
 * `revision`. `request` is the owner's request with any amendments (requestFor). The contract is
 * read, owner-scoped, only when the answer quotes something, so a plain answer to a question that
 * asks for no quotation passes without a database read. Any failure to read or check fails closed.
 * The returned checks have the shape a saved chat reply stores and use its revision; they are
 * null whenever nothing was checked at `revision`.
 */
export async function checkTaskQuotations(input: {
  userId: string;
  focusContract: ChatFocusContractRecord;
  revision: string;
  request: string;
  answer: string;
}): Promise<TaskQuotationResult> {
  let quotations: string[];
  let rule: QuotationRule;
  let oversized: boolean;
  try {
    quotations = extractQuotations(input.answer);
    oversized = hasOversizedQuotation(input.answer);
    rule = quotationRule(input.request);
  } catch {
    // The request and answer are private; report only the stage.
    console.error("Chat task quotation check failed.");
    return { checks: null, failures: [QUOTE_FAILURES.unchecked] };
  }

  const failures: string[] = [];
  if (rule === "forbidden" && (quotations.length || oversized))
    failures.push(QUOTE_FAILURES.forbidden);
  if (oversized) failures.push(QUOTE_FAILURES.tooLong);
  if (quotations.length >= MAX_QUOTE_CHECKS)
    failures.push(QUOTE_FAILURES.tooMany);

  let checks: ChatQuoteChecks | null = null;
  if (quotations.length) {
    const checked = await checkReplyQuotations({
      userId: input.userId,
      focusContract: input.focusContract,
      reply: input.answer,
    });
    if (!checked) failures.push(QUOTE_FAILURES.unreadable);
    else if (
      checked.contractId !== input.focusContract.id ||
      checked.revision !== input.revision
    )
      failures.push(QUOTE_FAILURES.changed);
    else {
      checks = checked;
      for (const check of checked.checks)
        if (check.status === "not_found")
          failures.push(QUOTE_FAILURES.notFound(check.quote));
    }
  }
  if (
    rule === "required" &&
    !checks?.checks.some((check) => check.status === "found")
  )
    failures.push(QUOTE_FAILURES.required);
  return { checks, failures };
}
