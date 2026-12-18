/**
 * Short-chat time to first output from deployed logs (WP3 §2.6, WP6's live trial).
 *
 * The chat route labels its one "Generation timings" record (`lib/generation-timings.ts`) with
 * a `selection` when the owner has task access. This module reads `vercel logs` output, keeps the
 * records that carry a selection and summarises `milestonesMs.first_output` per selection, plus a
 * bootstrap interval of the median difference between automatic routing that stayed a quick reply
 * ("auto-short") and the composer's quick reply ("short").
 *
 * Log text arrives in several shapes, and the parser reads every one by field rather than by
 * layout: Node's inspect format (`selection: 'auto-short'`) on one line or wrapped across many,
 * JSON (`"selection":"auto-short"`), `vercel logs --json` lines (`{"type":"log","data":{...}}`,
 * whose `data.message` holds either and whose `data.requestId` names the request), and text whose
 * quotes are still JSON-escaped. Only `--json` lines carry a request id; the summary drops a
 * request id seen before, since `vercel logs` paging can repeat a record at a page boundary and
 * overlapping dumps repeat many. Pure and deterministic: the bootstrap takes a seed.
 */
import type { GenerationSelection } from "./generation-timings";

export const SELECTIONS = [
  "short",
  "auto-short",
  "auto-task",
  "task",
] as const satisfies readonly GenerationSelection[];

export type TimingRecord = {
  selection: GenerationSelection;
  /** The record's outcome, or null when the field is missing. */
  outcome: string | null;
  /** `milestonesMs.first_output`, or null when no text reached the client (a task receipt, an error). */
  firstOutputMs: number | null;
  /** The Vercel request id from a `vercel logs --json` line; absent for plain text. */
  requestId?: string;
};

const LABEL = "Generation timings";
// Keys and string values may be quoted with ' or ", JSON-escaped (\") or bare (inspect keys).
const Q = `[\\\\"']*`;
const SELECTION = new RegExp(
  `(?:^|[^\\w-])selection${Q}\\s*:\\s*${Q}(auto-short|auto-task|short|task)(?![\\w-])`,
);
const OUTCOME = new RegExp(`(?:^|[^\\w-])outcome${Q}\\s*:\\s*${Q}([a-z_]+)`);
const FIRST_OUTPUT = new RegExp(
  `(?:^|[^\\w-])first_output${Q}\\s*:\\s*(-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)`,
);

const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;

/** One log entry as a JSON line: the Vercel CLI's `{"type":"log","data":{message, requestId, …}}`,
 * or an entry with `message` (and `requestId`) at the top level. Null for any other line. */
function jsonEntry(line: string): { message: string; requestId?: string } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null; // Not JSON on its own: part of a wrapped record.
  }
  for (const entry of [field(value, "data"), value]) {
    const message = field(entry, "message");
    if (typeof message !== "string") continue;
    const requestId = field(entry, "requestId");
    return typeof requestId === "string" && requestId
      ? { message, requestId }
      : { message };
  }
  return null;
}

/** The record's text from the label to the brace that closes its first `{`, skipping quoted
 * strings; a record cut off before its closing brace runs to the end of the segment. */
function recordBody(segment: string): string {
  const open = segment.indexOf("{");
  if (open < 0) return segment;
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < segment.length; i++) {
    const char = segment[i]!;
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return segment.slice(0, i + 1);
  }
  return segment;
}

/** Every "Generation timings" record in `text` that carries a selection, in log order. Each JSON
 * line is one log entry, read alone and labelled with its request id; consecutive plain lines are
 * read together, so a record Node wrapped across lines stays whole. */
export function parseGenerationTimings(text: string): TimingRecord[] {
  const chunks: { text: string; requestId?: string }[] = [];
  let plain: string[] = [];
  const flush = () => {
    if (plain.length) chunks.push({ text: plain.join("\n") });
    plain = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const entry = jsonEntry(line);
    if (!entry) {
      plain.push(line);
      continue;
    }
    flush();
    chunks.push({ text: entry.message, requestId: entry.requestId });
  }
  flush();
  const records: TimingRecord[] = [];
  for (const chunk of chunks) {
    for (const segment of chunk.text.split(LABEL).slice(1)) {
      const body = recordBody(segment);
      const selection = SELECTION.exec(body)?.[1] as GenerationSelection | undefined;
      if (!selection) continue;
      const firstOutput = FIRST_OUTPUT.exec(body)?.[1];
      const value = firstOutput === undefined ? NaN : Number(firstOutput);
      records.push({
        selection,
        outcome: OUTCOME.exec(body)?.[1] ?? null,
        firstOutputMs: Number.isFinite(value) ? value : null,
        ...(chunk.requestId ? { requestId: chunk.requestId } : {}),
      });
    }
  }
  return records;
}

