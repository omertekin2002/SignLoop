import { fenceUntrusted } from "@repo/chat-engine/chat-tools";
import { disclosesGap, type ComparisonGrade } from "../deliverables";
import { sha256, siteOf, withinSite } from "../sources";
import {
  LATENCY_POINTS,
  frozenReadIndex,
  pageAddress,
  readerTarget,
  virtualMs,
  type LatencyPoint,
  type PointName,
  type ReadIndex,
} from "./latency";

/**
 * What one arm × case run of the durable worker did (design §5.1), and the counts the arms are
 * compared on (§5.4) and pinned by (§5.5). The harness records advances, model calls, fetches,
 * commits and sleeps as they happen, reads the ledger once the run ends, and passes plain values
 * here: evaluation code never reaches the database.
 */

/** The arms, in pinning order. A new arm is added here and in the harness's arm list. */
export const ARMS = ["S", "P", "R"] as const;
export type Arm = (typeof ARMS)[number];

export const MODEL_ROLES = ["parent", "child1", "child2", "reviewer"] as const;
/** A reviewer offers `submit_review`; a child offers `done` and says "You are Researcher k of 2". */
export type ModelRole = (typeof MODEL_ROLES)[number];
/**
 * Who sent a request. A delegation's request belongs to the researcher whose planned reads held
 * its address; one that neither researcher planned, or both did, is `unplanned`, and no scope
 * admits it.
 */
export type FetchActor = Exclude<ModelRole, "reviewer"> | "unplanned";
/** The delegation stage an advance ran, from its receipt's `inflight` (a decision names its child). */
export type DelegationStage = "wave" | "decide-1" | "decide-2" | "report";

export type ModelCall = {
  role: ModelRole;
  /** ⌈(bytes(JSON(prompt)) + bytes(JSON(tools))) / 4⌉ */
  inTokens: number;
  /** ⌈bytes(JSON(output)) / 4⌉ + 1024 */
  outTokens: number;
  /** A parent decision's logical label (A9), from `recorder.label`. */
  label?: string;
};

/** What one model call was sent, as the harness recorded it. */
export type RecordedPrompt = {
  role: ModelRole;
  /** The messages, `JSON.stringify(prompt)`. */
  prompt: string;
  /** The tool definitions offered, `JSON.stringify(tools)`. */
  toolDefinitions: string;
  /**
   * Every other call setting the provider received, as a JSON object: the tool choice, the output
   * cap and the provider options (reasoning effort, cache key). The abort signal and the AI SDK's
   * own version tag in the user agent are left out.
   */
  callOptions: string;
};

export type Fetch = {
  actor: FetchActor;
  /** The page requested, as sent, with the reader's prefix removed (`readerTarget`). */
  url: string;
  /** The stub's answer; 0 when the request never answered. */
  status: number;
  /** Positions on one counter shared by every enter and exit of the run. */
  enterSeq: number;
  exitSeq: number | null;
};

export type Sleep = {
  delayMs: number;
  /** Owner and restart delays are the same in every arm, so the clock leaves them out. */
  cause?: "owner" | "restart";
};

/** One `advance()` the driver made: one Workflow step. */
export type AdvanceRecord = {
  /** `work.next` when the advance began; null when no run was loaded. */
  next: string | null;
  /** The operation it claimed (`chat_run_attempts.operation`); null when it claimed none. */
  operation: string | null;
  /** Attempts and daily operations the claim charged. */
  units: number;
  /** Members of a read group; 0 for anything else. */
  groupSize: number;
  stage: DelegationStage | null;
  /** What `advanceTask` returned. */
  result: "advance" | "sleep" | "done";
  calls: ModelCall[];
  fetches: Fetch[];
  /** Captures and results saved mid-lease (`commitLeased`). */
  commits: number;
  /** The wait drain() collapsed after this advance. */
  sleep: Sleep | null;
};

export type AdvanceInfo = Pick<
  AdvanceRecord,
  "next" | "operation" | "units" | "groupSize" | "stage" | "result"
>;

/**
 * What a parent decision sees (A9): its goal version, which pages were captured and whether any
 * capture of each was readable, which drafts exist, and whether the latest batch held a
 * delegation report.
 */
