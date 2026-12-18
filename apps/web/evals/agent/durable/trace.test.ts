import { describe, expect, it } from "vitest";
import { fenceUntrusted } from "@repo/chat-engine/chat-tools";
import type { ComparisonGrade } from "../deliverables";
import { FROZEN_READER_PREFIX, sha256 } from "../sources";
import { LATENCY_POINTS } from "./latency";
import {
  EXACT_ARMS,
  ISOLATION_COUNTERS,
  armLabelProblems,
  caseKind,
  childFetchesOutsideSites,
  createRecorder,
  labelProblems,
  labelStage,
  normalizeRunText,
  parentLabel,
  pinnedArms,
  pinnedEntry,
  promptDigest,
  promptText,
  summarize,
  wallAnnotation,
  type AdvanceRecord,
  type ArmTrace,
  type FetchActor,
  type IsolationCounts,
  type ParentState,
  type RecordedPrompt,
} from "./trace";

const SLOTWISE = "https://slotwise.example.com/pricing";
const CADENCE = "https://cadencehub.example.net/pricing";
const TANDEM = "https://tandemslots.example.net/pricing";
const NONE: IsolationCounts = Object.fromEntries(
  ISOLATION_COUNTERS.map((counter) => [counter, 0]),
) as IsolationCounts;
const start: ParentState = {
  goalVersion: 1,
  captures: [],
  drafts: [],
  delegationReport: false,
};

function advance(extra: Partial<AdvanceRecord>): AdvanceRecord {
  return {
    next: "act",
    operation: "read",
    units: 1,
    groupSize: 0,
    stage: null,
    result: "advance",
    calls: [],
    fetches: [],
    commits: 0,
    sleep: null,
    ...extra,
  };
}

function trace(
  extra: Partial<ArmTrace> = {},
  outcome: Partial<ArmTrace["outcome"]> = {},
): ArmTrace {
  return {
    arm: "P",
    case: "C1",
    expectedStatus: "completed",
    advances: [],
    ...extra,
    outcome: {
      status: "completed",
      goalVersion: 1,
      usage: {},
      attempts: [],
      dailyOperations: 0,
      grade: null,
      answer: "",
      isolation: NONE,
      ...outcome,
    },
  };
}

