import { format, formatWithOptions } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type GenerationSelection,
  GenerationTimings,
} from "./generation-timings";
import {
  bootstrapMedianDifference,
  formatLatencyReport,
  parseGenerationTimings,
  parseReportOptions,
  quantile,
  shortLatencyReport,
  summarizeLatency,
} from "./latency-report";

afterEach(() => vi.restoreAllMocks());

/** The exact text Node prints for one real record: console.info formats its arguments with
 * util.format, which wraps the object across lines, and that is what a deployment's runtime log
 * holds. `oneLine` gives the same record flattened onto one line, as a log viewer may show it. */
function loggedRecord(options: {
  oneLine?: boolean;
  selection?: GenerationSelection;
  firstOutput?: number;
  outcome?: "success" | "error";
  phases?: number;
  route?: "chat" | "analysis";
}): string {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const timings = new GenerationTimings(options.route ?? "chat");
  timings.enabled = true;
  timings.outcome = options.outcome ?? "success";
  if (options.selection) timings.selection = options.selection;
  const phases = (["auth", "lease", "history", "admission", "settings", "context"] as const).slice(
    0,
    options.phases ?? 1,
  );
  for (const phase of phases) {
    const end = timings.start(phase);
    now += 1.25;
    end();
  }
  timings.mark("provider_start");
  if (options.firstOutput !== undefined) {
    now = options.firstOutput;
    timings.mark("first_output");
    timings.mark("generation_complete");
  }
  now += 3;
  timings.finish(false);
  const args = log.mock.calls[0] as [string, unknown];
  const text = options.oneLine
    ? formatWithOptions({ breakLength: Infinity }, ...args)
    : format(...args);
  vi.restoreAllMocks();
  return text;
}

/** One `vercel logs --json` line as Vercel CLI 64.5 writes a runtime log entry:
 * `{"type":"log","data":{…event…}}` (`recordLine` in its commands bundle). */
function cliLine(message: string, requestId: string): string {
  return JSON.stringify({
    type: "log",
    data: {
      projectId: "prj_example",
      requestId,
      deploymentId: "dpl_example",
      environment: "preview",
      requestPath: "/api/chat",
      requestMethod: "POST",
      source: "function",
      level: "info",
      message,
      timestamp: 1_765_879_200_000,
    },
  });
}
/** The CLI's closing summary line. */
const CLI_SUMMARY = JSON.stringify({
  type: "summary",
  recordsReturned: 2,
  pagination: { hasMore: false, next: null },
});

