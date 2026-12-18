import { createHash } from "node:crypto";
import {
  openDraft,
  type Draft,
  type NewCapture,
  type NewDraft,
} from "./artifacts";
import { browserRequested } from "./browser/pages";
import type { TaskContext } from "./context";
import { attributeFinding } from "./coverage";
import { jobs, isProgram } from "./compute/jobs";
import { needsSources, requestFor } from "./goal";
import {
  candidates,
  formatMoney,
  hostOf,
  parseComparisonRequest,
  readPricing,
  sameSite,
  type ComparisonRequest,
} from "./pricing-checks";
import {
  currentRecords,
  focusedFeedback,
  mergeRecords,
  requirementStates,
  satisfied,
  signalValue,
  toRecords,
  unresolved,
  type RecordBatch,
  type RecordFinding,
} from "./records";
import { RunError } from "./store";
import { clip } from "./text";
import type {
  CheckFamily,
  CheckRecord,
  RunAction,
  RunRow,
  RunWork,
  SourceCapture,
} from "./types";
import { verifyTaskFiles } from "./verify-files";

/**
 * When checks run (WP2 §2.4). Every batch writes answer-independent evidence records for every
 * task (sources, documents, the contract, the browser view, a passing job and, for a pricing
 * comparison, the prices its vendors' pages state). A batch that changed a deliverable, finished
 * the checklist, produced a passing exit code or stalled also checks the current drafts inline.
 * Inline checks use no extra lease, attempt, advance or model call, fail soft, never open drafts
 * inside a database transaction and never publish: they never set `next` to verify, review or
 * publish.
 */

/** An inline check is skipped when less than this is left of its operation. */
export const INLINE_MARGIN_MS = 20_000;

export type CheckTrigger = "draft" | "exit_code" | "checklist" | "stall";
export type Stall = "continue" | "change_strategy" | "blocked";

const DRAFT_TOOLS = [
  "create_file",
  "edit_file",
  "export_file",
  "discard_draft",
  "deliver_file",
];

const passingJob = (actions: readonly RunAction[]) =>
  jobs(actions).filter(
    (job) =>
      job.state === "succeeded" &&
      job.record.exitCode === 0 &&
      job.record.status === "passed",
  );

const finished = (plan: RunWork["plan"]) =>
  !!plan?.length && plan.every((item) => item.status === "done");

/** What in this batch calls for an inline check of the drafts. */
export function checkTriggers(
  run: Pick<RunRow, "work">,
  before: Pick<RunWork, "plan">,
  after: Pick<RunWork, "plan">,
  updated: readonly RunAction[],
  stall: Stall,
): CheckTrigger[] {
  const triggers: CheckTrigger[] = [];
  const succeeded = updated.filter((a) => a.state === "succeeded");
  if (succeeded.some((a) => DRAFT_TOOLS.includes(a.tool)))
    triggers.push("draft");
  if (passingJob(updated).length) triggers.push("exit_code");
  if (
    succeeded.some((a) => a.tool === "update_plan") &&
    finished(after.plan) &&
    !finished(before.plan)
  )
    triggers.push("checklist");
  if (stall !== "continue") triggers.push("stall");
  void run;
  return triggers;
}

/** The family a draft finding belongs to: file format checks or the comparison. */
export const familyOf = (subject: string): CheckFamily =>
  /^(?:file|exclude|pages):/.test(subject) ? "files" : "comparison";

const ok = (status: number) => status >= 200 && status < 300;
const SEVERAL = "Its page lists several plans with different prices.";

/**
 * Prices the vendors' own pages state, read by the application: for each requested product with
 * an address, one distinct total and currency on its readable same-site captures is a found row
 * (stage "page"); several is ambiguous and never guessed; only unreadable captures say so with
 * their host and status. Products with no capture yet get nothing.
 */
