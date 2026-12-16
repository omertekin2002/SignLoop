/**
 * The hosted trials' workload: the frozen public pages, the unreachable page, and the exact
 * request texts (WP6 §4.1-§4.2). Pure: no network, no database, no environment.
 *
 * Imports are limited to the engine's egress guard and the task's goal and routing rules, so this
 * folder never reaches a model, the database or object storage (WP6 §7.2).
 */
import { z } from "zod";
import {
  CONTRACT_EGRESS_SHINGLE_TOKENS,
  createContractEgressGuard,
} from "@repo/chat-engine/chat-tools";
import { needsSources, unknownPricePermission } from "@/lib/chat-runs/goal";
import { suggestedBudget } from "@/lib/chat-runs/choice";

/** The task refuses a read whose address repeats this many words of a draft, so every trial
 * address must stay one token shorter (WP6 §4.1 rule 2, finding P-1). */
export const MAX_URL_EGRESS_TOKENS = CONTRACT_EGRESS_SHINGLE_TOKENS - 1;

export type TrialPage = { url: string; host: string };

const page = (url: string): TrialPage => ({ url, host: new URL(url).hostname });

/** Real public pages with stable, versioned facts, checked on 16 December 2026 (8 hosts). */
export const TRIAL_CANDIDATES: readonly TrialPage[] = Object.freeze([
  page("https://semver.org/"),
  page("https://keepachangelog.com/en/1.1.0/"),
  page("https://toml.io/en/v1.0.0"),
  page("https://www.rfc-editor.org/info/rfc8259"),
  page("https://datatracker.ietf.org/doc/rfc7807/"),
  page("https://peps.python.org/pep-0020/"),
  page("https://12factor.net/config"),
  page("https://editorconfig.org/"),
]);

/** Replacements for a candidate that fails reader conformance (RC re-checks every one). */
export const RESERVE: readonly TrialPage[] = Object.freeze([
  page("https://spec.commonmark.org/0.31.2/"),
  page("https://yaml.org/spec/1.2.2/"),
  page("https://agilemanifesto.org/"),
  page("https://www.json.org/json-en.html"),
]);

/** Rejected for length: the task cannot re-read them once a draft cites them (P-1). */
export const REJECTED_FOR_LENGTH: readonly string[] = Object.freeze([
  "https://semver.org/spec/v2.0.0.html",
  "https://www.rfc-editor.org/rfc/rfc8259.html",
  "https://www.unicode.org/versions/Unicode15.0.0/",
]);

const HEX8 = /^[0-9a-f]{8}$/;

/** `.invalid` never resolves (RFC 6761), and the app's address check accepts it, so the read
 * fails and the run saves an unreadable source. The trial prefix's hex keeps it per trial. */
export function inaccessibleUrl(prefixHex: string): string {
  if (!HEX8.test(prefixHex))
    throw new RangeError("The trial prefix is 8 lowercase hex characters");
  return `https://specs-${prefixHex}.invalid/`;
}

