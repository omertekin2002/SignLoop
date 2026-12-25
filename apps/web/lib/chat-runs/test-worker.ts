import { db, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import {
  NOMINAL_POINT,
  latencyPoint,
  pageAddress,
  readMs,
  readerTarget,
} from "@/evals/agent/durable/latency";
import {
  ARMS,
  armLabelProblems,
  labelProblems,
  parentLabel,
  type Arm,
  type AttemptRow,
  type DelegationStage,
  type FetchActor,
  type LabelStep,
  type ModelRole,
  type ParentState,
  type Recorder,
} from "@/evals/agent/durable/trace";
import {
  FROZEN_READER_PREFIX,
  findPage,
  frozenReaderResponse,
  isReadable,
  type FrozenRead,
  type FrozenSourceSet,
} from "@/evals/agent/sources";
import { admissionLimits } from "../inference-policy";
import { getChatTurnByTurnId, saveChatFileForUser } from "../server-db";
import { getActions, latestDrafts, readSources } from "./artifacts";
import type { TaskBudgetMinutes } from "./budget";
import { submitCommand } from "./commands";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  getRunSnapshot,
  loadWorkerRun,
  type Owner,
} from "./store";
import { advanceTask, type AdvanceResult, type TaskServices } from "./worker";
import type {
  RunInput,
  RunRow,
  RunCommand,
  RunStatus,
  WorkerIdentity,
} from "./types";

// Database integration and browser tests use the same synthetic model and a
// deterministic scheduler. Each call still runs the real worker and reviewer.
const usage = {
  inputTokens: {
    total: 120,
    noCache: 100,
    cacheRead: 20,
    cacheWrite: undefined,
  },
  outputTokens: { total: 30, text: 10, reasoning: 20 },
};
type Call = { name: string; input: unknown };
export type Output = string | readonly Call[];
type Script = (
  step: number,
  run: RunRow,
  prompt: string,
) => Output | Promise<Output>;

/** A scripted answer: the output itself, or a function of the run and the prompt. */
export type Reply =
  Output | ((run: RunRow, prompt: string) => Output | Promise<Output>);
/** A parent decision keyed by the logical label of the state it sees (A9), not by call order. */
export type ParentStep = LabelStep & { reply: Reply };
/** Each researcher's decisions in order: entry n answers its (n+1)th call, its round n+1. */
export type ChildScripts = Readonly<Partial<Record<1 | 2, readonly Reply[]>>>;
/** The test seam production awaits after a group's last commit and before a stage returns. */
export type Checkpoint = (
  point: "group-saved" | "stage-saved",
) => Promise<void>;
/** Every scripted call that answered, in call order, whichever role made it. */
export type ScriptedCall = {
  role: ModelRole;
  /** A parent decision's logical label. */
  label?: string;
  /** A researcher's decision number, from 1. */
  round?: number;
  tools: string[];
  /** The messages sent, `JSON.stringify(prompt)`. */
  prompt: string;
  /** The tool definitions offered, `JSON.stringify(tools)`. */
  toolDefinitions: string;
  /** The call's other settings as sent, `callSettings(args)`: with the two above, what a pin digests. */
  callOptions: string;
  inTokens: number;
  outTokens: number;
};

/** The switches each arm runs with (design §5.1). Policy code reads them at call time. */
export const ARM_SWITCHES = {
  S: { CHAT_TASK_PARALLEL_READS: "0", CHAT_TASK_SPECIALISTS: "0" },
  P: { CHAT_TASK_PARALLEL_READS: "1", CHAT_TASK_SPECIALISTS: "0" },
  R: { CHAT_TASK_PARALLEL_READS: "1", CHAT_TASK_SPECIALISTS: "1" },
} as const satisfies Record<Arm, Record<string, "0" | "1">>;

// The environment is process-wide, so one arm at a time holds it. Nested scopes of that arm share it.
let armScope: {
  arm: Arm;
  depth: number;
  saved: Record<string, string | undefined>;
} | null = null;

async function inArm<T>(arm: Arm | undefined, run: () => Promise<T>) {
  if (!arm) return run();
  if (armScope && armScope.arm !== arm)
    throw new Error(
      `Arm ${arm} cannot advance while arm ${armScope.arm} is advancing; run arms one at a time.`,
    );
  if (!armScope) {
    const saved: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(ARM_SWITCHES[arm])) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    armScope = { arm, depth: 0, saved };
  }
  const scope = armScope;
  scope.depth += 1;
  try {
    return await run();
  } finally {
    scope.depth -= 1;
    if (scope.depth === 0) {
      for (const [name, value] of Object.entries(ARM_SWITCHES[scope.arm])) {
        // A test that flipped a switch during the advance keeps its choice.
        if (process.env[name] !== value) continue;
        const previous = scope.saved[name];
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
      armScope = null;
    }
  }
}

const RESEARCHER = /You are Researcher (\d) of 2/;

/**
 * Who a model call is for, from its tools and instructions only, never from call order: a
 * reviewer offers `submit_review`; a researcher offers `done` and its instructions say "You are
 * Researcher k of 2"; anything else is the parent.
 */