export function priceEvidence(
  spec: ComparisonRequest,
  sources: readonly Pick<SourceCapture, "id" | "url" | "status" | "passage">[],
): RecordFinding[] {
  const findings: RecordFinding[] = [];
  const seen = new Set<string>();
  for (const item of spec.items) {
    const site = hostOf(item.url ?? "");
    const product = item.name ?? site;
    if (!site || !product || seen.has(product)) continue;
    seen.add(product);
    const subject = `found:${product}`;
    const pages = sources.filter((s) => sameSite(hostOf(s.url), site));
    if (!pages.length) continue;
    const readable = pages.filter((s) => ok(s.status));
    if (!readable.length) {
      const page = pages.at(-1)!;
      findings.push({
        subject,
        kind: "found:unreadable",
        result: "unverified",
        message: `${hostOf(page.url) ?? site} could not be read (HTTP ${page.status}).`,
        evidence: pages.map((s) => s.id),
      });
      continue;
    }
    const options = readable.flatMap((page) =>
      candidates(readPricing(page.passage), spec.seats, spec.billing)
        .filter((c) => !c.invalid)
        .map((candidate) => ({ candidate, page })),
    );
    const distinct = new Map(
      options.map((o) => [
        `${o.candidate.total.toFixed(2)}|${o.candidate.currency}`,
        o,
      ]),
    );
    if (distinct.size === 1) {
      const { candidate, page } = [...distinct.values()][0]!;
      findings.push({
        subject,
        result: "passed",
        message: `${product}: ${formatMoney(candidate.total, candidate.currency)} on its page (${candidate.basis}).`,
        evidence: [page.id],
        row: {
          product,
          plan: candidate.plan || null,
          total: candidate.total,
          currency: candidate.currency,
          basis: candidate.basis,
          url: page.url,
          sourceId: page.id,
          seats: spec.seats,
          stage: "page",
        },
      });
    } else if (distinct.size > 1)
      findings.push({
        subject,
        kind: "found:several",
        result: "unverified",
        message: `${product}: its page lists several plans with different prices.`,
        evidence: readable.map((s) => s.id),
        note: SEVERAL,
      });
  }
  return findings;
}

/** A pricing comparison of at least two listed products, else null. */
export function pricingSpec(run: Pick<RunRow, "input" | "work">) {
  if (run.input.calendar) return null;
  const spec = parseComparisonRequest(requestFor(run));
  return spec?.pricing && spec.items.length >= 2 ? spec : null;
}

/** What the batch's evidence shows, read from the ledger, captures and documents only. */
export type EvidenceView = Pick<
  TaskContext,
  "actions" | "sources" | "documents"
>;

/**
 * Answer-independent evidence findings: never opens a draft. `ctx.actions` must already hold the
 * batch's results; `current` are captures this operation saved but `ctx` does not list yet.
 */