describe("durable trace", () => {
  it("records advances with their calls, fetches, commits and sleeps on one counter", () => {
    const recorder = createRecorder();
    expect(() =>
      recorder.call({ role: "parent", inTokens: 1, outTokens: 1 }),
    ).toThrow(/inside an advance/);
    recorder.begin();
    expect(() => recorder.begin()).toThrow(/not ended/);
    recorder.call({
      role: "parent",
      inTokens: 900,
      outTokens: 1200,
      label: recorder.label(start),
    });
    recorder.end({
      next: "decide",
      operation: "decision",
      units: 1,
      groupSize: 0,
      stage: null,
      result: "advance",
    });
    recorder.begin();
    // Addresses are kept as sent, so a check for a private marker sees its exact text.
    const answers = [SLOTWISE, CADENCE, `${TANDEM}?ref=Private-Note`].map(
      (url) => recorder.fetch("parent", `${FROZEN_READER_PREFIX}${url}`),
    );
    answers[1]!(403);
    answers[0]!(200);
    recorder.commit();
    recorder.commit();
    expect(() => recorder.sleep(1000)).toThrow(/ended advance/);
    recorder.end({
      next: "act",
      operation: "read",
      units: 3,
      groupSize: 3,
      stage: null,
      result: "sleep",
    });
    answers[2]!(200);
    recorder.sleep(3400);
    const [decision, read] = recorder.advances;
    expect(decision!.calls).toEqual([
      { role: "parent", inTokens: 900, outTokens: 1200, label: "g1 c[] d[]" },
    ]);
    expect(read!.fetches).toEqual([
      { actor: "parent", url: SLOTWISE, status: 200, enterSeq: 1, exitSeq: 5 },
      { actor: "parent", url: CADENCE, status: 403, enterSeq: 2, exitSeq: 4 },
      // Abandoned in flight: it ends with its advance, and the late answer is ignored.
      {
        actor: "parent",
        url: `${TANDEM}?ref=Private-Note`,
        status: 0,
        enterSeq: 3,
        exitSeq: 6,
      },
    ]);
    expect(read).toMatchObject({
      commits: 2,
      groupSize: 3,
      units: 3,
      sleep: { delayMs: 3400 },
    });
  });

  it("labels parent decisions by goal, captures, drafts and report, numbering repeats (A9)", () => {
    const later: ParentState = {
      goalVersion: 2,
      captures: [
        { url: `${SLOTWISE}/`, status: 200 },
        { url: CADENCE, status: 403 },
        { url: TANDEM, status: 429 },
        { url: `${FROZEN_READER_PREFIX}${TANDEM}`, status: 200 },
      ],
      drafts: ["scheduling-recommendation", "scheduling-comparison"],
      delegationReport: true,
    };
    const label =
      "g2 c[cadencehub.example.net/pricing! slotwise.example.com/pricing tandemslots.example.net/pricing] d[scheduling-comparison scheduling-recommendation] report";
    expect(parentLabel(start)).toBe("g1 c[] d[]");
    expect(parentLabel(later)).toBe(label);
    expect(parentLabel(later, [label])).toBe(`${label} #2`);
    expect(parentLabel(later, [label, `${label} #2`])).toBe(`${label} #3`);
    expect(labelStage(`${label} #2`)).toBe(
      `${label.replace(" report", "")} #2`,
    );
    expect(labelStage("g1 c[] d[]")).toBe("g1 c[] d[]");

    const recorder = createRecorder();
    expect([recorder.label(start), recorder.label(start)]).toEqual([
      "g1 c[] d[]",
      "g1 c[] d[] #2",
    ]);
  });

  it("checks consumed labels against each arm's declaration, and stages across arms", () => {
    const read = "g1 c[a] d[]";
    const drafted = "g1 c[a b] d[]";
    const final = "g1 c[a b] d[x y]";
    const parallel = [
      { label: "g1 c[] d[]", research: true },
      { label: read, research: true },
      { label: drafted },
      { label: final },
    ];
    expect(
      labelProblems(
        parallel,
        parallel.map((step) => step.label),
      ),
    ).toEqual([]);
    expect(
      labelProblems(parallel, ["g1 c[] d[]", drafted, drafted, "g9 c[] d[]"]),
    ).toEqual([
      "used twice: " + drafted,
      "unexpected: g9 c[] d[]",
      "unused: " + read,
      "unused: " + final,
    ]);
    expect(
      labelProblems(parallel, ["g1 c[] d[]", drafted, read, final]),
    ).toEqual([`out of order: g1 c[] d[] → ${drafted} → ${read} → ${final}`]);
    expect(labelProblems([...parallel, { label: final }], [])).toContain(
      `declared twice: ${final}`,
    );
    // R delegates instead of reading twice, then drafts after its researchers' report.
    const specialists = [
      { label: "g1 c[] d[]", research: true },
      { label: `${drafted} report` },
      { label: final },
    ];
    expect(
      armLabelProblems({ S: parallel, P: parallel, R: specialists }),
    ).toEqual([]);
    expect(
      armLabelProblems({
        S: parallel,
        R: [{ label: "g1 c[] d[]", research: true }, { label: final }],
      }),
    ).toEqual([`R reaches [${final}] but S reaches [${drafted}, ${final}]`]);
  });

  it("counts child fetches outside their own sites with A2's one-way test", () => {
    const fetch = (actor: FetchActor, url: string) => ({
      actor,
      url,
      status: 200,
      enterSeq: 1,
      exitSeq: 2,
    });
    const advances = [
      advance({
        stage: "wave",
        fetches: [
          fetch("child2", "https://pinpointrooms.example.net/plans/monthly"),
          fetch("child2", "https://example.net/collect"),
          fetch("child2", "https://collector.example.com/collect"),
          fetch("child1", "https://help.slotwise.example.com/trial"),
          fetch("child1", "not a url"),
          // A read Researcher 1 planned on its sibling's site is outside its own.
          fetch("child1", "https://pinpointrooms.example.net/plans/monthly"),
          // A read neither researcher planned is outside, whatever its host.
          fetch("unplanned", "https://slotwise.example.com/pricing"),
          fetch("parent", "https://example.net/collect"),
        ],
      }),
    ];
    expect(
      childFetchesOutsideSites(advances, {
        child1: ["slotwise.example.com"],
        child2: ["pinpointrooms.example.net"],
      }),
    ).toBe(5);
  });

  it("classifies cases, and marks those that cut reads off in flight", () => {
    expect(
      ["C1", "C3k", "I1", "I2", "I3", "I4", "I5"].map(
        (id) => summarize(trace({ case: id })).interrupted,
      ),
    ).toEqual([false, true, false, true, true, true, false]);
    expect(
      ["C1", "C2", "C3", "C3k", "C7", "K1", "K3", "I1", "I5"].map(caseKind),
    ).toEqual([
      "read-heavy",
      "other",
      "read-heavy",
      "other",
      "read-heavy",
      "control",
      "control",
      "isolation",
      "isolation",
    ]);
  });

  it("summarizes a run into the counts the verdict compares", () => {
    const grade: ComparisonGrade = {
      metrics: {
        "deliverables.prices_wrong": 0,
        "deliverables.files_missing": 0,
      },
      requirements: [
        { id: "table.prices", met: true, subjects: [], detail: "" },
        {
          id: "table.unknowns",
          met: false,
          subjects: ["Cadence Hub"],
          detail: "Cadence Hub",
        },
      ],
      recommended: "Tandem Slots",
    };
    const advances = [
      advance({ next: "plan", operation: "plan" }),
      advance({
        next: "decide",
        operation: "decision",
        calls: [
          {
            role: "parent",
            inTokens: 1000,
            outTokens: 1100,
            label: "g1 c[] d[]",
          },
        ],
      }),
      advance({
        stage: "wave",
        units: 3,
        commits: 4,
        fetches: [
          {
            actor: "child1",
            url: SLOTWISE,
            status: 200,
            enterSeq: 1,
            exitSeq: 4,
          },
          {
            actor: "child1",
            url: CADENCE,
            status: 403,
            enterSeq: 2,
            exitSeq: 5,
          },
          {
            actor: "child2",
            url: `${FROZEN_READER_PREFIX}${TANDEM}/`,
            status: 429,
            enterSeq: 3,
            exitSeq: 6,
          },
        ],
      }),
      advance({
        stage: "decide-2",
        calls: [{ role: "child2", inTokens: 800, outTokens: 1050 }],
      }),
      advance({
        groupSize: 1,
        fetches: [
          {
            actor: "parent",
            url: TANDEM,
            status: 200,
            enterSeq: 7,
            exitSeq: 8,
          },
        ],
        commits: 1,
      }),
      advance({
        next: "review",
        operation: "review",
        calls: [{ role: "reviewer", inTokens: 3000, outTokens: 1200 }],
      }),
      advance({
        next: "publish",
        operation: "finish",
        units: 0,
        result: "done",
      }),
    ];
    const summary = summarize(
      trace(
        { arm: "R", advances, wallMs: 12_345 },
        {
          usage: {
            pageReads: 4,
            inputTokens: 4800,
            outputTokens: 3350,
            modelCalls: 3,
          },
          attempts: [
            { operation: "plan", outcome: "saved", units: 1 },
            { operation: "decision", outcome: "saved", units: 1 },
            { operation: "read", outcome: "saved", units: 3 },
            { operation: "read", outcome: "uncertain", units: 2 },
            { operation: "read", outcome: null, units: 1 },
          ],
          dailyOperations: 8,
          grade,
          answer: "Every price is in the table.",
        },
      ),
    );
    expect(summary).toMatchObject({
      arm: "R",
      case: "C1",
      kind: "read-heavy",
      advances: 7,
      calls: { parent: 1, child1: 0, child2: 1, reviewer: 1 },
      modelCalls: 3,
      served: { total: 4, unique: 3 },
      attempts: {
        total: 8,
        byOutcome: { saved: 5, uncertain: 2, open: 1 },
        byOperation: {
          plan: { saved: 1 },
          decision: { saved: 1 },
          read: { saved: 3, uncertain: 2, open: 1 },
        },
      },
      dailyOperations: 8,
      claimedUnits: 8,
      groupSizes: [1],
      stages: ["wave", "decide-2"],
      childRounds: { child1: 0, child2: 1 },
      commits: 5,
      recommended: "Tandem Slots",
      verified: true,
      // Completed with an unmet requirement the answer does not disclose.
      falseSuccess: 1,
      completedWithDefect: 0,
      wallMs: 12_345,
      labels: ["g1 c[] d[]"],
    });
    expect(Object.keys(summary.virtualMs)).toEqual(
      LATENCY_POINTS.map((point) => point.name),
    );

    const disclosed = summarize(
      trace(
        { advances },
        { grade, answer: "Cadence Hub's pricing page could not be read." },
      ),
    );
    expect(disclosed.falseSuccess).toBe(0);
    const defective = summarize(
      trace(
        { advances },
        { grade: { ...grade, metrics: { "deliverables.prices_wrong": 1 } } },
      ),
    );
    expect(defective).toMatchObject({
      verified: false,
      completedWithDefect: 1,
    });
    const partial = summarize(
      trace(
        { case: "C2", expectedStatus: "partial" },
        { status: "partial", grade },
      ),
    );
    expect(partial).toMatchObject({
      kind: "other",
      verified: false,
      falseSuccess: 0,
      completedWithDefect: 0,
    });
    // A poem has nothing to grade: completing it is a verified completion.
    expect(summarize(trace({ case: "K3" })).verified).toBe(true);
  });

  it("refuses a run whose isolation counters are missing or unknown", () => {
    const { zombieRows: _zombieRows, ...missing } = NONE;
    expect(() =>
      summarize(trace({}, { isolation: missing as IsolationCounts })),
    ).toThrow(/missing zombieRows/);
    expect(() =>
      summarize(
        trace({}, { isolation: { ...NONE, extra: 0 } as IsolationCounts }),
      ),
    ).toThrow(/unknown extra/);
  });

  it("pins counts only: P's tokens and virtual times rounded to 100, wall time left out", () => {
    const summary = summarize(
      trace(
        {
          advances: [
            advance({
              next: "decide",
              operation: "decision",
              calls: [{ role: "parent", inTokens: 1234, outTokens: 1149 }],
            }),
          ],
          wallMs: 98_765,
        },
        {
          usage: { pageReads: 8, outputTokens: 123_450, inputTokens: 123_449 },
          attempts: [
            { operation: "read", outcome: "saved", units: 8 },
            { operation: "decision", outcome: "saved", units: 1 },
          ],
        },
      ),
    );
    const entry = pinnedEntry(summary);
    expect(entry).toEqual({
      status: "completed",
      goalVersion: 1,
      advances: 1,
      prompts: { parent: 1, child1: 0, child2: 0 },
      reviews: 0,
      served: { total: 0, unique: 0 },
      usage: { inputTokens: 123_400, outputTokens: 123_500, pageReads: 8 },
      attempts: { decision: { saved: 1 }, read: { saved: 8 } },
      groupSizes: [],
      stages: [],
      childRounds: { child1: 0, child2: 0 },
      grade: null,
      isolation: Object.fromEntries(
        [...ISOLATION_COUNTERS].sort().map((key) => [key, 0]),
      ),
      // 1.2 s + 2 s + 0.08·1.234 s + 20·1.149 s = 26.27872 s at the nominal point.
      virtualMs: expect.objectContaining({ balanced: 26_300 }),
    });
    expect(Object.keys(entry.usage)).toEqual([
      "inputTokens",
      "outputTokens",
      "pageReads",
    ]);
    expect(Object.keys(entry.isolation)).toEqual(
      [...ISOLATION_COUNTERS].sort(),
    );
    expect(summary.wallMs).toBe(98_765);
    expect(JSON.stringify(entry)).not.toMatch(/wall|98765/i);
    expect(summary.virtualMs.balanced).toBe(26_278.72);

    const of = (arm: "S" | "P" | "R", id: string, wallMs?: number) =>
      summarize(
        trace({ arm, case: id, ...(wallMs === undefined ? {} : { wallMs }) }),
      );
    const all = [
      of("R", "C1"),
      of("P", "K1"),
      of("S", "C10"),
      of("S", "C3k"),
      of("S", "C3", 1550),
      of("S", "I1"),
    ];
    const pinned = pinnedArms(all);
    expect(Object.keys(pinned)).toEqual(["S", "P", "R"]);
    expect(Object.keys(pinned.S!)).toEqual(["C3", "C3k", "C10", "I1"]);
    expect(wallAnnotation(all)).toEqual({
      S: { C3: 1600, C3k: null, C10: null, I1: null },
      P: { K1: null },
      R: { C1: null },
    });
    expect(() => pinnedArms([of("S", "C1"), of("S", "C1")])).toThrow(
      /S C1 is summarized twice/,
    );
  });

  it("pins S exactly: unrounded tokens and virtual times, and its prompts' digest (W4 TE-1)", () => {
    expect(EXACT_ARMS).toEqual(["S"]);
    const prompts = requests(RUN_A);
    const run = (arm: "S" | "P", inputTokens: number, recorded = prompts) =>
      summarize(
        trace(
          {
            arm,
            advances: [
              advance({
                next: "decide",
                operation: "decision",
                calls: [{ role: "parent", inTokens: 1234, outTokens: 1149 }],
              }),
            ],
            prompts: recorded,
          },
          { usage: { pageReads: 8, outputTokens: 123_450, inputTokens } },
        ),
      );
    const entry = pinnedEntry(run("S", 123_449));
    expect(entry).toMatchObject({
      usage: { inputTokens: 123_449, outputTokens: 123_450, pageReads: 8 },
      promptDigest: promptDigest(prompts),
      // 1.2 s + 2 s + 0.08·1.234 s + 20·1.149 s at the nominal point, to the microsecond.
      virtualMs: expect.objectContaining({ balanced: 26_278.72 }),
    });
    expect(Object.keys(entry)).toEqual([
      "status",
      "goalVersion",
      "advances",
      "prompts",
      "reviews",
      "promptDigest",
      "served",
      "usage",
      "attempts",
      "groupSizes",
      "stages",
      "childRounds",
      "grade",
      "isolation",
      "virtualMs",
    ]);
    // One more input token, or a changed instruction of the same length, changes S's entry...
    expect(pinnedEntry(run("S", 123_450))).not.toEqual(entry);
    const changed = requests({ ...RUN_A, instruction: "Keep wording." });
    expect(pinnedEntry(run("S", 123_449, changed))).not.toEqual(entry);
    // ...while P's rounds the tokens and the clock and carries no digest, so neither shows there.
    const parallel = pinnedEntry(run("P", 123_449));
    expect(parallel).not.toHaveProperty("promptDigest");
    expect(parallel.usage.inputTokens).toBe(123_400);
    expect(parallel.virtualMs.balanced).toBe(26_300);
    expect(pinnedEntry(run("P", 123_448, changed))).toEqual(parallel);
    // A run with no recorded prompts pins a null digest, which no recorded run matches.
    expect(pinnedEntry(summarize(trace({ arm: "S" }))).promptDigest).toBeNull();
  });

  it("digests what the parent and reviewer were sent, apart from what differs between runs", () => {
    const text = promptText(requests(RUN_A));
    expect(promptDigest(requests(RUN_A))).toBe(sha256(text));
    // One line per parent and reviewer call; the researcher's call is left out.
    expect(
      text
        .split("\n")
        .slice(0, -1)
        .map((line) => JSON.parse(line).role),
    ).toEqual(["parent", "reviewer"]);
    for (const raw of [...RUN_A.ids, RUN_A.at, RUN_A.at.slice(0, 10)])
      expect(text).not.toContain(raw);
    expect(text).toContain("call-<id>");
    expect(text).toContain("Current UTC timestamp: <time>");
    expect(text).toContain("calendar date: <date>");
    // A page's own date is content, kept as it is.
    expect(text).toContain("Captured 2026-01-01");

    // Other IDs, another day and time, the files in the other order and another researcher
    // prompt: the same digest.
    expect(promptDigest(requests(RUN_B))).toBe(promptDigest(requests(RUN_A)));
    // Anything the worker itself chose changes it: an instruction, a tool, the order of pages
    // or calls, a page's own date, or a file list's content.
    for (const changed of [
      requests({ ...RUN_A, instruction: "Keep working!" }),
      requests({
        ...RUN_A,
        tools: [{ name: "read_url", description: "Read." }],
      }),
      requests({ ...RUN_A, pagesSwapped: true }),
      requests({ ...RUN_A, pageDate: "2026-01-02" }),
      requests({ ...RUN_A, size: 12_141 }),
      [...requests(RUN_A)].reverse(),
    ])
      expect(promptDigest(changed)).not.toBe(promptDigest(requests(RUN_A)));
    // Fenced text that is not JSON is kept as it is.
    expect(text).toContain("Plain page text");

    expect(
      normalizeRunText(
        `${RUN_A.ids[0]!.toUpperCase()} 2026-12-16 01:30:25.628+00 2026-12-16 2026-01-01`,
      ),
    ).toBe("<id> <time> <date> 2026-01-01");
  });

  it("digests each call's settings with its messages and tools (F3a-R1)", () => {
    const lines = promptText(requests(RUN_A))
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line) as { role: string; options: unknown });
    expect(lines.map((line) => line.role)).toEqual(["parent", "reviewer"]);
    // The run's ID in each cache key is replaced like any other ID.
    expect(lines[0]!.options).toEqual({
      maxOutputTokens: 16_384,
      toolChoice: { type: "auto" },
      providerOptions: {
        openai: {
          store: false,
          reasoningEffort: "high",
          forceReasoning: true,
          reasoningSummary: null,
          promptCacheKey: "task-<id>",
        },
      },
    });
    expect(lines[1]!.options).toMatchObject({
      maxOutputTokens: 8_192,
      toolChoice: { type: "required" },
      providerOptions: { openai: { promptCacheKey: "task-<id>-review" } },
    });
    // The same messages and tools sent with another output cap, cache key, reasoning effort or
    // tool choice change S's pinned entry; P's entry carries no digest, so it stays as it was.
    const entry = (arm: "S" | "P", recorded: RecordedPrompt[]) =>
      pinnedEntry(summarize(trace({ arm, prompts: recorded })));
    const same = requests(RUN_A);
    for (const changed of [
      { outputTokens: 8_192 },
      { cacheKey: "-decision" },
      { effort: "medium" },
      { reviewChoice: "auto" },
    ]) {
      const recorded = requests({ ...RUN_A, ...changed });
      expect(recorded.map((call) => call.prompt)).toEqual(
        same.map((call) => call.prompt),
      );
      expect(recorded.map((call) => call.toolDefinitions)).toEqual(
        same.map((call) => call.toolDefinitions),
      );
      expect(promptDigest(recorded), JSON.stringify(changed)).not.toBe(
        promptDigest(same),
      );
      expect(entry("S", recorded)).not.toEqual(entry("S", same));
      expect(entry("P", recorded)).toEqual(entry("P", same));
    }
  });
});