export function modelRole(call: {
  tools?: readonly { name: string }[];
  prompt: readonly { role: string; content: unknown }[];
}): ModelRole {
  const names = call.tools?.map((tool) => tool.name) ?? [];
  if (names.includes("submit_review")) return "reviewer";
  if (names.includes("done")) {
    const instructions = call.prompt
      .filter((message) => message.role === "system")
      .map((message) => String(message.content))
      .join("\n");
    const ordinal = RESEARCHER.exec(instructions)?.[1];
    if (ordinal === "1") return "child1";
    if (ordinal === "2") return "child2";
  }
  return "parent";
}

/** A fixed reasoning allowance per call, for every role, reflecting `reasoningEffort: "high"`. */
export const REASONING_TOKENS = 1024;
const jsonBytes = (value: unknown) => {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : Buffer.byteLength(json);
};

/** The token proxy (§5.1): ⌈(prompt + tools bytes) / 4⌉ in, ⌈output bytes / 4⌉ + 1,024 out. */
export function proxyTokens(
  call: { prompt: unknown; tools?: unknown },
  output: Output,
) {
  return {
    inTokens: Math.ceil((jsonBytes(call.prompt) + jsonBytes(call.tools)) / 4),
    outTokens: Math.ceil(jsonBytes(output) / 4) + REASONING_TOKENS,
  };
}

/** The version tag the AI SDK appends to every request's user agent (`ai/7.0.93`). */
const SDK_AGENT = /^ai\/\S+$/;

/**
 * A model call's settings besides its messages and tools, as the provider receives them, in JSON:
 * the tool choice, the output cap, the provider options (reasoning effort and cache key) and any
 * other call setting. Left out are the abort signal, a live object, and the SDK's own version tag
 * in the user agent, which the worker never chooses; any header the worker sends is kept.
 */
export function callSettings(
  call: {
    prompt: unknown;
    tools?: unknown;
    abortSignal?: unknown;
    headers?: Readonly<Record<string, string | undefined>>;
  } & Readonly<Record<string, unknown>>,
): string {
  const {
    prompt: _prompt,
    tools: _tools,
    abortSignal: _abortSignal,
    headers,
    ...settings
  } = call;
  const sent = Object.entries(headers ?? {}).flatMap(([name, value]) => {
    const kept =
      name.toLowerCase() === "user-agent"
        ? (value ?? "")
            .split(" ")
            .filter((part) => part && !SDK_AGENT.test(part))
            .join(" ")
        : value;
    return kept === undefined || kept === "" ? [] : [[name, kept] as const];
  });
  return JSON.stringify({
    ...settings,
    ...(sent.length ? { headers: Object.fromEntries(sent) } : {}),
  });
}

const proxyUsage = (inTokens: number, outTokens: number) => ({
  inputTokens: {
    total: inTokens,
    noCache: inTokens,
    cacheRead: 0,
    cacheWrite: undefined,
  },
  outputTokens: {
    total: outTokens,
    text: outTokens - REASONING_TOKENS,
    reasoning: REASONING_TOKENS,
  },
});

/** Timed mode (A5): reads take the read table × 0.25, and each scripted model call 400 ms. */
export const TIMED_READ_SCALE = 0.25;
export const TIMED_CALL_MS = 400;
/** A5's throttle answers every request beyond its limit with this Retry-After (seconds). */
export const THROTTLE_RETRY_AFTER = "1";

/** Called as a request enters the stub; the returned function receives the status it answered (0 for none). */
export type WebObserver = (url: string) => (status: number) => void;
type Fault = { status: number; retryAfter?: string };

/**
 * The hosted reader `read_url` falls back to, answered from frozen source sets. Every request
 * waits two `setImmediate` ticks before its answer, so reads started in one synchronous loop are
 * all in flight together. A test can hold pages at a gate, delay them with real timers, throttle
 * concurrency or make a page fail once. Install it with `vi.stubGlobal("fetch", web.fetch)`.
 */