export function evidenceFindings(
  run: Pick<RunRow, "input" | "work" | "goalVersion" | "focus">,
  ctx: EvidenceView,
  current: readonly NewCapture[] = [],
): RecordFinding[] {
  if (run.input.calendar) return [];
  const request = requestFor(run);
  const sources = [
    ...ctx.sources,
    ...current.filter((c) => !ctx.sources.some((s) => s.id === c.id)),
  ];
  const findings: RecordFinding[] = [];
  const contract = !!run.input.focusContractId;
  if (!contract && needsSources(request) && sources.length) {
    const read = sources.filter((s) => ok(s.status));
    findings.push(
      read.length
        ? {
            subject: "sources",
            result: "passed",
            message: `Read ${read.length} public ${read.length === 1 ? "page" : "pages"}.`,
            evidence: read.map((s) => s.id),
          }
        : {
            subject: "sources",
            kind: "sources:unreadable",
            result: "unverified",
            message: "No requested page could be read yet.",
            evidence: sources.map((s) => s.id),
          },
    );
  }
  const done = ctx.actions.filter((a) => a.state === "succeeded");
  const job = jobs(done).filter((j) => j.goalVersion === run.goalVersion);
  for (const document of ctx.documents) {
    const read = done.some(
      (a) =>
        (a.tool === "run_code" &&
          job.some(
            (j) =>
              j.id === a.id &&
              (j.record.script.id === document.id ||
                j.record.inputs.some((f) => f.id === document.id)),
          )) ||
        (a.tool === "read_file" &&
          (a.input as { fileId?: string })?.fileId === document.id) ||
        (["read_file_range", "edit_file", "export_file"].includes(a.tool) &&
          (a.input as { expectedVersion?: string })?.expectedVersion ===
            document.id),
    );
    findings.push({
      subject: `document:${document.id}`,
      ...(read ? {} : { kind: "document:unread" }),
      result: read ? "passed" : "unverified",
      message: read
        ? `Read the selected document ${clip(document.name, 80)}.`
        : `The selected document ${clip(document.name, 80)} has not been read.`,
    });
  }
  if (contract && run.focus)
    findings.push(
      done.some((a) => a.tool === "read_contract")
        ? {
            subject: "contract",
            result: "passed",
            message: "Read the selected contract.",
          }
        : {
            subject: "contract",
            kind: "contract:unread",
            result: "unverified",
            message: "The selected contract has not been read.",
          },
    );
  if (!contract && browserRequested(request)) {
    const views = sources.filter((s) => s.browserState && ok(s.status));
    findings.push(
      views.length
        ? {
            subject: "browser",
            result: "passed",
            message: "A browser view was captured.",
            evidence: views.map((s) => s.id),
          }
        : {
            subject: "browser",
            kind: "browser:none",
            result: "unverified",
            message: "No browser view has been captured.",
          },
    );
  }
  if (run.input.compute) {
    const latest = jobs(ctx.actions)
      .filter(
        (j) =>
          j.goalVersion === run.goalVersion && j.record.status !== "running",
      )
      .at(-1);
    if (latest)
      findings.push(
        latest.state === "succeeded" &&
          latest.record.exitCode === 0 &&
          latest.record.status === "passed"
          ? {
              subject: "job",
              result: "passed",
              message: "The latest job passed with exit code 0.",
            }
          : {
              subject: "job",
              kind: "job:failed",
              result: "failed",
              message: "The latest job did not pass.",
            },
      );
  }
  const spec = pricingSpec(run);
  if (spec) findings.push(...priceEvidence(spec, sources));
  return findings;
}

/** The ids a check read: captures and selected-document versions. */
export function checkInputs(
  ctx: Pick<TaskContext, "sources" | "selected">,
  current: readonly NewCapture[] = [],
) {
  return [
    ...ctx.sources.map((s) => s.id),
    ...current.map((s) => s.id),
    ...ctx.selected.map((f) => f.id),
  ];
}

/**
 * Turn findings into records, one batch per family, all stamped with the same check sequence
 * number, and merge them. A family that ran with no findings still replaces its records.
 * Returns the merged work and every record written.
 */
export function recordChecks(
  work: RunWork,
  goalVersion: number,
  groups: readonly (readonly [CheckFamily, readonly RecordFinding[]])[],
  inputs: readonly string[],
  outputs: readonly string[] = [],
): { work: RunWork; records: CheckRecord[] } {
  const base = work;
  const batches: [CheckFamily, RecordBatch][] = groups.map(
    ([family, findings]) => [
      family,
      toRecords(base, findings, {
        family,
        goalVersion,
        inputs,
        outputs,
        attribute: (finding) => attributeFinding(base, finding),
      }),
    ],
  );
  let next = work;
  for (const [family, batch] of batches)
    next = mergeRecords(next, [family], batch);
  return { work: next, records: batches.flatMap(([, b]) => b.records) };
}

/** How many check signals current records satisfy (the card's and the prompt's view). */
export function satisfiedCount(work: RunWork, goalVersion: number) {
  const records = currentRecords(work, goalVersion);
  return (work.coverage ?? []).filter(
    (signal) => signal.by === "check" && satisfied(signal, records, 0),
  ).length;
}

/**
 * The owner's milestone after an inline check (app-written): comparisons "Verified v of n
 * prices", other tasks "Checked c of m requirements so far", with the counts of allowed
 * unknowns, items to fix and blocked items, and ". Ready for the final check." when nothing fails.
 * With `complete: false` (this check could not judge everything: the comparison waits for the
 * reply, or a draft could not be reopened) prices are named only when earlier row records exist,
 * and the result is never called ready.
 */