/** The records without a request id seen earlier (the route logs one record per request), and how
 * many repeats were dropped. Records without a request id are all kept. */
export function dropRepeatedRequests(records: readonly TimingRecord[]) {
  const seen = new Set<string>();
  const unique: TimingRecord[] = [];
  for (const record of records) {
    if (record.requestId !== undefined) {
      if (seen.has(record.requestId)) continue;
      seen.add(record.requestId);
    }
    unique.push(record);
  }
  return { unique, repeats: records.length - unique.length };
}

/** Linear interpolation between order statistics (Hyndman-Fan type 7), as the hosted metrics use. */
export function quantile(values: readonly number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const below = Math.floor(position);
  const above = Math.ceil(position);
  return sorted[below]! + (sorted[above]! - sorted[below]!) * (position - below);
}

/** mulberry32: a small seeded generator, so the same seed always gives the same interval. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Percentile bootstrap of median(b) − median(a). Log records cannot be paired with each other,
 * so each sample is resampled with replacement on its own.
 */
export function bootstrapMedianDifference(
  a: readonly number[],
  b: readonly number[],
  iterations = 10_000,
  seed = 1,
) {
  if (!a.length || !b.length)
    throw new RangeError("bootstrapMedianDifference needs two non-empty samples");
  if (!Number.isSafeInteger(iterations) || iterations < 100)
    throw new RangeError("bootstrapMedianDifference needs at least 100 iterations");
  const random = seeded(seed);
  const resample = (values: readonly number[]) =>
    Array.from(values, () => values[Math.floor(random() * values.length)]!);
  const differences: number[] = [];
  for (let i = 0; i < iterations; i++)
    differences.push(quantile(resample(b), 0.5)! - quantile(resample(a), 0.5)!);
  return {
    estimate: quantile(b, 0.5)! - quantile(a, 0.5)!,
    low: quantile(differences, 0.025)!,
    high: quantile(differences, 0.975)!,
    iterations,
    seed,
  };
}

export type SelectionSummary = {
  /** Records with this selection. */
  records: number;
  /** Records with a first output; the median and p90 are over these. */
  n: number;
  median: number | null;
  p90: number | null;
  outcomes: Record<string, number>;
};

export type LatencyReport = {
  /** Records summarised, after dropping repeated request ids. */
  records: number;
  /** Records dropped because their request id was seen earlier. */
  repeats: number;
  selections: Record<GenerationSelection, SelectionSummary>;
  /** median(auto-short) − median(short) of first output, or null without both samples. */
  autoShortMinusShort: ReturnType<typeof bootstrapMedianDifference> | null;
  /** The records summarised, in log order, so a caller (WP6's driver) can pair them with its own
   * samples by request id. */
  entries: TimingRecord[];
};

export function summarizeLatency(
  input: readonly TimingRecord[],
  options: { iterations?: number; seed?: number } = {},
): LatencyReport {
  const { unique: records, repeats } = dropRepeatedRequests(input);
  const firstOutputs = (selection: GenerationSelection) =>
    records
      .filter((r) => r.selection === selection && r.firstOutputMs !== null)
      .map((r) => r.firstOutputMs!);
  const selections = Object.fromEntries(
    SELECTIONS.map((selection) => {
      const group = records.filter((r) => r.selection === selection);
      const values = firstOutputs(selection);
      const outcomes: Record<string, number> = {};
      for (const r of group) {
        const key = r.outcome ?? "unknown";
        outcomes[key] = (outcomes[key] ?? 0) + 1;
      }
      return [
        selection,
        {
          records: group.length,
          n: values.length,
          median: quantile(values, 0.5),
          p90: quantile(values, 0.9),
          outcomes,
        },
      ];
    }),
  ) as Record<GenerationSelection, SelectionSummary>;
  const short = firstOutputs("short");
  const autoShort = firstOutputs("auto-short");
  return {
    records: records.length,
    repeats,
    selections,
    autoShortMinusShort:
      short.length && autoShort.length
        ? bootstrapMedianDifference(short, autoShort, options.iterations, options.seed)
        : null,
    entries: records,
  };
}