export function frozenWeb(options: {
  /** The first set that has a page answers for it; an unknown page is the first set's 404. */
  sets: readonly FrozenSourceSet[];
  /** A5: every read takes the read table × 0.25 (0.375–1.375 s), with real timers. */
  timed?: boolean;
  /** A5: answer 429 with Retry-After: 1 to every request beyond this many in flight. */
  throttle?: number;
}) {
  if (!options.sets.length) throw new Error("A frozen web needs a source set.");
  /** Answered requests, as the grader reads them. */
  const served: FrozenRead[] = [];
  /** Every request that reached the stub, as sent. */
  const requests: string[] = [];
  /** Requests for anything but the frozen reader; each was refused. */
  const unexpected: string[] = [];
  const gates = new Map<string, { promise: Promise<void>; open: () => void }>();
  const delays = new Map<string, number>();
  const faults = new Map<string, Fault[]>();
  const appended = new Map<string, string>();
  const listeners = new Set<() => void>();
  let active = 0;
  let waiting = 0;
  let observer: WebObserver | null = null;
  const changed = () => {
    for (const listener of [...listeners]) listener();
  };
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  function answer(url: string, fault?: Fault) {
    const target = readerTarget(url);
    const set =
      options.sets.find((candidate) => findPage(candidate, target)) ??
      options.sets[0]!;
    const extra = appended.get(pageAddress(url));
    const page = findPage(set, target);
    if (!fault && extra !== undefined && page && isReadable(page))
      return {
        read: { url: target, status: 200, pageId: page.id },
        response: Response.json({
          code: 200,
          data: {
            title: page.title,
            url: page.url,
            content: page.content + extra,
          },
        }),
      };
    if (!fault) return frozenReaderResponse(set, url)!;
    const read: FrozenRead = {
      url: target,
      status: fault.status,
      pageId: findPage(set, target)?.id ?? null,
    };
    return {
      read,
      response: new Response(
        JSON.stringify({
          code: fault.status,
          message: "Frozen page unavailable",
        }),
        {
          status: fault.status,
          headers: {
            "Content-Type": "application/json",
            ...(fault.retryAfter ? { "Retry-After": fault.retryAfter } : {}),
          },
        },
      ),
    };
  }

  function pass(key: string, signal?: AbortSignal | null) {
    const gate = gates.get(key);
    if (!gate) return;
    signal?.throwIfAborted();
    waiting += 1;
    changed();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: { reason: unknown }) => {
        if (settled) return;
        settled = true;
        waiting -= 1;
        signal?.removeEventListener("abort", aborted);
        changed();
        if (error) reject(error.reason);
        else resolve();
      };
      const aborted = () => settle({ reason: signal?.reason });
      signal?.addEventListener("abort", aborted, { once: true });
      void gate.promise.then(() => settle());
    });
  }

  async function fetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const url = input instanceof Request ? input.url : String(input);
    const signal =
      init?.signal ?? (input instanceof Request ? input.signal : null);
    requests.push(url);
    const exit = observer?.(url);
    if (!url.startsWith(FROZEN_READER_PREFIX)) {
      unexpected.push(url);
      exit?.(0);
      throw Error("Unexpected network request");
    }
    const key = pageAddress(url);
    const throttled =
      options.throttle !== undefined && active >= options.throttle;
    if (!throttled) active += 1;
    changed();
    try {
      if (!throttled) {
        await pass(key, signal);
        const ms =
          delays.get(key) ??
          (options.timed
            ? readMs(url, latencyPoint(NOMINAL_POINT)) * TIMED_READ_SCALE
            : 0);
        if (ms > 0) await sleep(ms, undefined, signal ? { signal } : {});
      }
      await tick();
      await tick();
      signal?.throwIfAborted();
      const { response, read } = answer(
        url,
        throttled
          ? { status: 429, retryAfter: THROTTLE_RETRY_AFTER }
          : faults.get(key)?.shift(),
      );
      served.push(read);
      exit?.(read.status);
      return response;
    } catch (error) {
      exit?.(0);
      throw error;
    } finally {
      if (!throttled) active -= 1;
      changed();
    }
  }

  /** Resolves once `check` holds, re-checked whenever a request enters, waits or ends. */
  function until(check: () => boolean, timeoutMs = 10_000) {
    if (check()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const listener = () => {
        if (!check()) return;
        clearTimeout(timer);
        listeners.delete(listener);
        resolve();
      };
      const timer = setTimeout(() => {
        listeners.delete(listener);
        reject(
          new Error(
            `The frozen web waited ${timeoutMs} ms: ${active} in flight, ${waiting} held.`,
          ),
        );
      }, timeoutMs);
      listeners.add(listener);
    });
  }

  return {
    fetch,
    served,
    requests,
    unexpected,
    /** Requests being served (not throttled) and not yet answered. */
    inFlight: () => active,
    /** Requests waiting at a gate. */
    held: () => waiting,
    until,
    waitForHeld: (count: number, timeoutMs?: number) =>
      until(() => waiting >= count, timeoutMs),
    /** Requests for these pages wait until they are released. */
    hold(...urls: string[]) {
      for (const url of urls) {
        const key = pageAddress(url);
        if (gates.has(key)) continue;
        let open!: () => void;
        const promise = new Promise<void>((resolve) => {
          open = resolve;
        });
        gates.set(key, { promise, open });
      }
    },
    /** Opens these pages' gates, or every gate. Later requests pass. */
    release(...urls: string[]) {
      for (const key of urls.length
        ? urls.map(pageAddress)
        : [...gates.keys()]) {
        gates.get(key)?.open();
        gates.delete(key);
      }
    },
    /** Each later request for this page takes `ms` with a real timer. */
    delay(url: string, ms: number) {
      delays.set(pageAddress(url), ms);
    },
    /**
     * Later answers for this readable page carry `text` after its frozen content, as if the page
     * had been captured with it. Its served record, status and page id are unchanged.
     */
    append(url: string, text: string) {
      const page = options.sets
        .map((set) => findPage(set, url))
        .find((found) => found !== null);
      if (!page || !isReadable(page))
        throw new Error(`${url} is not a readable frozen page`);
      appended.set(pageAddress(url), text);
    },
    /** The next `times` requests for this page get this status instead of the page. */
    fail(url: string, fault: Fault, times = 1) {
      const key = pageAddress(url);
      faults.set(key, [
        ...(faults.get(key) ?? []),
        ...Array.from({ length: times }, () => ({ ...fault })),
      ]);
    },
    /** The task harness reports each request of the advance it is running here. */
    observe(next: WebObserver | null) {
      if (next && observer)
        throw new Error(
          "Two runs are advancing on one frozen web; advance them one at a time.",
        );
      observer = next;
    },
  };
}
export type FrozenWeb = ReturnType<typeof frozenWeb>;