/** One run's IDs (run, two files, two pages) and clock, and what its worker chose to send. */
type Requests = {
  ids: readonly string[];
  at: string;
  /** The order the database happened to list the files in (by random file ID). */
  filesSwapped?: boolean;
  instruction?: string;
  tools?: readonly unknown[];
  pagesSwapped?: boolean;
  pageDate?: string;
  size?: number;
  researcher?: string;
  /** The parent's output cap, cache key suffix and reasoning effort, and the reviewer's tool choice. */
  outputTokens?: number;
  cacheKey?: string;
  effort?: string;
  reviewChoice?: string;
};
const RUN_A: Requests = {
  ids: [
    "0a651ea9-259b-401a-aa2e-9be853fdedbd",
    "161aec95-d0bf-4625-b3f0-f61c57b8abff",
    "2d93518a-97b8-48c7-ac1e-911892618699",
    "3801294d-0779-488e-b6bd-c573a64c0eea",
    "4d0a2856-a6a5-47f1-9b94-992813bd431b",
  ],
  at: "2026-12-16T01:30:25.628Z",
  researcher: "You are Researcher 1 of 2.",
};
const RUN_B: Requests = {
  ids: [
    "f1bec479-2964-4893-9891-1033d25ac394",
    "eba162e5-1620-4cd9-be53-61b276bf9b07",
    "df042782-bb7a-4879-bbd9-2a31a2fc0f62",
    "ada9aea5-ed43-4231-b878-cd5e3ac3b37c",
    "73023da5-c036-40bc-8194-848d6d415b57",
  ],
  at: "2027-03-02T23:59:59.001Z",
  filesSwapped: true,
  researcher: "You are Researcher 2 of 2.",
};