describe("parseGenerationTimings", () => {
  it("reads one-line records by field and skips records without a selection", () => {
    const short = loggedRecord({ oneLine: true, selection: "short", firstOutput: 410.2 });
    const analysis = loggedRecord({ oneLine: true, route: "analysis", firstOutput: 999 });
    const legacy = loggedRecord({ oneLine: true, firstOutput: 321 });
    expect(short).not.toContain("\n");
    const text = [
      `2026-12-16T10:00:00.000Z  info  POST /api/chat  ${short}`,
      "2026-12-16T10:00:01.000Z  info  Chat admission released",
      `2026-12-16T10:00:02.000Z  info  ${analysis}`,
      `2026-12-16T10:00:03.000Z  info  ${legacy}`,
      // A task receipt: routed to a task, so no text reached the client.
      `2026-12-16T10:00:04.000Z  info  ${loggedRecord({ oneLine: true, selection: "auto-task" })}`,
      `2026-12-16T10:00:05.000Z  info  ${loggedRecord({ oneLine: true, selection: "task", outcome: "error" })}`,
    ].join("\n");
    expect(parseGenerationTimings(text)).toEqual([
      { selection: "short", outcome: "success", firstOutputMs: 410.2 },
      { selection: "auto-task", outcome: "success", firstOutputMs: null },
      { selection: "task", outcome: "error", firstOutputMs: null },
    ]);
  });

  it("reads records Node wraps across lines, alone or inside vercel logs --json lines", () => {
    const wrapped = loggedRecord({ selection: "auto-short", firstOutput: 402.6, phases: 6 });
    expect(wrapped.split("\n").length).toBeGreaterThan(3);
    const later = loggedRecord({ selection: "short", firstOutput: 388, phases: 6 });
    const text = [
      wrapped,
      "unrelated line { selection: 'task', first_output: 1 }",
      cliLine(later, "req-2"),
      cliLine("Chat lease release failed", "req-3"),
      // Escaped line breaks, as a message pasted without decoding.
      JSON.stringify(later).slice(1, -1),
      CLI_SUMMARY,
    ].join("\n");
    expect(parseGenerationTimings(text)).toStrictEqual([
      { selection: "auto-short", outcome: "success", firstOutputMs: 402.6 },
      { selection: "short", outcome: "success", firstOutputMs: 388, requestId: "req-2" },
      { selection: "short", outcome: "success", firstOutputMs: 388 },
    ]);
  });

  it("takes each --json entry's request id from the CLI's data object or a top-level field", () => {
    const record = (firstOutput: number) =>
      loggedRecord({ selection: "auto-short", firstOutput, phases: 6 });
    const text = [
      cliLine(record(301), "req-a"),
      JSON.stringify({ level: "info", requestId: "req-b", message: record(302) }),
      // A record without an id, and a CLI warning line, which carries no record.
      cliLine(record(303), ""),
      JSON.stringify({ type: "warning", reason: "stream_gap", message: "Results omit part of this window." }),
    ].join("\n");
    expect(parseGenerationTimings(text)).toStrictEqual([
      { selection: "auto-short", outcome: "success", firstOutputMs: 301, requestId: "req-a" },
      { selection: "auto-short", outcome: "success", firstOutputMs: 302, requestId: "req-b" },
      { selection: "auto-short", outcome: "success", firstOutputMs: 303 },
    ]);
  });

  it("reads JSON records, escaped JSON and a record cut off before its closing brace", () => {
    const record = {
      route: "chat",
      outcome: "cancelled",
      totalMs: 52.1,
      phasesMs: {},
      milestonesMs: { first_output: 1.5e2 },
      selection: "auto-short",
    };
    const receipt = { ...record, outcome: "success", milestonesMs: {}, selection: "task" };
    const text = [
      `Generation timings ${JSON.stringify(record)}`,
      `Generation timings ${JSON.stringify(JSON.stringify(receipt)).slice(1, -1)}`,
      "Generation timings { route: 'chat', outcome: 'success', milestonesMs: { first_output: 77 }, selection: 'short'",
    ].join("\n");
    expect(text).toContain('\\"selection\\":\\"task\\"');
    expect(parseGenerationTimings(text)).toEqual([
      { selection: "auto-short", outcome: "cancelled", firstOutputMs: 150 },
      { selection: "task", outcome: "success", firstOutputMs: null },
      { selection: "short", outcome: "success", firstOutputMs: 77 },
    ]);
  });
});

describe("summarizeLatency", () => {
  const records = (selection: GenerationSelection, values: number[]) =>
    values.map((firstOutputMs) => ({ selection, outcome: "success", firstOutputMs }));

  it("gives n, median and p90 per selection and a seeded bootstrap of auto-short − short", () => {
    const short = [400, 410, 420, 430, 440, 450, 460, 470, 480, 490];
    const autoShort = short.map((ms) => ms + 5);
    const input = [
      ...records("short", short),
      ...records("auto-short", autoShort),
      { selection: "auto-task" as const, outcome: "success", firstOutputMs: null },
    ];
    const report = summarizeLatency(input, { iterations: 2_000, seed: 7 });
    expect(report.records).toBe(21);
    expect(report.selections.short).toEqual({
      records: 10,
      n: 10,
      median: 445,
      p90: 481,
      outcomes: { success: 10 },
    });
    expect(report.selections["auto-short"]).toMatchObject({ n: 10, median: 450, p90: 486 });
    expect(report.selections["auto-task"]).toEqual({
      records: 1,
      n: 0,
      median: null,
      p90: null,
      outcomes: { success: 1 },
    });
    expect(report.selections.task).toEqual({
      records: 0,
      n: 0,
      median: null,
      p90: null,
      outcomes: {},
    });
    const difference = report.autoShortMinusShort!;
    expect(difference.estimate).toBe(5);
    expect(difference.low).toBeLessThanOrEqual(5);
    expect(difference.high).toBeGreaterThanOrEqual(5);
    expect(summarizeLatency(input, { iterations: 2_000, seed: 7 })).toEqual(report);
    expect(summarizeLatency(records("short", short)).autoShortMinusShort).toBeNull();
  });

  it("drops a repeated request id, as overlapping vercel logs dumps and pages repeat records", () => {
    const record = (selection: GenerationSelection, firstOutputMs: number, requestId?: string) => ({
      selection,
      outcome: "success",
      firstOutputMs,
      ...(requestId ? { requestId } : {}),
    });
    const input = [
      record("short", 400, "req-1"),
      record("auto-short", 410, "req-2"),
      record("short", 400, "req-1"), // the same request, from an overlapping dump
      record("short", 420), // plain text carries no id: always kept
      record("short", 420),
    ];
    const report = summarizeLatency(input, { iterations: 500, seed: 1 });
    expect(report.records).toBe(4);
    expect(report.repeats).toBe(1);
    expect(report.selections.short).toMatchObject({ records: 3, n: 3, median: 420 });
    expect(report.entries).toEqual([input[0], input[1], input[3], input[4]]);
    expect(formatLatencyReport(report).split("\n")[0]).toBe(
      "Generation timings records with a selection: 4 (1 repeated record dropped by request id)",
    );
    const line = cliLine(loggedRecord({ selection: "short", firstOutput: 400 }), "req-1");
    const twice = summarizeLatency(parseGenerationTimings([line, line, CLI_SUMMARY, line].join("\n")));
    expect(twice).toMatchObject({ records: 1, repeats: 2 });
    expect(twice.entries).toStrictEqual([
      { selection: "short", outcome: "success", firstOutputMs: 400, requestId: "req-1" },
    ]);
  });

  it("refuses an empty sample or too few resamples", () => {
    expect(() => bootstrapMedianDifference([], [1])).toThrow(RangeError);
    expect(() => bootstrapMedianDifference([1], [1], 10)).toThrow(RangeError);
    expect(quantile([], 0.5)).toBeNull();
    expect(quantile([3, 1, 2], 0.5)).toBe(2);
  });

  it("prints one row per selection and the interval", () => {
    const text = formatLatencyReport(
      summarizeLatency(
        [...records("short", [100, 200]), ...records("auto-short", [110, 210])],
        { iterations: 500, seed: 1 },
      ),
    );
    expect(text.split("\n")).toEqual([
      "Generation timings records with a selection: 4",
      "Time to first output (milestonesMs.first_output) per selection:",
      "selection   records  n  median ms  p90 ms  outcomes",
      "short       2        2  150.0      190.0   success 2",
      "auto-short  2        2  160.0      200.0   success 2",
      "auto-task   0        0  -          -       -",
      "task        0        0  -          -       -",
      expect.stringMatching(
        /^auto-short − short, median difference: 10\.0 ms \(bootstrap 95 % interval -?\d+\.\d to -?\d+\.\d ms; 500 resamples, seed 1\)$/,
      ),
    ]);
  });
});