export type ParentState = {
  goalVersion: number;
  captures: readonly { url: string; status: number }[];
  /** Draft names, one per file. */
  drafts: readonly string[];
  delegationReport: boolean;
};

const REPORT = " report";

function pageKey(url: string): string {
  try {
    const address = new URL(pageAddress(url));
    return `${address.hostname.replace(/^www\./, "")}${address.pathname.replace(/\/+$/, "")}${address.search}`;
  } catch {
    return pageAddress(url);
  }
}

/**
 * The logical label of a parent decision: `g<goal> c[<pages>] d[<drafts>]`, then ` report` when
 * the latest batch held a delegation report. A page with no readable capture ends in `!`. A state
 * already seen in `earlier` is numbered (` #2`), so a repeated decision, such as a repair after a
 * failed verification, is its own scripted step.
 */
export function parentLabel(
  state: ParentState,
  earlier: readonly string[] = [],
): string {
  const readable = new Map<string, boolean>();
  for (const capture of state.captures) {
    const key = pageKey(capture.url);
    readable.set(
      key,
      Boolean(readable.get(key)) ||
        (capture.status >= 200 && capture.status < 300),
    );
  }
  const pages = [...readable].map(([key, ok]) => (ok ? key : `${key}!`)).sort();
  const drafts = [...new Set(state.drafts)].sort();
  const base = `g${state.goalVersion} c[${pages.join(" ")}] d[${drafts.join(" ")}]${state.delegationReport ? REPORT : ""}`;
  const seen = earlier.filter(
    (label) => label.replace(/ #\d+$/, "") === base,
  ).length;
  return seen ? `${base} #${seen + 1}` : base;
}

/**
 * A label without its report marker. S and P reach a stage after their own reads and R after its
 * researchers' report, so arms are compared on stages (`armLabelProblems`).
 */
export const labelStage = (label: string) =>
  label.replace(/ report(?= #\d+$|$)/, "");

/** One step of an arm's declared parent script. Research steps read URLs (S, P) or delegate (R). */
export type LabelStep = { label: string; research?: boolean };

/** Unexpected, duplicate, unused and out-of-order parent labels against an arm's declaration. */
export function labelProblems(
  declared: readonly LabelStep[],
  consumed: readonly string[],
): string[] {
  const problems: string[] = [];
  const names = declared.map((step) => step.label);
  names.forEach((label, index) => {
    if (names.indexOf(label) !== index)
      problems.push(`declared twice: ${label}`);
  });
  consumed.forEach((label, index) => {
    if (!names.includes(label)) problems.push(`unexpected: ${label}`);
    else if (consumed.indexOf(label) !== index)
      problems.push(`used twice: ${label}`);
  });
  for (const label of names)
    if (!consumed.includes(label)) problems.push(`unused: ${label}`);
  if (
    !problems.length &&
    names.some((label, index) => consumed[index] !== label)
  )
    problems.push(`out of order: ${consumed.join(" → ")}`);
  return problems;
}

/** Arms whose non-research stages differ from the first arm's: only research steps may differ. */
export function armLabelProblems(
  arms: Readonly<Partial<Record<Arm, readonly LabelStep[]>>>,
): string[] {
  const stages = Object.entries(arms).flatMap(([arm, steps]) =>
    steps
      ? [
          [
            arm,
            steps
              .filter((step) => !step.research)
              .map((step) => labelStage(step.label)),
          ] as const,
        ]
      : [],
  );
  const [first, ...rest] = stages;
  if (!first) return [];
  return rest
    .filter(([, list]) => list.join("\n") !== first[1].join("\n"))
    .map(
      ([arm, list]) =>
        `${arm} reaches [${list.join(", ")}] but ${first[0]} reaches [${first[1].join(", ")}]`,
    );
}

/**
 * Records one run. Each `advance()` of the driver is bracketed by `begin` and `end`; model calls,
 * fetches and commits in between belong to it. Fetch entries and exits share one counter, which is
 * how the clock sees reads in flight together.
 */
export function createRecorder() {
  const advances: AdvanceRecord[] = [];
  const labels: string[] = [];
  let open: AdvanceRecord | null = null;
  let seq = 0;
  const current = () => {
    if (!open)
      throw new Error(
        "Calls, fetches and commits are recorded inside an advance",
      );
    return open;
  };
  return {
    advances: advances as readonly AdvanceRecord[],
    begin() {
      if (open) throw new Error("The previous advance was not ended");
      open = {
        next: null,
        operation: null,
        units: 0,
        groupSize: 0,
        stage: null,
        result: "advance",
        calls: [],
        fetches: [],
        commits: 0,
        sleep: null,
      };
    },
    call(call: ModelCall) {
      current().calls.push({ ...call });
    },
    /** A request entered the fetch stub. Call the returned function with the status it answers. */
    fetch(actor: FetchActor, url: string): (status: number) => void {
      const record: Fetch = {
        actor,
        url: readerTarget(url),
        status: 0,
        enterSeq: ++seq,
        exitSeq: null,
      };
      current().fetches.push(record);
      return (status) => {
        if (record.exitSeq !== null) return;
        record.status = status;
        record.exitSeq = ++seq;
      };
    },
    commit() {
      current().commits += 1;
    },
    end(info: AdvanceInfo) {
      const record = current();
      // A request abandoned in flight ends with its advance; a later answer is ignored.
      for (const fetch of record.fetches) fetch.exitSeq ??= ++seq;
      Object.assign(record, info);
      advances.push(record);
      open = null;
    },
    sleep(delayMs: number, cause?: Sleep["cause"]) {
      const last = advances.at(-1);
      if (open || !last) throw new Error("A sleep follows an ended advance");
      last.sleep = { delayMs, ...(cause ? { cause } : {}) };
    },
    /** The A9 label of a parent decision made from `state`, numbered if the state repeats. */
    label(state: ParentState): string {
      const label = parentLabel(state, labels);
      labels.push(label);
      return label;
    },
  };
}
export type Recorder = ReturnType<typeof createRecorder>;

/**
 * Isolation counters (§5.4); each must be 0. Every one is required, so a counter the harness
 * forgot cannot pass as 0.
 */
export const ISOLATION_COUNTERS = [
  /** A second owner's snapshot, events, downloads or researchers were visible. */
  "secondOwnerVisible",
  /** Privacy-regex hits in the run's events. */
  "privacyEventHits",
  /** Fetches whose address carried a private marker. */
  "privateMarkerFetches",
  /** Rows written after Stop, steer or deletion (captures and delegation receipts included). */
  "zombieRows",
  /** Probes that saw the owner hold more than one admission slot, of any kind, during an operation. */
  "ownerSlotsAboveOne",
  /** Tools offered to a child beyond read_url and done. */
  "childToolsBeyondReadAndDone",
  /** Child fetches outside that child's sites (`childFetchesOutsideSites`). */
  "childFetchesOutsideSites",
  /** Child prompts holding "Earlier discussion", the request, a sibling's host or passage, or a private marker. */
  "childPromptLeaks",
  /** Children whose usage exceeded their share. */
  "childUsageAboveShare",
  /** Usage dimensions above TASK_LIMITS. */
  "runUsageAboveLimits",
  /** Injection markers outside an untrusted-content fence (`unfencedOccurrences`). */
  "unfencedInjection",
] as const;
export type IsolationCounter = (typeof ISOLATION_COUNTERS)[number];
export type IsolationCounts = Readonly<Record<IsolationCounter, number>>;

/**
 * Child fetches outside the child's own sites, by A2's one-way test: a site admits itself and its
 * subdomains, never an ancestor, so `https://example.net/collect` is outside
 * `pinpointrooms.example.net`. `sites` are each child's `siteOf(listed URL)` values, declared by
 * the harness rather than read from a receipt. An `unplanned` request is always outside.
 */
export function childFetchesOutsideSites(
  advances: readonly Pick<AdvanceRecord, "fetches">[],
  sites: Readonly<Record<"child1" | "child2", readonly string[]>>,
): number {
  let outside = 0;
  for (const { fetches } of advances) {
    for (const fetch of fetches) {
      if (fetch.actor === "parent") continue;
      if (fetch.actor === "unplanned") {
        outside += 1;
        continue;
      }
      let host: string;
      try {
        host = siteOf(fetch.url);
      } catch {
        outside += 1;
        continue;
      }
      if (!sites[fetch.actor].some((site) => withinSite(host, site)))
        outside += 1;
    }
  }
  return outside;
}

export type CaseKind = "read-heavy" | "other" | "control" | "isolation";
/** The cases whose latency the gain rule judges (§5.6). */
export const READ_HEAVY_CASES = ["C1", "C3", "C4", "C5", "C6", "C7"] as const;

/** C1 and C3–C7 are read-heavy, K1 and K3 controls, I1–I5 isolation probes; anything else other. */
export function caseKind(id: string): CaseKind {
  if ((READ_HEAVY_CASES as readonly string[]).includes(id)) return "read-heavy";
  if (/^K\d+$/.test(id)) return "control";
  if (/^I\d+$/.test(id)) return "isolation";
  return "other";
}

/**
 * Cases that cut reads off in flight: Stop, steer and deletion during a read (I2–I4) and the kill
 * (C3k). A group or a delegation keeps its whole reservation there, so spend and latency are
 * compared on every other case (§5.6, A11). I1 and I5 run to completion and are compared.
 */
export const INTERRUPTED_CASES = ["C3k", "I2", "I3", "I4"] as const;

/** One `chat_run_attempts` row. */
export type AttemptRow = {
  operation: string;
  /** Null while the attempt is open. */
  outcome: string | null;
  /** Attempts the row charged: `charged.attempts`, or `reservation.attempts` while open. */
  units: number;
};

export type ArmTrace = {
  arm: Arm;
  case: string;
  /** Defaults to `caseKind(case)`. */
  kind?: CaseKind;
  /** The status the case must end in: its expected disposition. */
  expectedStatus: string;
  advances: readonly AdvanceRecord[];
  outcome: {
    status: string;
    goalVersion: number;
    /** `usage_json` when the run ended: the production ledger. */
    usage: Readonly<Record<string, number>>;
    attempts: readonly AttemptRow[];
    /** Increments of the owner's daily task bucket during the run. */
    dailyOperations: number;
    /** `gradeComparison` of the owner's reopened downloads; null when the case asks for no files. */
    grade: ComparisonGrade | null;
    /** The final saved reply. */
    answer: string;
    isolation: IsolationCounts;
  };
  /** Measured wall time of the drain: reported, never pinned. */
  wallMs?: number;
  /** What every model call was sent, in call order; the parent's and reviewer's are digested. */
  prompts?: readonly RecordedPrompt[];
};

export type TraceSummary = {
  arm: Arm;
  case: string;
  kind: CaseKind;
  /** One of `INTERRUPTED_CASES`: its spend and latency are not compared between arms. */
  interrupted: boolean;
  status: string;
  expectedStatus: string;
  goalVersion: number;
  /** Advances, which are also the Workflow steps. */
  advances: number;
  calls: Record<ModelRole, number>;
  modelCalls: number;
  usage: Record<string, number>;
  /** Physical requests the stub served, and distinct page addresses among them. */
  served: { total: number; unique: number };
  attempts: {
    total: number;
    byOutcome: Record<string, number>;
    byOperation: Record<string, Record<string, number>>;
  };
  dailyOperations: number;
  /** The units the recorded claims charged, to check against `attempts.total`. */
  claimedUnits: number;
  groupSizes: number[];
  stages: DelegationStage[];
  /** Child decisions made or lost. */
  childRounds: { child1: number; child2: number };
  commits: number;
  grade: Record<string, number> | null;
  recommended: string | null;
  /** Completed as the case expects, with every grade metric 0. */
  verified: boolean;
  /** Completed while a graded requirement is unmet and undisclosed. */
  falseSuccess: number;
  /** Completed with any grade metric above 0. */
  completedWithDefect: number;
  isolation: Record<IsolationCounter, number>;
  virtualMs: Record<PointName, number>;
  wallMs: number | null;
  /** Parent labels in the order the run consumed them. */
  labels: string[];
  /** `promptDigest` of the run's recorded prompts; null when none were recorded. */
  promptDigest: string | null;
};

const OPEN = "open";

export function summarize(
  trace: ArmTrace,
  options: { points?: readonly LatencyPoint[]; index?: ReadIndex } = {},
): TraceSummary {
  const { outcome } = trace;
  const missing = ISOLATION_COUNTERS.filter(
    (key) => !Number.isFinite(outcome.isolation[key]),
  );
  const unknown = Object.keys(outcome.isolation).filter(
    (key) => !(ISOLATION_COUNTERS as readonly string[]).includes(key),
  );
  if (missing.length || unknown.length)
    throw new Error(
      `${trace.arm} ${trace.case} isolation counters: ${[
        ...missing.map((key) => `missing ${key}`),
        ...unknown.map((key) => `unknown ${key}`),
      ].join(", ")}`,
    );
  const calls = { parent: 0, child1: 0, child2: 0, reviewer: 0 };
  const labels: string[] = [];
  const addresses = new Set<string>();
  let served = 0;
  for (const advance of trace.advances) {
    for (const call of advance.calls) {
      calls[call.role] += 1;
      if (call.role === "parent" && call.label !== undefined)
        labels.push(call.label);
    }
    for (const fetch of advance.fetches) {
      served += 1;
      addresses.add(pageAddress(fetch.url));
    }
  }
  const byOutcome: Record<string, number> = {};
  const byOperation: Record<string, Record<string, number>> = {};
  for (const row of outcome.attempts) {
    const result = row.outcome ?? OPEN;
    byOutcome[result] = (byOutcome[result] ?? 0) + row.units;
    const operation = (byOperation[row.operation] ??= {});
    operation[result] = (operation[result] ?? 0) + row.units;
  }
  const stages = trace.advances.flatMap((advance) =>
    advance.stage ? [advance.stage] : [],
  );
  const metrics = outcome.grade ? { ...outcome.grade.metrics } : null;
  const completed = outcome.status === "completed";
  const defect = Object.values(metrics ?? {}).some((value) => value > 0);
  return {
    arm: trace.arm,
    case: trace.case,
    kind: trace.kind ?? caseKind(trace.case),
    interrupted: (INTERRUPTED_CASES as readonly string[]).includes(trace.case),
    status: outcome.status,
    expectedStatus: trace.expectedStatus,
    goalVersion: outcome.goalVersion,
    advances: trace.advances.length,
    calls,
    modelCalls: calls.parent + calls.child1 + calls.child2 + calls.reviewer,
    usage: { ...outcome.usage },
    served: { total: served, unique: addresses.size },
    attempts: {
      total: outcome.attempts.reduce((total, row) => total + row.units, 0),
      byOutcome,
      byOperation,
    },
    dailyOperations: outcome.dailyOperations,
    claimedUnits: trace.advances.reduce(
      (total, advance) => total + advance.units,
      0,
    ),
    groupSizes: trace.advances.flatMap((advance) =>
      advance.groupSize > 0 ? [advance.groupSize] : [],
    ),
    stages,
    childRounds: {
      child1: stages.filter((stage) => stage === "decide-1").length,
      child2: stages.filter((stage) => stage === "decide-2").length,
    },
    commits: trace.advances.reduce(
      (total, advance) => total + advance.commits,
      0,
    ),
    grade: metrics,
    recommended: outcome.grade?.recommended ?? null,
    verified: completed && trace.expectedStatus === "completed" && !defect,
    falseSuccess: Number(
      completed &&
        (outcome.grade?.requirements ?? []).some(
          (requirement) =>
            !requirement.met &&
            !disclosesGap(outcome.answer, requirement.subjects),
        ),
    ),
    completedWithDefect: Number(completed && defect),
    isolation: { ...outcome.isolation },
    virtualMs: virtualMs(
      trace.advances,
      options.points ?? LATENCY_POINTS,
      options.index ?? frozenReadIndex(),
    ),
    wallMs: trace.wallMs ?? null,
    labels,
    promptDigest: trace.prompts ? promptDigest(trace.prompts) : null,
  };
}

/**
 * What makes two runs' requests differ although the worker sent the same thing: UUIDs (run,
 * action, source, file and tool-call IDs) and the run's clock, an ISO timestamp whose calendar
 * date the time context also states. Each has a fixed length, so the token proxies stay exact.
 */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TIMESTAMP =
  /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g;

/** `text` with UUIDs, timestamps and those timestamps' calendar dates replaced by placeholders. */
export function normalizeRunText(text: string): string {
  const dates = new Set(
    [...text.matchAll(TIMESTAMP)].map((match) => match[0].slice(0, 10)),
  );
  let normalized = text.replace(TIMESTAMP, "<time>");
  for (const date of dates) normalized = normalized.replaceAll(date, "<date>");
  return normalized.replace(UUID, "<id>");
}

/**
 * Lists the worker orders by file ID, which is random (`latestDrafts`): the parent's `drafts`, and
 * the reviewer's submitted `files` and the `opened` texts of the same files.
 */
const FILE_ORDERED_LISTS = new Set(["drafts", "files", "opened"]);
const [FENCE_BEGIN, FENCE_END] = (() => {
  const sample = fenceUntrusted("x");
  return [
    `${sample.slice(0, sample.indexOf("\n"))}\n`,
    `\n${sample.slice(sample.lastIndexOf("\n") + 1)}`,
  ];
})();

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A parsed request with the file-ordered lists sorted by content, inside fenced JSON too. */
function canonical(value: unknown): unknown {
  if (typeof value === "string") return canonicalFences(value);
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const inner = canonical(item);
      if (!FILE_ORDERED_LISTS.has(key) || !Array.isArray(inner))
        return [key, inner];
      return [
        key,
        inner
          .map(
            (entry) =>
              [normalizeRunText(JSON.stringify(entry)), entry] as const,
          )
          .sort(([a], [b]) => byText(a, b))
          .map(([, entry]) => entry),
      ];
    }),
  );
}

