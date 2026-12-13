import type { AnalysisResult } from "@/lib/schemas";
import { regionalComparisonsView } from "@/lib/regional-comparisons";
import { buildYourSide } from "@/lib/your-side";
import { PROJECT_CONTEXT_HEADING, projectContextUsed } from "@/lib/project-context-used";
import {
  PROJECT_DIFFERENCES_HEADING,
  projectDifferencesView,
} from "@/lib/project-differences-view";

/**
 * The fixed ids of the contract page's and `/sample`'s top-level sections, in page order. The
 * "Contract sections" nav links to them, and later work (reading order, header actions) shares
 * them, so they never change with a heading's wording. `red-flags` is older than the nav: Before
 * you sign's finding links sit inside it.
 */
export const CONTRACT_SECTION_IDS = {
  compare: "compare",
  overview: "overview",
  party: "your-party",
  jurisdiction: "jurisdiction",
  yourSide: "your-side",
  beforeYouSign: "before-you-sign",
  payments: "payments-and-fees",
  term: "term-and-exit",
  obligations: "obligations",
  keyDates: "key-dates",
  findings: "red-flags",
  regionalComparisons: "regional-comparisons",
  projectDifferences: "project-differences",
  projectContext: "project-context",
  chats: "chats",
  notes: "notes",
  history: "history",
} as const;

export type ContractSectionKey = keyof typeof CONTRACT_SECTION_IDS;
export type ContractSectionId = (typeof CONTRACT_SECTION_IDS)[ContractSectionKey];

/** Each section's name in the nav: short, and the same wording as its heading where it can be. */
export const CONTRACT_SECTION_LABELS: Record<ContractSectionKey, string> = {
  compare: "Changes since the earlier draft",
  overview: "Overview",
  party: "Which party are you?",
  jurisdiction: "Jurisdiction",
  yourSide: "Your side",
  beforeYouSign: "Before you sign",
  payments: "Payments and fees",
  term: "Term, renewal and how it ends",
  obligations: "Obligations",
  keyDates: "Key dates",
  findings: "Findings and draft emails",
  regionalComparisons: "Regional comparisons",
  projectDifferences: PROJECT_DIFFERENCES_HEADING,
  projectContext: PROJECT_CONTEXT_HEADING,
  chats: "Chats",
  notes: "Your notes",
  history: "Analysis history",
};

/**
 * The reference cards a person can collapse, and whether each starts open. Payments and fees and
 * Term hold the core commercial terms, so they start open; the long reference lists start closed
 * behind a count, since Before you sign already links every finding and Unclear item. Against your
 * project starts closed behind its count of differences, and Project context used is background,
 * not a caution, so it starts closed behind its document count too. Nothing else
 * collapses: the notices, Overview, the party and Jurisdiction cards, Your side, Before you sign, the
 * draft comparison, chats, notes and history always show.
 */
export const COLLAPSIBLE_SECTION_DEFAULTS = {
  payments: true,
  term: true,
  obligations: false,
  keyDates: false,
  findings: false,
  regionalComparisons: false,
  projectDifferences: false,
  projectContext: false,
} as const satisfies Partial<Record<ContractSectionKey, boolean>>;

export type CollapsibleSectionKey = keyof typeof COLLAPSIBLE_SECTION_DEFAULTS;

export function isCollapsibleSection(key: ContractSectionKey): key is CollapsibleSectionKey {
  return Object.hasOwn(COLLAPSIBLE_SECTION_DEFAULTS, key);
}

/**
 * The classes and focus target every section card carries: a jump stops a little below the
 * viewport's top edge, and the nav can move focus to the card itself (`tabIndex={-1}`), whose ring
 * shows only for keyboard users.
 */
export const CONTRACT_SECTION_TARGET =
  "scroll-mt-6 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

/** The props that make an element the target of the nav's link to `key`. */
export function contractSectionTarget(key: ContractSectionKey) {
  return { id: CONTRACT_SECTION_IDS[key], tabIndex: -1 } as const;
}

export type ContractSectionLink = { key: ContractSectionKey; id: ContractSectionId; label: string };

/**
 * The sections a contract page renders, in page order, as the nav lists them: the draft comparison,
 * Overview, the party and Jurisdiction cards, Your side, Before you sign, the detail groups (Payments
 * and fees, Term, Obligations, Key dates, Findings and draft emails, Regional comparisons, Against
 * your project, then Project context used), and the chats, notes and history. It mirrors the pages'
 * own conditions: the draft comparison only when one is on screen, the decision groups only with an
 * analysis (Regional comparisons only when that analysis has a card of them, Against your project
 * only when it stored a `project_differences` list (`projectDifferencesView`), Project context used
 * only when it recorded project documents (`projectContextUsed`), Your side only when `buildYourSide` has something to say for the
 * latest analysis's listed confirmed party), the party and Jurisdiction cards always, and the chats,
 * notes and history only where the page has them. `/sample` has the comparison only while its
 * **Compare with its earlier draft** is open, and no chats, notes or history.
 */
export function contractSectionLinks({
  compare = false,
  analysis,
  chats = false,
  notes = false,
  history = false,
}: {
  compare?: boolean;
  analysis: {
    contractId: string;
    result: Partial<AnalysisResult>;
    party: string | null;
    /** The analysis shown is the latest, the only one Your side sums up. */
    latest: boolean;
    stale: boolean;
    extractionWarning: string | null;
  } | null;
  chats?: boolean;
  notes?: boolean;
  history?: boolean;
}): ContractSectionLink[] {
  const keys: ContractSectionKey[] = [];
  if (compare) keys.push("compare");
  if (analysis) keys.push("overview");
  keys.push("party", "jurisdiction");
  if (analysis) {
    const { contractId, result, party, latest, stale, extractionWarning } = analysis;
    if (latest && buildYourSide({ report: result, contractId, party, stale, extractionWarning })) {
      keys.push("yourSide");
    }
    keys.push("beforeYouSign", "payments", "term", "obligations", "keyDates", "findings");
    const comparisons = regionalComparisonsView(result);
    if (comparisons && comparisons.status !== "withheld") keys.push("regionalComparisons");
    if (projectDifferencesView(result)) keys.push("projectDifferences");
    if (projectContextUsed(result)) keys.push("projectContext");
  }
  if (chats) keys.push("chats");
  if (notes) keys.push("notes");
  if (history) keys.push("history");
  return keys.map((key) => ({
    key,
    id: CONTRACT_SECTION_IDS[key],
    label: CONTRACT_SECTION_LABELS[key],
  }));
}
