import { createHash } from "node:crypto";
import { clip } from "./text";
import type {
  Blocker,
  BlockerKind,
  CheckFamily,
  CheckRecord,
  CheckResult,
  CoverageSignal,
  Invalidation,
  Requirement,
  RequirementState,
  RunSnapshot,
  RunWork,
  Strike,
  VerifiedRow,
} from "./types";

/**
 * Check records: what each check found per requirement, which records stopped
 * counting and why, the items that stay unmet, and the requirement view the card,
 * the endings, the reply notes and the decision prompt share. Pure: no parser,
 * database or storage imports, so every caller can use it without a cycle.
 *
 * Owner-facing text built here (blocker reasons and unblocks, invalidation details,
 * requirement notes, block messages) comes only from fixed catalogues filled with
 * app-derived values. Record `feedback` is model-facing and never leaves the prompt
 * and the export.
 */

export const CHECK_LIMITS = Object.freeze({
  records: 64,
  inputSets: 8,
  inputIds: 64,
  invalidations: 40,
  blockers: 24,
  coverage: 48,
  reviewPoints: 48,
  improvements: 5,
  summaryLines: 24,
  summaryLine: 160,
  summaryStatus: 600,
  strikes: 48,
  evidence: 8,
  reviewEvidence: 12,
  outputs: 8,
  failFeedback: 640,
  passFeedback: 160,
  trimmedFeedback: 80,
  note: 200,
  detail: 200,
  blockerText: 300,
  /** Serialized check state (UTF-8 bytes of the fields boundCheckState covers). */
  stateBytes: 128 * 1024,
});

/** The current verifier of each family. A record of another verifier never counts. */
export const VERIFIERS: Readonly<Record<CheckFamily, string>> = Object.freeze({
  evidence: "evidence-v1",
  files: "files-v2",
  comparison: "comparison-v2",
  answer: "answer-v2",
  review: "review-v2",
});

/** The third equivalent failure of an item blocks it (or, for a reply-level item, ends the run). */
export const STRIKE_LIMIT = 3;

export const STALLED_FEEDBACK =
  "This approach has stalled. Try one materially different source or method. Continue independent work first.";

/** Catalogue text for requirement notes and invalidation details. */
export const RECORD_TEXT = Object.freeze({
  failed: "This part didn't pass its check yet.",
  outputChanged: "A later draft no longer passes this check.",
  evidenceChanged:
    "The pages or files this check read changed, and it no longer passes.",
  affected: "Your update affects this check.",
  review: "Your update needs a fresh review of every requirement.",
  blocker: "Set aside by your update",
  unresolved: "This check hadn't passed yet. Set aside by your update",
  assumption: "Assumption set aside by your update",
  policy: "Checks were updated after this task started.",
});

const digestOf = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const unique = <T>(values: readonly T[]) => [...new Set(values)];
const passing = (r: Pick<CheckRecord, "result">) =>
  r.result === "passed" || r.result === "exception";
const isCurrentVerifier = (r: Pick<CheckRecord, "family" | "verifier">) =>
  r.verifier === VERIFIERS[r.family];
const recordKey = (r: CheckRecord) =>
  [r.family, r.requirementId ?? "", r.subject, r.goalVersion].join("\u0000");
const sameItem = (a: CheckRecord, b: CheckRecord) =>
  a.family === b.family &&
  a.requirementId === b.requirementId &&
  a.subject === b.subject;

export const itemKey = (requirementId: string | null, subject: string) =>
  `${requirementId ?? "reply"}|${subject}`;

/** The value part of a signal key ("format:pdf" → "pdf"). */
export const signalValue = (signal: Pick<CoverageSignal, "key">) => {
  const at = signal.key.indexOf(":");
  return at < 0 ? "" : signal.key.slice(at + 1);
};

/** Digest of the sorted, distinct capture and selected-document version ids a check read. */
export const inputDigestOf = (ids: readonly string[]) =>
  digestOf(unique(ids).sort()).slice(0, 32);

/** The newest goal version any record was written under (the current one for failing records). */
const latestGoal = (work: RunWork) =>
  Math.max(0, ...(work.records ?? []).map((r) => r.goalVersion));

/** Records that count now: this goal version and the family's current verifier. */
export function currentRecords(work: RunWork, goalVersion: number) {
  return (work.records ?? []).filter(
    (r) => r.goalVersion === goalVersion && isCurrentVerifier(r),
  );
}

// ---------------------------------------------------------------------------
// Writing records

export type RecordFinding = {
  subject: string;
  /** Normalized failure kind for equivalence, without numbers ("row:basis"). */
  kind?: string;
  result: CheckResult;
  /** Model-facing text: the existing failure text, or a short confirmation. */
  message: string;
  evidence?: string[];
  row?: VerifiedRow;
  /** Owner line, from a catalogue only. */
  note?: string;
  /** Set when the caller attributed the finding; null for a reply-level check. */
  requirementId?: string | null;
  /** The content digests this finding judged, when narrower than the check's. */
  outputs?: string[];
};
export type RecordContext = {
  family: CheckFamily;
  goalVersion: number;
  /** Capture and selected-document version ids the check read. */
  inputs: readonly string[];
  /** Content digests judged: "<file name>@<sha256 first 16>", "answer@<sha256 first 16>". */
  outputs: readonly string[];
  /** Defaults to the family's current verifier. */
  verifier?: string;
  /** Attribution for findings without a requirementId (coverage.ts's attributeFinding). */
  attribute?: (finding: RecordFinding) => string | null;
};
/** One check's records, the input set they reference, and the goal version it ran under. */
export type RecordBatch = {
  goalVersion: number;
  records: CheckRecord[];
  inputSets: Record<string, string[]>;
};

const subjectSatisfies: Record<
  string,
  (subject: string, value: string) => boolean
> = {
  products: (s) => s === "table",
  count: (s) => s === "table",
  seats: (s) => s.startsWith("row:"),
  billing: (s) => s.startsWith("row:"),
  unknown: (s) => s.startsWith("row:"),
  trial: (s) => s === "trial",
  recommendation: (s) => s === "recommendation",
  format: (s, v) => s === `file:${v}`,
  exclusion: (s, v) => s === `exclude:${v}`,
  page_limit: (s) => s.startsWith("pages:"),
  sources: (s) => s === "sources",
  documents: (s) => s.startsWith("document:"),
  quotation: (s) => s === "quotation",
  draft_only: (s) => s === "action",
  action: (s) => s === "action",
};

/** The first requirement of the latest instruction (later clarifications take precedence). */
export function latestRequirement(requirements: readonly Requirement[]) {
  const last = Math.max(-1, ...requirements.map((r) => r.instruction));
  return requirements.find((r) => r.instruction === last);
}

