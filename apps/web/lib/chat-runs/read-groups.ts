import { getActions, type NewCapture } from "./artifacts";
import { browserRequested } from "./browser/pages";
import {
  addUsage,
  reserveUsage,
  taskTimePhase,
  type TaskUsage,
} from "./budget";
import type { TaskContext } from "./context";
import { requestFor } from "./goal";
import {
  commitLeased,
  MAX_PARALLEL_READS,
  OPERATION_MS,
  PARALLEL_TOOLS,
  type GroupMember,
  type Operation,
  type StepResult,
} from "./operations";
import { taskParallelReadsEnabled } from "./policy";
import { hostOf } from "./pricing-checks";
import { nodeDraw } from "./retry-draw";
import { readRetryDelay } from "./retry-policy";
import { RunError } from "./store";
import type { MenuOptions, TaskMenu, ToolOutcome } from "./task-tools";
import type { Lease, RunAction, RunRow } from "./types";

// Parallel reads: the contiguous run of parallel-safe reads at the head of a batch shares one
// claim, lease, slot and attempt row. Each read commits through commitLeased in ordinal order, so
// captures, [n] numbering and the evidence digest match the single worker, and the group's
// saveStep settles usage once and folds the batch. Every count (attempts, daily operations,
// page reads, retries) stays per read, exactly as serial execution charges it.

/** Time kept after the network deadline for the remaining commits and the group's save. */
export const SAVE_MARGIN_MS = 10_000;
/** The owner's line while a read waits for its retry time. */
export const RETRY_WAIT =
  "A page is temporarily unavailable. Waiting before another read.";
const CUT_OFF = "This read did not finish in time.";
/** A page read or fetch is sent at most three times: once, and two retries. */
const MAX_SENDS = 3;

/** The lane's abort reason at the network deadline. A read it cuts off is saved as failed. */
export class GroupDeadline extends Error {
  constructor() {
    super(CUT_OFF);
    this.name = "GroupDeadline";
  }
}

/** Only plain research runs group their reads: no calendar, contract, computation or browser. */
export function groupsEnabled(run: RunRow) {
  return (
    taskParallelReadsEnabled(run.userId) &&
    run.runtimeVersion === 1 &&
    !run.input.calendar &&
    !run.input.focusContractId &&
    !run.input.compute &&
    !run.focus &&
    !browserRequested(requestFor(run))
  );
}

/** A retried member's due time on the database clock, from its result. Only groups write it. */
export function retryAt(action: Pick<RunAction, "result">): number | null {
  const { result } = action;
  const value =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>).retryAt
      : undefined;
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : null;
}

const isParallelTool = (tool: string) =>
  (PARALLEL_TOOLS as readonly string[]).includes(tool);
function hostOfInput({ tool, input }: RunAction) {
  if (tool !== "read_url" && tool !== "http_get") return null;
  const url =
    input && typeof input === "object" && "url" in input ? input.url : null;
  return typeof url === "string" ? hostOf(url) : null;
}

export type GroupSelection = {
  members: RunAction[];
  /** The members' own reservations, summed. The claim adds one attempt per member. */
  amount: Partial<TaskUsage>;
  /** The run's usage with every member's reservation and attempt folded in. */
  after: TaskUsage;
};
export type GroupPick = GroupSelection | { waitMs: number } | null;