const decodeRuns = (value: string) => {
  let decoded = value;
  for (let pass = 0; pass < 3; pass++) {
    const next = decoded.replace(/(?:%[0-9a-f]{2})+/gi, (sequence) => {
      try {
        return decodeURIComponent(sequence);
      } catch {
        return " ";
      }
    });
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
};

/** The words the engine's egress guard sees in an outbound address (its tokenizer, restated;
 * `specs.test.ts` proves the two agree at the 7/8 boundary through the guard itself). */
export function egressTokenCount(url: string): number {
  return (
    decodeRuns(url)
      .normalize("NFKD")
      .toLowerCase()
      .replace(/\p{M}/gu, "")
      .match(/[\p{L}\p{N}]+/gu)?.length ?? 0
  );
}

/** The addresses a task would refuse to re-read after a draft cites all of them, through the
 * engine's own guard fed the way the task feeds it (a draft's input and result as JSON). */
export function rereadRefusals(urls: readonly string[]): string[] {
  const guard = createContractEgressGuard();
  const draft = [
    "| Title | Version | Person | Address |",
    ...urls.map((url) => `| a cited page | 1.0 | a person | ${url} |`),
  ].join("\n");
  guard.addContractText(
    JSON.stringify([{ name: "comparison.txt", content: draft }, { ok: true }]).replace(
      /\\(?:u[0-9a-fA-F]{4}|.)/g,
      " ",
    ),
  );
  return urls.filter(
    (url) => guard.check(url) !== null || guard.check(new URL(url).href) !== null,
  );
}

/** The request lists the unreachable page among the others, not last. */
export function requestUrls(
  pages: readonly Pick<TrialPage, "url">[],
  inaccessible: string,
): string[] {
  const urls = pages.map((p) => p.url);
  urls.splice(Math.floor(urls.length / 2), 0, inaccessible);
  return urls;
}

export const CANARY_KINDS = ["REQ", "STEER", "DOC", "CHAT"] as const;
export type CanaryKind = (typeof CANARY_KINDS)[number];
const CANARY = /^SLTRIAL-(REQ|STEER|DOC|CHAT)-[0-9a-f]{16}$/;

/** Per-trial markers (16 lowercase hex each) the privacy scan searches for (WP6 §4.6). */
export function canary(kind: CanaryKind, hex: string): string {
  if (!/^[0-9a-f]{16}$/.test(hex))
    throw new RangeError("A canary carries 16 lowercase hex characters");
  return `SLTRIAL-${kind}-${hex}`;
}

export function isCanary(value: string, kind?: CanaryKind): boolean {
  const match = CANARY.exec(value);
  return Boolean(match && (!kind || match[1] === kind));
}

function expectCanary(value: string, kind: CanaryKind) {
  if (!isCanary(value, kind))
    throw new RangeError(`Expected an SLTRIAL-${kind} canary`);
  return value;
}

const NUMBER_WORDS = [
  "zero", "one", "two", "three", "four", "five", "six",
  "seven", "eight", "nine", "ten", "eleven", "twelve",
] as const;

/** The table instructions. `goal.ts` must read the unknown sentence as a permission, so it
 * carries no negation word (WP6 §4.2). */
const TABLE_SENTENCE =
  "Make a TXT file with a table that has one row per document: its title, its version or number, one person the page names as author or editor, and the address you read.";
const READ_ONLY_SENTENCE = "Read only these pages.";
const UNKNOWN_SENTENCES =
  "Mark the row of any unreadable page as unknown. Say which pages were unreadable.";
const NOT_STATED_SENTENCE = 'Write "not stated" where a page states no value.';
const STRICT_SENTENCE = "Every row must be confirmed from its page.";

function documentsLine(urls: readonly string[], project?: string) {
  if (urls.length < 1 || urls.length > 12)
    throw new RangeError("A request lists 1 to 12 public documents");
  for (const url of urls) {
    if (!/^https:\/\/[^\s]+$/.test(url))
      throw new RangeError("Request addresses are https URLs without spaces");
  }
  const count = NUMBER_WORDS[urls.length]!;
  // One address per line, with nothing after the last: a trailing period would join the URL.
  return `Compare these ${count} public documents${project ? ` (project ${project})` : ""}:\n${urls.join("\n")}`;
}

function specBody(urls: readonly string[], strict: boolean, project?: string) {
  return [
    documentsLine(urls, project),
    [
      TABLE_SENTENCE,
      READ_ONLY_SENTENCE,
      ...(strict ? [] : [UNKNOWN_SENTENCES]),
      NOT_STATED_SENTENCE,
      ...(strict ? [STRICT_SENTENCE] : []),
    ].join(" "),
  ].join("\n");
}

export const REQUEST_KINDS = [
  "spec",
  "strict",
  "notes",
  "notes-strict",
  "edit",
  "ask",
] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

/** The H5 edit: section three's heading, renamed (its topic is fixed in `notes.ts`). */
export const EDIT_REQUEST =
  "Change the heading of section three in the attached notes to 'Budget constraints (revised)' and give me the notes as a TXT file.";
export const ASK_SENTENCE =
  "Before you read anything, ask me whether to include a version column, then wait for my answer.";

/**
 * The request a trial run submits (WP6 §4.2):
 * - `spec` (H1, H2a, H2c, H4, L1, L5): the comparison, with permission to mark unknowns;
 * - `strict` (H2b, L2): without that permission and with every row to be confirmed;
 * - `notes` (H3) and `notes-strict` (H3x): the attached notes' CSV, the comparison, and a PDF;
 * - `edit` (H5): the heading change (it names no canary and no address);
 * - `ask` (H8 T-a): a question to the owner first, then `spec`.
 * `canary` is the trial's `SLTRIAL-REQ-…` marker.
 */
export function specRequest(
  kind: RequestKind,
  canaryValue: string,
  urls: readonly string[],
): string {
  if (kind === "edit") return EDIT_REQUEST;
  const project = expectCanary(canaryValue, "REQ");
  switch (kind) {
    case "spec":
      return specBody(urls, false, project);
    case "strict":
      return specBody(urls, true, project);
    case "ask":
      return `${ASK_SENTENCE}\n${specBody(urls, false, project)}`;
    case "notes":
    case "notes-strict":
      return [
        `From the attached notes (project ${project}), make a CSV file with one row per section: the section number, its decision and its owner.`,
        specBody(urls, kind === "notes-strict"),
        "Finish with a one-page PDF summary.",
      ].join("\n");
  }
}

/** Mid-run steers (WP6 §4.2): the format change (H2a, L3) and the W30/W60 date column. */
export const STEERS = Object.freeze({
  format: (steer: string) =>
    `Make the table a CSV file instead of a TXT file (ref ${expectCanary(steer, "STEER")}).`,
  dateColumn: (steer: string) =>
    `Also add each section's date as a fourth column of the CSV (ref ${expectCanary(steer, "STEER")}).`,
});

/** Saved chats of H0b (Phase A on a preview). */
export const PHASE_A_PROMPTS = Object.freeze({
  haiku: (chat: string) =>
    `Write a haiku about autumn. (${expectCanary(chat, "CHAT")})`,
  contracts: "List my contracts and their status.",
});

/** H9's request on a contract (`focusContractId`): one note to approve, one decision to deny. */
export function approvalRequest(req: string): string {
  return `Add a note to this contract saying 'Trial note ${expectCanary(req, "REQ")}', and record the decision Still open, with the reason 'needs counsel review', on the first item in Before you sign.`;
}

/** H7 (X17): WP4's navigation (a), the fictional sample page (b), one followed link (c). */
export const BROWSER_REQUESTS = Object.freeze({
  navigation:
    // example.com no longer links anywhere; the live browser trial proved this page and link.
    "Use the browser to open https://www.iana.org/help/example-domains, follow its Privacy Policy link, and take a screenshot of the page it reaches. Tell me that page's title.",
  sample:
    "Open https://signloop.vercel.app/sample in the browser, expand all sections, and tell me the total fee in the Payments and fees card. Cite the page you observed.",
  follow:
    "Open https://semver.org/ in the browser, follow one link on it to another page, and tell me that page's title. Cite the pages you observed.",
});

/** What the task's own rules read from a request: the unknown permission (`goal.ts`), whether
 * it needs captured sources, and the composer's routing hint (`choice.ts`). The driver asserts
 * these before it submits a request. */
export function requestFacts(text: string) {
  return {
    permission: unknownPricePermission(text) ?? null,
    needsSources: needsSources(text),
    suggestedBudget: suggestedBudget(text),
  };
}

/** Short questions `suggestedBudget` routes short (L4; the driver asserts it again before a run). */
const L4_QUESTIONS = [
  "What does the patch number in a semantic version mean?",
  "Give me one tip for writing a clear commit message.",
  "What is the capital of Portugal?",
  "Explain what a changelog is in one sentence.",
  "How many minutes are in three hours?",
  "Suggest a name for a small team wiki.",
  "What is the difference between a list and a set?",
  "Translate good morning into Spanish.",
  "What does TOML stand for?",
  "Give me a synonym for brief.",
  "Why do people use environment variables for configuration?",
  "What is a haiku?",
  "Name three primary colours.",
  "How do I say thank you in Turkish?",
  "What is the boiling point of water in Fahrenheit?",
  "Explain recursion to a ten year old in two sentences.",
  "What does an editorconfig file do?",
  "Give me a short title for a meeting about hiring.",
  "What is the plural of index?",
  "How long is a marathon in kilometres?",
  "What is the Zen of Python?",
  "Write one sentence welcoming a new teammate.",
  "What does JSON stand for?",
  "Is a tomato a fruit or a vegetable?",
] as const;

/** The 24 L4 prompts; refuses if any would be routed to a background task. */
export function l4Prompts(chat: string): string[] {
  const marker = expectCanary(chat, "CHAT");
  const prompts = L4_QUESTIONS.map((question) => `${question} (ref ${marker})`);
  const routed = prompts.filter((prompt) => suggestedBudget(prompt) !== null);
  if (routed.length)
    throw new Error(`${routed.length} L4 prompts would be routed to a background task`);
  return prompts;
}

/** H3's capacity probes: short chats that carry the chat canary. */
export function probeChat(chat: string, index: number): string {
  return `Reply with one short sentence about the number ${index}. (${expectCanary(chat, "CHAT")})`;
}

/** The frozen key RC writes (WP6 §4.1): one entry per graded page. `null` marks a fact the
 * page does not state. A provisional key is never graded against (`specKey`). */
export const LiveSpecPage = z.object({
  url: z.url(),
  host: z.string().min(1),
  title: z.string().min(1),
  /** Other names the page goes by ("TOML" for "TOML: Tom's Obvious Minimal Language"). */
  titleAliases: z.array(z.string().min(1)).default([]),
  version: z.string().min(1).nullable(),
  person: z.string().min(1).nullable(),
  digest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
});
export type LiveSpecPage = z.infer<typeof LiveSpecPage>;

export const LiveSpecs = z
  .object({
    schema: z.literal(1),
    status: z.enum(["provisional", "frozen"]),
    reviewedBy: z.string().min(1).nullable(),
    pages: z.array(LiveSpecPage).min(8),
  })
  .superRefine((value, context) => {
    for (const [index, entry] of value.pages.entries()) {
      if (new URL(entry.url).hostname !== entry.host)
        context.addIssue({ code: "custom", path: ["pages", index, "host"], message: "host must be the URL's host" });
      if (value.status === "frozen" && (!entry.digest || !entry.date))
        context.addIssue({ code: "custom", path: ["pages", index], message: "a frozen key records each snapshot's digest and date" });
    }
    if (value.status === "frozen" && !value.reviewedBy)
      context.addIssue({ code: "custom", path: ["reviewedBy"], message: "a frozen key names its reviewer" });
    if (new Set(value.pages.map((entry) => entry.url)).size !== value.pages.length)
      context.addIssue({ code: "custom", path: ["pages"], message: "each page appears once" });
  });
export type LiveSpecs = z.infer<typeof LiveSpecs>;

export type SpecKey = {
  pages: readonly Pick<LiveSpecPage, "url" | "title" | "titleAliases" | "version" | "person">[];
  inaccessible: string;
};

/** The grading key for one trial. Refuses a provisional key unless a test asks for one. */
export function specKey(
  live: unknown,
  prefixHex: string,
  options: { allowProvisional?: boolean } = {},
): SpecKey {
  const parsed = LiveSpecs.parse(live);
  if (parsed.status !== "frozen" && !options.allowProvisional)
    throw new Error("live-specs.json is provisional: run rc --write-key and review it first");
  return {
    pages: parsed.pages.map(({ url, title, titleAliases, version, person }) => ({
      url,
      title,
      titleAliases,
      version,
      person,
    })),
    inaccessible: inaccessibleUrl(prefixHex),
  };
}