export function checkMessage(
  work: RunWork,
  goalVersion: number,
  { complete = true }: { complete?: boolean } = {},
): string {
  const records = currentRecords(work, goalVersion);
  const open = unresolved(work, goalVersion).length;
  const blocked = (work.blockers ?? []).filter(
    (b) => b.goalVersion === goalVersion,
  ).length;
  const rows = records.filter((r) => r.subject.startsWith("row:"));
  const pricing =
    (work.coverage ?? []).some(
      (s) => s.kind === "billing" && s.by === "check",
    ) &&
    (complete || rows.length > 0);
  const parts: string[] = [];
  if (pricing) {
    const counted = (work.coverage ?? []).flatMap((s) =>
      s.kind === "count"
        ? [Number.parseInt(signalValue(s), 10)]
        : s.kind === "products"
          ? [Number.parseInt(signalValue(s), 10)]
          : [],
    );
    const total = Math.max(rows.length, ...counted.filter(Number.isFinite));
    const verified = rows.filter((r) => r.result === "passed").length;
    const unknown = rows.filter((r) => r.result === "exception").length;
    parts.push(`Verified ${verified} of ${total} prices`);
    if (unknown) parts.push(`${unknown} allowed as unknown`);
  } else {
    const states = requirementStates(work, goalVersion);
    const checked = states.filter((s) =>
      ["checked", "exception", "provisional"].includes(s.state),
    ).length;
    parts.push(`Checked ${checked} of ${states.length} requirements so far`);
  }
  if (open) parts.push(`${open} to fix`);
  if (blocked) parts.push(`${blocked} blocked`);
  return `${parts.join(" · ")}.${open || !complete ? "" : " Ready for the final check."}`;
}

/** A batch's new draft as the check reopens it: from the bytes in memory, never from storage. */
function draftFromMemory(draft: NewDraft): Draft {
  const data = Buffer.from(draft.file.data, "base64");
  return {
    id: draft.file.id,
    fileId: draft.fileId ?? draft.file.id,
    revision: (draft.expectedRevision ?? 0) + 1,
    digest: createHash("sha256").update(data).digest("hex"),
    name: draft.file.name,
    mediaType: draft.file.mediaType,
    size: data.byteLength,
    data,
    text: draft.file.text,
  };
}

const formatOfName = (name: string) =>
  name.toLowerCase().match(/\.([a-z0-9]{1,8})$/)?.[1] ?? "other";

export type InlineOptions = {
  /** A local effect's commit runs inside the transaction: no draft is opened there. */
  inTransaction?: boolean;
  /** When the operation's signal ends (epoch ms). */
  endsAt?: number;
};

/** Whether an inline check may run now: never inside a transaction or under the margin. */
export function inlineAllowed(options: InlineOptions, now = Date.now()) {
  return (
    !options.inTransaction &&
    (options.endsAt === undefined || options.endsAt - now >= INLINE_MARGIN_MS)
  );
}

/**
 * Check the current deliverables after a batch: the drafts the run delivers (discarded drafts
 * removed, the batch's new drafts from memory in place of their earlier versions), against the
 * request, with the reply left out. Fails soft: a draft that cannot be reopened gives an
 * `unverified` record and the check goes on; any other error gives one `unverified`
 * `answer:check` record (replacing an earlier one; a check that runs drops it). Only the families
 * it judged replace their records: the comparison's stand when it waits for the reply or a draft
 * could not be reopened. Sets the focused correction when an item fails, clears an earlier check's
 * correction when nothing is left to fix, and never sets `next`.
 */