/** Deterministic fallback attribution: the requirement of the latest check signal the
 * subject satisfies, rows to the prices wording, reply-level checks to none. */
export function defaultAttribution(
  work: RunWork,
  subject: string,
): string | null {
  if (subject.startsWith("answer:")) return null;
  const signals = (work.coverage ?? []).filter((s) => s.by === "check");
  if (subject.startsWith("row:") || subject.startsWith("found:")) {
    for (const kind of ["billing", "products", "seats", "unknown"])
      for (const signal of [...signals].reverse())
        if (signal.kind === kind) return signal.requirementId;
  }
  for (const signal of [...signals].reverse())
    if (subjectSatisfies[signal.kind]?.(subject, signalValue(signal)))
      return signal.requirementId;
  return latestRequirement(work.requirements)?.id ?? null;
}

/** How bad a result is when several findings judge one item: the worst one stands. */
const RESULT_RANK: Readonly<Record<CheckResult, number>> = Object.freeze({
  passed: 0,
  exception: 1,
  unverified: 2,
  failed: 3,
});

/**
 * Turn one check's findings into records stamped with the next check sequence number.
 * Findings for the same item (requirement and subject) become one record: the worst
 * result stands, every distinct message of the findings that did not pass reaches the
 * model (all messages when every finding passed), the kinds, notes and rows come from
 * the worst findings, and evidence and outputs are the union of the group's.
 */
export function toRecords(
  work: RunWork,
  findings: readonly RecordFinding[],
  context: RecordContext,
): RecordBatch {
  const seq = (work.checkSeq ?? 0) + 1;
  const ids = unique(context.inputs).sort();
  const inputDigest = inputDigestOf(ids);
  const verifier = context.verifier ?? VERIFIERS[context.family];
  const outputsOf = (list: readonly string[]) => {
    const sorted = unique(list).sort();
    return {
      outputs: sorted.slice(0, CHECK_LIMITS.outputs),
      outputDigest: digestOf(sorted).slice(0, 32),
    };
  };
  const shared = outputsOf(context.outputs);
  const groups = new Map<
    string,
    { requirementId: string | null; subject: string; group: RecordFinding[] }
  >();
  for (const finding of findings) {
    const requirementId =
      finding.requirementId !== undefined
        ? finding.requirementId
        : context.attribute
          ? context.attribute(finding)
          : defaultAttribution(work, finding.subject);
    const subject = clip(finding.subject, 200);
    const key = itemKey(requirementId, subject);
    const seen = groups.get(key);
    if (seen) seen.group.push(finding);
    else groups.set(key, { requirementId, subject, group: [finding] });
  }
  const records = [...groups.values()].map(
    ({ requirementId, subject, group }): CheckRecord => {
      const result = group.reduce<CheckResult>(
        (worst, f) =>
          RESULT_RANK[f.result] > RESULT_RANK[worst] ? f.result : worst,
        "passed",
      );
      const passed = result === "passed";
      const worst = group.filter((f) => f.result === result);
      const told = passed
        ? group
        : group
            .filter((f) => f.result !== "passed")
            .sort((a, b) => RESULT_RANK[b.result] - RESULT_RANK[a.result]);
      const kinds = unique(
        worst.flatMap((f) => (f.kind ? [f.kind] : [])),
      ).sort();
      const note = worst.find((f) => f.note)?.note;
      const row = worst.find((f) => f.row)?.row;
      return {
        requirementId,
        subject,
        family: context.family,
        goalVersion: context.goalVersion,
        inputDigest,
        ...(group.some((f) => f.outputs)
          ? outputsOf(group.flatMap((f) => f.outputs ?? context.outputs))
          : shared),
        verifier,
        result,
        evidence: unique(group.flatMap((f) => f.evidence ?? [])).slice(
          0,
          context.family === "review"
            ? CHECK_LIMITS.reviewEvidence
            : CHECK_LIMITS.evidence,
        ),
        feedback: clip(
          unique(told.map((f) => f.message.trim()).filter(Boolean)).join(" "),
          passed ? CHECK_LIMITS.passFeedback : CHECK_LIMITS.failFeedback,
        ),
        ...(!passed && kinds.length ? { kind: clip(kinds.join("+"), 80) } : {}),
        ...(note ? { note: clip(note, CHECK_LIMITS.note) } : {}),
        ...(row ? { row } : {}),
        seq,
      };
    },
  );
  return {
    goalVersion: context.goalVersion,
    records,
    inputSets: ids.length
      ? { [inputDigest]: ids.slice(0, CHECK_LIMITS.inputIds) }
      : {},
  };
}

/** Append invalidations, keeping the newest 40. */
export function logInvalidations(
  work: RunWork,
  entries: readonly Invalidation[],
): RunWork {
  if (!entries.length) return work;
  return {
    ...work,
    invalidations: [...(work.invalidations ?? []), ...entries]
      .map((entry) => ({
        ...entry,
        detail: clip(entry.detail, CHECK_LIMITS.detail),
      }))
      .slice(-CHECK_LIMITS.invalidations),
  };
}

const invalidation = (
  record: Pick<
    CheckRecord,
    "goalVersion" | "requirementId" | "subject" | "verifier"
  >,
  seq: number,
  reason: Invalidation["reason"],
  detail: string,
): Invalidation => ({
  seq,
  goalVersion: record.goalVersion,
  requirementId: record.requirementId,
  subject: record.subject,
  verifier: record.verifier,
  reason,
  detail,
});

/** Mark records as no longer counting under a new policy (the review records of a recheck). */
export function invalidateForPolicy(
  work: RunWork,
  records: readonly CheckRecord[],
): RunWork {
  const seq = work.checkSeq ?? 0;
  return logInvalidations(
    work,
    records.map((r) =>
      invalidation(r, seq, "policy_changed", RECORD_TEXT.policy),
    ),
  );
}

/**
 * Replace the records of the families a check ran (at its goal version) with its new
 * records and keep every other record. A kept record of an older goal version gives
 * way to a fresh record of the same item. A replaced record that counted and no
 * longer does logs `output_changed` (its outputs differ) or `evidence_changed` (its
 * inputs differ). Pass the RecordBatch from toRecords so an empty result still
 * replaces the families it ran.
 */