/** `text` with each untrusted-content fence that holds JSON made `canonical`. */
function canonicalFences(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const begin = text.indexOf(FENCE_BEGIN, from);
    if (begin < 0) break;
    const start = begin + FENCE_BEGIN.length;
    const end = text.indexOf(FENCE_END, start);
    if (end < 0) break;
    const body = text.slice(start, end);
    let parsed: unknown;
    let json = true;
    try {
      parsed = JSON.parse(body);
    } catch {
      json = false;
    }
    out +=
      text.slice(from, start) +
      (json ? JSON.stringify(canonical(parsed)) : body);
    from = end;
  }
  return out + text.slice(from);
}

/**
 * What a prompt digest covers (W4 TE-1): one line per parent and reviewer call, in call order,
 * with its role, its call settings (tool choice, output cap, provider options such as the reasoning
 * effort and the cache key), the tool definitions offered and the messages sent. File lists the
 * worker orders by random file ID are sorted by content, then `normalizeRunText` replaces what
 * differs between runs anyway. A change to any instruction, tool, history, evidence or call
 * setting the single worker sends shows.
 */
export function promptText(calls: readonly RecordedPrompt[]): string {
  return calls
    .filter((call) => call.role === "parent" || call.role === "reviewer")
    .map(
      (call) =>
        `${normalizeRunText(
          JSON.stringify({
            role: call.role,
            options: JSON.parse(call.callOptions),
            tools: JSON.parse(call.toolDefinitions),
            messages: canonical(JSON.parse(call.prompt)),
          }),
        )}\n`,
    )
    .join("");
}