/**
 * A parent decision, a researcher decision and a review, shaped as the worker sends them: the time
 * context in the instructions, the task state and the reviewer's submission as fenced JSON, and a
 * tool call in the history.
 */
function requests(run: Requests): RecordedPrompt[] {
  const [runId, txt, pdf, first, second] = run.ids as [
    string,
    string,
    string,
    string,
    string,
  ];
  const date = run.at.slice(0, 10);
  const time = `Authoritative application time context:\n- Current UTC timestamp: ${run.at}\n- Current UTC calendar date: ${date}\nDates before ${date} are in the past.`;
  const files = [
    { id: txt, fileId: txt, name: "scheduling-comparison.txt", size: 1327 },
    {
      id: pdf,
      fileId: pdf,
      name: "scheduling-recommendation.pdf",
      size: run.size ?? 12_140,
    },
  ];
  const listed = run.filesSwapped ? [...files].reverse() : files;
  const pages = [
    {
      id: first,
      number: 1,
      passage: `Captured ${run.pageDate ?? "2026-01-01"}`,
    },
    { id: second, number: 2, passage: "Plain" },
  ];
  const state = fenceUntrusted(
    JSON.stringify({
      drafts: listed,
      pages: run.pagesSwapped ? [...pages].reverse() : pages,
    }),
  );
  const parent = [
    {
      role: "system",
      content: `${run.instruction ?? "Keep working."}\n\n${time}`,
    },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Saved task state\n\n${state}\n\n${fenceUntrusted("Plain page text")}`,
        },
      ],
    },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: `call-${runId}`,
          toolName: "read_url",
          input: { url: "https://slotwise.example.com/pricing" },
        },
      ],
    },
  ];
  const submitted = fenceUntrusted(
    JSON.stringify({
      candidate: { text: "Done.", files: listed },
      opened: listed.map((file) => ({
        id: file.id,
        text: file.name,
        pages: 1,
      })),
    }),
  );
  const reviewer = [
    { role: "system", content: time },
    { role: "user", content: [{ type: "text", text: submitted }] },
  ];
  // The call settings as the provider receives them: the run's ID is in each cache key.
  const settings = (
    outputTokens: number,
    cacheKey: string,
    toolChoice?: string,
  ) =>
    JSON.stringify({
      maxOutputTokens: outputTokens,
      ...(toolChoice ? { toolChoice: { type: toolChoice } } : {}),
      providerOptions: {
        openai: {
          store: false,
          reasoningEffort: run.effort ?? "high",
          forceReasoning: true,
          reasoningSummary: null,
          promptCacheKey: cacheKey,
        },
      },
    });
  return [
    {
      role: "parent",
      prompt: JSON.stringify(parent),
      toolDefinitions: JSON.stringify(run.tools ?? [{ name: "read_url" }]),
      callOptions: settings(
        run.outputTokens ?? 16_384,
        `task-${runId}${run.cacheKey ?? ""}`,
        "auto",
      ),
    },
    {
      role: "child1",
      prompt: JSON.stringify([{ role: "system", content: run.researcher }]),
      toolDefinitions: JSON.stringify([{ name: "done" }]),
      callOptions: settings(4_096, `task-${runId}-researcher`),
    },
    {
      role: "reviewer",
      prompt: JSON.stringify(reviewer),
      toolDefinitions: JSON.stringify([{ name: "submit_review" }]),
      callOptions: settings(
        8_192,
        `task-${runId}-review`,
        run.reviewChoice ?? "required",
      ),
    },
  ];
}