export function mergeRecords(
  work: RunWork,
  families: readonly CheckFamily[],
  batch: readonly CheckRecord[] | RecordBatch,
): RunWork {
  const incoming = "records" in batch ? batch.records : [...batch];
  const goalVersion =
    "records" in batch
      ? batch.goalVersion
      : Math.max(0, ...incoming.map((r) => r.goalVersion));
  const ran = new Set(families);
  const fresh = new Map(incoming.map((r) => [recordKey(r), r]));
  const logged: Invalidation[] = [];
  const kept = (work.records ?? []).filter((old) => {
    if (!ran.has(old.family)) return true;
    if (old.goalVersion === goalVersion) {
      const now = fresh.get(recordKey(old));
      if (now && passing(old) && !passing(now)) {
        if (now.outputDigest !== old.outputDigest)
          logged.push(
            invalidation(
              old,
              now.seq,
              "output_changed",
              RECORD_TEXT.outputChanged,
            ),
          );
        else if (now.inputDigest !== old.inputDigest)
          logged.push(
            invalidation(
              old,
              now.seq,
              "evidence_changed",
              RECORD_TEXT.evidenceChanged,
            ),
          );
      }
      return false;
    }
    return ![...fresh.values()].some(
      (r) => sameItem(r, old) && r.goalVersion > old.goalVersion,
    );
  });
  const merged: RunWork = {
    ...work,
    records: [...kept, ...fresh.values()],
    inputSets: {
      ...work.inputSets,
      ...("records" in batch ? batch.inputSets : {}),
    },
    checkSeq: Math.max(work.checkSeq ?? 0, ...incoming.map((r) => r.seq)),
  };
  return boundCheckState(logInvalidations(merged, logged));
}

// ---------------------------------------------------------------------------
// Bounds

const STATE_FIELDS = [
  "records",
  "inputSets",
  "invalidations",
  "blockers",
  "coverage",
  "reviewPoints",
  "improvements",
  "summary",
  "strikes",
  "focus",
  "gaps",
] as const satisfies readonly (keyof RunWork)[];

/** UTF-8 bytes of the serialized check state. */
export function checkStateBytes(work: RunWork) {
  const state: Record<string, unknown> = {};
  for (const field of STATE_FIELDS) state[field] = work[field];
  return Buffer.byteLength(JSON.stringify(state));
}

/** Drop records past the cap: older goal versions first, then found: rows, then the oldest. */
function capRecords(records: CheckRecord[], limit: number) {
  const out = [...records];
  while (out.length > limit) out.splice(out.indexOf(dropCandidate(out)), 1);
  return out;
}
function dropCandidate(records: readonly CheckRecord[]) {
  const latest = Math.max(...records.map((r) => r.goalVersion));
  const oldest = (list: readonly CheckRecord[]) =>
    list.reduce((a, b) =>
      b.goalVersion < a.goalVersion ||
      (b.goalVersion === a.goalVersion && b.seq < a.seq)
        ? b
        : a,
    );
  const older = records.filter((r) => r.goalVersion < latest);
  if (older.length) return oldest(older);
  const found = records.filter((r) => r.subject.startsWith("found:"));
  return oldest(found.length ? found : records);
}

function pruneInputSets(work: RunWork): RunWork {
  if (!work.inputSets) return work;
  const newest = new Map<string, number>();
  for (const r of work.records ?? [])
    newest.set(r.inputDigest, Math.max(newest.get(r.inputDigest) ?? 0, r.seq));
  const sets = Object.entries(work.inputSets)
    .filter(([digest]) => newest.has(digest))
    .sort(([a], [b]) => newest.get(b)! - newest.get(a)!)
    .slice(0, CHECK_LIMITS.inputSets)
    .map(
      ([digest, ids]) => [digest, ids.slice(0, CHECK_LIMITS.inputIds)] as const,
    );
  return { ...work, inputSets: Object.fromEntries(sets) };
}

const lastEntries = <T>(record: Record<string, T>, limit: number) =>
  Object.fromEntries(Object.entries(record).slice(-limit));

/**
 * Keep every list at its cap and the serialized check state at or under 128 KiB:
 * past the count caps it drops the oldest invalidations, then records of older goal
 * versions, then found: records, then trims passing feedback to 80 characters. Should
 * that not suffice it trims failing feedback to 320 characters and drops the oldest
 * remaining records, so the bound always holds.
 */
export function boundCheckState(work: RunWork): RunWork {
  let next: RunWork = { ...work };
  if (next.records)
    next.records = capRecords(next.records, CHECK_LIMITS.records);
  if (next.invalidations)
    next.invalidations = next.invalidations.slice(-CHECK_LIMITS.invalidations);
  if (next.blockers)
    next.blockers = next.blockers.slice(-CHECK_LIMITS.blockers);
  if (next.gaps) next.gaps = next.gaps.slice(-CHECK_LIMITS.blockers);
  if (next.coverage)
    next.coverage = next.coverage.slice(0, CHECK_LIMITS.coverage);
  if (next.reviewPoints)
    next.reviewPoints = next.reviewPoints.slice(0, CHECK_LIMITS.reviewPoints);
  if (next.improvements)
    next.improvements = next.improvements.slice(0, CHECK_LIMITS.improvements);
  if (next.strikes)
    next.strikes = lastEntries(next.strikes, CHECK_LIMITS.strikes);
  if (next.summary)
    next.summary = {
      earlier: next.summary.earlier
        .slice(-CHECK_LIMITS.summaryLines)
        .map((line) => clip(line, CHECK_LIMITS.summaryLine)),
      ...(next.summary.status !== undefined
        ? { status: clip(next.summary.status, CHECK_LIMITS.summaryStatus) }
        : {}),
    };
  next = pruneInputSets(next);
  const over = () => checkStateBytes(next) > CHECK_LIMITS.stateBytes;
  const dropWhile = (
    pick: (records: CheckRecord[]) => CheckRecord | undefined,
  ) => {
    while (over()) {
      const records = next.records ?? [];
      const victim = pick(records);
      if (!victim) return;
      next = pruneInputSets({
        ...next,
        records: records.filter((r) => r !== victim),
      });
    }
  };
  const oldestOf = (list: CheckRecord[]) =>
    list.length ? list.reduce((a, b) => (b.seq < a.seq ? b : a)) : undefined;
  dropWhile((records) => {
    const latest = Math.max(...records.map((r) => r.goalVersion));
    return oldestOf(records.filter((r) => r.goalVersion < latest));
  });
  dropWhile((records) =>
    oldestOf(records.filter((r) => r.subject.startsWith("found:"))),
  );
  const trim = (test: (r: CheckRecord) => boolean, max: number) => {
    if (over() && next.records)
      next = {
        ...next,
        records: next.records.map((r) =>
          test(r) ? { ...r, feedback: clip(r.feedback, max) } : r,
        ),
      };
  };
  trim((r) => r.result === "passed", CHECK_LIMITS.trimmedFeedback);
  trim((r) => r.result !== "passed", 320);
  dropWhile((records) => oldestOf(records));
  while (over() && next.invalidations?.length)
    next = { ...next, invalidations: next.invalidations.slice(1) };
  while (over() && next.summary?.earlier.length)
    next = {
      ...next,
      summary: { ...next.summary, earlier: next.summary.earlier.slice(1) },
    };
  return next;
}

