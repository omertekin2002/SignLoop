/**
 * The synthetic notes document the timed workloads attach (WP6 §4.3). Deterministic: the same
 * seed and section count always give the same bytes and the same truth table. Pure.
 */

/** A seeded generator in [0, 1): mulberry32 over a string hash, so seeds may be text. */
export function seededRandom(seed: number | string): () => number {
  let h = 1779033703 ^ String(seed).length;
  for (const ch of String(seed)) {
    h = Math.imul(h ^ ch.codePointAt(0)!, 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  let state = (h ^= h >>> 16) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(random: () => number, items: readonly T[]): T =>
  items[Math.floor(random() * items.length)]!;

/** H5's edit (WP6 §4.2): section three's heading names this topic, and the request renames it. */
export const EDIT_SECTION = 3;
export const EDIT_TOPIC = "Budget constraints";
export const EDIT_REPLACEMENT = "Budget constraints (revised)";

const TOPICS = [
  "Vendor onboarding", "Hiring plan", "Office relocation", "Release schedule",
  "Customer support rota", "Security review", "Quarterly roadmap", "Training programme",
  "Data retention", "Accessibility audit", "Partner outreach", "Infrastructure costs",
  "Documentation refresh", "Pricing experiment", "Travel policy", "Incident follow-up",
  "Design system", "Localisation", "Mobile release", "Research interviews",
] as const;
const VERBS = ["Approve", "Postpone", "Reject", "Extend", "Reduce", "Expand", "Pilot", "Replace"] as const;
const OBJECTS = [
  "the vendor shortlist", "the revised hiring plan", "the second office lease",
  "the beta release window", "the weekend support rota", "the external penetration test",
  "the roadmap item for search", "the mentoring programme", "the archive policy draft",
  "the screen reader fixes", "the reseller agreement", "the storage tier change",
  "the onboarding guide", "the annual price test", "the conference budget",
  "the incident review cadence", "the component audit", "the Turkish translation",
  "the tablet layout", "the interview panel",
] as const;
const OWNERS = [
  "Priya Raman", "Tomas Lindqvist", "Ayse Demir", "Marcus Bell", "Ines Carvalho",
  "Kenji Watanabe", "Fatima Haddad", "Oliver Brandt", "Lucia Moreno", "Daniel Okafor",
  "Hana Novak", "Samuel Price",
] as const;
// Filler never uses the words "decision", "owner", "date" or "section", so only the marked
// lines carry the facts a grader reads.
const WORDS = [
  "team", "plan", "review", "budget", "timeline", "meeting", "feedback", "customer", "risk",
  "scope", "estimate", "quality", "process", "goal", "summary", "proposal", "report", "update",
  "draft", "workshop", "milestone", "resource", "priority", "dependency", "target", "metric",
  "survey", "pilot", "contract", "schedule", "handover", "backlog", "release", "support",
  "training", "partner", "invoice", "forecast", "capacity", "policy", "audit", "roadmap",
  "the", "a", "of", "for", "with", "and", "to", "in", "on", "after", "before", "during",
  "agreed", "noted", "discussed", "proposed", "confirmed", "raised", "clarified", "tracked",
  "shared", "weekly", "regional", "internal", "external", "initial", "revised", "final",
] as const;

export type NotesRow = {
  section: number;
  topic: string;
  decision: string;
  owner: string;
  date: string;
};
export type Notes = { text: string; truth: NotesRow[]; canary: string };

const SECTION_CHARACTERS = 7_600;
const DOC_CANARY = /^SLTRIAL-DOC-[0-9a-f]{16}$/;

function sentence(random: () => number) {
  const length = 8 + Math.floor(random() * 9);
  const words: string[] = Array.from({ length }, () => pick(random, WORDS));
  const first = words[0]!;
  words[0] = first[0]!.toUpperCase() + first.slice(1);
  return `${words.join(" ")}.`;
}

function paragraph(random: () => number) {
  const count = 3 + Math.floor(random() * 4);
  return Array.from({ length: count }, () => sentence(random)).join(" ");
}

function isoDay(random: () => number) {
  const start = Date.UTC(2026, 0, 1);
  const day = Math.floor(random() * 365);
  return new Date(start + day * 86_400_000).toISOString().slice(0, 10);
}

/** The sections that carry the document canary: about a sixth, half and five sixths in. */
export function canarySections(sections: number): number[] {
  return [...new Set([Math.floor(sections / 6), Math.floor(sections / 2), Math.floor((5 * sections) / 6)])]
    .map((index) => index + 1);
}

/**
 * `sections` sections of about 7.9 KB, each with "Section k: ‹topic›" and one "Decision: …",
 * "Owner: …" and "Date: YYYY-MM-DD" line among filler paragraphs; the document canary appears
 * in three sections (24 sections are about 190 KB, above the 128 KiB inline threshold).
 */
export function notes(seed: string, sections: number, canary: string): Notes {
  if (!Number.isSafeInteger(sections) || sections < 3 || sections > 400)
    throw new RangeError("Notes have 3 to 400 sections");
  if (!DOC_CANARY.test(canary))
    throw new RangeError("Notes carry an SLTRIAL-DOC canary");
  const random = seededRandom(`notes:${seed}`);
  const marked = new Set(canarySections(sections));
  const truth: NotesRow[] = [];
  const parts = ["Project notes (synthetic trial document)"];
  for (let section = 1; section <= sections; section++) {
    const topic =
      section === EDIT_SECTION ? EDIT_TOPIC : pick(random, TOPICS);
    const row: NotesRow = {
      section,
      topic,
      decision: `${pick(random, VERBS)} ${pick(random, OBJECTS)}`,
      owner: pick(random, OWNERS),
      date: isoDay(random),
    };
    truth.push(row);
    const facts = [
      `Decision: ${row.decision}`,
      `Owner: ${row.owner}`,
      `Date: ${row.date}`,
      ...(marked.has(section) ? [`Reference: ${canary}`] : []),
    ];
    const body: string[] = [];
    let length = 0;
    while (length < SECTION_CHARACTERS) {
      const text = paragraph(random);
      body.push(text);
      length += text.length + 2;
    }
    // Each fact line goes into its own slot among the paragraphs, in a seeded order.
    const slots = new Set<number>();
    while (slots.size < facts.length)
      slots.add(1 + Math.floor(random() * (body.length - 1)));
    const ordered = [...slots].sort((a, b) => b - a);
    for (const [index, slot] of ordered.entries())
      body.splice(slot, 0, facts[facts.length - 1 - index]!);
    parts.push(`Section ${section}: ${topic}`, ...body);
  }
  return { text: `${parts.join("\n\n")}\n`, truth, canary };
}

/** Reads the truth table back from a notes text (the generator's own check). */
export function readNotes(text: string): NotesRow[] {
  const rows: NotesRow[] = [];
  let current: Partial<NotesRow> | null = null;
  for (const line of text.split("\n")) {
    const heading = /^Section (\d+): (.+)$/.exec(line);
    if (heading) {
      if (current) rows.push(current as NotesRow);
      current = { section: Number(heading[1]), topic: heading[2]! };
      continue;
    }
    if (!current) continue;
    const fact = /^(Decision|Owner|Date): (.+)$/.exec(line);
    if (fact) current[fact[1]!.toLowerCase() as "decision" | "owner" | "date"] = fact[2]!;
  }
  if (current) rows.push(current as NotesRow);
  return rows;
}

/** The heading line H5 changes, and the lines a correct edit may put in its place. */
export function editHeadings(): { original: string; accepted: string[] } {
  return {
    original: `Section ${EDIT_SECTION}: ${EDIT_TOPIC}`,
    accepted: [`Section ${EDIT_SECTION}: ${EDIT_REPLACEMENT}`, EDIT_REPLACEMENT],
  };
}