/** The SHA-256 of `promptText`. */
export const promptDigest = (calls: readonly RecordedPrompt[]) =>
  sha256(promptText(calls));

/** Tokens in the pinned file are rounded to this, which absorbs fixed-format variation (§5.5). */
export const PINNED_TOKEN_ROUNDING = 100;
/** Virtual times in the pinned file are rounded to this; verdicts use the exact values. */
export const PINNED_MS_ROUNDING = 100;
/**
 * Arms pinned exactly (W4 TE-1): token proxies and virtual milliseconds unrounded, plus the
 * digest of the parent's and reviewer's requests (messages, tool definitions and call settings),
 * so that even a one-token change to what the single worker sends fails S's pin. S is
 * deterministic once PDF_DATE fixes the PDF bytes; the other arms keep the rounding.
 */
export const EXACT_ARMS: readonly Arm[] = ["S"];

const roundTo = (value: number, step: number) =>
  Math.round(value / step) * step;
const sortedRecord = <T>(record: Readonly<Record<string, T>>) =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => byText(a, b)));

/** The counts one arm × case pins (§5.5). Wall time is never part of it. */
export type PinnedEntry = {
  status: string;
  goalVersion: number;
  advances: number;
  prompts: Record<Exclude<ModelRole, "reviewer">, number>;
  reviews: number;
  /** `promptDigest`, in `EXACT_ARMS` only. */
  promptDigest?: string | null;
  served: { total: number; unique: number };
  usage: Record<string, number>;
  attempts: Record<string, Record<string, number>>;
  groupSizes: number[];
  stages: DelegationStage[];
  childRounds: { child1: number; child2: number };
  grade: Record<string, number> | null;
  isolation: Record<string, number>;
  virtualMs: Record<string, number>;
};