/**
 * The contiguous ordinal prefix of parallel-safe reads from the batch head: at most `width` (8),
 * two searches and two reads per host. Each member's whole reservation and attempt is folded
 * against the run's usage in order, and selection stops at the first that does not fit, so no
 * member ever runs on a partial reservation (A15). Selection also stops at the first retry that
 * is not yet due: serial execution sends nothing after a read before that read's retry, so no
 * later read may overtake it and spend the budget its retry was approved against (A17).
 *
 * For the same reason a later member joins only if, after its own reservation, there is still
 * room for every retry S may send of each earlier page read or fetch before it sends the later
 * one: two for a read with no earlier send, one for a read on its second send and none on its
 * third (`sends` counts each action's earlier sends: every send that reached the network stored
 * one capture). Behind such a retry, a later page read or fetch also keeps room for its own next
 * retry, unless this is its third send: S decides that retry only after the earlier reads'
 * retries, which the group has not sent when it decides it. Each retry is a whole reservation and
 * an attempt, in every dimension the reservation covers. S retries a throttled read, up to its
 * third send, before it sends the next read, so near the end of the budget S refuses the later
 * reads, not the retries. With that room kept the group sends only reads S would also send, and
 * the budget decides each member's retry as in S: where this group or an earlier one kept room
 * for it, both approve it (the group counts each retry it scheduled at its whole reservation,
 * prepareGroup); otherwise nothing sent before it differs from S, so both decide on the same
 * usage. The head needs room only for itself, as S's own claim does.
 *
 * Known limit: daily operations are not in the room, since only the claim knows how many the
 * owner has left. A few operations from the owner's daily cap, a throttled group can end the run
 * where S would spend the last operations on the retry.
 *
 * Returns `{waitMs}` when the head itself is a retry that is not yet due, and null when the head
 * does not fit (the serial path then claims and reports what S would).
 */
export function readGroup(
  run: RunRow,
  batch: RunAction[],
  head: RunAction,
  menu: Pick<TaskMenu, "parallel" | "operation">,
  sends: ReadonlyMap<string, number>,
  width = MAX_PARALLEL_READS,
): GroupPick {
  const now = new Date(run.asOf).getTime();
  const cap = Math.max(1, Math.min(width, MAX_PARALLEL_READS));
  let usage = run.usage;
  let amount: Partial<TaskUsage> = {};
  // Every retry, reservation and attempt, that S may send of the members before a later one.
  let retries: Partial<TaskUsage> = {};
  const members: RunAction[] = [];
  let searches = 0;
  const perHost = new Map<string, number>();
  // getActions orders the batch by ordinal. Members settled by an earlier group are skipped.
  for (const a of batch.slice(Math.max(0, batch.indexOf(head)))) {
    if (a.state !== "pending" && a.state !== "executing") continue;
    // Order is kept around ask_owner, drafts and every other serial action.
    if (!menu.parallel(a) || !isParallelTool(a.tool)) break;
    const due = retryAt(a);
    if (a.state === "pending" && due !== null && due > now) {
      // The head is the first open action, so nothing has been selected yet when it waits.
      if (!members.length) return { waitMs: due - now };
      break;
    }
    if (members.length === cap) break;
    if (a.tool === "search_web" && searches === 2) break;
    const host = hostOfInput(a);
    if (host && (perHost.get(host) ?? 0) === 2) break;
    const own = menu.operation(a).amount ?? {};
    const send = { ...own, attempts: 1 };
    const next = reserveUsage(usage, send);
    // The retries S may send of it after this group's send: a page read or fetch is sent at most
    // three times.
    const left =
      a.tool === "read_url" || a.tool === "http_get"
        ? Math.max(0, MAX_SENDS - 1 - (sends.get(a.id) ?? 0))
        : 0;
    // Its own next retry needs room only behind an earlier retry: S decides it after those.
    const room = left && retries.attempts ? addUsage(retries, send) : retries;
    if (!next || (members.length > 0 && !reserveUsage(next, room))) {
      if (!members.length) return null;
      break;
    }
    usage = next;
    amount = addUsage(amount, own);
    members.push(a);
    for (let retry = 0; retry < left; retry++)
      retries = addUsage(retries, send);
    if (a.tool === "search_web") searches++;
    if (host) perHost.set(host, (perHost.get(host) ?? 0) + 1);
  }
  return members.length ? { members, amount, after: usage } : null;
}

export type WaveRead<T> = {
  key: string;
  /** Starts the read synchronously, up to its first await. */
  start(): Promise<T>;
};
type Settled<T> = { ok: true; v: T } | { ok: false; e: unknown };
/** Node runs a longer timer after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Starts every read in order in one synchronous loop, then commits each in order as soon as it
 * and every earlier read are done. `lane` is the readers' signal: aborts of `signal` reach it, and
 * the network deadline aborts it with GroupDeadline. A read cut off by the deadline while
 * `signal` is live is committed as "cut-off". An abort of `signal` or a failed commit aborts the
 * lane, waits for every started read and rethrows.
 */