const inflightOf = (receipt: unknown) =>
  receipt && typeof receipt === "object"
    ? (receipt as { inflight?: unknown }).inflight
    : undefined;

/** A delegation receipt's `inflight` as a trace stage: a decision names its child. */
export function delegationStage(inflight: unknown): DelegationStage | null {
  if (!inflight || typeof inflight !== "object") return null;
  const { stage, child } = inflight as { stage?: unknown; child?: unknown };
  if (stage === "wave" || stage === "report") return stage;
  if (stage !== "decide") return null;
  return child === 1 ? "decide-1" : child === 2 ? "decide-2" : null;
}

/**
 * The researcher a delegation's request belongs to, from the receipt its stage was planned from:
 * the child whose seeds (`items`) or follow-ups (`pending`) hold that exact address. The host never
 * decides, so a read on the sibling's site that a child planned stays that child's and the site
 * counter sees it. A request neither child planned, or both did, is `unplanned`.
 */
export function plannedResearcher(url: string, receipt: unknown): FetchActor {
  const children =
    receipt && typeof receipt === "object" && "children" in receipt
      ? (receipt as { children?: unknown }).children
      : null;
  const address = pageAddress(url);
  const holders = (Array.isArray(children) ? children : []).flatMap(
    (child: unknown) => {
      const { ordinal, items, pending } = (child ?? {}) as {
        ordinal?: unknown;
        items?: unknown;
        pending?: unknown;
      };
      if (ordinal !== 1 && ordinal !== 2) return [];
      const planned = [
        ...(Array.isArray(items) ? items : []).map(
          (item: unknown) => (item as { url?: unknown } | null)?.url,
        ),
        ...(Array.isArray(pending) ? pending : []),
      ];
      return planned.some(
        (page) => typeof page === "string" && pageAddress(page) === address,
      )
        ? [ordinal]
        : [];
    },
  );
  if (holders.length !== 1) return "unplanned";
  return holders[0] === 1 ? "child1" : "child2";
}

/** Assert that every arm reached the same parent stages; only research steps may differ (A9). */
export function expectSameLabels(
  runs: Readonly<Partial<Record<Arm, { consumed(): LabelStep[] }>>>,
) {
  const consumed: Partial<Record<Arm, LabelStep[]>> = {};
  for (const arm of ARMS) {
    const run = runs[arm];
    if (run) consumed[arm] = run.consumed();
  }
  expect(armLabelProblems(consumed), "parent stages by arm").toEqual([]);
}

// The restart's lease expiry: recovery may claim the run, and the old holder's writes are fenced.
const EXPIRE_LEASE =
  "UPDATE chat_runs SET recover_at=now(),lease_until=CASE WHEN slot_token IS NULL THEN NULL ELSE now()-interval '1 second' END WHERE id=$1";
// Test-only: a collapsed wait also makes every stored retry due at once. A receipt keeps an
// object there, since a child read's retry time is written below it.
// A delegation's stored retry times are made due now rather than removed: a page another action
// captured may be retried only at a stored time (A29/AX4), so clearing would make it final.
const CLEAR_RETRIES = `UPDATE chat_run_actions SET
    result_json=CASE WHEN jsonb_typeof(result_json)='object' THEN result_json-'retryAt' ELSE result_json END,
    receipt_json=CASE WHEN jsonb_typeof(receipt_json)='object' AND jsonb_typeof(receipt_json->'retryAt')='object'
      THEN jsonb_set(receipt_json,'{retryAt}',(SELECT coalesce(jsonb_object_agg(k,to_jsonb(clock_timestamp())),'{}'::jsonb)
        FROM jsonb_object_keys(receipt_json->'retryAt') AS k))
      WHEN jsonb_typeof(receipt_json)='object' AND receipt_json ? 'retryAt'
      THEN jsonb_set(receipt_json,'{retryAt}','{}'::jsonb) ELSE receipt_json END
  WHERE run_id=$1 AND ((jsonb_typeof(result_json)='object' AND result_json ? 'retryAt')
    OR (jsonb_typeof(receipt_json)='object' AND receipt_json ? 'retryAt'))`;
// What an advance claimed: one row per lease generation it took.
const CLAIMS = `SELECT a.operation, a.action_id AS "actionId", a.reservation, a.charged,
    x.tool, x.receipt_json AS receipt
  FROM chat_run_attempts a LEFT JOIN chat_run_actions x ON x.run_id=a.run_id AND x.id=a.action_id
  WHERE a.run_id=$1 AND a.generation>$2 ORDER BY a.generation`;
// A stage's receipt as its stage-start commit wrote it: what the stage plans to read, and its stage.
const STAGE_RECEIPT = `SELECT receipt_json AS receipt FROM chat_run_actions
  WHERE run_id=$1 AND tool='delegate_research' AND state='executing' AND receipt_json ? 'inflight'
  ORDER BY batch DESC, ordinal DESC LIMIT 1`;
// The receipt a delegation's next stage is planned from, before that stage starts.
const SAVED_RECEIPT = `SELECT receipt_json AS receipt FROM chat_run_actions
  WHERE run_id=$1 AND tool='delegate_research' AND state IN ('pending','executing')
  ORDER BY batch DESC, ordinal DESC LIMIT 1`;
const CAPTURES =
  "SELECT count(*)::integer AS n FROM chat_run_sources WHERE run_id=$1";