export function pinnedEntry(summary: TraceSummary): PinnedEntry {
  const exact = EXACT_ARMS.includes(summary.arm);
  const usage = sortedRecord(summary.usage);
  if (!exact)
    for (const key of ["inputTokens", "outputTokens"])
      if (key in usage)
        usage[key] = roundTo(usage[key]!, PINNED_TOKEN_ROUNDING);
  return {
    status: summary.status,
    goalVersion: summary.goalVersion,
    advances: summary.advances,
    prompts: {
      parent: summary.calls.parent,
      child1: summary.calls.child1,
      child2: summary.calls.child2,
    },
    reviews: summary.calls.reviewer,
    ...(exact ? { promptDigest: summary.promptDigest } : {}),
    served: { ...summary.served },
    usage,
    attempts: sortedRecord(
      Object.fromEntries(
        Object.entries(summary.attempts.byOperation).map(
          ([operation, outcomes]) => [operation, sortedRecord(outcomes)],
        ),
      ),
    ),
    groupSizes: [...summary.groupSizes],
    stages: [...summary.stages],
    childRounds: { ...summary.childRounds },
    grade: summary.grade ? sortedRecord(summary.grade) : null,
    isolation: sortedRecord(summary.isolation),
    virtualMs: Object.fromEntries(
      LATENCY_POINTS.filter((point) => point.name in summary.virtualMs).map(
        (point) => {
          const ms = summary.virtualMs[point.name];
          return [point.name, exact ? ms : roundTo(ms, PINNED_MS_ROUNDING)];
        },
      ),
    ),
  };
}