export async function runWave<T>(o: {
  reads: WaveRead<T>[];
  /** The operation signal: the watcher and the 90-second cap. */
  signal: AbortSignal;
  /** Aborted at the network deadline. A delegation passes a private one. */
  lane: AbortController;
  /** Operation end − now − SAVE_MARGIN_MS. Finite; 0 or less cuts off every read still running. */
  networkMs: number;
  commit(read: WaveRead<T>, outcome: T | "cut-off"): Promise<void>;
}): Promise<void> {
  // Node runs a NaN or infinite delay after 1 ms, which would cut off every read with its
  // reservation charged, so refuse one before any read starts.
  if (!Number.isFinite(o.networkMs))
    throw new RangeError("networkMs must be a finite number.");
  const { reads, signal, lane } = o;
  const forward = () => lane.abort(signal.reason);
  if (signal.aborted) forward();
  else signal.addEventListener("abort", forward, { once: true });
  const timer = setTimeout(
    () => lane.abort(new GroupDeadline()),
    Math.min(Math.max(0, o.networkMs), MAX_TIMER_MS),
  );
  const settled: Promise<Settled<T>>[] = [];
  try {
    for (const read of reads) {
      let started: Promise<T>;
      try {
        started = read.start();
      } catch (error) {
        started = Promise.reject(error);
      }
      // Handle every rejection at once: a read may fail while an earlier one is still committing.
      settled.push(
        started.then(
          (v) => ({ ok: true as const, v }),
          (e: unknown) => ({ ok: false as const, e }),
        ),
      );
    }
    for (const [i, read] of reads.entries()) {
      const outcome = await settled[i]!;
      if (outcome.ok) await o.commit(read, outcome.v);
      else if (!signal.aborted && lane.signal.reason instanceof GroupDeadline)
        await o.commit(read, "cut-off");
      else throw outcome.e;
    }
  } catch (error) {
    lane.abort(error);
    await Promise.all(settled);
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", forward);
  }
}

/** Folds a finished batch for the next decision: decide.ts's settleBatch, which may check the
 * batch's evidence before it returns. */
export type BatchFold = (
  updated: RunAction[],
  outcome: StepResult,
  current: NewCapture[],
) => StepResult | Promise<StepResult>;
/** The results these members' commits stored, as a later wake loads them, keyed by action. */
export type StoredResults = (
  ids: readonly string[],
) => Promise<ReadonlyMap<string, Pick<RunAction, "state" | "result">>>;
type GroupOptions = Pick<MenuOptions, "checkpoint" | "endsAt"> & {
  fold: BatchFold;
};
/** One member as its commit left it. */
export type GroupMemberResult = {
  action: RunAction;
  outcome: ToolOutcome | "cut-off";
  /** What to settle: the member's own usage, its reservation for anything it did not report. */
  usage: Partial<TaskUsage>;
  /** A retry's planned delay. Its stored retryAt is the commit time plus this. */
  delayMs?: number;
};

const readMessage = (count: number) =>
  `Read ${count} ${count === 1 ? "source" : "sources"}`;