// Mid-lease commits emit events without bumping the run's version; the final save bumps it.
const COMMITS =
  "SELECT count(*)::integer AS n FROM chat_run_events WHERE run_id=$1 AND seq>$2 AND state_version=$3";
const FOOTPRINT = `SELECT r.state_version AS version, r.event_seq AS events, r.lease_generation AS generation,
    r.status, r.work_json AS work, r.usage_json AS usage,
    (SELECT count(*)::integer FROM chat_run_sources s WHERE s.run_id=r.id) AS captures,
    (SELECT count(*)::integer FROM chat_run_files f WHERE f.run_id=r.id) AS drafts,
    (SELECT coalesce(jsonb_agg(jsonb_build_array(a.id,a.state,a.result_json,a.receipt_json) ORDER BY a.id),'[]')
       FROM chat_run_actions a WHERE a.run_id=r.id) AS actions,
    (SELECT coalesce(jsonb_agg(jsonb_build_array(t.generation,t.outcome,t.charged) ORDER BY t.generation),'[]')
       FROM chat_run_attempts t WHERE t.run_id=r.id) AS attempts
  FROM chat_runs r WHERE r.id=$1`;
const DAILY =
  "SELECT coalesce(sum(requests),0)::integer AS n FROM chat_request_budgets WHERE bucket=$1";

type Claim = {
  operation: string;
  actionId: string | null;
  reservation: { attempts?: number } | null;
  charged: { attempts?: number } | null;
  tool: string | null;
  receipt: unknown;
};
const claimedUnits = (claim: Pick<Claim, "reservation" | "charged">) =>
  (claim.charged ?? claim.reservation)?.attempts ?? 0;

/** What one killed advance left: see `kill`. */
export type Killed = {
  /** The fenced worker. */
  previous: WorkerIdentity;
  /** Reads in flight, and of those held at a gate, when the lease was taken. */
  inFlight: number;
  held: number;
  /** What the old worker's advance returned once its reads were released. */
  late: AdvanceResult | Error;
  /** Ledger parts the old worker changed after the kill: empty when every late write was refused. */
  writes: string[];
  refused: boolean;
};