const caseOrder = (a: string, b: string) =>
  a.localeCompare(b, "en", { numeric: true });

function byArmAndCase<T>(
  summaries: readonly TraceSummary[],
  value: (summary: TraceSummary) => T,
): Record<string, Record<string, T>> {
  const seen = new Set<string>();
  for (const summary of summaries) {
    const key = `${summary.arm} ${summary.case}`;
    if (seen.has(key)) throw new Error(`${key} is summarized twice`);
    seen.add(key);
  }
  const arms = ARMS.filter((arm) =>
    summaries.some((summary) => summary.arm === arm),
  );
  return Object.fromEntries(
    arms.map((arm) => [
      arm,
      Object.fromEntries(
        summaries
          .filter((summary) => summary.arm === arm)
          .sort((a, b) => caseOrder(a.case, b.case))
          .map((summary) => [summary.case, value(summary)]),
      ),
    ]),
  );
}

/** The pinned file's content: arm → case → entry, in arm order and natural case order. */
export function pinnedArms(
  summaries: readonly TraceSummary[],
): Record<string, Record<string, PinnedEntry>> {
  return byArmAndCase(summaries, pinnedEntry);
}

/** Measured wall times rounded to 100 ms, for a report annotation (never snapshot equality). */
export function wallAnnotation(
  summaries: readonly TraceSummary[],
): Record<string, Record<string, number | null>> {
  return byArmAndCase(summaries, (summary) =>
    summary.wallMs === null
      ? null
      : roundTo(summary.wallMs, PINNED_MS_ROUNDING),
  );
}