/** One claim and lease for the selected members, committing each read through commitLeased. */
export function prepareGroup(
  run: RunRow,
  ctx: TaskContext,
  batch: RunAction[],
  pick: GroupSelection,
  menu: TaskMenu,
  signal: AbortSignal,
  options: GroupOptions,
) {
  const { members } = pick;
  const reserved = new Map(
    members.map((a) => [a.id, menu.operation(a).amount ?? {}]),
  );
  const operation: Operation = {
    kind: "read",
    group: members.map(({ id, digest, tool }): GroupMember => ({
      id,
      digest,
      tool: tool as GroupMember["tool"],
    })),
    units: members.length,
    amount: pick.amount,
    streamed: true,
  };
  return {
    operation,
    async execute(lease: Lease): Promise<StepResult> {
      const { lane } = menu;
      if (
        !lane ||
        lease.actionIds?.length !== members.length ||
        members.some((a, i) => lease.actionIds![i] !== a.id)
      )
        throw new RunError("invalid");
      const startedAt = Date.now();
      const endsAt =
        options.endsAt ?? startedAt + Math.min(run.remainingMs, OPERATION_MS);
      const done: GroupMemberResult[] = [];
      const current: NewCapture[] = [];
      // The next send of each retry this group scheduled, in ordinal order, as S would send it.
      let scheduled: Partial<TaskUsage> = {};
      await runWave<ToolOutcome>({
        reads: members.map((action) => ({
          key: action.id,
          start: () => menu.execute(action, lease),
        })),
        signal,
        lane,
        networkMs: endsAt - Date.now() - SAVE_MARGIN_MS,
        async commit(read, outcome) {
          const action = members[done.length]!;
          if (read.key !== action.id) throw new RunError("invalid");
          const own = reserved.get(action.id)!;
          const message = `Read ${done.length + 1} of ${members.length} ${members.length === 1 ? "source" : "sources"} in this step`;
          if (outcome === "cut-off") {
            // Its request may have been sent, so its whole reservation stays charged.
            const output = { error: CUT_OFF };
            await commitLeased(
              lease,
              {
                actionId: action.id,
                settle: { output, state: "failed" },
                message,
              },
              signal,
            );
            done.push({
              action: { ...action, state: "failed", result: output },
              outcome,
              usage: own,
            });
            return;
          }
          assertPlainRead(outcome);
          const { output } = outcome;
          const sources = outcome.sources ?? [];
          // A dimension the read did not report stays charged at its reservation.
          const usage = { ...own, ...outcome.usage };
          // Whether a retry fits is decided on what is known now, as S decides it after each
          // send: members committed so far at their own usage, every later member at its whole
          // reservation (it may still be reading), one attempt per member, and the retries
          // already scheduled, each at its whole reservation. Selection kept room for every retry
          // S may send of a member before a later one, and for each member's next retry behind
          // such a retry, so the budget refuses no retry here that S approves, nor approves one S
          // refuses (readGroup).
          const projected = sumUsage(run.usage, [
            ...done.map((d) => d.usage),
            usage,
            ...members.slice(done.length + 1).map((a) => reserved.get(a.id)!),
            { attempts: members.length },
            scheduled,
          ]);
          const retry = retryDelay(run, ctx, action, outcome, own, projected);
          if (retry) scheduled = addUsage(scheduled, { ...own, attempts: 1 });
          const settle = retry
            ? { output, state: "pending" as const, retryMs: retry.ms }
            : {
                output,
                state: outcome.failed
                  ? ("failed" as const)
                  : ("succeeded" as const),
              };
          await commitLeased(
            lease,
            { actionId: action.id, sources, settle, message },
            signal,
          );
          current.push(...sources);
          done.push({
            action: { ...action, state: settle.state, result: output },
            outcome,
            usage,
            ...(retry ? { delayMs: retry.ms } : {}),
          });
        },
      });
      return finishGroup(run, batch, done, {
        ...options,
        current,
        startedAt,
        stored: (ids) => storedResults(run, ids),
      });
    },
  };
}

/** Each member's stored state and result, loaded as taskContext loads a batch for the next wake. */
async function storedResults(run: RunRow, ids: readonly string[]) {
  const rows = await getActions(run, run.work.batch);
  return new Map(
    rows
      .filter((a) => ids.includes(a.id))
      .map(({ id, state, result }) => [id, { state, result }] as const),
  );
}

/** The run's usage with every part added, whatever the limits. */
function sumUsage(base: TaskUsage, parts: Partial<TaskUsage>[]): TaskUsage {
  return {
    ...base,
    ...parts.reduce<Partial<TaskUsage>>(
      (sum, part) => addUsage(sum, part),
      base,
    ),
  };
}

function assertPlainRead(outcome: ToolOutcome) {
  // Parallel-safe tools change no run state, so the fold has nothing order-dependent to merge.
  if (
    outcome.change ||
    outcome.drafts?.length ||
    outcome.receipt !== undefined ||
    outcome.resume ||
    outcome.committed?.length
  )
    throw new RunError("invalid");
}

/**
 * A transient failure is retried under the serial rules, counted from this member's captures: a
 * page read or fetch with a retry hint, fewer than three sends, one more reservation and attempt
 * that still fit the projected usage, and work time left after the wait.
 */
