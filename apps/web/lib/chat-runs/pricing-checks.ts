import { unknownPricePermission } from "./goal";
import type { RecordFinding } from "./records";
import { clip } from "./text";
import type { SourceCapture, VerifiedRow } from "./types";

/**
 * Mechanical checks for a price comparison: what the request asks for, what the captured public
 * pages state, and whether a delivered table and recommendation agree with that evidence. Every
 * figure is recomputed from captured passages. Nothing here knows any vendor, fixture or expected
 * answer, and nothing calls a model. Every pattern is linear: bounded repetition, no nested
 * quantifiers over overlapping classes, and inputs are clipped before scanning.
 */

// Original request and up to twelve authenticated amendments, including separators.
const MAX_REQUEST = 60_000;
const MAX_PASSAGE = 60_000;
const MAX_DOCUMENT = 120_000;
const MAX_ROWS = 200;
const MAX_QUOTE = 160;

// ---------------------------------------------------------------------------------------------
// Text helpers

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/** A short excerpt for feedback. Passages are public pages, so keep them brief and plain. */
export function quote(text: string): string {
  const plain = squash(
    text.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/[*_`#|]/g, " "),
  );
  return `“${plain.length > MAX_QUOTE ? `${clip(plain, MAX_QUOTE - 1)}…` : plain}”`;
}

/** Lines merged where a reader wrapped them, then split at sentence ends. */
export function sentences(text: string): string[] {
  const merged: string[] = [];
  for (const raw of clip(text, MAX_DOCUMENT)
    .replace(/\r\n?/g, "\n")
    .split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const previous = merged.at(-1);
    if (
      previous !== undefined &&
      !/[.!?:;]$/.test(previous) &&
      !/^(?:[•*+-]|\d{1,3}[.)]|#|\|)\s?/.test(line) &&
      !previous.startsWith("|") &&
      !previous.startsWith("#")
    ) {
      merged[merged.length - 1] = `${previous} ${line}`;
    } else {
      merged.push(line);
    }
  }
  return merged.flatMap((line) =>
    line.split(/(?<=[.!?])\s+(?=[\p{Lu}\p{N}•*($€£])/u),
  );
}

/** A comparable form of an address: host without `www.`, path without a trailing slash. */
export function pageKey(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const path = url.pathname.replace(/\/+$/, "") || "";
    return `${host}${path}${url.search}`;
  } catch {
    return null;
  }
}

export function hostOf(value: string): string | null {
  try {
    return new URL(value.trim()).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

export const sameSite = (a: string | null, b: string | null) =>
  Boolean(a && b && (a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)));

const URL_PATTERN = /https?:\/\/[^\s<>()"'`|\][{}]{1,2000}/gi;
const trimUrl = (url: string) => url.replace(/[.,;:!?'"’”*_]+$/u, "");

/** Every address in a table cell or sentence: absolute URLs, or a bare domain with a path. */
export function urlsIn(text: string): string[] {
  const bounded = clip(text, 4_000);
  const found = [...bounded.matchAll(URL_PATTERN)].map((m) => trimUrl(m[0]));
  if (found.length) return found;
  const bare = bounded.match(
    /(?<![@\w.-])(?:[a-z0-9-]{1,63}\.){1,6}[a-z]{2,24}\/[^\s<>()"'`|\][{}]{0,500}/i,
  );
  return bare ? [`https://${trimUrl(bare[0])}`] : [];
}

const okStatus = (status: number) => status >= 200 && status < 300;

// ---------------------------------------------------------------------------------------------
// Money

export type Money = {
  amount: number;
  currency: string | null;
  start: number;
  end: number;
  /** Written with a currency symbol or code, not a bare number. */
  explicit: boolean;
};

const MONEY =
  /(US\$|C\$|A\$|\$|€|£)\s?(\d{1,3}(?:,\d{3}){1,4}|\d{1,7})(?:\.(\d{1,2}))?(?!\d)(?!,\d)|(?<![\d.,$€£])(\d{1,3}(?:,\d{3}){1,4}|\d{1,7})(?:\.(\d{1,2}))?\s?(USD|EUR|GBP|CAD|AUD|US dollars|dollars|euros?|pounds|€)(?![a-z])/giu;

const SYMBOLS: Record<string, string | null> = {
  US$: "USD",
  C$: "CAD",
  A$: "AUD",
  "€": "EUR",
  "£": "GBP",
  usd: "USD",
  eur: "EUR",
  gbp: "GBP",
  cad: "CAD",
  aud: "AUD",
  "us dollars": "USD",
  euro: "EUR",
  euros: "EUR",
  pounds: "GBP",
};

/** The dollar a page means by "$": what it declares, US dollars when silent, null when unclear. */
export function declaredDollar(text: string): string | null {
  const bounded = clip(text, MAX_PASSAGE);
  const declared = new Set<string>();
  if (/\b(?:US dollars?|U\.S\. dollars?|USD)\b|US\$/i.test(bounded))
    declared.add("USD");
  if (/\b(?:Canadian dollars?|CAD)\b|C\$/i.test(bounded)) declared.add("CAD");
  if (/\b(?:Australian dollars?|AUD)\b|A\$/i.test(bounded)) declared.add("AUD");
  if (declared.size > 1) return null;
  return [...declared][0] ?? "USD";
}

const number = (whole: string, fraction: string | undefined) =>
  Number(`${whole.replace(/,/g, "")}.${fraction ?? "0"}`);

export function moneyIn(text: string, dollar: string | null = "USD"): Money[] {
  return [...clip(text, MAX_PASSAGE).matchAll(MONEY)].map((m) => {
    const symbol = m[1] ?? m[6]!;
    const key = symbol.toLowerCase();
    const currency =
      symbol === "$" || key === "dollars"
        ? dollar
        : (SYMBOLS[symbol] ?? SYMBOLS[key] ?? null);
    return {
      amount: number(m[2] ?? m[4]!, m[3] ?? m[5]),
      currency,
      start: m.index,
      end: m.index + m[0].length,
      explicit: true,
    };
  });
}

/** The first figure in a table cell: money if written as money, else a bare number. */
export function cellAmount(
  cell: string,
  dollar: string | null,
): { amount: number; currency: string | null } | null {
  const [money] = moneyIn(cell, dollar);
  if (money) return { amount: money.amount, currency: money.currency };
  const bare = clip(cell, 400).match(
    /(?<![\w.,])(\d{1,3}(?:,\d{3}){1,4}|\d{1,7})(?:\.(\d{1,2}))?(?![\w])(?!,\d)/,
  );
  return bare ? { amount: number(bare[1]!, bare[2]), currency: null } : null;
}

export function currencyWord(text: string): string | null {
  const found = new Set<string>();
  if (/\bUSD\b|US\$|\bUS dollars?\b|\$/i.test(text)) found.add("USD");
  if (/\bEUR\b|€|\beuros?\b/i.test(text)) found.add("EUR");
  if (/\bGBP\b|£|\bpounds?\b/i.test(text)) found.add("GBP");
  if (/\bCAD\b|C\$/i.test(text)) found.add("CAD");
  if (/\bAUD\b|A\$/i.test(text)) found.add("AUD");
  if (
    found.has("USD") &&
    (found.has("CAD") || found.has("AUD")) &&
    found.size === 2
  )
    found.delete("USD");
  return found.size === 1 ? [...found][0]! : null;
}

export const near = (a: number, b: number) => Math.abs(a - b) < 0.006;
const cents = (amount: number) => Math.round(amount * 100) / 100;
export const formatMoney = (amount: number, currency: string | null) =>
  `${amount.toFixed(2)}${currency ? ` ${currency}` : ""}`;

// ---------------------------------------------------------------------------------------------
// Pricing passages

type Billing = "monthly" | "annual";
type Fact = {
  amount: number;
  currency: string | null;
  billing: Billing | null;
  period: "month" | "year" | null;
  role: "rate" | "extra" | "flat";
  /** Users a flat amount covers ("first 5 users", "up to 15 users"). */
  covers?: number;
  plan: string;
  excerpt: string;
};
type Section = { plan: string; minimum?: number; upTo?: number; facts: Fact[] };
export type PricingEvidence = { sections: Section[]; text: string };

const MONTHLY_BILLING =
  /\bmonthly billing\b|\bbilled monthly\b|\bmonth[- ](?:to|by)[- ]month\b|\bpaid monthly\b|\bpay(?:ing)? monthly\b|\bmonthly (?:plans?|subscriptions?|terms?)\b|\bon monthly\b|\bno (?:annual |yearly )?commitment\b/i;
const ANNUAL_BILLING =
  /\bannual(?:ly)?\b|\byearly\b|\bper year\b|\ba year\b|\beach year\b|\bevery year\b|\bper annum\b|\bup ?front\b|\bfor a year\b|\b12[- ]month (?:commitment|contract|term)\b|\/\s?(?:yr|year)\b/i;
const MONTHLY_LABEL =
  /^(?:billed )?monthly(?: billing| plans?| prices?| pricing)?$/i;
const ANNUAL_LABEL =
  /^(?:billed )?(?:annual(?:ly)?|yearly)(?: billing| plans?| prices?| pricing)?$/i;
const PER_MONTH =
  /\bper month\b|\/\s?mo(?:nth)?\b|\ba month\b|\beach month\b|\bmonthly\b|\bmo\.(?!\w)/i;
const PER_YEAR =
  /\bper year\b|\/\s?(?:yr|year)\b|\ba year\b|\beach year\b|\bannually\b|\byearly\b|\bonce a year\b|\bper annum\b/i;
const PER_SEAT =
  /\bper[- ](?:user|seat|member|person|agent|host|licen[cs]e|editor|employee)\b|\/\s?(?:user|seat|member)\b|\b(?:a|each|every) (?:user|seat|member)\b/i;
const EXTRA_SEAT =
  /\b(?:each|every|per|an?) (?:additional|extra|further) (?:user|seat|member|person)s?\b|\badditional (?:user|seat|member)s?\b|\bextra (?:user|seat|member)s?\b/i;
const COVERS =
  /\b(?:first|up to|includes?|including|covers?|for)\s(?:your\s|the\s)?(?:first\s)?(\d{1,5})\s(?:users|seats|members|people|persons|team members)\b/i;
const MINIMUM =
  /\b(?:at least|a minimum of|minimum of|minimum|min\.)\s(\d{1,5})\s(?:seats|users|licen[cs]es|members)\b|\b(\d{1,5})[- ](?:seat|user) minimum\b/i;
const UP_TO = /\bup to (\d{1,5}) (?:users|seats|members|people)\b/i;

function billingOf(text: string): Billing | null {
  const monthly = MONTHLY_BILLING.test(text);
  const annual = ANNUAL_BILLING.test(text);
  return monthly === annual ? null : monthly ? "monthly" : "annual";
}
function labelBilling(label: string): Billing | null {
  const plain = squash(label.replace(/[*_:]/g, " "));
  return MONTHLY_LABEL.test(plain)
    ? "monthly"
    : ANNUAL_LABEL.test(plain)
      ? "annual"
      : null;
}
function periodOf(after: string, window: string): "month" | "year" | null {
  for (const text of [after, window]) {
    const month = text.search(PER_MONTH);
    const year = text.search(PER_YEAR);
    if (month >= 0 || year >= 0) {
      if (year < 0) return "month";
      if (month < 0) return "year";
      return month < year ? "month" : "year";
    }
  }
  return null;
}

/** A heading's plan name: "Pro: from $7 per user" is "Pro"; "Team plan" is "Team". */
function planName(heading: string): string {
  const plain = squash(heading.replace(/[*_`]/g, ""));
  const head = plain.split(/\s*(?::|—|–|\s-\s|\()/)[0] ?? plain;
  return clip(
    head
      .replace(/\s+plans?$/i, "")
      .replace(/^the\s+/i, "")
      .trim(),
    60,
  );
}

const splitCells = (line: string) =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replace(/\\\|/g, "|").trim());
const TABLE_SEPARATOR =
  /^\|?\s{0,4}:?-{3,}:?\s{0,4}(?:\|\s{0,4}:?-{3,}:?\s{0,4}){0,40}\|?$/;

/** Read a captured pricing page into dated, sectioned price facts. */
export function readPricing(passage: string): PricingEvidence {
  const text = clip(passage, MAX_PASSAGE);
  const dollar = declaredDollar(text);
  const sections: Section[] = [{ plan: "", facts: [] }];
  let header: string[] | null = null;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (!line) {
      header = null;
      continue;
    }
    let section = sections.at(-1)!;
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) {
      section = { plan: planName(heading[1]!), facts: [] };
      sections.push(section);
      header = null;
    }
    const body = heading ? heading[1]! : line;
    const minimum = body.match(MINIMUM);
    if (minimum) section.minimum = Number(minimum[1] ?? minimum[2]);
    if (line.startsWith("|")) {
      if (TABLE_SEPARATOR.test(line)) continue;
      const cells = splitCells(line);
      if (!header && TABLE_SEPARATOR.test(lines[index + 1]?.trim() ?? "")) {
        header = cells;
        continue;
      }
      const rowPlan =
        header && /plan|tier|edition|package/i.test(header[0] ?? "") && cells[0]
          ? planName(cells[0])
          : section.plan;
      cells.forEach((cell, column) => {
        const label = header?.[column] ?? "";
        for (const money of moneyIn(cell, dollar)) {
          const after = `${cell.slice(money.end, money.end + 60)} ${label}`;
          const window = `${cell} ${label}`;
          section.facts.push(
            fact(money, {
              billing:
                billingOf(cell) ??
                labelBilling(label) ??
                labelBilling(cells[0] ?? "") ??
                labelBilling(section.plan),
              after,
              window,
              plan: rowPlan,
              excerpt: line,
            }),
          );
        }
      });
      continue;
    }
    header = null;
    const plain = body.replace(/^(?:[-*+•]|\d{1,3}[.)])\s+/, "");
    const label = plain.match(/^([^:.$€£]{1,40}):\s/)?.[1] ?? "";
    for (const sentence of sentences(plain)) {
      const found = moneyIn(sentence, dollar);
      if (!found.length) {
        const upTo = sentence.match(UP_TO);
        if (upTo) section.upTo = Number(upTo[1]);
        continue;
      }
      found.forEach((money, i) => {
        const from = i === 0 ? 0 : found[i - 1]!.end;
        const to = found[i + 1]?.start ?? sentence.length;
        // A clause such as ", or save 20% with annual billing" describes a different option.
        const before = sentence
          .slice(from, money.start)
          .split(/,\s+or\b|;\s|\s[—–]\s/)
          .at(-1)!;
        const after = sentence
          .slice(money.end, to)
          .split(/,\s+or\b|;\s|\s[—–]\s/)[0]!;
        const window = `${before}${sentence.slice(money.start, money.end)}${after}`;
        section.facts.push(
          fact(money, {
            billing:
              billingOf(window) ??
              labelBilling(label) ??
              labelBilling(section.plan),
            after: after.slice(0, 60),
            window,
            plan: section.plan,
            excerpt: sentence,
          }),
        );
      });
    }
  }
  return {
    sections: sections.filter((s) => s.facts.length || s.minimum || s.upTo),
    text,
  };
}

function fact(
  money: Money,
  context: {
    billing: Billing | null;
    after: string;
    window: string;
    plan: string;
    excerpt: string;
  },
): Fact {
  const covers = context.window.match(COVERS);
  const role = EXTRA_SEAT.test(context.window)
    ? "extra"
    : PER_SEAT.test(context.after)
      ? "rate"
      : "flat";
  const period =
    periodOf(context.after, context.window) ??
    (context.billing === "monthly" ? "month" : null);
  return {
    amount: money.amount,
    currency: money.currency,
    billing: context.billing,
    period,
    role,
    ...(covers && role === "flat" ? { covers: Number(covers[1]) } : {}),
    plan: context.plan,
    excerpt: context.excerpt,
  };
}

export type Candidate = {
  total: number;
  currency: string | null;
  plan: string;
  billing: Billing;
  basis: string;
  excerpts: string[];
  /** The plan does not cover this many users; the total is not a valid price. */
  invalid?: string;
  /** The per-user rate, when the total multiplies one. */
  rate?: number;
  /** The total had the seat minimum been ignored. */
  withoutMinimum?: number;
};

/** Totals for `seats` users (or the plan price when seats are unknown) on one billing basis. */
export function candidates(
  evidence: PricingEvidence,
  seats: number | null,
  billing: Billing,
): Candidate[] {
  const all = evidence.sections.flatMap((s) => s.facts);
  const tainted = (f: Fact) =>
    all.some(
      (other) =>
        other.billing !== null &&
        other.billing !== billing &&
        near(other.amount, f.amount) &&
        other.currency === f.currency,
    );
  const out: Candidate[] = [];
  for (const section of evidence.sections) {
    const byPlan = new Map<string, Fact[]>();
    for (const f of section.facts)
      byPlan.set(f.plan, [...(byPlan.get(f.plan) ?? []), f]);
    for (const [plan, facts] of byPlan) {
      const usable = facts.filter(
        (f) =>
          f.period === "month" || (billing === "annual" && f.period === "year"),
      );
      const explicit = usable.filter((f) => f.billing === billing);
      const pool = explicit.length
        ? explicit
        : usable.filter((f) => f.billing === null && !tainted(f));
      const monthly = (f: Fact) =>
        f.period === "year" ? f.amount / 12 : f.amount;
      const rates = pool.filter((f) => f.role === "rate");
      const extras = pool.filter((f) => f.role === "extra");
      const bases = pool.filter(
        (f) => f.role === "flat" && f.covers !== undefined,
      );
      for (const f of rates) {
        const billed =
          seats === null ? 1 : Math.max(seats, section.minimum ?? 0);
        out.push({
          total: cents(monthly(f) * billed),
          currency: f.currency,
          plan,
          billing,
          basis:
            seats === null
              ? `${formatMoney(monthly(f), f.currency)} per user per month`
              : `${formatMoney(monthly(f), f.currency)} per user × ${billed} users${
                  section.minimum && section.minimum > seats
                    ? ` (a ${section.minimum}-seat minimum)`
                    : ""
                }`,
          excerpts: [f.excerpt],
          rate: monthly(f),
          ...(seats !== null && section.minimum && section.minimum > seats
            ? { withoutMinimum: cents(monthly(f) * seats) }
            : {}),
        });
      }
      const paired = extras.length === 1 && bases.length === 1;
      if (paired) {
        const base = bases[0]!;
        const extra = extras[0]!;
        if (base.currency === extra.currency) {
          const added = seats === null ? 0 : Math.max(0, seats - base.covers!);
          out.push({
            total: cents(monthly(base) + added * monthly(extra)),
            currency: base.currency,
            plan,
            billing,
            basis: `${formatMoney(monthly(base), base.currency)} for the first ${base.covers} users + ${added} × ${formatMoney(monthly(extra), extra.currency)}`,
            excerpts: [...new Set([base.excerpt, extra.excerpt])],
          });
        }
      }
      for (const f of pool.filter(
        (f) => f.role === "flat" && !(paired && f === bases[0]),
      )) {
        const limit = f.covers ?? section.upTo;
        out.push({
          total: cents(monthly(f)),
          currency: f.currency,
          plan,
          billing,
          basis: `${formatMoney(monthly(f), f.currency)} per month${limit ? ` for up to ${limit} users` : ""}`,
          excerpts: [f.excerpt],
          ...(seats !== null && limit !== undefined && seats > limit
            ? { invalid: `covers at most ${limit} users` }
            : {}),
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Trials

export type TrialEvidence = {
  status: "confirmed" | "denied" | "mixed" | "unstated";
  excerpt: string | null;
};
const TRIAL_DENIED =
  /\b(?:does not|doesn't|do not|don't|cannot|can't|will not|won't) (?:offer|have|include|provide|give)\b[^.!?\n]{0,30}\btrials?\b|\bno (?:free )?trials?\b|\bwithout an? (?:free )?trial\b|\btrials? (?:is|are) (?:not|no longer) (?:available|offered)\b|\bdemo only\b|\bno trial period\b/i;
const TRIAL_CONFIRMED =
  /\bfree trial\b|\b\d{1,3}[- ]days?(?: free)? trial\b|\btry\b[^.!?\n]{0,60}\bfree for \d{1,3} days\b|\bfirst \d{1,3} days (?:are |is )?free\b|\btrial\b[^.!?\n]{0,30}\bfree\b|\bfree for (?:the first )?\d{1,3} days\b/i;

/** Whether a captured page confirms a free trial, for `plan` when it names one. */
export function trialEvidence(passage: string, plan?: string): TrialEvidence {
  const planPattern = plan ? wordPattern(plan) : null;
  let confirmed: string | null = null;
  let planConfirmed: string | null = null;
  let denied: string | null = null;
  for (const raw of clip(passage, MAX_PASSAGE)
    .replace(/\r\n?/g, "\n")
    .split("\n")) {
    const line = raw.trim();
    if (!line || /^#{1,6}\s/.test(line)) continue;
    for (const sentence of sentences(line)) {
      if (TRIAL_DENIED.test(sentence)) denied ??= sentence;
      else if (TRIAL_CONFIRMED.test(sentence)) {
        confirmed ??= sentence;
        if (planPattern?.test(sentence)) planConfirmed ??= sentence;
      }
    }
  }
  if (planConfirmed) return { status: "confirmed", excerpt: planConfirmed };
  if (confirmed && denied) return { status: "mixed", excerpt: denied };
  if (confirmed) return { status: "confirmed", excerpt: confirmed };
  if (denied) return { status: "denied", excerpt: denied };
  return { status: "unstated", excerpt: null };
}

function wordPattern(text: string): RegExp | null {
  const plain = squash(text).slice(0, 60);
  if (!plain) return null;
  const escaped = plain
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/ /g, "\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu");
}

// ---------------------------------------------------------------------------------------------
// The request

export type RequestedItem = { name: string | null; url: string | null };
export type ComparisonRequest = {
  items: RequestedItem[];
  /** "eight products": how many rows the table needs, when stated. */
  count: number | null;
  seats: number | null;
  billing: Billing;
  pricing: boolean;
  wantsTable: boolean;
  wantsRecommendation: boolean;
  /** The owner allowed an unavailable price to be marked unknown, and has not withdrawn it. */
  unknownAllowed: boolean;
  /** Only products with a confirmed free trial may be recommended. */
  trialOnly: boolean;
};

const NUMBER_WORDS: Record<string, number> = {
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  twenty: 20,
};
const countOf = (word: string) =>
  NUMBER_WORDS[word.toLowerCase()] ?? Number(word);

function lastMatch(
  text: string,
  pattern: RegExp,
): { index: number; match: RegExpExecArray } | null {
  const global = new RegExp(
    pattern.source,
    pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
  );
  let last: { index: number; match: RegExpExecArray } | null = null;
  for (const match of text.matchAll(global))
    last = { index: match.index, match: match as RegExpExecArray };
  return last;
}

const LEADING = new Set([
  "and",
  "or",
  "&",
  "plus",
  "also",
  "then",
  "compare",
  "comparing",
  "check",
  "including",
  "between",
  "versus",
  "vs",
  "like",
  "such",
  "as",
]);
/** The product name just before an address: back to the nearest list delimiter, leading verbs dropped. */
function itemName(before: string, atLineStart: boolean): string | null {
  const parts = before.split(/[\n,;:•|(){}\]]|\.\s|\s[—–-]\s/);
  if (parts.length < 2 && !atLineStart) return null;
  const words = squash(
    (parts.at(-1) ?? "").replace(/^(?:[-*+]|\d{1,3}[.)])\s+/, ""),
  )
    .split(" ")
    .filter(Boolean);
  while (
    words.length > 1 &&
    (LEADING.has(words[0]!.toLowerCase()) || /^\p{Ll}/u.test(words[0]!))
  )
    words.shift();
  const name = words.join(" ");
  if (!name || name.length > 60 || words.length > 6 || !/\p{L}/u.test(name))
    return null;
  return name;
}

/** The products a request lists: "Name (URL)", "[Name](URL)", "Name: URL" or a bare URL. */
export function requestedItems(request: string): RequestedItem[] {
  const text = clip(request, MAX_REQUEST);
  const items: RequestedItem[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimUrl(match[0]);
    const key = pageKey(url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const lineStart = text.lastIndexOf("\n", match.index - 1) + 1;
    const from = Math.max(lineStart, match.index - 90);
    const before = text.slice(from, match.index);
    let name: string | null = null;
    const link = before.match(/\[([^\]\n]{1,60})\]\($/);
    if (link) name = squash(link[1]!);
    else if (/\(\s{0,2}$/.test(before))
      name = itemName(before.replace(/\(\s{0,2}$/, ""), from === lineStart);
    else {
      const labelled = before.match(
        /(?:^|[,;•])\s{0,4}(?:[-*+]|\d{1,3}[.)])?\s{0,4}([^\n,;:•()]{1,60}?)\s{0,2}(?::|[—–]|\s-)\s{0,2}$/,
      );
      if (labelled && (from === lineStart || labelled.index! > 0))
        name = itemName(labelled[1]!, true);
    }
    items.push({ name, url });
  }
  return items;
}

export function parseComparisonRequest(
  request: string,
): ComparisonRequest | null {
  const text = clip(request, MAX_REQUEST);
  const items = requestedItems(text);
  const counted = lastMatch(
    text,
    /\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|twenty|\d{1,2})\s(?:[\p{L}-]{1,30}\s){0,3}?(?:products|vendors|tools|apps|services|options|providers|platforms|companies|suppliers|solutions|offerings)\b/iu,
  );
  const count = counted ? countOf(counted.match[1]!) : null;
  const pricing =
    /\b(?:price|prices|pricing|priced|cost|costs|costing)\b/i.test(text);
  const comparing =
    /\bcompar|\bversus\b|\bvs\.?\s|\btable\b|\bside[- ]by[- ]side\b/i.test(
      text,
    );
  const listed = Math.max(items.length, count ?? 0);
  if (!comparing || listed < 2) return null;
  const seatMatch = lastMatch(
    text,
    /\b(?:for|of)\s(?:a\s(?:team|group|company)\sof\s)?(\d{1,5})\s(?:people|users|seats|members|employees|staff|persons|agents|team members|licen[cs]es)\b|\b(\d{1,5})[- ](?:person|people|user|seat|member)\s(?:team|company|group|organi[sz]ation)\b|\bteam of (\d{1,5})\b/i,
  );
  const seats = seatMatch
    ? Number(seatMatch.match[1] ?? seatMatch.match[2] ?? seatMatch.match[3])
    : null;
  const monthly =
    /\bmonthly\b|\bper month\b|\bmonth[- ]to[- ]month\b|\ba month\b/i.test(
      text,
    );
  const annual = /\bannual|\byearly\b|\bper year\b/i.test(text);
  const unknownAllowed = Boolean(unknownPricePermission(text));
  let trialOnly = false;
  for (const sentence of sentences(text)) {
    if (
      /\bfree trial|\btrial\b/i.test(sentence) &&
      /\b(?:ignore|drop|remove|forget|no longer|don't need|do not need|regardless of)\b[^.!?]{0,40}\btrials?\b/i.test(
        sentence,
      )
    )
      trialOnly = false;
    else if (
      /\bfree trial\b/i.test(sentence) &&
      /\bonly\b|\bmust\b|\brequire|\bexclusively\b/i.test(sentence) &&
      /\brecommend|\bpick|\bchoose|\bselect|\bsuggest|\bshortlist|\beligib/i.test(
        sentence,
      )
    )
      trialOnly = true;
  }
  return {
    items,
    count,
    seats,
    billing: annual && !monthly ? "annual" : "monthly",
    pricing,
    wantsTable: /\btable\b/i.test(text),
    wantsRecommendation: /\brecommend(?:ation|ations|ed|s)?\b/i.test(text),
    unknownAllowed,
    trialOnly,
  };
}

// ---------------------------------------------------------------------------------------------
// Tables

export type ParsedTable = { header: string[]; rows: string[][] };

/** Every Markdown pipe table in `text`, in order. */
export function pipeTables(text: string): ParsedTable[] {
  const lines = clip(text, MAX_DOCUMENT).replace(/\r\n?/g, "\n").split("\n");
  const tables: ParsedTable[] = [];
  for (let index = 0; index + 1 < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (
      !line.startsWith("|") ||
      !TABLE_SEPARATOR.test(lines[index + 1]!.trim())
    )
      continue;
    const header = splitCells(line);
    const rows: string[][] = [];
    let next = index + 2;
    for (; next < lines.length && rows.length < MAX_ROWS; next += 1) {
      const row = lines[next]!.trim();
      if (!row.startsWith("|")) break;
      rows.push(splitCells(row));
    }
    tables.push({ header, rows });
    index = next - 1;
  }
  return tables;
}

type Columns = {
  product: number;
  cost: number;
  currency: number;
  source: number;
  plan: number;
  trial: number;
  basis: number;
};
function columnsOf(header: readonly string[]): Columns {
  const find = (...patterns: RegExp[]) => {
    for (const pattern of patterns) {
      const index = header.findIndex((cell) => pattern.test(cell));
      if (index >= 0) return index;
    }
    return -1;
  };
  const product = find(
    /\b(?:product|vendor|tool|service|app|option|company|provider|platform|solution)s?\b/i,
    /\bname\b/i,
  );
  return {
    product: product >= 0 ? product : 0,
    cost: find(/\bcost\b|\btotal\b/i, /\bprice\b/i, /\bmonthly\b/i),
    currency: find(/\bcurrency\b/i),
    source: find(
      /\bsources?\b|\bevidence\b|\burls?\b|\blinks?\b|\breferences?\b|\bcitations?\b/i,
    ),
    plan: find(/^\s*plan\b|\bplan name\b|\btier\b|\bedition\b|\bpackage\b/i),
    trial: find(/\btrial\b/i),
    basis: find(
      /\bbasis\b|\brate\b|\bpricing\b|\bhow\b|\bcalculation\b|\bunit\b/i,
    ),
  };
}

// ---------------------------------------------------------------------------------------------
// The comparison

export type ComparisonDocument = {
  label: string;
  text: string;
  kind: "file" | "answer";
};
export type ComparisonInput = {
  spec: ComparisonRequest;
  /** Where the table may be, most expected first. */
  tableDocuments: readonly ComparisonDocument[];
  /** Where the recommendation must be stated; a file brief must state its figure. */
  briefDocuments: readonly ComparisonDocument[];
  /** null for an inline check of the drafts alone: the reply's own checks are skipped. */
  answer: string | null;
  sources: readonly SourceCapture[];
};

export const GAP_WORDS =
  /\b(?:unknown|unverified|unconfirmed|unavailable|inaccessible|incomplete|missing|failed|blocked|unable|cannot|can't|could not|couldn't|did not|didn't|was not|wasn't|were not|weren't|not (?:yet )?(?:been )?(?:verified|confirmed|read|readable|available|accessible|published|listed|found|checked|quoted))\b/i;

type RowState = {
  name: string;
  item: RequestedItem | null;
  cells: string[];
  stated: { amount: number; currency: string | null } | null;
  unknown: boolean;
  verified: boolean;
  /** Every successful capture the row cites, for trial checks. */
  evidence: SourceCapture[];
  /** The page's figure the row matched, when it was verified. */
  matched?: VerifiedRow;
};

/**
 * What a comparison check found: the failure strings (unchanged text and order), the mechanical
 * exceptions, the rows the pages confirm, and one finding per item it judged. A finding names its
 * subject ("row:<product>", "table", "trial", "recommendation", "answer:disclosure"), the branch
 * that fired as its kind ("row:basis", "table:missing") and, when it passed, a short confirmation.
 */
export type ComparisonResult = {
  failures: string[];
  exceptions: string[];
  rows: VerifiedRow[];
  findings: RecordFinding[];
};

export function checkComparison(input: ComparisonInput): ComparisonResult {
  const { spec } = input;
  const failures: string[] = [];
  const exceptions: string[] = [];
  const findings: RecordFinding[] = [];
  const named = spec.items.filter((item) => item.name);
  /** Push a failure and its finding together, so the failure order never changes. */
  const fail = (subject: string, kind: string, message: string) => {
    failures.push(message);
    findings.push({ subject, kind, result: "failed", message });
  };
  const failed = (subject: string) =>
    findings.some((f) => f.subject === subject && f.result === "failed");

  // Choose the first table that has a product column and, for a pricing request, a cost column.
  let found: {
    doc: ComparisonDocument;
    table: ParsedTable;
    columns: Columns;
  } | null = null;
  for (const doc of input.tableDocuments) {
    for (const table of pipeTables(doc.text)) {
      const columns = columnsOf(table.header);
      if (!table.rows.length || (spec.pricing && columns.cost < 0)) continue;
      found = { doc, table, columns };
      break;
    }
    if (found) break;
  }
  if (!found) {
    if (
      spec.wantsTable ||
      input.tableDocuments.some((d) => d.kind === "file")
    ) {
      const where =
        input.tableDocuments.find((d) => d.kind === "file")?.label ??
        "the reply";
      fail(
        "table",
        "table:missing",
        spec.pricing
          ? `No comparison table with a cost column was found in ${where}. Add a Markdown pipe table with one row per requested product and Product, Monthly cost, Currency and Source columns.`
          : `No comparison table was found in ${where}. Add a Markdown pipe table with one row per requested product.`,
      );
    }
    return { failures, exceptions, rows: [], findings };
  }
  const { doc, table, columns } = found;
  const where = doc.label;
  if (spec.pricing && columns.source < 0)
    fail(
      "table",
      "table:no_source",
      `The table in ${where} has no Source column. Add one with the address of the page each price was read from.`,
    );

  // Match rows to the requested products.
  const rows: RowState[] = [];
  const unrequested: string[] = [];
  for (const cells of table.rows) {
    const product = cells[columns.product] ?? "";
    if (!squash(product) || /^[\s:-]*$/.test(product)) continue;
    const cited =
      columns.source >= 0
        ? urlsIn(cells[columns.source] ?? "")
        : urlsIn(cells.join(" "));
    const item =
      named.find((candidate) => wordPattern(candidate.name!)?.test(product)) ??
      spec.items.find(
        (candidate) =>
          !candidate.name &&
          candidate.url &&
          cited.some((url) => sameSite(hostOf(url), hostOf(candidate.url!))),
      ) ??
      null;
    if (spec.items.length && !item) {
      unrequested.push(squash(product));
      continue;
    }
    rows.push({
      name: item?.name ?? squash(product),
      item,
      cells,
      stated: null,
      unknown: false,
      verified: false,
      evidence: [],
    });
  }
  for (const name of unrequested.slice(0, 4))
    fail(
      "table",
      "table:unrequested",
      `${name}: the table in ${where} has a row for a product the request does not list. Remove it or name the requested product it belongs to.`,
    );
  const byKey = new Map<string, RowState[]>();
  for (const row of rows) {
    const key = row.item
      ? (row.item.url ?? row.item.name!)
      : row.name.toLowerCase();
    byKey.set(key, [...(byKey.get(key) ?? []), row]);
  }
  for (const group of byKey.values())
    if (group.length > 1)
      fail(
        "table",
        "table:duplicate",
        `${group[0]!.name}: occurs ${group.length} times in the table in ${where}. Keep exactly one row for it.`,
      );
  const unique = [...byKey.values()].map((group) => group[0]!);
  if (spec.items.length) {
    for (const item of spec.items)
      if (![...byKey.keys()].includes(item.url ?? item.name ?? ""))
        fail(
          "table",
          "table:missing",
          `${item.name ?? item.url}: missing from the table in ${where}. Add its row${spec.pricing ? ", with its price or Unknown and the page you read" : ""}.`,
        );
  }
  const expected = Math.max(spec.items.length, spec.count ?? 0);
  if (
    expected &&
    unique.length !== expected &&
    spec.count &&
    spec.count > spec.items.length
  )
    fail(
      "table",
      "table:count",
      `The table in ${where} has ${unique.length} product rows; the request asks for ${expected}.`,
    );
  if (!failed("table"))
    findings.push({
      subject: "table",
      result: "passed",
      message: `The table in ${where} has one row for each requested product.`,
    });

  if (spec.pricing) {
    for (const row of unique) {
      const before = findings.length;
      const subject = `row:${row.name}`;
      checkPrice(row, {
        spec,
        columns,
        sources: input.sources,
        where,
        failures,
        exceptions,
        fail: (kind, message) => fail(subject, `row:${kind}`, message),
      });
      const evidence = row.evidence.map((s) => s.id);
      if (findings.length > before) {
        for (const finding of findings.slice(before))
          if (evidence.length) finding.evidence = evidence;
      } else if (row.matched)
        findings.push({
          subject,
          result: "passed",
          message: `${row.name}: ${formatMoney(row.matched.total, row.matched.currency)} matches its page.`,
          evidence: [row.matched.sourceId],
          row: row.matched,
        });
      else if (row.unknown)
        findings.push({
          subject,
          kind: "row:exception",
          result: "exception",
          message: `${row.name}: its price is unknown, which the request allows.`,
          ...(evidence.length ? { evidence } : {}),
        });
    }
  }
  if (spec.trialOnly && columns.trial >= 0) {
    for (const row of unique) {
      if (!row.evidence.length) continue;
      const claim = row.cells[columns.trial] ?? "";
      const claimsTrial =
        /\b(?:yes|free trial|\d{1,3}[- ]?days?)\b/i.test(claim) &&
        !/\b(?:no|none|not|demo)\b/i.test(claim);
      const deniesTrial = /\b(?:no|none|not offered|demo only)\b/i.test(claim);
      const plan = columns.plan >= 0 ? row.cells[columns.plan] : undefined;
      const status = bestTrial(row.evidence, plan);
      if (claimsTrial && status.status !== "confirmed")
        fail(
          "trial",
          "trial:unconfirmed",
          `${row.name}: the table says it has a free trial, but its page does not confirm one${status.excerpt ? ` (${quote(status.excerpt)})` : ""}.`,
        );
      else if (deniesTrial && status.status === "confirmed")
        fail(
          "trial",
          "trial:denied",
          `${row.name}: the table says it has no free trial, but its page confirms one (${quote(status.excerpt!)}).`,
        );
    }
  }

  // The recommendation must name a product from the table and agree with its row.
  let picked: RowState | null = null;
  if (spec.wantsRecommendation && input.briefDocuments.length) {
    const recommendations = input.briefDocuments.map((brief) => ({
      brief,
      pick: recommendationIn(brief.text, unique),
    }));
    const stated = recommendations.find((r) => r.pick)?.pick ?? null;
    picked = stated?.row ?? null;
    for (const { brief, pick } of recommendations) {
      if (!pick) {
        if (brief.kind === "file")
          fail(
            "recommendation",
            "recommendation:missing",
            `${brief.label} does not state which product from the table it recommends. Name one requested product in a sentence that says you recommend it, with its monthly cost.`,
          );
        continue;
      }
      const row = pick.row;
      if (row.unknown) {
        fail(
          "recommendation",
          "recommendation:unknown",
          `${brief.label} recommends ${row.name}, whose price is unknown. Recommend a product with a verified price.`,
        );
        continue;
      }
      if (spec.trialOnly) {
        const plan = columns.plan >= 0 ? row.cells[columns.plan] : undefined;
        const trial = bestTrial(row.evidence, plan);
        if (trial.status !== "confirmed")
          fail(
            "trial",
            "trial:ineligible",
            `${brief.label} recommends ${row.name}, but the request only allows products with a confirmed free trial and its page ${trial.excerpt ? `says ${quote(trial.excerpt)}` : "confirms no free trial"}. Recommend an eligible product and update every file that names the recommendation.`,
          );
      }
      if (!row.stated) continue;
      if (!pick.money) {
        if (brief.kind === "file")
          fail(
            "recommendation",
            "recommendation:no_cost",
            `${brief.label} recommends ${row.name} without its monthly cost. State ${formatMoney(row.stated.amount, row.stated.currency)} from the table in the recommendation.`,
          );
        continue;
      }
      const sameAmount = near(pick.money.amount, row.stated.amount);
      const sameCurrency =
        !row.stated.currency ||
        !pick.money.currency ||
        pick.money.currency === row.stated.currency;
      if (!sameAmount || !sameCurrency)
        fail(
          "recommendation",
          "recommendation:mismatch",
          `${brief.label} recommends ${row.name} at ${formatMoney(pick.money.amount, pick.money.currency)}, but its table row says ${formatMoney(row.stated.amount, row.stated.currency)}. Make the recommendation match the table.`,
        );
    }
    const answerPick =
      input.answer === null ? null : recommendationIn(input.answer, unique);
    if (
      stated &&
      answerPick &&
      answerPick.row !== stated.row &&
      input.briefDocuments.every((b) => b.kind === "file")
    )
      fail(
        "recommendation",
        "recommendation:conflict",
        `The reply recommends ${answerPick.row.name}, but ${recommendations.find((r) => r.pick)!.brief.label} recommends ${stated.row.name}. Recommend the same product in both.`,
      );
    if (picked && !failed("recommendation"))
      findings.push({
        subject: "recommendation",
        result: "passed",
        message: `The recommendation of ${picked.name} matches its row.`,
      });
  }
  if (spec.trialOnly && !failed("trial")) {
    const plan =
      picked && columns.plan >= 0 ? picked.cells[columns.plan] : undefined;
    if (
      !spec.wantsRecommendation ||
      (picked && bestTrial(picked.evidence, plan).status === "confirmed")
    )
      findings.push({
        subject: "trial",
        result: "passed",
        message: "Every trial claim agrees with its page.",
      });
  }

  // Every unknown must be disclosed in the final reply.
  if (input.answer !== null) {
    const answer = input.answer;
    for (const row of unique.filter((r) => r.unknown)) {
      const pattern = wordPattern(row.name);
      const disclosed = sentences(answer).some(
        (s) => GAP_WORDS.test(s) && pattern?.test(s),
      );
      if (!disclosed)
        fail(
          "answer:disclosure",
          "answer:disclosure",
          `The reply does not say that ${row.name}'s price is unknown and why. State it in the final reply.`,
        );
    }
  }
  return {
    failures,
    exceptions,
    rows: unique.flatMap((row) => (row.matched ? [row.matched] : [])),
    findings,
  };
}

function bestTrial(
  evidence: readonly SourceCapture[],
  plan?: string,
): TrialEvidence {
  const results = evidence.map((source) => trialEvidence(source.passage, plan));
  return (
    results.find((r) => r.status === "confirmed") ??
    results.find((r) => r.status === "denied" || r.status === "mixed") ??
    results[0] ?? { status: "unstated", excerpt: null }
  );
}

function recommendationIn(text: string, rows: readonly RowState[]) {
  const all = sentences(text);
  for (let index = 0; index < all.length; index += 1) {
    const sentence = all[index]!;
    const keyword = sentence.search(/\brecommend/i);
    if (
      keyword < 0 ||
      /\b(?:not|n't|never|cannot)\s(?:\w+\s)?recommend/i.test(sentence)
    )
      continue;
    const positions = rows
      .map((row) => ({
        row,
        at: sentence.search(wordPattern(row.name) ?? /$^/),
      }))
      .filter((p) => p.at >= 0);
    if (!positions.length) continue;
    const after = positions
      .filter((p) => p.at > keyword)
      .sort((a, b) => a.at - b.at);
    const pick = after[0] ?? positions.sort((a, b) => b.at - a.at)[0]!;
    const dollar = "USD";
    const next = positions
      .filter((p) => p.at > pick.at)
      .sort((a, b) => a.at - b.at)[0]?.at;
    let money = moneyIn(sentence.slice(pick.at, next), dollar)[0] ?? null;
    // Allow the figure in the next sentence or two when they do not turn to another product.
    for (
      let later = index + 1;
      !money && later < Math.min(all.length, index + 3);
      later += 1
    ) {
      const following = all[later]!;
      if (
        rows.some(
          (row) => row !== pick.row && wordPattern(row.name)?.test(following),
        )
      )
        break;
      money = moneyIn(following, dollar)[0] ?? null;
    }
    return { row: pick.row, money };
  }
  return null;
}

function checkPrice(
  row: RowState,
  context: {
    spec: ComparisonRequest;
    columns: Columns;
    sources: readonly SourceCapture[];
    where: string;
    failures: string[];
    exceptions: string[];
    /** Push one failure with the name of the branch that fired. */
    fail: (kind: string, message: string) => void;
  },
) {
  const { spec, columns, sources, exceptions, fail } = context;
  const cost = columns.cost >= 0 ? (row.cells[columns.cost] ?? "") : "";
  const cited =
    columns.source >= 0 ? urlsIn(row.cells[columns.source] ?? "") : [];
  const site = hostOf(row.item?.url ?? cited[0] ?? "");
  const unknownWord =
    /\bunknown\b|\bunavailable\b|\bnot (?:available|listed|published|confirmed)\b|^\s*(?:n\/a|tbd|—|-)\s*$/i.test(
      cost,
    );
  const pageCurrency = (passages: readonly SourceCapture[]) =>
    declaredDollar(passages.map((s) => s.passage).join("\n"));
  const reads = sources.filter((s) => sameSite(hostOf(s.url), site));
  const successful = reads.filter((s) => okStatus(s.status));
  const failed = reads.filter((s) => !okStatus(s.status));

  if (unknownWord && !moneyIn(cost).length) {
    row.unknown = true;
    const target = row.item?.url ?? cited[0] ?? null;
    const derivable = successful
      .map((s) => ({
        s,
        c: candidates(readPricing(s.passage), spec.seats, spec.billing).filter(
          (c) => !c.invalid,
        ),
      }))
      .find((x) => x.c.length);
    if (derivable) {
      fail(
        "unknown_derivable",
        `${row.name}: marked unknown, but its page ${derivable.s.url} was read and states a ${spec.billing === "monthly" ? "monthly" : "annual"} price (${quote(derivable.c[0]!.excerpts[0]!)}). Compute its cost from that passage.`,
      );
      return;
    }
    const attempt = failed.find(
      (s) => !target || pageKey(s.url) === pageKey(target),
    );
    if (
      reads.length &&
      target &&
      cited.length &&
      !cited.some(
        (url) =>
          sameSite(hostOf(url), site) &&
          reads.some((s) => pageKey(s.url) === pageKey(url)),
      )
    ) {
      fail(
        "no_source",
        `${row.name}: cite the vendor page actually tried for this unavailable price.`,
      );
      return;
    }
    const reason = attempt
      ? `${attempt.url} could not be read (HTTP ${attempt.status})`
      : successful[0]
        ? `${successful[0].url} was read but states no ${spec.billing === "monthly" ? "monthly" : "annual"} price${spec.seats ? ` for ${spec.seats} users` : ""}`
        : null;
    if (!reason) {
      fail(
        "never_read",
        `${row.name}: marked unknown, but ${target ? `its page ${target}` : "no page for it"} was never read. Read the vendor's pricing page before marking the price unknown.`,
      );
      return;
    }
    if (!spec.unknownAllowed) {
      fail(
        "unknown_not_permitted",
        `${row.name}: the price is unconfirmed because ${reason}, and the request requires every price to be confirmed. Confirm it from another page on the vendor's site; otherwise the comparison is incomplete and must be reported as such.`,
      );
      return;
    }
    if (cited.length === 0 && target)
      fail(
        "no_source",
        `${row.name}: marked unknown without the page that was tried. Put ${target} in its Source column.`,
      );
    exceptions.push(
      `${row.name}: price unknown; ${reason}. The request allows unavailable prices to be marked unknown.`,
    );
    return;
  }

  const dollar = pageCurrency(successful.length ? successful : reads);
  const stated = cellAmount(cost, dollar);
  if (!stated) {
    fail(
      "cost_cell",
      `${row.name}: the cost cell ${quote(cost || "(empty)")} holds no amount. Give the ${spec.seats ? `monthly total for ${spec.seats} users` : "monthly price"} or mark it Unknown.`,
    );
    return;
  }
  const currencyCell =
    columns.currency >= 0 ? (row.cells[columns.currency] ?? "") : "";
  const currency =
    currencyWord(currencyCell) ?? stated.currency ?? currencyWord(cost);
  row.stated = { amount: stated.amount, currency };
  if (!currency)
    fail(
      "currency",
      `${row.name}: ${formatMoney(stated.amount, null)} states no currency. Add the currency the page quotes.`,
    );

  if (!cited.length) {
    fail(
      "no_source",
      `${row.name}: ${formatMoney(stated.amount, currency)} cites no page. Put the address of the vendor page you read in its Source column.`,
    );
    return;
  }
  if (
    row.item?.url &&
    !cited.some((url) => sameSite(hostOf(url), hostOf(row.item!.url!)))
  )
    fail(
      "off_site",
      `${row.name}: the price cites ${cited[0]}, which is not on the vendor's site (${hostOf(row.item.url)}). Check it against the vendor's own page.`,
    );
  const evidence = successful.filter((s) =>
    cited.some((url) => pageKey(url) === pageKey(s.url)),
  );
  row.evidence = evidence;
  if (!evidence.length) {
    const failedCite = sources.find((s) =>
      cited.some((url) => pageKey(url) === pageKey(s.url)),
    );
    fail(
      failedCite ? "no_evidence" : "never_read",
      failedCite
        ? `${row.name}: ${formatMoney(stated.amount, currency)} has no evidence: ${failedCite.url} could not be read (HTTP ${failedCite.status}). ${spec.unknownAllowed ? "Mark it Unknown or cite a page that was read." : "Confirm it from a page on the vendor's site that can be read."}`
        : `${row.name}: ${formatMoney(stated.amount, currency)} cites ${cited[0]}, which was never read. Read that page or cite the page the price came from.`,
    );
    return;
  }

  const plan = [
    columns.plan >= 0 ? row.cells[columns.plan] : "",
    columns.basis >= 0 ? row.cells[columns.basis] : "",
  ].join(" ");
  const options = evidence.flatMap((s) =>
    candidates(readPricing(s.passage), spec.seats, spec.billing),
  );
  const other = evidence.flatMap((s) =>
    candidates(
      readPricing(s.passage),
      spec.seats,
      spec.billing === "monthly" ? "annual" : "monthly",
    ),
  );
  const plans = [
    ...new Set(options.filter((c) => !c.invalid).map((c) => c.plan)),
  ];
  let pool = options;
  if (plans.length > 1) {
    const chosen = plans.filter(
      (name) => name && wordPattern(name)?.test(plan),
    );
    const distinct = new Set(
      options.filter((c) => !c.invalid).map((c) => `${c.total}|${c.currency}`),
    );
    if (chosen.length) pool = options.filter((c) => chosen.includes(c.plan));
    else if (distinct.size > 1) {
      fail(
        "plan_ambiguous",
        `${row.name}: its page lists several plans (${plans.filter(Boolean).slice(0, 4).join(", ") || "unnamed"}) with different prices, and the row does not say which one ${formatMoney(stated.amount, currency)} uses. Name the plan in the row.`,
      );
      return;
    }
  }
  const valid = pool.filter((c) => !c.invalid);
  const seatsText = spec.seats ? ` for ${spec.seats} users` : "";
  const match = valid.find(
    (c) =>
      near(c.total, stated.amount) && (!currency || c.currency === currency),
  );
  if (match) {
    row.verified = true;
    const page = evidence.find((s) =>
      candidates(readPricing(s.passage), spec.seats, spec.billing).some(
        (c) =>
          c.plan === match.plan &&
          near(c.total, match.total) &&
          c.currency === match.currency,
      ),
    )!;
    row.matched = {
      product: row.name,
      plan: match.plan || null,
      total: match.total,
      currency: match.currency,
      basis: match.basis,
      url: page.url,
      sourceId: page.id,
      seats: spec.seats,
      stage: "table",
    };
    return;
  }
  const show = (c: Candidate) =>
    `${formatMoney(c.total, c.currency)} (${c.basis}; ${quote(c.excerpts.join(" "))})`;
  const right = valid.slice(0, 2).map(show).join(" or ");
  const currencyOnly = valid.find((c) => near(c.total, stated.amount));
  const wrongBasis = other.find(
    (c) =>
      !c.invalid &&
      near(c.total, stated.amount) &&
      (!currency || c.currency === currency),
  );
  const perUser = valid.find(
    (c) =>
      c.rate !== undefined &&
      spec.seats &&
      spec.seats > 1 &&
      near(c.rate, stated.amount),
  );
  const noMinimum = valid.find(
    (c) =>
      c.withoutMinimum !== undefined && near(c.withoutMinimum, stated.amount),
  );
  const overLimit = pool.find((c) => c.invalid && near(c.total, stated.amount));
  const fix = " Correct the row and every figure that depends on it.";
  if (currencyOnly && currency)
    fail(
      "currency",
      `${row.name}: the page quotes ${formatMoney(currencyOnly.total, currencyOnly.currency)}, not ${currency}. Use the currency the page states (${quote(currencyOnly.excerpts[0]!)}).${fix}`,
    );
  else if (noMinimum)
    fail(
      "minimum",
      `${row.name}: ${formatMoney(stated.amount, currency)} ignores the plan's seat minimum. The page gives ${show(noMinimum)}.${fix}`,
    );
  else if (perUser)
    fail(
      "per_user",
      `${row.name}: ${formatMoney(stated.amount, currency)} is the per-user rate, not the cost${seatsText}. The page gives ${show(perUser)}.${fix}`,
    );
  else if (wrongBasis)
    fail(
      "basis",
      `${row.name}: ${formatMoney(stated.amount, currency)} uses the ${wrongBasis.billing === "annual" ? "annual-billing" : "monthly-billing"} price (${quote(wrongBasis.excerpts[0]!)}). ${right ? `On ${spec.billing === "monthly" ? "monthly" : "annual"} billing the page gives ${right}${seatsText}.` : `Find the ${spec.billing === "monthly" ? "monthly" : "annual"} option or document why it is unavailable.`}${fix}`,
    );
  else if (overLimit)
    fail(
      "over_limit",
      `${row.name}: ${formatMoney(stated.amount, currency)} uses a plan that ${overLimit.invalid} (${quote(overLimit.excerpts[0]!)}), so it does not cover ${spec.seats} users.${fix}`,
    );
  else if (right)
    fail(
      "mismatch",
      `${row.name}: ${formatMoney(stated.amount, currency)} does not follow from its page. It gives ${right}${seatsText}.${fix}`,
    );
  else
    fail(
      "unsupported",
      `${row.name}: ${formatMoney(stated.amount, currency)} is not supported by ${evidence[0]!.url}: the captured page states no ${spec.billing === "monthly" ? "monthly-billing" : "annual-billing"} price that gives this figure${seatsText}. Quote the plan's ${spec.billing === "monthly" ? "monthly" : "annual"} rate from the page${spec.unknownAllowed ? " or mark it Unknown with the reason" : ""}.`,
    );
}