const ms = (value: number | null) => (value === null ? "-" : value.toFixed(1));

/** A plain-text table of the report, for the terminal and the trial record. */
export function formatLatencyReport(report: LatencyReport): string {
  const rows = SELECTIONS.map((selection) => {
    const s = report.selections[selection];
    const outcomes = Object.entries(s.outcomes)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([outcome, count]) => `${outcome} ${count}`)
      .join(", ");
    return [selection, String(s.records), String(s.n), ms(s.median), ms(s.p90), outcomes || "-"];
  });
  const header = ["selection", "records", "n", "median ms", "p90 ms", "outcomes"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  const line = (cells: string[]) =>
    cells.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd();
  const d = report.autoShortMinusShort;
  return [
    `Generation timings records with a selection: ${report.records}` +
      (report.repeats
        ? ` (${report.repeats} repeated ${report.repeats === 1 ? "record" : "records"} dropped by request id)`
        : ""),
    "Time to first output (milestonesMs.first_output) per selection:",
    line(header),
    ...rows.map(line),
    d
      ? `auto-short − short, median difference: ${d.estimate.toFixed(1)} ms ` +
        `(bootstrap 95 % interval ${d.low.toFixed(1)} to ${d.high.toFixed(1)} ms; ` +
        `${d.iterations} resamples, seed ${d.seed})`
      : "auto-short − short, median difference: not available (needs first outputs for both)",
  ].join("\n");
}

export const REPORT_USAGE =
  "Usage: bun scripts/short-latency-report.ts [--json] [--seed=<n>] [--iterations=<n>] < logs";
const MIN_ITERATIONS = 100;
const MAX_ITERATIONS = 1_000_000;
const MAX_SEED = 0xffff_ffff;

/** The options of `scripts/short-latency-report.ts`, or the reason they are refused: anything but
 * `--json`, `--seed=<0..2^32-1>` and `--iterations=<100..1,000,000>` once each (so `--seed 5`,
 * which would silently keep the default seed, is refused). */
export function parseReportOptions(
  args: readonly string[],
): { json: boolean; seed?: number; iterations?: number } | { error: string } {
  const options: { json: boolean; seed?: number; iterations?: number } = { json: false };
  const seen = new Set<string>();
  for (const arg of args) {
    const valued = /^--(seed|iterations)=(.*)$/s.exec(arg);
    const name = valued?.[1] ?? arg;
    if (!valued && arg !== "--json") return { error: `Unknown argument: ${arg}` };
    if (seen.has(name)) return { error: `${arg}: each option may be given once.` };
    seen.add(name);
    if (!valued) {
      options.json = true;
      continue;
    }
    const key = valued[1] as "seed" | "iterations";
    const value = /^\d+$/.test(valued[2]!) ? Number(valued[2]) : NaN;
    const [min, max]: [number, number] =
      key === "seed" ? [0, MAX_SEED] : [MIN_ITERATIONS, MAX_ITERATIONS];
    if (!Number.isSafeInteger(value) || value < min || value > max)
      return { error: `--${key} must be an integer from ${min} to ${max}.` };
    options[key] = value;
  }
  return options;
}

/** The whole of `scripts/short-latency-report.ts`: exit code 0 with the report on stdout, 1 when
 * no record carries a selection, 2 on a refused option (message and usage on stderr; the input is
 * then never read). */
export async function shortLatencyReport(
  args: readonly string[],
  readInput: () => Promise<string>,
): Promise<{ code: 0 | 1 | 2; stdout: string; stderr: string }> {
  const options = parseReportOptions(args);
  if ("error" in options)
    return { code: 2, stdout: "", stderr: `${options.error}\n${REPORT_USAGE}` };
  const records = parseGenerationTimings(await readInput());
  if (!records.length)
    return {
      code: 1,
      stdout: "",
      stderr: 'No "Generation timings" record with a selection was found in the input.',
    };
  const report = summarizeLatency(records, options);
  return {
    code: 0,
    stdout: options.json ? JSON.stringify(report, null, 2) : formatLatencyReport(report),
    stderr: "",
  };
}