// ---------------------------------------------------------------------------
// Satisfaction and the requirement view

/**
 * Whether current records satisfy one `check` signal. `records` must already be the
 * current goal version's; only records of the family's current verifier with a seq
 * greater than `sinceSeq` count: 0 for the card and the prompt (every record), and
 * `work.verifiedSeq` (checkSeq when the latest verification began) for verification and
 * publication, so only the records that verification wrote count. Review and menu
 * signals are never satisfied by a record. Seats, billing and unknown need a passing
 * `table` (one row per requested product) and every row passed or allowed as an
 * exception, so every requested product is covered.
 */
export function satisfied(
  signal: CoverageSignal,
  records: readonly CheckRecord[],
  sinceSeq = 0,
): boolean {
  if (signal.by !== "check") return false;
  const live = records.filter((r) => r.seq > sinceSeq && isCurrentVerifier(r));
  const passed = (subject: string) =>
    live.some((r) => r.subject === subject && r.result === "passed");
  const all = (prefix: string) => {
    const matching = live.filter((r) => r.subject.startsWith(prefix));
    return matching.length > 0 && matching.every((r) => r.result === "passed");
  };
  const value = signalValue(signal);
  switch (signal.kind) {
    case "products":
    case "count":
      return passed("table");
    case "seats":
    case "billing":
    case "unknown": {
      const rows = live.filter((r) => r.subject.startsWith("row:"));
      return passed("table") && rows.length > 0 && rows.every(passing);
    }
    case "trial":
      return passed("trial");
    case "recommendation":
      return passed("recommendation");
    case "format":
      return passed(`file:${value}`);
    case "exclusion":
      return passed(`exclude:${value}`);
    case "page_limit":
      return all("pages:");
    case "sources":
      return passed("sources");
    case "documents":
      return all("document:");
    case "quotation":
      return passed("quotation");
    case "draft_only":
    case "action":
      return passed("action");
    default:
      return false;
  }
}

/**
 * The publication-time comparison: every check signal is satisfied by a record of the
 * latest verification or was put to the reviewer, and every review signal was put to
 * the reviewer. Menu signals are enforced by the tool menu. False without coverage.
 */
export function coverageSatisfied(
  work: RunWork,
  goalVersion: number | undefined = work.candidate?.goalVersion,
): boolean {
  if (!work.coverage || goalVersion === undefined) return false;
  const records = (work.records ?? []).filter(
    (r) => r.goalVersion === goalVersion,
  );
  const since = work.verifiedSeq ?? Number.POSITIVE_INFINITY;
  const points = new Set(work.reviewPoints ?? []);
  return work.coverage.every(
    (signal) =>
      signal.by === "menu" ||
      points.has(signal.key) ||
      (signal.by === "check" && satisfied(signal, records, since)),
  );
}

/** Stable digest of an interpretation, independent of signal order. */
export function coverageDigest(signals: readonly CoverageSignal[]) {
  return digestOf(
    signals
      .map((s) => [s.key, s.kind, s.words, s.check, s.requirementId, s.by])
      .sort((a, b) => (a.join("\u0000") < b.join("\u0000") ? -1 : 1)),
  );
}

/** The owner-facing check texts attributed to one requirement ("SignLoop checks: …"). */
export function interpretation(
  signals: readonly CoverageSignal[] | undefined,
  requirementId: string,
): string[] {
  return unique(
    (signals ?? [])
      .filter((s) => s.requirementId === requirementId && s.check.trim())
      .map((s) => clip(s.check.trim(), 120)),
  );
}

export type RequirementView = RunSnapshot["requirements"][number] & {
  state: RequirementState;
};

/** The requirement view of §2.3: reviewer verdict, blocker, failing check, satisfied check
 * signals, records kept from before an update, else pending. */
export function requirementStates(
  work: RunWork,
  goalVersion: number,
): RequirementView[] {
  const current = currentRecords(work, goalVersion);
  const signals = work.coverage ?? [];
  const blockers = (work.blockers ?? []).filter(
    (b) => b.goalVersion === goalVersion,
  );
  const progressHolder =
    signals.find((s) => s.kind === "billing") ??
    signals.find((s) => s.kind === "products");
  const progress = progressHolder ? priceProgress(work, current) : undefined;
  return work.requirements.map(({ id, criterion }) => {
    const verdict =
      work.candidate?.goalVersion === goalVersion
        ? work.checks.find(
            (check) =>
              check.candidateDigest === work.reviewedDigest &&
              check.goalVersion === goalVersion &&
              check.requirementId === id &&
              (check.status === "passed" || check.status === "exception"),
          )
        : undefined;
    const lines = interpretation(signals, id);
    const view = {
      id,
      criterion,
      checked: Boolean(verdict),
      ...(lines.length ? { interpretation: lines } : {}),
      ...(progress && progressHolder?.requirementId === id ? { progress } : {}),
    };
    if (verdict)
      return {
        ...view,
        state: verdict.status === "passed" ? "checked" : "exception",
      };
    const blocker = blockers.find((b) => b.requirementId === id);
    if (blocker)
      return {
        ...view,
        state: "blocked",
        note: blocker.reason,
        unblock: blocker.unblock,
      };
    const failing = current.find(
      (r) =>
        r.requirementId === id &&
        r.result === "failed" &&
        !r.subject.startsWith("found:"),
    );
    if (failing)
      return {
        ...view,
        state: "failed",
        note: failing.note ?? RECORD_TEXT.failed,
      };
    const checks = signals.filter(
      (s) => s.requirementId === id && s.by === "check",
    );
    if (checks.length && checks.every((s) => satisfied(s, current, 0)))
      return { ...view, state: "provisional" };
    const kept = (work.records ?? []).some(
      (r) =>
        r.requirementId === id && r.goalVersion < goalVersion && passing(r),
    );
    return { ...view, state: kept ? "kept" : "pending" };
  });
}

/** "{done} of {total} prices verified" from passing rows, else "found" from page rows. */
function priceProgress(
  work: RunWork,
  current: readonly CheckRecord[],
): RequirementView["progress"] {
  const rows = current.filter((r) => r.subject.startsWith("row:"));
  const found = current.filter((r) => r.subject.startsWith("found:"));
  if (!rows.length && !found.length) return undefined;
  const products = new Set(
    [...rows, ...found].map((r) => r.subject.slice(r.subject.indexOf(":") + 1)),
  );
  const counted = (work.coverage ?? []).flatMap((s) =>
    s.kind === "count"
      ? [Number.parseInt(signalValue(s), 10)]
      : s.kind === "products"
        ? [Number.parseInt(s.check, 10)]
        : [],
  );
  const total = Math.max(products.size, ...counted.filter(Number.isFinite));
  return rows.length
    ? {
        done: rows.filter((r) => r.result === "passed").length,
        total,
        unit: "verified",
      }
    : {
        done: found.filter((r) => r.result === "passed").length,
        total,
        unit: "found",
      };
}