export async function task(
  text: string,
  /** Answers by parent prompt index, or steps keyed by logical label (A9). */
  script: Script | readonly ParentStep[],
  options: {
    review?: Script;
    accepted?: Owner & { id: string; turnId: string };
    owner?: Owner;
    files?: RunInput["files"];
    document?: string;
    compute?: true;
    calendar?: RunInput["calendar"];
    focusContractId?: string;
    fallback?: boolean;
    /** The switches every advance of this run sees; set for the advance, then restored. */
    arm?: Arm;
    /** The researchers' decisions, keyed by ordinal and round. */
    children?: ChildScripts;
    /** "proxy" settles each call's token proxy instead of a fixed 120/30. */
    usage?: "fixed" | "proxy";
    /** Records advances, calls, fetches (with `web`), commits and sleeps. */
    recorder?: Recorder;
    /** Passed to the worker as `services.checkpoint`. */
    checkpoint?: Checkpoint;
    budgetMinutes?: TaskBudgetMinutes;
    /** The frozen reader this run reads through, so its requests reach the recorder. */
    web?: FrozenWeb;
    /** A5: each scripted call takes 400 ms, and drain() waits out each sleep in real time. */
    timed?: boolean;
    /** Other tasks run at the same time, so this one's owner joins the enrolled ones. */
    overlaps?: boolean;
  } = {},
) {
  const owner = options.accepted ?? options.owner ?? (await taskOwner());
  // taskOwner() has already enrolled this owner beside the others.
  if (!options.overlaps) vi.stubEnv("CHAT_TASK_OWNER_IDS", owner.userId);
  const turnId = options.accepted?.turnId ?? randomUUID();
  const files: RunInput["files"] = [...(options.files ?? [])];
  if (options.document) {
    const data = Buffer.from(options.document);
    const file = await saveChatFileForUser({
      ...owner,
      data,
      file: {
        name: "internal-notes.txt",
        id: randomUUID(),
        mediaType: "text/plain",
        text: options.document,
        size: data.length,
      },
    });
    files.push(file!);
  }
  const input: RunInput = {
    text,
    files,
    budgetMinutes: options.budgetMinutes ?? 30,
    ...(options.compute ? { compute: true } : {}),
    ...(options.calendar ? { calendar: options.calendar } : {}),
    ...(options.focusContractId
      ? { focusContractId: options.focusContractId }
      : {}),
  };
  // Claims charge the owner's daily task bucket; the run's share is the rise from here.
  const bucket = "tasks:" + admissionLimits(owner.userId).principal;
  const daily = async () =>
    (await db().query<{ n: number }>(DAILY, [bucket])).rows[0]!.n;
  const dailyBefore = await daily();
  const result = options.accepted ?? (await acceptRun(owner, turnId, input));
  if (!("id" in result)) throw Error("unexpected replay");
  const { id } = result;
  const register = async () => {
    const dispatch = (await claimDispatches(id))[0]!;
    const worker = { ...dispatch, workflowId: randomUUID() };
    expect(await confirmDispatch(worker)).toBe(true);
    return worker;
  };
  let worker: WorkerIdentity = await register();
  async function load() {
    const run = await loadWorkerRun(worker);
    if (!run) throw new Error("Expected a live run");
    return run;
  }
  let arm = options.arm;
  const recorder = options.recorder;
  const steps = typeof script === "function" ? null : script;
  const prompts: string[] = [];
  const reviews: string[] = [];
  const tools: string[][] = [];
  const calls: ScriptedCall[] = [];
  const labels: string[] = [];
  const rounds = { 1: 0, 2: 0 };
  const unexpectedChildren: string[] = [];
  // The advance being recorded: its stage's receipt, researchers' calls and requests.
  let open: {
    receipt?: unknown;
    children: Set<1 | 2>;
    fetches: number;
  } | null = null;

  const respond = async (step: Reply, run: RunRow, prompt: string) =>
    typeof step === "function" ? step(run, prompt) : step;
  // What a parent decision sees (A9): goal, captures, current drafts and a delegation report.
  async function parentState(run: RunRow): Promise<ParentState> {
    const [sources, drafts, actions] = await Promise.all([
      readSources(run),
      latestDrafts(run),
      getActions(run),
    ]);
    const latest = actions.at(-1)?.batch;
    return {
      goalVersion: run.goalVersion,
      captures: sources.map(({ url, status }) => ({ url, status })),
      drafts: drafts
        .filter((draft) => !run.work.discardedDrafts?.includes(draft.id))
        .map((draft) => draft.name),
      delegationReport: actions.some(
        (action) =>
          action.batch === latest &&
          action.tool === "delegate_research" &&
          (action.state === "succeeded" || action.state === "failed"),
      ),
    };
  }

  const model = new MockLanguageModelV4({
    doGenerate: async (args) => {
      if (options.timed)
        await sleep(TIMED_CALL_MS, undefined, { signal: args.abortSignal });
      const run = await load();
      const names = args.tools?.map((t) => t.name) ?? [];
      const prompt = JSON.stringify(args.prompt);
      const role = modelRole(args);
      let output: Output;
      let label: string | undefined;
      let round: number | undefined;
      if (role === "reviewer") {
        tools.push(names);
        reviews.push(prompt);
        const ids = (await readSources(run))
          .filter((s) => s.status === 200)
          .map((s) => s.id);
        output = options.review
          ? await options.review(reviews.length - 1, run, prompt)
          : [
              {
                name: "submit_review",
                input: {
                  items: run.work.requirements.map((r) => ({
                    requirementId: r.id,
                    status: "passed",
                    feedback:
                      "The outcome matches this requested item and its evidence.",
                    sourceIds: ids,
                  })),
                },
              },
            ];
      } else if (role === "parent") {
        tools.push(names);
        prompts.push(prompt);
        if (steps || recorder) {
          label = parentLabel(await parentState(run), labels);
          labels.push(label);
        }
        if (typeof script === "function")
          output = await script(prompts.length - 1, run, prompt);
        else {
          const step = script.find((s) => s.label === label);
          if (!step) throw Error(`No parent step is labelled ${label}`);
          output = await respond(step.reply, run, prompt);
        }
      } else {
        const ordinal = role === "child1" ? 1 : 2;
        rounds[ordinal] += 1;
        round = rounds[ordinal];
        const step = options.children?.[ordinal]?.[round - 1];
        if (step === undefined) {
          unexpectedChildren.push(
            `child ${ordinal} unexpected: round ${round}`,
          );
          throw Error(`No step for researcher ${ordinal}, round ${round}`);
        }
        output = await respond(step, run, prompt);
        open?.children.add(ordinal);
      }
      const { inTokens, outTokens } = proxyTokens(args, output);
      calls.push({
        role,
        ...(label === undefined ? {} : { label }),
        ...(round === undefined ? {} : { round }),
        tools: names,
        prompt,
        toolDefinitions: JSON.stringify(args.tools ?? []),
        callOptions: callSettings(args),
        inTokens,
        outTokens,
      });
      if (open)
        recorder?.call({
          role,
          inTokens,
          outTokens,
          ...(label === undefined ? {} : { label }),
        });
      return {
        content:
          typeof output === "string"
            ? [{ type: "text", text: output }]
            : output.map((call) => ({
                type: "tool-call" as const,
                toolName: call.name,
                toolCallId: "call-" + randomUUID(),
                input: JSON.stringify(call.input),
              })),
        finishReason: {
          unified: typeof output === "string" ? "stop" : "tool-calls",
          raw: undefined,
        },
        warnings: [],
        usage:
          options.usage === "proxy" ? proxyUsage(inTokens, outTokens) : usage,
      };
    },
  });
  const candidate = (primary: boolean): ChatProviderCandidate => ({
    kind: "language-model",
    model: "stub",
    provider: primary ? "failed-primary" : "scripted",
    languageModel: primary
      ? new MockLanguageModelV4({
          doGenerate: async () => {
            throw Error("PRIVATE-SYNTHETIC-PROVIDER-DETAIL");
          },
        })
      : model,
  });
  const providers = [
    ...(options.fallback ? [candidate(true)] : []),
    candidate(false),
  ];
  // The worker's services type gains `checkpoint` with the lease core; until then it is extra data.
  const checkpoint: Checkpoint | undefined =
    options.checkpoint || recorder
      ? async (point) => {
          if (point === "stage-saved" && open && open.receipt === undefined)
            open.receipt =
              (await db().query<{ receipt: unknown }>(STAGE_RECEIPT, [id]))
                .rows[0]?.receipt ?? undefined;
          await options.checkpoint?.(point);
        }
      : undefined;
  const services: TaskServices & { checkpoint?: Checkpoint } = {
    providers,
    ...(checkpoint ? { checkpoint } : {}),
  };

  async function recordedAdvance(recorder: Recorder) {
    // kill() may register a replacement while this advance still runs as the old worker.
    const identity = worker;
    const before = await loadWorkerRun(identity);
    // The receipt a delegation stage is planned from; a delegation's first stage has none yet.
    const saved =
      before?.work.next === "act"
        ? ((await db().query<{ receipt: unknown }>(SAVED_RECEIPT, [id])).rows[0]
            ?.receipt ?? null)
        : null;
    recorder.begin();
    const current: NonNullable<typeof open> = {
      children: new Set(),
      fetches: 0,
    };
    open = current;
    let observing = false;
    let result: AdvanceResult | undefined;
    try {
      options.web?.observe((url) => {
        current.fetches += 1;
        return recorder.fetch("parent", url);
      });
      observing = true;
      result = await advanceTask(identity, services);
      return result;
    } finally {
      if (observing) options.web?.observe(null);
      open = null;
      const claims = before
        ? (await db().query<Claim>(CLAIMS, [id, before.generation])).rows
        : [];
      const claim = claims[0];
      const groupSize =
        claim?.operation === "read" && claim.actionId === null
          ? claimedUnits(claim)
          : 0;
      const delegation = claims.find((c) => c.tool === "delegate_research");
      // The receipt this stage started from: read at "stage-saved", or left behind by a lost stage.
      const started =
        current.receipt ??
        (inflightOf(delegation?.receipt) === undefined
          ? undefined
          : delegation!.receipt);
      const inflight = inflightOf(started);
      // Without a recorded inflight, the stage is what the advance did.
      const researcher = [...current.children][0];
      const stage: DelegationStage | null = delegation
        ? (delegationStage(inflight) ??
          (researcher === 1
            ? "decide-1"
            : researcher === 2
              ? "decide-2"
              : current.fetches
                ? "wave"
                : "report"))
        : null;
      if (before && (groupSize > 0 || stage)) {
        const { n } = (
          await db().query<{ n: number }>(COMMITS, [
            id,
            before.lastSeq,
            before.version,
          ])
        ).rows[0]!;
        for (let i = 0; i < n; i++) recorder.commit();
      }
      recorder.end({
        next: before?.work.next ?? null,
        operation: claim?.operation ?? null,
        units: claims.reduce((sum, c) => sum + claimedUnits(c), 0),
        groupSize,
        stage,
        result: result?.state ?? "advance",
      });
      // Requests of a delegation's stage belong to the researchers that planned them. The stage's
      // own receipt is exact; the one saved before it plans every stage but a delegation's first.
      // A deleted run's claims go with it, so its stage is not recorded, but the receipt
      // `snapshotStage` took before the deletion still charges its requests.
      if (delegation || current.receipt !== undefined) {
        const planned = started ?? saved;
        for (const fetch of recorder.advances.at(-1)!.fetches)
          fetch.actor = plannedResearcher(fetch.url, planned);
      }
    }
  }
  const advance = () =>
    inArm(arm, () =>
      recorder ? recordedAdvance(recorder) : advanceTask(worker, services),
    );
  async function advanceMany(n: number) {
    for (let i = 0; i < n; i++)
      expect(await advance()).toEqual({ state: "advance" });
  }
  async function restart() {
    const previous = worker;
    await db().query(EXPIRE_LEASE, [id]);
    worker = await register();
    expect(await inArm(arm, () => advanceTask(previous, services))).toEqual({
      state: "done",
    });
  }
  async function footprint() {
    return (await db().query<Record<string, unknown>>(FOOTPRINT, [id]))
      .rows[0]!;
  }
  /**
   * Kill the worker running `running` (from `advance()`) while its reads are in flight (A11):
   * expire its lease, register a replacement worker for later advances, then release every held
   * read so the old worker tries to commit. Its late writes must be refused.
   */
  const kill = (running: Promise<AdvanceResult>) =>
    inArm(arm, async (): Promise<Killed> => {
      const inFlight = options.web?.inFlight() ?? 0;
      const held = options.web?.held() ?? 0;
      const previous = worker;
      await db().query(EXPIRE_LEASE, [id]);
      worker = await register();
      const before = await footprint();
      options.web?.release();
      let late: AdvanceResult | Error;
      try {
        late = await running;
      } catch (error) {
        late = error instanceof Error ? error : new Error(String(error));
      }
      const after = await footprint();
      const writes = Object.keys(before).filter(
        (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]),
      );
      if (recorder && !(late instanceof Error) && late.state === "sleep")
        recorder.sleep(late.delayMs, "restart");
      return {
        previous,
        inFlight,
        held,
        late,
        writes,
        refused: writes.length === 0,
      };
    });
  const turn = () => getChatTurnByTurnId(owner.userId, owner.threadId, turnId);
  const snapshot = () => getRunSnapshot(owner.userId, id);
  const command = async (action: RunCommand, expectedVersion?: number) =>
    submitCommand(owner.userId, id, {
      commandId: randomUUID(),
      action,
      expectedVersion: expectedVersion ?? (await load()).version,
    });
  /**
   * Resolves with the run's captures once it holds `count` while `running` (from `advance()`) is
   * still pending. A group or a delegation wave commits the reads ahead of a held one in the same
   * advance, behind the gate, so a test that acts during a held read waits for them first. Rejects
   * when the advance settles first or after `timeoutMs`.
   */
  async function untilCaptures(
    running: Promise<AdvanceResult>,
    count: number,
    timeoutMs = 10_000,
  ) {
    let settled = false;
    void running.then(
      () => (settled = true),
      () => (settled = true),
    );
    const started = performance.now();
    for (;;) {
      const ended = settled;
      const { n } = (await db().query<{ n: number }>(CAPTURES, [id])).rows[0]!;
      if (n >= count) return n;
      if (ended)
        throw new Error(`The advance ended with ${n} of ${count} captures.`);
      if (performance.now() - started > timeoutMs)
        throw new Error(
          `The run held ${n} of ${count} captures after ${timeoutMs} ms.`,
        );
      await sleep(5);
    }
  }
  /**
   * Record the receipt of the delegation stage the running advance is in, as its latest commit
   * wrote it, so the stage's requests are charged to the researchers that planned them even if the
   * run is deleted before the stage saves. Returns that receipt, or null when no delegation stage
   * is in flight.
   */
  async function snapshotStage() {
    const receipt =
      (await db().query<{ receipt: unknown }>(STAGE_RECEIPT, [id])).rows[0]
        ?.receipt ?? null;
    if (receipt !== null && open && open.receipt === undefined)
      open.receipt = receipt;
    return receipt;
  }
  /** Make a waiting run due now: its wake time and every stored retry time. */
  async function wake() {
    await db().query("UPDATE chat_runs SET next_wake_at=now() WHERE id=$1", [
      id,
    ]);
    await db().query(CLEAR_RETRIES, [id]);
  }
  /** Unexpected, duplicate and unused scripted steps. */
  function problems() {
    const list = steps
      ? labelProblems(steps, labels).map((problem) => `parent ${problem}`)
      : [];
    list.push(...unexpectedChildren);
    for (const ordinal of [1, 2] as const)
      for (
        let round = rounds[ordinal] + 1;
        round <= (options.children?.[ordinal]?.length ?? 0);
        round++
      )
        list.push(`child ${ordinal} unused: round ${round}`);
    return list;
  }
  const checkScript = () => expect(problems(), "scripted steps").toEqual([]);
  /** Parent labels in the order they were used, marked as the declared research steps were. */
  const consumed = (): LabelStep[] =>
    labels.map((label) =>
      steps?.find((step) => step.label === label)?.research
        ? { label, research: true }
        : { label },
    );
  /** The run's production ledger, for a trace's outcome. */
  async function ledger() {
    const run = (
      await db().query<{
        status: RunStatus;
        goalVersion: number;
        usage: Record<string, number>;
      }>(
        `SELECT status, goal_version AS "goalVersion", usage_json AS usage FROM chat_runs WHERE id=$1`,
        [id],
      )
    ).rows[0]!;
    const attempts = (
      await db().query<AttemptRow>(
        `SELECT operation, outcome,
           coalesce((coalesce(charged,reservation)->>'attempts')::integer,0) AS units
         FROM chat_run_attempts WHERE run_id=$1 ORDER BY generation`,
        [id],
      )
    ).rows;
    return {
      ...run,
      attempts,
      dailyOperations: (await daily()) - dailyBefore,
    };
  }
  const drain = (limit = 35) =>
    inArm(arm, async () => {
      const started = performance.now();
      for (let i = 0; i < limit; i++) {
        const step = await advance();
        if (step.state === "done") {
          if (steps || options.children) checkScript();
          return { advances: i + 1, wallMs: performance.now() - started };
        }
        if (step.state === "sleep") {
          recorder?.sleep(step.delayMs);
          const run = await load();
          expect(
            run.status,
            JSON.stringify({
              next: run.work.next,
              message: run.message,
              delay: step.delayMs,
              lease: run.leaseLive,
              wake: run.wakeInMs,
              generation: run.generation,
              status: run.status,
              version: run.version,
            }),
          ).toBe("waiting");
          if (options.timed) await sleep(step.delayMs);
          else await wake();
        }
      }
      const unmet = problems();
      throw Error(
        "The task did not finish in the expected number of steps." +
          (unmet.length ? ` Scripted steps: ${unmet.join("; ")}` : ""),
      );
    });
  return {
    ...owner,
    id,
    input,
    turnId,
    load,
    turn,
    snapshot,
    advance,
    advanceMany,
    restart,
    kill,
    drain,
    wake,
    untilCaptures,
    snapshotStage,
    command,
    ledger,
    problems,
    checkScript,
    consumed,
    /** Later scripted calls load the run as this worker. For harnesses that move the run themselves. */
    follow(identity: WorkerIdentity) {
      worker = identity;
    },
    /** Later advances run with this arm's switches. */
    setArm(next: Arm | undefined) {
      arm = next;
    },
    get arm() {
      return arm;
    },
    model,
    providers,
    services,
    recorder,
    web: options.web,
    prompts,
    reviews,
    tools,
    calls,
  };
}
