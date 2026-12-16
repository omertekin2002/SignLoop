import type { ChatFileFormat } from "@/lib/chat-files-constants";
import type { ChatPlanItem } from "@/lib/chat-plan";
import { quotationRule } from "./focus-quotes";
import {
  needsSources,
  requestFor,
  unknownPricePermission,
  webAllowed,
} from "./goal";
import { TASK_POLICY_VERSION } from "./policy-version";
import {
  hostOf,
  parseComparisonRequest,
  sentences,
  type ComparisonRequest,
} from "./pricing-checks";
import {
  defaultAttribution,
  latestRequirement,
  signalValue,
  type RecordFinding,
} from "./records";
import { clip } from "./text";
import type { CoverageSignal, Requirement, RunRow, RunWork } from "./types";
import { requestedFiles } from "./verify-files";

/**
 * The request's interpretation (WP2 §2.1): every constraint the owner's wording sets, computed
 * once from the whole request with the parsers the checks themselves use, then attributed to the
 * requirement whose criterion holds its words. Each signal is enforced by a mechanical check, put
 * to the reviewer, or enforced by the tool menu. Pure: no database, storage or model.
 *
 * Owner-facing text here (each signal's `check`) is fixed wording filled with app-derived values
 * and the owner's own words (product names, a recipient, an excluded phrase), never page text.
 */

type CoverageRun = Pick<RunRow, "input" | "work">;

/** An unambiguous request for a real change needs a receipt. Drafts, examples
 * and advice are supported, and an owner can explicitly switch to draft-only. */