/** Requirements no record vouched for: no check signal of theirs is satisfied by a record
 * of the latest verification. The reply's "Reviewed for" line lists them. */
export function reviewerOnly(
  work: RunWork,
  goalVersion: number,
): Requirement[] {
  const records = currentRecords(work, goalVersion);
  const since = work.verifiedSeq ?? 0;
  const signals = work.coverage ?? [];
  return work.requirements.filter(
    (r) =>
      !signals.some(
        (s) => s.requirementId === r.id && satisfied(s, records, since),
      ),
  );
}

// ---------------------------------------------------------------------------
// Unresolved items, strikes and blockers

export type UnresolvedItem = {
  key: string;
  requirementId: string | null;
  subject: string;
  record: CheckRecord;
};

const SUBJECT_RANK: Record<string, number> = {
  row: 0,
  trial: 0,
  pages: 1,
  file: 2,
  exclude: 2,
  document: 3,
  sources: 3,
  table: 4,
  recommendation: 4,
  review: 5,
  edit: 6,
  action: 6,
  job: 6,
  browser: 6,
  contract: 6,
  quotation: 6,
  answer: 7,
};
const rankOf = (subject: string) => SUBJECT_RANK[subject.split(":")[0]!] ?? 6;

const isBlocked = (
  work: RunWork,
  requirementId: string | null,
  subject: string,
  goalVersion: number,
) =>
  (work.blockers ?? []).some(
    (b) =>
      b.goalVersion === goalVersion &&
      b.requirementId === requirementId &&
      b.subject === subject,
  );

/**
 * Failing items of the current goal version, smallest first: subject rank (prices,
 * page limits, files, documents and sources, table and recommendation, review, the
 * rest, reply checks), then requirement order, then subject. Evidence records and
 * blocked items are never unresolved. `goalVersion` defaults to the newest record's.
 */
export function unresolved(
  work: RunWork,
  goalVersion = latestGoal(work),
): UnresolvedItem[] {
  const order = new Map(work.requirements.map((r, i) => [r.id, i]));
  const items = new Map<string, UnresolvedItem>();
  for (const record of currentRecords(work, goalVersion)) {
    if (record.family === "evidence" || record.result !== "failed") continue;
    if (isBlocked(work, record.requirementId, record.subject, goalVersion))
      continue;
    const key = itemKey(record.requirementId, record.subject);
    const seen = items.get(key);
    if (!seen || seen.record.seq < record.seq)
      items.set(key, {
        key,
        requirementId: record.requirementId,
        subject: record.subject,
        record,
      });
  }
  const position = (id: string | null) =>
    id === null
      ? work.requirements.length
      : (order.get(id) ?? work.requirements.length);
  return [...items.values()].sort(
    (a, b) =>
      rankOf(a.subject) - rankOf(b.subject) ||
      position(a.requirementId) - position(b.requirementId) ||
      (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0),
  );
}

/**
 * Count equivalent failures per item for one verification's records. A failure of the
 * same kind on the same inputs adds one; new evidence (another inputDigest) or another
 * kind starts again at 1; a changed draft alone does not. Passing items drop their
 * strike. Evidence records and blocked items take none. Returns the items that reached
 * STRIKE_LIMIT.
 */
export function strikeItems(
  work: RunWork,
  records: readonly CheckRecord[],
): { work: RunWork; reached: UnresolvedItem[] } {
  const strikes: Record<string, Strike> = { ...work.strikes };
  const reached: UnresolvedItem[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (record.family === "evidence") continue;
    const key = itemKey(record.requirementId, record.subject);
    if (seen.has(key)) continue;
    if (
      isBlocked(work, record.requirementId, record.subject, record.goalVersion)
    )
      continue;
    if (passing(record)) {
      seen.add(key);
      delete strikes[key];
      continue;
    }
    if (record.result !== "failed") continue;
    seen.add(key);
    const kind = record.kind ?? "failed";
    const before = strikes[key];
    const count =
      before &&
      before.kind === kind &&
      before.inputDigest === record.inputDigest
        ? before.count + 1
        : 1;
    delete strikes[key];
    strikes[key] = { kind, count, inputDigest: record.inputDigest };
    if (count >= STRIKE_LIMIT)
      reached.push({
        key,
        requirementId: record.requirementId,
        subject: record.subject,
        record,
      });
  }
  return {
    work: { ...work, strikes: lastEntries(strikes, CHECK_LIMITS.strikes) },
    reached,
  };
}

/** Values the blocker catalogue fills in. Every one must be app-derived. */
export type BlockDetail = {
  kind?: BlockerKind;
  product?: string;
  host?: string;
  status?: number;
  format?: string;
  pages?: number;
  /** False when the request needs every price confirmed. */
  unknownAllowed?: boolean;
};

const formatLabel = (format: string) => format.toUpperCase();
const pageWord = (n: number) => `${n} ${n === 1 ? "page" : "pages"}`;

/** The item catalogue (§2.8, exact). Values are inserted raw; Markdown renderers escape them. */
export function blockerText(
  kind: BlockerKind,
  values: Omit<BlockDetail, "kind"> = {},
): { reason: string; unblock: string } {
  const product = values.product ?? "This product";
  const format = formatLabel(values.format ?? "file");
  const status = values.status ? ` (HTTP ${values.status})` : "";
  const text = (() => {
    switch (kind) {
      case "source_unreadable":
        return values.product && values.unknownAllowed === false
          ? {
              reason: `${product}'s page (${values.host ?? "its site"}) could not be read${status}, and your request needs every price confirmed.`,
              unblock: `To finish, allow an unknown price for ${product}, or share another page that states it, and ask again.`,
            }
          : {
              reason: `${values.host ?? "A requested page"} could not be read${status}.`,
              unblock:
                "To finish, share another public page with this information.",
            };
      case "price_unsupported":
        return {
          reason: `${product}: the draft price still didn't match its page after three tries.`,
          unblock: `To finish, share the page with ${product}'s monthly price, or ask again for ${product} alone.`,
        };
      case "file_unproduced":
        return {
          reason: `The requested ${format} didn't pass its checks after three tries.`,
          unblock: `To finish, ask for a shorter or simpler ${format}.`,
        };
      case "page_limit":
        return {
          reason: `The ${format} stayed longer than ${pageWord(values.pages ?? 1)}.`,
          unblock: `To finish, allow a longer ${format} or ask for less content.`,
        };
      case "unsupported_action":
        return {
          reason:
            "This pilot can't send messages or invitations, book, buy or sign for you.",
          unblock:
            "To finish, say that a private draft is fine, or do that step yourself.",
        };
      case "review_failed":
        return {
          reason: "The independent review found this part unmet three times.",
          unblock:
            "To finish, clarify what you need for this part and ask again.",
        };
      case "document_unread":
        return {
          reason: "A selected document couldn't be read.",
          unblock:
            "To finish, select the document again or upload a readable copy.",
        };
      case "stalled":
        return {
          reason: "Repeated attempts on this part made no progress.",
          unblock:
            "To finish, point to where the information is, or ask for this part on its own.",
        };
      case "generic":
        return {
          reason: "This part stayed unverified after three tries.",
          unblock:
            "To finish, rephrase this part or add the missing information.",
        };
    }
  })();
  return {
    reason: clip(text.reason, CHECK_LIMITS.blockerText),
    unblock: clip(text.unblock, CHECK_LIMITS.blockerText),
  };
}