function retryDelay(
  run: RunRow,
  ctx: TaskContext,
  action: RunAction,
  outcome: ToolOutcome,
  own: Partial<TaskUsage>,
  projected: TaskUsage,
) {
  const prior = ctx.sources.filter((s) => s.actionId === action.id).length;
  if (
    !outcome.failed ||
    (action.tool !== "read_url" && action.tool !== "http_get") ||
    outcome.retryAfterMs === undefined ||
    outcome.sources?.length !== 1 ||
    prior + 1 >= MAX_SENDS
  )
    return null;
  const ms = readRetryDelay(prior, outcome.retryAfterMs, nodeDraw);
  return reserveUsage(projected, { ...own, attempts: 1 }) &&
    taskTimePhase(run.remainingMs - ms, run.input.budgetMinutes) === "work"
    ? { ms }
    : null;
}

/**
 * The group's final save, folding members in batch ordinal order. Only the batch's first open
 * action can run next (A17), so the save waits when that action is a retry: for its planned delay
 * when this group scheduled it, as S sleeps (A35), or until the due time an earlier group stored.
 * It leaves any other open action for the next wake, and otherwise folds the batch. Usage is the
 * members' own, with unknown dimensions at their reservation; saveStep takes stored bytes from the
 * ledger and keeps every attempt.
 *
 * S folds the batch's last action as it holds it in memory and every other action as its wake
 * loaded it from the database, whose JSON orders a result's keys. So every member but the batch's
 * last action is folded as its commit stored it, and each of those results replays (its
 * 6,000-character excerpt, then replay's 1,500-character clip) exactly as in S. The batch's last
 * action replays as in S when this group read it. When an earlier group read it, because an
 * earlier read was retried after it, it can only be folded as stored: its keys are then in the
 * database's order, so its replayed excerpt can differ from S's.
 */
export async function finishGroup(
  run: RunRow,
  batch: RunAction[],
  done: GroupMemberResult[],
  options: GroupOptions & {
    current: NewCapture[];
    startedAt: number;
    stored: StoredResults;
  },
): Promise<StepResult> {
  for (const { outcome } of done)
    if (outcome !== "cut-off") assertPlainRead(outcome);
  const results = new Map(done.map((d) => [d.action.id, d]));
  const updated = batch.map((a) => results.get(a.id)?.action ?? a);
  // Every member's attempt stays charged, so attempts never appear in the actual usage.
  const { attempts: _attempts, ...usage } = done.reduce<Partial<TaskUsage>>(
    (sum, d) => addUsage(sum, d.usage),
    {},
  );
  const outcome = {
    // A serial retry counter cannot follow a later member.
    work: { ...run.work, readRetries: undefined },
    group: { ids: done.map((d) => d.action.id) },
    usage,
  };
  await options.checkpoint?.("group-saved");
  const open = updated.filter(
    (a) => a.state === "pending" || a.state === "executing",
  );
  if (!open.length) {
    const last = batch.at(-1)?.id;
    const earlier = done
      .filter((d) => d.action.id !== last)
      .map((d) => d.action);
    const stored = earlier.length
      ? await options.stored(earlier.map((a) => a.id))
      : new Map<string, Pick<RunAction, "state" | "result">>();
    const persisted = new Map(
      earlier.map((a) => {
        const row = stored.get(a.id);
        // Only this lease writes its members, so a commit that is not stored was lost.
        if (row?.state !== a.state) throw new RunError("stale");
        return [a.id, { ...a, result: row.result }];
      }),
    );
    return options.fold(
      updated.map((a) => persisted.get(a.id) ?? a),
      { ...outcome, message: readMessage(done.length) },
      options.current,
    );
  }
  const first = open[0]!;
  // A retry an earlier group stored is measured on the database clock read at the start.
  const now = new Date(run.asOf).getTime() + (Date.now() - options.startedAt);
  const due = retryAt(first);
  const ms =
    results.get(first.id)?.delayMs ??
    (first.state === "pending" && due !== null ? due - now : 0);
  if (ms > 0)
    return {
      ...outcome,
      status: "waiting",
      delayMs: Math.ceil(ms),
      message: RETRY_WAIT,
    };
  return { ...outcome, message: readMessage(done.length) };
}