export function requiresUnsupportedAction(request: string) {
  let required = false;
  for (const sentence of request.split(/[.!?;\n]+/)) {
    if (
      /\b(?:draft only|only (?:a )?draft|do not send|don['’]t send|no need to send|instead (?:just )?draft)\b/i.test(
        sentence,
      )
    ) {
      required = false;
      continue;
    }
    if (
      /(?:^|\b(?:and|then|please|also|can you|could you|would you|need you to|want you to)\s+)(?:please\s+)?(?:send (?!me (?:a |the )?(?:pdf|file|txt|brief|report)\b)|e-?mail |invite |book |schedule (?:an? |the |my )?(?:meeting|appointment|call)|place (?:an? |the )?order|purchase |pay (?:for |the )|publish |record (?:a |the |my )?decision|sign (?:the |my )?(?:agreement|contract))\b/i.test(
        sentence.trim(),
      )
    )
      required = true;
  }
  return required;
}

/** The draft-only wording requiresUnsupportedAction honours. */
const DRAFT_ONLY =
  /\b(?:draft only|only (?:a )?draft|do not send|don['’]t send|no need to send|instead (?:just )?draft)\b/i;
const ACTION_VERB =
  /\b(?:send|e-?mail|invite|book|schedule|order|purchase|pay|publish|sign)\b/i;
const DOCUMENT_WORDING =
  /\b(?:attached|provided|uploaded|my (?:document|file))\b/i;
const QUOTATION_WORDING = /\b(?:quotations?|quotes?|verbatim|cite|citing)\b/i;
const COUNT_WORDS: Record<number, string> = {
  2: "two",
  3: "three",
  4: "four",
  5: "five",
  6: "six",
  7: "seven",
  8: "eight",
  9: "nine",
  10: "ten",
  11: "eleven",
  12: "twelve",
  13: "thirteen",
  14: "fourteen",
  15: "fifteen",
  16: "sixteen",
  20: "twenty",
};
const COUNT_NOUN =
  /\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|twenty|\d{1,2})\s(?:[\p{L}-]{1,30}\s){0,3}?(products|vendors|tools|apps|services|options|providers|platforms|companies|suppliers|solutions|offerings)\b/giu;
/** Wording that every price must be confirmed (not a confirmed trial or anything else). */
const PRICE_CONFIRMATION =
  /\b(?:prices?|costs?)\b[^.!?\n]{0,60}\b(?:confirm|verif)\w*|\b(?:confirm|verif)\w*\b[^.!?\n]{0,60}\b(?:prices?|costs?)\b/;
const MONTHLY_WORDS =
  /\bmonthly\b|\bper month\b|\bmonth[- ]to[- ]month\b|\ba month\b/i;
const ANNUAL_WORDS = /\bannual\w*|\byearly\b|\bper year\b/i;

const FORMAT_LABEL: Record<ChatFileFormat, string> = {
  pdf: "PDF",
  txt: "TXT",
  md: "Markdown",
  docx: "DOCX",
  js: "JavaScript",
  py: "Python",
  xlsx: "XLSX",
  csv: "CSV",
};
/** How an owner names each format, for attribution and checklist gaps. */
const FORMAT_WORDS: Record<ChatFileFormat, RegExp> = {
  pdf: /\bpdfs?\b/i,
  txt: /\btxt\b|\b(?:plain[- ])?text (?:files?|documents?)\b/i,
  md: /\bmd\b|\bmarkdown\b/i,
  docx: /\bdocx\b|\bword (?:documents?|docs?|files?)\b/i,
  js: /\bjs\b|\bjavascript\b/i,
  py: /\bpy\b|\bpython\b/i,
  xlsx: /\bxlsx\b|\bexcel\b|\bworkbooks?\b|\bspreadsheets?\b/i,
  csv: /\bcsv\b/i,
};
const formatCheck = (format: ChatFileFormat, count: number) =>
  format === "pdf"
    ? `${count} ${count === 1 ? "PDF" : "PDFs"}`
    : `${count} ${FORMAT_LABEL[format]} ${count === 1 ? "file" : "files"}`;

type Word = string | RegExp;
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function holds(text: string, word: Word) {
  if (word instanceof RegExp) return new RegExp(word.source, "iu").test(text);
  const plain = word.trim();
  if (!plain) return false;
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${escaped(plain).replace(/\s+/g, "\\s+")}(?![\\p{L}\\p{N}])`,
    "iu",
  ).test(text);
}
/** The first text in `request` a word matches, as the owner wrote it (≤ 80). */
function wording(request: string, word: Word): string {
  if (typeof word === "string") return clip(word.trim(), 80);
  const match = request.match(new RegExp(word.source, "iu"));
  return clip((match?.[0] ?? "").trim(), 80);
}

/**
 * The latest criterion holding any of the signal's words (later clarifications take
 * precedence); a signal whose words appear in no single criterion goes to the latest
 * instruction's first requirement.
 */
export function attributeSignal(
  requirements: readonly Requirement[],
  words: readonly Word[],
): string | null {
  for (let i = requirements.length - 1; i >= 0; i -= 1) {
    const requirement = requirements[i]!;
    if (words.some((word) => holds(requirement.criterion, word)))
      return requirement.id;
  }
  return latestRequirement(requirements)?.id ?? null;
}

const EXCLUSION_PHRASE =
  /\b(?:except(?: for)?|excluding|other than|without|leave out|omit|skip|(?:do not|don['’]t|never) (?:include|mention|list|add|use|recommend|cite)|no)\s+((?:the |any |a |an )?[\p{L}\p{N}][^.,;:!?\n]{0,59})/giu;
const NOT_AN_EXCLUSION =
  /^(?:more\b|less\b|longer\b|need\b|later\b|one\b|matter\b|problem\b|rush\b|worries\b|doubt\b|change\b|further\b|other\b|questions?\b|(?:(?:particular|specific|strong)\s+)?preferences?\b)/i;
/** "No rhyme needed": a phrase that waives something, not one that excludes it. */
const WAIVED = /\b(?:needed|required|necessary)$/i;
/**
 * A recipient is the object of a sending verb used as a verb: "send/e-mail/forward/share/invite/
 * draft … to|cc Name", or "share … with Name". "for" names a subject, not a recipient, and a verb
 * after a determiner or a noun such as "market" is a noun ("the market share to …").
 */
const RECIPIENT =
  /(?<!\b(?:[Tt]he|[Aa]n?|[Ii]ts|[Tt]heir|[Oo]ur|[Yy]our|[Hh]is|[Hh]er|[Mm]y|[Tt]his|[Tt]hat|[Mm]arket|[Pp]rice|[Ss]tock|[Rr]evenue|[Ff]air|[Mm]ind)\s+)\b([Ss]end|[Ee]-?mail|[Ff]orward|[Ss]hare|[Ii]nvite|[Dd]raft)\b[^.!?\n]{0,40}?\b(to|cc|with)\s+((?:[\p{Lu}][\p{L}'’-]+)(?:\s+[\p{Lu}][\p{L}'’-]+){0,3}|[\w.+-]+@[\w-]+(?:\.[\w-]+)+)/gu;
const ONLY_PHRASE = /\bonly\s+([^.,;:!?\n]{1,60})/gi;

type Draft = Omit<CoverageSignal, "requirementId"> & { at: readonly Word[] };

/** Signals before attribution, from the whole request. */
function interpret(run: CoverageRun): Draft[] {
  if (run.input.calendar) return [];
  const request = requestFor(run);
  const spec = parseComparisonRequest(request);
  const files = requestedFiles(request);
  const unknown = unknownPricePermission(request);
  const comparing = !!spec && (spec.pricing || spec.wantsTable);
  const pricing = comparing && !!spec?.pricing;
  const contract = !!run.input.focusContractId;
  const out: Draft[] = [];
  const add = (
    kind: string,
    value: string | null,
    at: readonly Word[],
    check: string,
    by: CoverageSignal["by"],
    words?: string,
  ) => {
    const key = value === null ? kind : `${kind}:${value}`;
    if (out.some((signal) => signal.key === key)) return;
    out.push({
      key: clip(key, 120),
      kind,
      words:
        words ??
        clip(at.map((word) => wording(request, word)).find(Boolean) ?? "", 80),
      check: clip(check, 160),
      by,
      at,
    });
  };

  if (spec) {
    const named = spec.items.map(
      (item) => item.name ?? hostOf(item.url ?? "") ?? item.url ?? "",
    );
    const total = Math.max(spec.items.length, spec.count ?? 0);
    if (spec.items.length) {
      const shown = named.filter(Boolean).slice(0, 6);
      const more = total - shown.length;
      add(
        "products",
        String(total),
        [
          ...spec.items.flatMap((item) => [item.name ?? "", item.url ?? ""]),
        ].filter(Boolean),
        `${total} products: ${shown.join(", ")}${more > 0 ? ` +${more}` : ""}`,
        comparing ? "check" : "review",
        clip(named.filter(Boolean).join(", "), 80),
      );
    }
    if (spec.count) {
      const noun = [...request.matchAll(COUNT_NOUN)].at(-1)?.[1] ?? "products";
      add(
        "count",
        String(spec.count),
        [String(spec.count), COUNT_WORDS[spec.count] ?? String(spec.count)],
        `${spec.count} ${noun.toLowerCase()}`,
        comparing ? "check" : "review",
      );
    }
    if (spec.seats)
      add(
        "seats",
        String(spec.seats),
        [
          new RegExp(
            `\\b${spec.seats}[\\s-]*(?:people|persons?|users?|seats?|members?|employees?|staff|agents|licen[cs]es)\\b|\\bteam of ${spec.seats}\\b`,
          ),
        ],
        `Priced for ${spec.seats} ${spec.seats === 1 ? "person" : "people"}`,
        pricing ? "check" : "review",
      );
    if (spec.pricing) {
      const monthly = spec.billing === "monthly";
      const word = monthly ? MONTHLY_WORDS : ANNUAL_WORDS;
      add(
        "billing",
        monthly ? "monthly" : "yearly",
        word.test(request) ? [word] : [],
        monthly ? "Monthly billing" : "Yearly billing",
        pricing ? "check" : "review",
      );
      add(
        "unknown",
        typeof unknown === "string" ? "allowed" : "confirmed",
        unknown === undefined
          ? []
          : typeof unknown === "string"
            ? [/\bunknowns?\b/]
            : [/\bunknowns?\b/, PRICE_CONFIRMATION],
        typeof unknown === "string"
          ? "Unknown prices allowed when a page can't be read"
          : "Every price must be confirmed",
        pricing ? "check" : "review",
        typeof unknown === "string"
          ? clip(unknown, 80)
          : unknown === false
            ? clip(
                sentences(request)
                  .filter((s) =>
                    /\bunknowns?\b|\b(?:confirm(?:ed)?|verif(?:y|ied))\b/i.test(
                      s,
                    ),
                  )
                  .at(-1) ?? "",
                80,
              )
            : "",
      );
    }
    if (spec.trialOnly)
      add(
        "trial",
        null,
        [/\btrials?\b/],
        "Recommend only products with a confirmed free trial",
        comparing ? "check" : "review",
      );
  }
  if (spec?.wantsRecommendation && comparing)
    add(
      "recommendation",
      null,
      [/\brecommend\w*/],
      "A recommendation that matches the table",
      "check",
    );
  else if (/\brecommend/i.test(request))
    add(
      "recommendation",
      null,
      [/\brecommend\w*/],
      "A recommendation",
      "review",
    );

  for (const [format, count] of Object.entries(files.counts) as [
    ChatFileFormat,
    number,
  ][])
    add(
      "format",
      format,
      [FORMAT_WORDS[format]],
      formatCheck(format, count),
      "check",
    );
  for (const format of files.excluded ?? [])
    add(
      "exclusion",
      format,
      [FORMAT_WORDS[format]],
      `No ${FORMAT_LABEL[format]}`,
      "check",
    );
  if (files.pdfMaxPages !== null)
    add(
      "page_limit",
      String(files.pdfMaxPages),
      [/\bpages?\b/, /\bone-pager\b/],
      `PDF of at most ${files.pdfMaxPages} ${files.pdfMaxPages === 1 ? "page" : "pages"}`,
      "check",
    );

  if (!webAllowed(request))
    add(
      "local_only",
      null,
      [
        /\b(?:offline|only (?:use|consult)|(?:use|consult) only|(?:attached|provided|uploaded) (?:files?|documents?) only|no (?:the )?(?:web|internet|browsing))\b/,
      ],
      "Only your selected files",
      "menu",
    );
  if (run.input.files.length && DOCUMENT_WORDING.test(request))
    add(
      "documents",
      null,
      [DOCUMENT_WORDING],
      "Read each selected document",
      "check",
    );
  if (
    contract
      ? quotationRule(request) === "required"
      : QUOTATION_WORDING.test(request)
  )
    add(
      "quotation",
      null,
      [QUOTATION_WORDING],
      "Quotations must match the source text",
      "check",
    );
  if (DRAFT_ONLY.test(request))
    add(
      "draft_only",
      null,
      [DRAFT_ONLY],
      "A draft only; nothing is sent",
      "check",
    );
  // A contract task can record a decision through its own tool.
  const actionRequest = contract
    ? request.replace(/\brecord (?:a |the |my )?decision\b/gi, "")
    : request;
  if (requiresUnsupportedAction(actionRequest))
    add(
      "action",
      null,
      [ACTION_VERB],
      "A real-world action this pilot can't take",
      "check",
    );
  for (const match of request.matchAll(RECIPIENT)) {
    if (match[2] === "with" && !/^share$/i.test(match[1]!)) continue;
    const recipient = clip(match[3]!.trim().replace(/['’]s$/, ""), 60);
    add(
      "recipient",
      recipient.toLowerCase(),
      [recipient],
      `Addressed to ${recipient}`,
      "review",
      recipient,
    );
  }
  for (const match of request.matchAll(ONLY_PHRASE)) {
    const sentence =
      sentences(request).find((s) => s.includes(match[0])) ?? match[0];
    // Covered by the trial, draft-only and local-only signals.
    if (
      (spec?.trialOnly && /\btrial\b/i.test(sentence)) ||
      DRAFT_ONLY.test(sentence) ||
      !webAllowed(sentence)
    )
      continue;
    const phrase = clip(match[1]!.trim(), 60);
    add(
      "only",
      phrase.toLowerCase(),
      [phrase],
      `Only: ${phrase}`,
      "review",
      phrase,
    );
  }
  for (const match of request.matchAll(EXCLUSION_PHRASE)) {
    const phrase = clip(match[1]!.trim(), 60);
    // Formats, local-only, unknown prices, trials, page limits and draft-only wording have
    // their own signals.
    if (
      NOT_AN_EXCLUSION.test(phrase) ||
      WAIVED.test(phrase) ||
      Object.values(FORMAT_WORDS).some((word) => word.test(phrase)) ||
      !webAllowed(match[0]) ||
      /\b(?:unknowns?|trials?|pages?|send|draft|sources?|web|internet)\b/i.test(
        phrase,
      )
    )
      continue;
    add(
      "exclusion",
      phrase.toLowerCase(),
      [phrase],
      `Excluding: ${phrase}`,
      "review",
      phrase,
    );
  }
  return out;
}

/**
 * The request's signals, attributed to requirements. Calendar tasks get none (their completion
 * is the calendar path). `sources` gets one signal per requirement whose criterion asks for
 * public sources, so each such requirement shows it.
 */
export function requestSignals(run: CoverageRun): CoverageSignal[] {
  const { requirements } = run.work;
  if (run.input.calendar || !requirements.length) return [];
  const signals: CoverageSignal[] = interpret(run).map(({ at, ...signal }) => ({
    ...signal,
    requirementId: attributeSignal(requirements, at) ?? requirements.at(-1)!.id,
  }));
  const request = requestFor(run);
  if (
    needsSources(request) &&
    !run.input.focusContractId &&
    !run.input.calendar
  ) {
    const asking = requirements.filter((r) => needsSources(r.criterion));
    for (const requirement of asking.length
      ? asking
      : [latestRequirement(requirements)!])
      signals.push({
        key: `sources:${requirement.id}`,
        kind: "sources",
        words: clip(requirement.criterion.trim(), 80),
        check: "Facts from public pages the task reads",
        requirementId: requirement.id,
        by: "check",
      });
  }
  return signals.slice(0, 48);
}

/** The only writer of `coverage` and `policy`: both are set together, from `work`'s requirements. */
export function withCoverage(run: CoverageRun, work: RunWork): RunWork {
  return {
    ...work,
    coverage: requestSignals({ ...run, work }),
    policy: TASK_POLICY_VERSION,
  };
}

/** App assumptions for silent checker defaults, only for a pricing comparison. */
export function appAssumptions(
  signals: readonly CoverageSignal[],
  spec: ComparisonRequest | null,
): string[] {
  if (!spec?.pricing) return [];
  const out: string[] = [];
  const billing = signals.find((s) => s.kind === "billing");
  if (billing && !billing.words)
    out.push("No billing period was given, so SignLoop checks monthly prices.");
  if (!signals.some((s) => s.kind === "seats"))
    out.push("No team size was given, so prices are compared for one person.");
  const unknown = signals.find((s) => s.kind === "unknown");
  if (unknown && !unknown.words)
    out.push(
      "An unreadable price is reported as unconfirmed, not marked unknown, unless you allow it.",
    );
  return out;
}

/** The words a checklist item must mention for a signal to count as planned. */
function planWords(signal: CoverageSignal): Word[] {
  const value = signalValue(signal);
  switch (signal.kind) {
    case "format":
    case "exclusion":
      if (value in FORMAT_WORDS) return [FORMAT_WORDS[value as ChatFileFormat]];
      break;
    case "page_limit":
      return [/\bpages?\b/];
    case "count":
      return [value, COUNT_WORDS[Number(value)] ?? value];
    case "products":
      return signal.words
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
    case "trial":
      return [/\btrials?\b/];
    case "unknown":
      return [/\bunknowns?\b/];
    case "recommendation":
      return [/\brecommend\w*/];
    case "recipient":
      return [signal.words];
  }
  // The phrase's main noun: its last word of four or more letters.
  const noun = signal.words
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 4)
    .at(-1);
  return noun ? [noun] : [signal.words];
}

const PLANNED_KINDS = new Set([
  "products",
  "count",
  "format",
  "page_limit",
  "trial",
  "unknown",
  "recommendation",
  "recipient",
  "only",
  "exclusion",
]);

/** The interpreted constraints no checklist item mentions, as their owner-facing check text. */
export function planGaps(
  items: readonly Pick<ChatPlanItem, "text">[],
  signals: readonly CoverageSignal[],
): string[] {
  const text = items.map((item) => item.text);
  return [
    ...new Set(
      signals
        .filter((signal) => PLANNED_KINDS.has(signal.kind))
        .filter(
          (signal) =>
            !planWords(signal).some((word) =>
              text.some((line) => holds(line, word)),
            ),
        )
        .map((signal) => signal.check),
    ),
  ];
}

const JOB_WORDS =
  /\b(?:run|runs|test|tests|code|script|scripts|total|totals|workbook|spreadsheet|calculat\w*|comput\w*|sum)\b/i;
const NAMED: [RegExp, RegExp][] = [
  [
    /^browser/,
    /\b(?:browser|screen ?shots?|interactive|toggle|switch|click)\b/i,
  ],
  [
    /^contract/,
    /\b(?:contract|agreement|clause|party|parties|jurisdiction|decision|notes?)\b/i,
  ],
  [
    /^edit/,
    /\b(?:edit|change|replace|correct|revise|rewrite|update|shorten)\w*/i,
  ],
];

/** The reply-integrity checks (WP2 §2.3): they judge the whole reply and belong to no requirement. */
export const REPLY_INTEGRITY = Object.freeze([
  "answer:citation",
  "answer:claim",
  "answer:internal_id",
  "answer:link",
  "answer:file_claim",
]);

/**
 * One requirement per finding, deterministic: the five reply-integrity checks belong to none;
 * the reply's disclosure of an unknown price, and an unknown without permission, to the
 * requirement holding the unknown-price wording; a calendar answer to the latest instruction; a
 * job to the criterion about running code or totals; a browser view, contract result or edit to
 * the criterion naming it; everything else as `defaultAttribution` (the signal the subject
 * satisfies, rows to the prices wording).
 */
export function attributeFinding(
  work: RunWork,
  finding: Pick<RecordFinding, "subject" | "requirementId">,
): string | null {
  if (finding.requirementId !== undefined) return finding.requirementId;
  const { subject } = finding;
  if (REPLY_INTEGRITY.includes(subject)) return null;
  const latest = () => latestRequirement(work.requirements)?.id ?? null;
  if (subject === "answer:disclosure" || subject === "answer:exception") {
    const unknown = [...(work.coverage ?? [])]
      .reverse()
      .find((s) => s.kind === "unknown");
    return unknown?.requirementId ?? defaultAttribution(work, "row:");
  }
  if (subject.startsWith("answer:")) return latest();
  const naming = (rule: RegExp) => {
    for (let i = work.requirements.length - 1; i >= 0; i -= 1)
      if (rule.test(work.requirements[i]!.criterion))
        return work.requirements[i]!.id;
    return null;
  };
  if (subject.startsWith("job")) return naming(JOB_WORDS) ?? latest();
  for (const [subjectRule, wordsRule] of NAMED)
    if (subjectRule.test(subject)) return naming(wordsRule) ?? latest();
  return defaultAttribution(work, subject);
}