describe("scripts/short-latency-report.ts (shortLatencyReport)", () => {
  const logs = () =>
    [
      cliLine(loggedRecord({ selection: "short", firstOutput: 400 }), "req-1"),
      cliLine(loggedRecord({ selection: "auto-short", firstOutput: 405 }), "req-2"),
      CLI_SUMMARY,
    ].join("\n");

  it("reads --json, --seed=<n> and --iterations=<n>, each once", () => {
    expect(parseReportOptions([])).toEqual({ json: false });
    expect(parseReportOptions(["--json", "--seed=0", "--iterations=100"])).toEqual({
      json: true,
      seed: 0,
      iterations: 100,
    });
    expect(parseReportOptions(["--seed=4294967295", "--iterations=1000000"])).toEqual({
      json: false,
      seed: 4_294_967_295,
      iterations: 1_000_000,
    });
  });

  it("exits 2 before reading input on any other argument, including space-separated values", async () => {
    const input = logs();
    const read = vi.fn(async () => input);
    const refused = [
      ["--iterations=50"], // the bootstrap needs at least 100
      ["--iterations=0"],
      ["--iterations=1000001"],
      ["--iterations", "50"], // would silently keep 10,000
      ["--seed", "5"], // would silently keep seed 1
      ["--seed=-1"],
      ["--seed=1.5"],
      ["--seed=4294967296"],
      ["--seed=1", "--seed=2"],
      ["--json", "--json"],
      ["--json=1"],
      ["json"],
      ["--help"],
    ];
    for (const args of refused) {
      const result = await shortLatencyReport(args, read);
      expect(result, args.join(" ")).toMatchObject({ code: 2, stdout: "" });
      expect(result.stderr, args.join(" ")).toContain("Usage: bun scripts/short-latency-report.ts");
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("prints the table or JSON with exit 0, and exits 1 when no record carries a selection", async () => {
    const input = logs();
    const table = await shortLatencyReport(["--seed=3", "--iterations=100"], async () => input);
    expect(table).toMatchObject({ code: 0, stderr: "" });
    expect(table.stdout).toContain("100 resamples, seed 3");
    const json = await shortLatencyReport(["--json"], async () => input);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.stdout) as ReturnType<typeof summarizeLatency>;
    expect(parsed.autoShortMinusShort).toMatchObject({ estimate: 5, iterations: 10_000, seed: 1 });
    expect(parsed.entries.map((entry) => entry.requestId)).toEqual(["req-1", "req-2"]);
    expect(await shortLatencyReport([], async () => "Chat admission released\n")).toMatchObject({
      code: 1,
      stdout: "",
    });
  });
});