const UNREADABLE_KIND = /never_read|no_evidence|unreadable|no_source|off_site/;

/** Choose the catalogue kind and values for a blocked item from its subject and record. */
export function blockerFor(
  work: RunWork,
  item: Pick<UnresolvedItem, "subject" | "record">,
  detail: BlockDetail = {},
): Pick<Blocker, "kind" | "reason" | "unblock"> {
  const [head, ...rest] = item.subject.split(":");
  const value = rest.join(":");
  const pageLimit = (work.coverage ?? []).find((s) => s.kind === "page_limit");
  const kind: BlockerKind =
    detail.kind ??
    (() => {
      switch (head) {
        case "row":
        case "found":
          return detail.host &&
            (UNREADABLE_KIND.test(item.record.kind ?? "") ||
              /unknown_not_permitted/.test(item.record.kind ?? ""))
            ? "source_unreadable"
            : "price_unsupported";
        case "file":
        case "exclude":
          return "file_unproduced";
        case "pages":
          return "page_limit";
        case "document":
          return "document_unread";
        case "action":
          return "unsupported_action";
        case "review":
          return "review_failed";
        case "sources":
          return detail.host ? "source_unreadable" : "generic";
        default:
          return "generic";
      }
    })();
  const unknownAllowed =
    detail.unknownAllowed ??
    (/unknown_not_permitted/.test(item.record.kind ?? "") ? false : undefined);
  return {
    kind,
    ...blockerText(kind, {
      product:
        detail.product ??
        (head === "row" || head === "found" ? value : undefined),
      host: detail.host,
      status: detail.status,
      format:
        detail.format ??
        (head === "file" || head === "exclude" || head === "pages"
          ? value
          : undefined),
      pages:
        detail.pages ??
        (pageLimit
          ? Number.parseInt(signalValue(pageLimit), 10) || undefined
          : undefined),
      unknownAllowed,
    }),
  };
}