export async function checkAfterBatch(
  run: RunRow,
  ctx: Pick<TaskContext, "files" | "sources" | "selected">,
  work: RunWork,
  current: readonly NewCapture[],
  newDrafts: readonly NewDraft[],
  options: InlineOptions = {},
): Promise<{ work: RunWork; message?: string }> {
  if (!inlineAllowed(options)) return { work };
  const goalVersion = run.goalVersion;
  const inputs = checkInputs(ctx, current);
  try {
    const fresh = newDrafts.map(draftFromMemory);
    const discarded = new Set(work.discardedDrafts ?? []);
    const delivered = (file: { id: string; mediaType: string }) =>
      work.deliveryIds
        ? work.deliveryIds.includes(file.id)
        : !isProgram(file as Draft);
    const earlier = ctx.files.filter(
      (file) =>
        !discarded.has(file.id) &&
        !fresh.some((d) => d.id === file.id || d.fileId === file.fileId),
    );
    const files: Draft[] = [];
    const unopened: RecordFinding[] = [];
    for (const ref of earlier.filter(delivered)) {
      let draft: Draft | null = null;
      try {
        draft = await openDraft(run, ref.id);
      } catch (error) {
        if (!(error instanceof RunError)) throw error;
      }
      if (draft && draft.digest === ref.digest) files.push(draft);
      else
        unopened.push({
          subject: `file:${formatOfName(ref.name)}`,
          kind: "file:unopened",
          result: "unverified",
          message: `SignLoop couldn't reopen ${clip(ref.name, 120)} to check it.`,
        });
    }
    files.push(...fresh.filter((d) => !discarded.has(d.id) && delivered(d)));
    const sources = [
      ...ctx.sources,
      ...current
        .filter((c) => !ctx.sources.some((s) => s.id === c.id))
        .map((c) => ({
          ...c,
          actionId: "",
          digest: createHash("sha256").update(c.passage).digest("hex"),
        })),
    ];
    const checked = await verifyTaskFiles({
      request: requestFor(run),
      answer: null,
      files,
      sources,
    });
    const reopened = new Set(unopened.map((f) => f.subject));
    // A file that could not be reopened is unverified, not missing.
    const found = [
      ...(checked.findings ?? []).filter(
        (f) => !(reopened.has(f.subject) && f.result === "failed"),
      ),
      ...unopened,
    ];
    const outputs = files.map((f) => `${f.name}@${f.digest.slice(0, 16)}`);
    // Only families this check judged replace their records (WP2 §2.3). The comparison is not
    // judged when it waits for the reply, or when a draft could not be reopened (its table or
    // brief may be the missing one): the earlier comparison records then stand.
    const complete = !checked.comparisonDeferred && !unopened.length;
    let next = recordChecks(
      withoutCheckFailure(work, goalVersion),
      goalVersion,
      [
        ["files", found.filter((f) => familyOf(f.subject) === "files")],
        ...(complete
          ? [
              [
                "comparison",
                found.filter((f) => familyOf(f.subject) === "comparison"),
              ] as const,
            ]
          : []),
      ],
      inputs,
      outputs,
    ).work;
    const open = unresolved(next, goalVersion);
    const message = checkMessage(next, goalVersion, { complete });
    // With nothing left to fix, no correction is set (WP2 §2.4): an earlier check's correction is
    // cleared, keeping only the blocked items not to retry. Other feedback (the gap request of
    // partial delivery, an unavailable tool) stays.
    const stale = !open.length && !!next.feedback?.includes(CORRECTION);
    const blockedOnly = stale ? focusedFeedback(next, goalVersion) : "";
    next = {
      ...next,
      ...(open.length
        ? {
            feedback: focusedFeedback(next, goalVersion),
            focus: {
              requirementId: open[0]!.requirementId,
              subject: open[0]!.subject,
            },
          }
        : stale
          ? { feedback: blockedOnly || undefined, focus: undefined }
          : {}),
      summary: { earlier: next.summary?.earlier ?? [], status: message },
    };
    return { work: next, message };
  } catch {
    const batch = toRecords(
      work,
      [
        {
          subject: CHECK_FAILURE,
          kind: CHECK_FAILURE,
          result: "unverified",
          message: "The drafts could not be checked after this step.",
          requirementId: null,
        },
      ],
      { family: "answer", goalVersion, inputs, outputs: [] },
    );
    // One such record at a time: a later failure replaces it.
    return {
      work: mergeRecords(withoutCheckFailure(work, goalVersion), [], batch),
    };
  }
}

/** The fail-soft record of an inline check that could not run. */
const CHECK_FAILURE = "answer:check";
/** How a check's correction starts (records.ts focusedFeedback). */
const CORRECTION = "Fix this first: ";

/** Drop this goal version's fail-soft record: a check ran since, or another replaces it. */
function withoutCheckFailure(work: RunWork, goalVersion: number): RunWork {
  const stale = (r: CheckRecord) =>
    r.subject === CHECK_FAILURE && r.goalVersion === goalVersion;
  return work.records?.some(stale)
    ? { ...work, records: work.records.filter((r) => !stale(r)) }
    : work;
}