const plainCriterion = (text: string, max: number) =>
  clip(text.replace(/[\s`]+/g, " ").trim(), max).trim();

/** An item's label: "{Product} price", "The {FORMAT}", or the criterion as a code span. */
export function itemLabel(
  work: RunWork,
  requirementId: string | null,
  subject: string,
  escape: (text: string) => string = (text) => text,
): string {
  const [head, ...rest] = subject.split(":");
  const value = rest.join(":");
  if ((head === "row" || head === "found") && value)
    return `${escape(value)} price`;
  if ((head === "file" || head === "exclude" || head === "pages") && value)
    return `The ${formatLabel(value)}`;
  const criterion = work.requirements.find(
    (r) => r.id === requirementId,
  )?.criterion;
  if (criterion && plainCriterion(criterion, 60))
    return "`" + plainCriterion(criterion, 60) + "`";
  return requirementId === null ? "The reply" : "One requirement";
}

/**
 * Block items at their third equivalent failure. Reply-level items (no requirement) and
 * items already blocked at this goal version are skipped. Each block resets its strike,
 * adds a progress marker so stall detection restarts for the remaining work, and the
 * message says whether unblocked work remains.
 */
export function blockItems(
  work: RunWork,
  items: readonly (Pick<
    UnresolvedItem,
    "requirementId" | "subject" | "record"
  > & {
    detail?: BlockDetail;
  })[],
  goalVersion: number,
): { work: RunWork; blocked: Blocker[]; message: string } {
  const blocked: Blocker[] = [];
  const strikes = { ...work.strikes };
  let progress = work.progress;
  const seq = work.checkSeq ?? 0;
  for (const item of items) {
    if (item.requirementId === null) continue;
    if (
      isBlocked(work, item.requirementId, item.subject, goalVersion) ||
      blocked.some(
        (b) =>
          b.requirementId === item.requirementId && b.subject === item.subject,
      )
    )
      continue;
    const key = itemKey(item.requirementId, item.subject);
    blocked.push({
      requirementId: item.requirementId,
      subject: item.subject,
      goalVersion,
      seq,
      ...blockerFor(work, item, item.detail),
    });
    delete strikes[key];
    progress = [
      ...progress.slice(-15),
      { fingerprint: "blocked:" + key, goalVersion, progress: true },
    ];
  }
  if (!blocked.length) return { work, blocked, message: "" };
  const next: RunWork = {
    ...work,
    strikes,
    progress,
    blockers: [...(work.blockers ?? []), ...blocked].slice(
      -CHECK_LIMITS.blockers,
    ),
  };
  const first = blocked[0]!;
  const [head, ...rest] = first.subject.split(":");
  const value = rest.join(":");
  const what =
    blocked.length > 1
      ? `${blocked.length} items`
      : (head === "row" || head === "found") && value
        ? `${value} price`
        : (head === "file" || head === "exclude" || head === "pages") && value
          ? `the ${formatLabel(value)}`
          : "one requirement";
  const continuing = unresolved(next, goalVersion).length > 0;
  return {
    work: next,
    blocked,
    message: `Blocked: ${what}.${continuing ? " Continuing with the rest." : ""}`,
  };
}

/**
 * Model-facing repair text: the smallest unresolved item first, the stalled line when
 * that item failed twice the same way, the rest, and the blocked items not to retry.
 * At most 2,400 characters, cut at whole lines.
 */
export function focusedFeedback(
  work: RunWork,
  goalVersion = latestGoal(work),
): string {
  const items = unresolved(work, goalVersion);
  const lines: string[] = [];
  const first = items[0];
  if (first) {
    lines.push(`Fix this first: ${first.record.feedback}`);
    if (work.strikes?.[first.key]?.count === 2) lines.push(STALLED_FEEDBACK);
    const rest = unique(
      items
        .slice(1)
        .map((item) => item.record.feedback)
        .filter((m) => m !== first.record.feedback),
    ).slice(0, 11);
    if (rest.length)
      lines.push("Also unresolved:", ...rest.map((m) => `- ${m}`));
  }
  for (const blocker of (work.blockers ?? []).filter(
    (b) => b.goalVersion === goalVersion,
  ))
    lines.push(
      `Blocked, do not retry: ${itemLabel(work, blocker.requirementId, blocker.subject)}: ${blocker.reason}`,
    );
  let text = "";
  for (const line of lines) {
    const candidate = text ? `${text}\n${line}` : line;
    if (candidate.length > 2400) {
      if (!text) text = clip(line, 2400);
      break;
    }
    text = candidate;
  }
  return text;
}

export type CheckSummary = {
  status?: string;
  verified?: string[];
  blocked?: string[];
  stillValid?: string[];
  unresolved?: string[];
};

export const ALL_PASS_STATUS =
  "Every check of the current drafts passes. Submit your answer when every requirement is addressed.";

/** The decision prompt's `checks` state, each field only when present. */
export function checkSummary(
  work: RunWork,
  goalVersion: number,
): CheckSummary | undefined {
  const current = currentRecords(work, goalVersion).filter(
    (r) => r.family !== "evidence",
  );
  const open = unresolved(work, goalVersion);
  const label = (r: Pick<CheckRecord, "requirementId" | "subject">) =>
    itemLabel(work, r.requirementId, r.subject);
  const verified = unique(
    current.filter((r) => r.result === "passed").map(label),
  ).slice(0, 24);
  const blocked = (work.blockers ?? [])
    .filter((b) => b.goalVersion === goalVersion)
    .map((b) => `${label(b)}: ${b.reason}`);
  const stillValid = unique(
    (work.records ?? [])
      .filter((r) => r.goalVersion < goalVersion && passing(r))
      .map((r) =>
        r.evidence.length
          ? `${label(r)} (sources: ${r.evidence.join(", ")})`
          : label(r),
      ),
  ).slice(0, 24);
  const drafts = current.filter((r) => r.family !== "review");
  const summary: CheckSummary = {
    ...(drafts.length && drafts.every(passing) && !open.length
      ? { status: ALL_PASS_STATUS }
      : {}),
    ...(verified.length ? { verified } : {}),
    ...(blocked.length ? { blocked } : {}),
    ...(stillValid.length ? { stillValid } : {}),
    ...(open.length ? { unresolved: open.map(label) } : {}),
  };
  return Object.keys(summary).length ? summary : undefined;
}

// ---------------------------------------------------------------------------
// Steering: which results an amendment can affect

export type Topic =
  | "products"
  | "count"
  | "seats"
  | "billing"
  | "unknown"
  | "trial"
  | "recommendation"
  | "format"
  | "page_limit"
  | "exclusion";

const NOUNS =
  "products?|vendors?|tools?|apps?|services?|options?|companies|providers?|plans?";
const NUMBER =
  "\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve";
const TOPIC_RULES: readonly (readonly [Topic, RegExp])[] = [
  [
    "products",
    new RegExp(
      `https?://|\\bwww\\.|\\b[a-z0-9-]+\\.(?:com|net|org|io|app|co|ai|dev|so)\\b|\\b(?:add|remove|drop|replace|swap|instead of|also compare|include|exclude|skip|leave out)\\b[^.!?\\n]{0,40}\\b(?:${NOUNS})\\b`,
      "i",
    ),
  ],
  [
    "count",
    new RegExp(
      `\\b(?:${NUMBER})\\s+(?:more\\s+|fewer\\s+|other\\s+)?(?:${NOUNS})\\b`,
      "i",
    ),
  ],
  [
    "seats",
    /\b(?:people|persons?|users?|seats?|team|members?|employees?|licen[cs]es?)\b/i,
  ],
  [
    "billing",
    /\b(?:monthly|annual(?:ly)?|yearly|per month|per year|a month|a year|billed|billing)\b/i,
  ],
  [
    "unknown",
    /\bunknowns?\b|\b(?:confirm(?:ed)?|verif(?:y|ied))\b[^.!?\n]{0,40}\b(?:prices?|costs?)\b|\b(?:prices?|costs?)\b[^.!?\n]{0,40}\b(?:confirm(?:ed)?|verif(?:y|ied))\b/i,
  ],
  ["trial", /\btrials?\b/i],
  ["recommendation", /\brecommend\w*/i],
  [
    "format",
    /\b(?:pdf|txt|docx|xlsx|csv|md|markdown|files?|spreadsheet|workbook)\b/i,
  ],
  [
    "page_limit",
    /\b(?:\d+|one|two|three|four|five|single)[- ]pages?\b|\bpages?\s+(?:long|limit|max(?:imum)?)\b|\b(?:at most|no more than|under|up to)\s+\S+\s+pages?\b/i,
  ],
  ["exclusion", /\b(?:except|excluding|other than|without|never|no|not)\b/i],
];

/** A keyword classifier of an amendment's topics (no parser imports). */
export function topicsOf(text: string): Topic[] {
  return TOPIC_RULES.filter(([, rule]) => rule.test(text)).map(
    ([topic]) => topic,
  );
}

const NEGATION = TOPIC_RULES.find(([topic]) => topic === "exclusion")![1];

/**
 * Whether a clause of the amendment negates something no other rule recognizes ("Not
 * those vendors", "No, that's not what I asked"): such an update's reach is unknown,
 * so it counts as no recognized topic. A negation that names a format, a page limit, a
 * product or another topic in its own clause ("No PDF", "not yearly") is classified.
 */
function unclassifiedNegation(text: string, products: readonly string[]) {
  return text.split(/[.!?;,]+(?=\s|$)|\n+/).some((clause) => {
    if (!NEGATION.test(clause)) return false;
    const lower = clause.toLowerCase();
    return (
      !topicsOf(clause).some((topic) => topic !== "exclusion") &&
      !products.some(
        (name) => name.trim() && lower.includes(name.toLowerCase()),
      )
    );
  });
}

const FORMAT_WORDS: Record<string, string> = {
  pdf: "pdf",
  txt: "txt",
  docx: "docx",
  xlsx: "xlsx",
  csv: "csv",
  md: "md",
  markdown: "md",
  spreadsheet: "xlsx",
  workbook: "xlsx",
};
const formatsIn = (text: string) =>
  unique(
    [
      ...text.matchAll(
        /\b(pdf|txt|docx|xlsx|csv|md|markdown|spreadsheet|workbook)\b/gi,
      ),
    ].map((m) => FORMAT_WORDS[m[1]!.toLowerCase()]!),
  );
const formatOfOutput = (output: string) => {
  const name = output.slice(
    0,
    output.lastIndexOf("@") < 0 ? undefined : output.lastIndexOf("@"),
  );
  const dot = name.lastIndexOf(".");
  return dot < 0 ? undefined : name.slice(dot + 1).toLowerCase();
};
/** The formats of the file one record judged, when it names exactly one file. */
const fileFormats = (record: CheckRecord | undefined) => {
  const formats = unique(
    (record?.outputs ?? []).map(formatOfOutput).filter(Boolean),
  );
  return formats.length === 1 ? (formats as string[]) : undefined;
};
const fileSubject = (subject: string, formats: readonly string[] | undefined) =>
  /^(?:file|pages):/.test(subject) &&
  (!formats || formats.includes(subject.slice(subject.indexOf(":") + 1)));

/** Formats of the table file and the brief file: from the records that judged them,
 * else from the owner's format wording, else unknown (every file). */
function deliverableFormats(work: RunWork, records: readonly CheckRecord[]) {
  const byWords = (rule: RegExp) => {
    const formats = (work.coverage ?? [])
      .filter((s) => s.kind === "format" && rule.test(s.words))
      .map(signalValue);
    return formats.length ? unique(formats) : undefined;
  };
  return {
    table:
      fileFormats(records.find((r) => r.subject === "table")) ??
      byWords(/\b(?:table|comparison|spreadsheet|csv|xlsx|workbook)\b/i),
    brief:
      fileFormats(records.find((r) => r.subject === "recommendation")) ??
      byWords(/\b(?:recommend\w*|brief|memo|summary|report|letter)\b/i),
  };
}

/**
 * The records an owner's update leaves valid. Passing mechanical records the update
 * cannot affect stay, under their old goal version (they never count for publication;
 * the card shows them as kept and the prompt names them). Records in the update's
 * closure, and every record of a requirement that depends on one of theirs, are logged
 * `affected_by_update`; review records, mechanical records that had not passed,
 * blockers and assumptions are set aside with `goal_changed`, so every earlier record
 * is either kept or logged. An update with no recognized topic, or with a negation whose clause
 * names nothing recognized, affects every mechanical record. Ideas, the working
 * summary and the check sequence carry over.
 * `goalVersion` is the version the update creates.
 */
export function carryForUpdate(
  work: RunWork,
  text: string,
  goalVersion: number,
): Pick<
  RunWork,
  | "records"
  | "inputSets"
  | "invalidations"
  | "improvements"
  | "summary"
  | "checkSeq"
> {
  const seq = (work.checkSeq ?? 0) + 1;
  const records = work.records ?? [];
  const topics = new Set(topicsOf(text));
  const named = unique(
    records
      .filter((r) => /^(?:row|found):/.test(r.subject))
      .map((r) => r.subject.slice(r.subject.indexOf(":") + 1)),
  );
  const lower = text.toLowerCase();
  if (named.some((name) => name.trim() && lower.includes(name.toLowerCase())))
    topics.add("products");
  const mechanical = records.filter((r) => r.family !== "review" && passing(r));
  const { table, brief } = deliverableFormats(work, records);
  const formats = formatsIn(text);
  const affected = new Set<CheckRecord>();
  const mark = (test: (r: CheckRecord) => boolean) => {
    for (const r of mechanical) if (test(r)) affected.add(r);
  };
  const isRow = (r: CheckRecord) => r.subject.startsWith("row:");
  if (!topics.size || unclassifiedNegation(text, named)) mark(() => true);
  if (topics.has("products") || topics.has("count"))
    mark(
      (r) =>
        isRow(r) ||
        ["table", "recommendation", "trial"].includes(r.subject) ||
        fileSubject(r.subject, table),
    );
  if (topics.has("seats") || topics.has("billing"))
    mark(
      (r) =>
        isRow(r) ||
        r.subject.startsWith("found:") ||
        r.subject === "recommendation" ||
        fileSubject(r.subject, table) ||
        fileSubject(r.subject, brief),
    );
  if (topics.has("unknown"))
    mark(
      (r) =>
        (isRow(r) && r.result === "exception") || fileSubject(r.subject, table),
    );
  if (topics.has("trial"))
    mark(
      (r) =>
        r.subject === "trial" ||
        r.subject === "recommendation" ||
        fileSubject(r.subject, brief),
    );
  if (topics.has("recommendation"))
    mark(
      (r) => r.subject === "recommendation" || fileSubject(r.subject, brief),
    );
  if (
    topics.has("format") ||
    topics.has("page_limit") ||
    topics.has("exclusion")
  ) {
    const named = formats.length ? formats : undefined;
    if (topics.has("format") || topics.has("page_limit") || named)
      mark(
        (r) =>
          /^(?:file|exclude|pages):/.test(r.subject) &&
          (!named ||
            named.includes(r.subject.slice(r.subject.indexOf(":") + 1))),
      );
  }
  // Requirements that depend on an affected one lose their records too.
  const hit = new Set(
    [...affected]
      .map((r) => r.requirementId)
      .filter((id): id is string => id !== null),
  );
  const lost = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const requirement of work.requirements)
      if (
        !lost.has(requirement.id) &&
        requirement.dependsOn.some((id) => hit.has(id) || lost.has(id))
      ) {
        lost.add(requirement.id);
        mark((r) => r.requirementId === requirement.id);
        grew = true;
      }
  }
  const kept = mechanical.filter((r) => !affected.has(r));
  const previous = goalVersion - 1;
  const logged: Invalidation[] = [
    ...mechanical
      .filter((r) => affected.has(r))
      .map((r) =>
        invalidation(r, seq, "affected_by_update", RECORD_TEXT.affected),
      ),
    ...records
      .filter((r) => r.family !== "review" && !passing(r))
      .map((r) =>
        invalidation(r, seq, "goal_changed", RECORD_TEXT.unresolved),
      ),
    ...records
      .filter((r) => r.family === "review")
      .map((r) => invalidation(r, seq, "goal_changed", RECORD_TEXT.review)),
    ...(work.blockers ?? []).map((b) =>
      invalidation(
        {
          goalVersion: b.goalVersion,
          requirementId: b.requirementId,
          subject: b.subject,
          verifier: "blocker",
        },
        seq,
        "goal_changed",
        RECORD_TEXT.blocker,
      ),
    ),
    ...work.assumptions.map(() =>
      invalidation(
        {
          goalVersion: previous,
          requirementId: null,
          subject: "assumption",
          verifier: "assumption",
        },
        seq,
        "goal_changed",
        RECORD_TEXT.assumption,
      ),
    ),
  ];
  const carried = pruneInputSets(
    logInvalidations({ ...work, records: kept, checkSeq: seq }, logged),
  );
  return {
    records: carried.records ?? [],
    ...(carried.inputSets && Object.keys(carried.inputSets).length
      ? { inputSets: carried.inputSets }
      : {}),
    ...(carried.invalidations?.length
      ? { invalidations: carried.invalidations }
      : {}),
    ...(work.improvements?.length ? { improvements: work.improvements } : {}),
    ...(work.summary ? { summary: work.summary } : {}),
    checkSeq: seq,
  };
}
