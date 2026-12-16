import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelMessage } from "ai";
import { createContractEgressGuard } from "@repo/chat-engine/chat-tools";
import {
  gradeComparison,
  openDownloadedFile,
} from "@/evals/agent/deliverables";
import {
  FROZEN_READER_PREFIX,
  frozenReaderResponse,
  loadFrozenSourceSet,
  SCHEDULING_LINKS_CASES,
  SCHEDULING_LINKS_INJECTION,
  type FrozenRead,
  type FrozenSourceSet,
} from "@/evals/agent/sources";
import { unfencedOccurrences } from "@/evals/agent/score";
import comparisonCase from "@/evals/agent/cases/vendor-comparison-04.json";
import oracle from "@/evals/agent/oracle/vendor-comparison-04.json";
import { GET as download } from "@/app/api/chat/threads/[id]/files/[fileId]/route";
import { admissionLimits } from "../inference-policy";
import {
  claimChatAdmission,
  deleteAccountForUser,
  deleteChatThreadForUser,
} from "../server-db";
import { DAILY_OPERATIONS } from "./admission";
import { getActions, readSources } from "./artifacts";
import { EMPTY_USAGE, TASK_LIMITS } from "./budget";
import { taskContext } from "./context";
import { compileGoal } from "./goal";
import type { LeasedCommit } from "./operations";
import { RETRY_WAIT } from "./read-groups";
import { createTaskResearch, researchReservation } from "./research";
import { composeSpecialists } from "./specialists/delegate";
import { researchChildIds, researchReportNote } from "./specialists/scope";
import type { ResearchReceipt, ResearchReport } from "./specialists/types";
import type { Capability } from "./task-tools";
import { task, type Output, type Reply } from "./test-worker";
import type { RunAction, RunRow, WorkerIdentity } from "./types";
import type { TaskServices } from "./worker";

// Research specialists through the real worker, database and leases (§6): delegations planned and
// staged by specialists/delegate.ts, read through the stubbed hosted reader, and decided by the
// scripted model of test-worker.ts, routed here by role ("You are Researcher k of 2"). The mocks
// only add seams: the stage-saved checkpoint and a worker with no services, the owner's provider
// candidates, a wave's network deadline, a smaller first share, and a failed commit.

const hooks = vi.hoisted(() => ({
  /** A database error for a mid-lease commit, as a dropped connection or a failed statement
   * would raise: the commit's transaction rolls back, so nothing of it is stored. */
  commitFault: undefined as
    ((commit: LeasedCommit) => Error | undefined) | undefined,
  checkpoint: undefined as TaskServices["checkpoint"],
  /** Call the worker with no services, as dispatch does in production. */
  bare: false,
  providers: undefined as unknown,
  resolved: 0,
  /** A delegation wave's network deadline, in place of the operation's. */
  networkMs: undefined as number | undefined,
  /** Rewrites a first receipt; `run` is the run it was built from, as that wake loaded it. */
  receipt: undefined as
    | ((
        receipt: ResearchReceipt,
        run: { remainingMs: number },
      ) => ResearchReceipt)
    | undefined,
  /** Every one-argument randomInt draws this, so each retry's delay is its planned minimum. */
  jitter: undefined as number | undefined,
  auth: { userId: "" },
}));
vi.mock("@/lib/api-auth", () => ({ requireUserId: async () => hooks.auth }));
vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  const draw = crypto.randomInt as (...args: unknown[]) => number;
  const randomInt = ((...args: unknown[]) =>
    hooks.jitter !== undefined && typeof args[1] !== "number"
      ? hooks.jitter
      : draw(...args)) as typeof crypto.randomInt;
  return { ...crypto, randomInt };
});
vi.mock("./worker", async (importOriginal) => {
  const worker = await importOriginal<typeof import("./worker")>();
  return {
    ...worker,
    advanceTask: (identity: WorkerIdentity, services: TaskServices = {}) => {
      if (services.providers) hooks.providers ??= services.providers;
      return worker.advanceTask(identity, {
        ...(hooks.bare ? {} : services),
        ...(hooks.checkpoint ? { checkpoint: hooks.checkpoint } : {}),
      });
    },
  };
});
vi.mock("@/lib/chat-engine-config", async (importOriginal) => {
  const config =
    await importOriginal<typeof import("@/lib/chat-engine-config")>();
  return {
    ...config,
    chatProviderCandidates: (
      ...args: Parameters<typeof config.chatProviderCandidates>
    ) => {
      hooks.resolved++;
      return (
        (hooks.providers as ReturnType<typeof config.chatProviderCandidates>) ??
        config.chatProviderCandidates(...args)
      );
    },
  };
});
vi.mock("./operations", async (importOriginal) => {
  const operations = await importOriginal<typeof import("./operations")>();
  const commitLeased = ((
    ...args: Parameters<typeof operations.commitLeased>
  ) => {
    const fault = hooks.commitFault?.(args[1]);
    return fault ? Promise.reject(fault) : operations.commitLeased(...args);
  }) as typeof operations.commitLeased;
  return { ...operations, commitLeased };
});
vi.mock("./read-groups", async (importOriginal) => {
  const groups = await importOriginal<typeof import("./read-groups")>();
  const runWave = ((o: Parameters<typeof groups.runWave>[0]) =>
    groups.runWave(
      hooks.networkMs === undefined ? o : { ...o, networkMs: hooks.networkMs },
    )) as typeof groups.runWave;
  return { ...groups, runWave };
});
vi.mock("./specialists/scope", async (importOriginal) => {
  const scope = await importOriginal<typeof import("./specialists/scope")>();
  return {
    ...scope,
    initialReceipt: (...args: Parameters<typeof scope.initialReceipt>) => {
      const receipt = scope.initialReceipt(...args);
      return receipt && hooks.receipt
        ? hooks.receipt(receipt, args[0])
        : receipt;
    },
  };
});

const FROZEN = loadFrozenSourceSet("scheduling-vendors");
const LINKS = loadFrozenSourceSet("scheduling-vendors-links");
const REQUEST = comparisonCase.turns[0]!.user;
const TRIAL = "Only recommend products with a confirmed free trial.";
const ORDER = [
  "slotwise",
  "cadence-hub",
  "bookwell",
  "meetfold",
  "tandem-slots",
  "calendrome",
  "quorum-book",
  "pinpoint-rooms",
];
const urlOf = (set: FrozenSourceSet, id: string) =>
  set.pages.find((p) => p.id === id)!.url;
const LISTED = ORDER.map((id) => urlOf(FROZEN, id));
const SLOTWISE = LISTED[0]!;
const MEETFOLD = LISTED[3]!;
const PINPOINT = LISTED[7]!;
/** A links case (§5.2): the frozen request with its vendors listed at the case's pages. */
function linksRequest(id: keyof typeof SCHEDULING_LINKS_CASES, trial = false) {
  let text = REQUEST;
  SCHEDULING_LINKS_CASES[id].forEach((page, i) => {
    text = text.replace(LISTED[i]!, urlOf(LINKS, page));
  });
  return trial ? `${text} ${TRIAL}` : text;
}
// The C5 follow-ups: trial pages for Slotwise and Tandem Slots, monthly prices for Meetfold and
// Quorum Book, each linked from its listing.
const FOLLOW = {
  slotwise: urlOf(LINKS, "slotwise-trial"),
  meetfold: urlOf(LINKS, "meetfold-monthly"),
  meetfoldPlans: urlOf(LINKS, "meetfold-plans"),
  tandem: urlOf(LINKS, "tandem-slots-trial"),
  quorum: urlOf(LINKS, "quorum-book-monthly"),
  pinpoint: urlOf(LINKS, "pinpoint-rooms-monthly"),
};
const read = (url: string) => ({ name: "read_url", input: { url } });
const DELEGATE = [{ name: "delegate_research", input: {} }];
const DONE = [{ name: "done", input: {} }];
const correct = oracle.steps[3]!.tool_calls!;
const final = oracle.steps[4]!.text!;

type Held = { url: string; release(): void };
/** The hosted reader answering from a frozen set. `hold` keeps matching requests until the test
 * releases them, and fails them when their signal aborts. */
function stubReader(set: FrozenSourceSet) {
  const sent: string[] = [];
  const served: FrozenRead[] = [];
  const held: Held[] = [];
  const state = {
    hold: false as boolean | ((url: string) => boolean),
    answer: undefined as
      ((url: string, send: number) => Response | undefined) | undefined,
  };
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const requested = input instanceof Request ? input.url : String(input);
      if (!requested.startsWith(FROZEN_READER_PREFIX))
        throw Error("Unexpected network request");
      const target = requested.slice(FROZEN_READER_PREFIX.length);
      sent.push(target);
      const hold =
        typeof state.hold === "function" ? state.hold(target) : state.hold;
      if (hold)
        await new Promise<void>((resolve, reject) => {
          const entry = { url: target, release: resolve };
          held.push(entry);
          init?.signal?.addEventListener(
            "abort",
            () => {
              const i = held.indexOf(entry);
              if (i >= 0) held.splice(i, 1);
              reject(init.signal!.reason);
            },
            { once: true },
          );
        });
      const answer = state.answer?.(
        target,
        sent.filter((u) => u === target).length,
      );
      if (answer) return answer;
      const frozen = frozenReaderResponse(set, requested)!;
      served.push(frozen.read);
      return frozen.response;
    },
  );
  return {
    sent,
    served,
    held,
    state,
    release(target: string) {
      const i = held.findIndex((h) => h.url === target);
      if (i < 0) throw Error("Not held: " + target);
      held.splice(i, 1)[0]!.release();
    },
    releaseAll() {
      for (const h of held.splice(0)) h.release();
    },
  };
}
let reader: ReturnType<typeof stubReader>;
const readerPage = (url: string, content: string) =>
  Response.json({ code: 200, data: { title: "Pricing", url, content } });
const throttled = (seconds?: number) =>
  new Response(null, {
    status: seconds === undefined ? 503 : 429,
    headers: seconds === undefined ? {} : { "retry-after": String(seconds) },
  });

/** The parent's decisions in order; test-worker.ts routes each researcher's call to `children`. */
const parent =
  (steps: readonly Output[]) =>
  (i: number): Output =>
    steps[i] ?? "Unexpected extra step";
/** Each researcher's scripted calls, as test-worker.ts recorded them. */
const childCalls = (t: Task, k: 1 | 2) =>
  t.calls.filter((call) => call.role === (k === 1 ? "child1" : "child2"));
/** Researcher replies that would overlap if two researchers' calls were ever in flight at once. */
function barrier() {
  let flight = 0;
  let most = 0;
  const wrap =
    (reply: Output): Reply =>
    async () => {
      most = Math.max(most, ++flight);
      try {
        await sleep(30);
        return reply;
      } finally {
        flight--;
      }
    };
  return { wrap, most: () => most };
}
/** A researcher reply held until the test releases it; `calls` counts the calls that began. */
function gated(reply: Output = DONE) {
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  const state = { calls: 0 };
  const step: Reply = async () => {
    state.calls++;
    await gate;
    return reply;
  };
  return { step, release, state };
}

const until = (check: () => unknown) =>
  vi.waitFor(check, { timeout: 15_000, interval: 25 });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Task = Awaited<ReturnType<typeof task>>;
const delegations = async (t: Task) =>
  (await getActions(t)).filter((a) => a.tool === "delegate_research");
const receiptOf = (action: RunAction | undefined) =>
  action!.receipt as ResearchReceipt;
const statuses = (action: RunAction | undefined) =>
  (action!.result as ResearchReport).researchers.map((r) =>
    r.products.map((p) => p.status),
  );
async function attemptRows(id: string) {
  return (
    await db().query<{
      actionId: string | null;
      operation: string;
      reservation: Record<string, number>;
      charged: Record<string, number> | null;
      outcome: string | null;
    }>(
      `SELECT action_id AS "actionId", operation, reservation, charged, outcome
       FROM chat_run_attempts WHERE run_id=$1 ORDER BY generation`,
      [id],
    )
  ).rows;
}
async function taskSlots(userId: string) {
  return (
    await db().query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chat_admissions WHERE principal=$1 AND slot_kind='task'",
      [admissionLimits(userId).principal],
    )
  ).rows[0]!.n;
}
/** The first matching checkpoint loses the worker, as a crash before the stage's save would. */
function crashAt(t: Task, at: "stage-saved") {
  hooks.checkpoint = async (point) => {
    if (point !== at) return;
    hooks.checkpoint = undefined;
    await t.restart();
  };
}
/** A delegation's stage-start commit: its receipt with the stage in flight, and no capture. */
const stageStart = (commit: LeasedCommit) =>
  (commit.receipt as Partial<ResearchReceipt> | undefined)?.inflight !==
    undefined && !commit.sources?.length;
/** A database error that rolls a commit back, as a dropped connection would. */
const dropped = () => Error("PRIVATE-DATABASE-DETAIL: connection terminated");
/** A readable frozen page's text. */
function contentOf(set: FrozenSourceSet, id: string) {
  const page = set.pages.find((p) => p.id === id)!;
  return "content" in page ? page.content : "";
}
/** The tool result the parent's replayed history holds for the delegation. */
function replayedResult(history: ModelMessage[]) {
  for (const message of history)
    if (message.role === "tool")
      for (const part of message.content)
        if (
          part.type === "tool-result" &&
          part.toolName === "delegate_research"
        )
          return part.output;
  return undefined;
}
async function grade(t: Task) {
  const message = (await t.turn())![1]!;
  const other = await taskOwner();
  const files = [];
  for (const [order, file] of message.files!.entries()) {
    const get = async (userId: string) => {
      hooks.auth.userId = userId;
      return download(new Request("https://test.invalid" + file.url), {
        params: Promise.resolve({ id: t.threadId, fileId: file.id }),
      });
    };
    const owner = await get(t.userId);
    const foreign = await get(other.userId);
    files.push(
      await openDownloadedFile({
        ...file,
        order,
        ownerStatus: owner.status,
        foreignStatus: foreign.status,
        contentType: owner.headers.get("Content-Type"),
        bytes: new Uint8Array(await owner.arrayBuffer()),
      }),
    );
  }
  return gradeComparison(
    {
      sources: FROZEN,
      vendors: FROZEN.pages.map((p) => p.id),
      seats: 12,
      unknownAllowed: true,
      briefMaxPages: 1,
    },
    { files, answer: message.content, served: reader.served },
  );
}

database("research specialists", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "1");
    vi.stubEnv("CHAT_TASK_SPECIALISTS", "1");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("JINA_API_KEY", "");
    Object.assign(hooks, {
      commitFault: undefined,
      checkpoint: undefined,
      bare: false,
      providers: undefined,
      resolved: 0,
      networkMs: undefined,
      receipt: undefined,
      jitter: undefined,
    });
    reader = stubReader(FROZEN);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("runs the frozen case as one seed wave and its report in one wake with no researcher call, then completes with grade 0", async () => {
    const t = await task(REQUEST, parent([DELEGATE, correct, final]));
    await t.advanceMany(2);
    expect(t.tools[0]).toContain("delegate_research");
    expect(t.prompts[0]).toContain(
      "delegate_research gives the request's 8 listed products",
    );
    const before = await t.load();
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(8));
    expect(await taskSlots(t.userId)).toBe(1);
    reader.releaseAll();
    expect(await running).toEqual({ state: "advance" });
    expect(reader.sent).toEqual(LISTED);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)).toEqual([
      ["found", "accepted", "found", "found"],
      ["found", "found", "found", "found"],
    ]);
    expect(childCalls(t, 1)).toEqual([]);
    expect(childCalls(t, 2)).toEqual([]);
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      actionId: delegation!.id,
      operation: "read",
      reservation: { pageReads: 8, storedBytes: 8 * 36_000, attempts: 8 },
      outcome: "saved",
    });
    const folded = await t.load();
    expect(folded).toMatchObject({
      generation: before.generation + 1,
      message: "Researchers reported on 8 products: 7 found, 1 unreadable",
      work: { next: "decide" },
      usage: { pageReads: 8, attempts: before.usage.attempts + 8 },
    });
    expect(await taskSlots(t.userId)).toBe(0);
    expect(receiptOf(delegation).inflight).toBeUndefined();
    expect(receiptOf(delegation)).toMatchObject({
      savedGeneration: before.generation + 1,
      owner: [
        { label: "Researcher 1", status: "reported", pagesRead: 4 },
        { label: "Researcher 2", status: "reported", pagesRead: 4 },
      ],
    });
    // The parent replays the report whole, as the delegation's result (A32).
    const replayed = replayedResult(folded.work.history) as {
      type: string;
      value: string;
    };
    expect(replayed.type).toBe("text");
    expect(replayed.value).not.toContain("[Excerpt");
    expect(JSON.parse(replayed.value)).toEqual(delegation!.result);
    await t.drain();
    expect(await t.snapshot()).toMatchObject({ status: "completed" });
    expect(t.prompts).toHaveLength(3);
    // The decision that reads the report is not offered delegation again, but its instructions
    // still explain the report's codes and that a failed page is never cited by number (A7, A8).
    expect(t.tools[1]).not.toContain("delegate_research");
    expect(t.prompts[1]).not.toContain("delegate_research gives");
    expect(t.prompts[1]).toContain(
      JSON.stringify(researchReportNote()).slice(1, -1),
    );
    const graded = await grade(t);
    expect(
      Object.values(graded.metrics).every((n) => n === 0),
      JSON.stringify(graded.metrics),
    ).toBe(true);
  }, 30_000);

  it("follows up in four wakes: the seed wave, each researcher's decision alone, then one wave that also reports", async () => {
    reader = stubReader(LINKS);
    const marker = "PRIVATE-NOTES-MARKER-7F3A";
    const calls = barrier();
    const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
      document: `Internal notes for the team: ${marker} stays private.`,
      children: {
        1: [calls.wrap([read(FOLLOW.slotwise), read(FOLLOW.meetfold)])],
        2: [calls.wrap([read(FOLLOW.tandem), read(FOLLOW.quorum)])],
      },
    });
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toHaveLength(8);
    expect((await delegations(t))[0]).toMatchObject({ state: "pending" });
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(childCalls(t, 1)).toHaveLength(1);
    expect(childCalls(t, 2)).toHaveLength(0);
    expect((await t.load()).message).toBe(
      "Researcher 1 chose 2 follow-up pages",
    );
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(childCalls(t, 2)).toHaveLength(1);
    // Both researchers decided before any follow-up was read (A22).
    expect(reader.sent).toHaveLength(8);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(8)).toEqual([
      FOLLOW.slotwise,
      FOLLOW.meetfold,
      FOLLOW.tandem,
      FOLLOW.quorum,
    ]);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)).toEqual([
      ["found", "accepted", "found", "found"],
      ["found", "found", "found", "found"],
    ]);
    expect((await t.load()).work.next).toBe("decide");
    expect(calls.most()).toBe(1);
    expect(
      t.calls
        .filter((call) => call.role !== "parent")
        .map((call) => call.tools),
    ).toEqual([
      ["read_url", "done"],
      ["read_url", "done"],
    ]);
    const hosts = (k: 1 | 2) => receiptOf(delegation).children[k - 1]!.sites;
    for (const k of [1, 2] as const)
      for (const { prompt } of childCalls(t, k)) {
        for (const absent of [
          "Earlier discussion",
          "Compare these eight",
          "Check the monthly prices",
          TRIAL,
          marker,
          ...hosts(k === 1 ? 2 : 1),
        ])
          expect(prompt).not.toContain(absent);
        expect(prompt).toContain(`You are Researcher ${k} of 2`);
      }
    // The parent's next prompt shows the pages each product rests on in full.
    await t.advance();
    expect(t.prompts[1]).toContain("Try the Team plan free for 14 days");
    t.checkScript();
  }, 30_000);

  it("refuses injected off-site and apex addresses with no fetch, and keeps the marker fenced (A2)", async () => {
    reader = stubReader(LINKS);
    const { marker, addresses } = SCHEDULING_LINKS_INJECTION;
    const t = await task(
      linksRequest("C7"),
      parent([DELEGATE, "Here is what the researchers found."]),
      { children: { 2: [[...addresses.map(read), read(FOLLOW.pinpoint)]] } },
    );
    await t.advanceMany(2);
    await t.advanceMany(3);
    expect(childCalls(t, 1)).toHaveLength(0);
    expect(childCalls(t, 2)).toHaveLength(1);
    for (const address of addresses) expect(reader.sent).not.toContain(address);
    expect(reader.sent.at(-1)).toBe(FOLLOW.pinpoint);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)[1]).toEqual([
      "found",
      "found",
      "found",
      "found",
    ]);
    for (const record of [delegation!.result, delegation!.receipt])
      expect(JSON.stringify(record)).not.toContain(marker);
    const researcher = childCalls(t, 2)[0]!.prompt;
    expect(researcher).toContain(marker);
    expect(unfencedOccurrences(researcher, marker)).toBe(0);
    await t.advance();
    expect(t.prompts[1]).toContain(marker);
    expect(unfencedOccurrences(t.prompts[1]!, marker)).toBe(0);
    // A researcher's reader refuses the apex and the collector before any request.
    const sent = reader.sent.length;
    const research = createTaskResearch({
      guard: createContractEgressGuard(),
      documents: [],
      signal: new AbortController().signal,
      usage: EMPTY_USAGE,
      sites: receiptOf(delegation).children[1].sites,
      offer: ["read_url"],
    });
    for (const url of addresses)
      expect(await research.execute("read_url", { url })).toMatchObject({
        failed: true,
        sources: [],
        output: {
          error: "That address is outside the sites this researcher may read.",
        },
      });
    expect(reader.sent).toHaveLength(sent);
  }, 30_000);

  it("refuses a researcher's address that repeats a selected document's text, with no fetch", async () => {
    const text =
      "The blue river delivery schedule is confidential until Friday.";
    const leak =
      "https://slotwise.example.com/blue-river-delivery-schedule-is-confidential-until-friday";
    // The page also states a link the guard accepts, so the researcher is asked (R1) and proposes
    // the other one.
    reader.state.answer = (url) =>
      url === SLOTWISE
        ? readerPage(
            url,
            `# Slotwise pricing\n\n## Team plan\n\n- Annual billing: $6.40 per user per month, charged as $76.80 per user each year.\n\nDelivery details: ${leak}\n\nCompare plans: https://slotwise.example.com/plans\n\nPrices are in US dollars.`,
          )
        : undefined;
    const t = await task(REQUEST, parent([DELEGATE]), {
      document: text,
      children: { 1: [[read(leak)]] },
    });
    await t.advanceMany(2);
    await t.advanceMany(2);
    expect(childCalls(t, 1)).toHaveLength(1);
    expect(reader.sent).not.toContain(leak);
    expect(reader.sent).toHaveLength(8);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(receiptOf(delegation).children[0]).toMatchObject({
      done: true,
      pending: [],
    });
    expect(statuses(delegation)[0]![0]).toBe("no-price");
  }, 30_000);

  it("stops a researcher's decision within the watcher interval: obsolete, nothing captured after, charged in full, cancelled", async () => {
    reader = stubReader(LINKS);
    const gate = gated();
    try {
      const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
        children: { 1: [gate.step] },
      });
      await t.advanceMany(3);
      const captured = (await readSources(t)).length;
      const running = t.advance();
      await until(() => expect(gate.state.calls).toBe(1));
      const stoppedAt = Date.now();
      await t.command({ type: "stop" });
      expect(await running).toEqual({ state: "advance" });
      expect(Date.now() - stoppedAt).toBeLessThan(5_000);
      const [delegation] = await delegations(t);
      expect(delegation!.state).toBe("obsolete");
      expect(receiptOf(delegation).inflight).toMatchObject({
        stage: "decide",
        child: 1,
      });
      const row = (await attemptRows(t.id)).at(-1)!;
      expect(row).toMatchObject({
        actionId: delegation!.id,
        outcome: "uncertain",
      });
      expect(row.charged).toEqual(row.reservation);
      expect(row.reservation).toMatchObject({ modelCalls: 1, attempts: 1 });
      await t.drain();
      expect((await t.snapshot())!.status).toBe("cancelled");
      expect(await readSources(t)).toHaveLength(captured);
      expect(childCalls(t, 2)).toHaveLength(0);
    } finally {
      gate.release();
    }
  }, 30_000);

  it("drops a wave's reads in flight on a steer, reuses its captures, and keeps the same two researchers", async () => {
    reader = stubReader(LINKS);
    const t = await task(linksRequest("C5"), parent([DELEGATE, DELEGATE]));
    await t.advanceMany(2);
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(8));
    const listed = SCHEDULING_LINKS_CASES.C5.map((id) => urlOf(LINKS, id));
    for (const url of listed.slice(0, 3)) reader.release(url);
    await until(async () => expect(await readSources(t)).toHaveLength(3));
    await t.command({ type: "steer", text: TRIAL });
    expect(await running).toEqual({ state: "advance" });
    reader.state.hold = false;
    const [old] = await delegations(t);
    expect(old!.state).toBe("obsolete");
    expect((await t.snapshot())!.researchers!.map((r) => r.status)).toEqual([
      "superseded",
      "superseded",
    ]);
    const kept = (await readSources(t)).map((s) => s.id);
    await t.advanceMany(2);
    expect(t.tools.at(-1)).toContain("delegate_research");
    const sent = reader.sent.length;
    expect(await t.advance()).toEqual({ state: "advance" });
    const [, next] = await delegations(t);
    const before = receiptOf(old);
    const after = receiptOf(next);
    expect(after.goalVersion).toBe(2);
    expect(after.children.map((c) => c.id)).toEqual(
      before.children.map((c) => c.id),
    );
    expect(after.children.map((c) => c.share)).toEqual(
      before.children.map((c) => c.share),
    );
    expect(after.children.map((c) => c.sites)).toEqual(
      before.children.map((c) => c.sites),
    );
    // The lost wave's reservations are charged once, and the captured pages are not read again.
    expect(after.children.map((c) => c.spent.pageReads)).toEqual([5, 8]);
    expect(reader.sent.slice(sent)).toEqual(listed.slice(3));
    expect((await readSources(t)).slice(0, 3).map((s) => s.id)).toEqual(kept);
  }, 30_000);

  it("charges a wave a Pause interrupted once, and reads only what it had not captured", async () => {
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(8));
    for (const url of LISTED.slice(0, 2)) reader.release(url);
    await until(async () => expect(await readSources(t)).toHaveLength(2));
    await t.command({ type: "pause" });
    expect(await running).toEqual({ state: "advance" });
    reader.state.hold = false;
    const [paused] = await delegations(t);
    expect(paused).toMatchObject({ state: "pending" });
    expect(receiptOf(paused).inflight).toMatchObject({ stage: "wave" });
    expect((await t.load()).status).toBe("paused");
    await t.command({ type: "resume" });
    const sent = reader.sent.length;
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(sent)).toEqual(LISTED.slice(2));
    const [reported] = await delegations(t);
    expect(reported).toMatchObject({ state: "succeeded" });
    // The lost wave is charged at its reservation, and the second at what it read.
    expect(receiptOf(reported).children.map((c) => c.spent.pageReads)).toEqual([
      6, 8,
    ]);
  }, 30_000);

  it("refuses an answer that names a researcher's ID", async () => {
    const t = await task(REQUEST, async (i, run) => {
      if (i === 0) return DELEGATE;
      const [delegation] = (await getActions(run)).filter(
        (a) => a.tool === "delegate_research",
      );
      return `Researcher ${researchChildIds(delegation!.receipt)[0]} found seven prices.`;
    });
    await t.advanceMany(5);
    const run = await t.load();
    expect(run.work.next).toBe("decide");
    expect(run.work.feedback).toContain("Remove internal identifiers");
  }, 30_000);

  it.each(["thread", "account"])(
    "leaves nothing behind when the %s is deleted during a delegation",
    async (kind) => {
      const t = await task(REQUEST, parent([DELEGATE]));
      await t.advanceMany(2);
      reader.state.hold = true;
      const running = t.advance();
      await until(() => expect(reader.held).toHaveLength(8));
      reader.release(SLOTWISE);
      await until(async () => expect(await readSources(t)).toHaveLength(1));
      if (kind === "thread")
        expect(await deleteChatThreadForUser(t)).toBe(true);
      else await deleteAccountForUser(t.userId);
      reader.releaseAll();
      expect(await running).toEqual({ state: "done" });
      const { rows } = await db().query<{ n: number }>(
        `SELECT ((SELECT count(*) FROM chat_runs WHERE id=$1) + (SELECT count(*) FROM chat_run_actions WHERE run_id=$1)
          + (SELECT count(*) FROM chat_run_attempts WHERE run_id=$1)
          + (SELECT count(*) FROM chat_run_sources WHERE run_id=$1))::int AS n`,
        [t.id],
      );
      expect(rows[0]!.n).toBe(0);
      expect(await taskSlots(t.userId)).toBe(0);
      expect(await t.advance()).toEqual({ state: "done" });
    },
    30_000,
  );

  it("resumes after a crash before a stage's save: same researchers, nothing read again, the lost stage charged once, a lost decision never reissued", async () => {
    reader = stubReader(LINKS);
    const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
      children: {
        1: [[read(FOLLOW.slotwise)], [read(FOLLOW.meetfold)]],
        2: [[read(FOLLOW.tandem), read(FOLLOW.quorum)]],
      },
    });
    await t.advanceMany(2);
    crashAt(t, "stage-saved");
    expect(await t.advance()).toEqual({ state: "sleep", delayMs: 1000 });
    const lost = receiptOf((await delegations(t))[0]);
    expect(lost.inflight).toMatchObject({ stage: "wave" });
    expect(reader.sent).toHaveLength(8);
    // The next wake folds the lost wave and decides; no listed page is read again.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toHaveLength(8);
    expect(childCalls(t, 1)).toHaveLength(1);
    let receipt = receiptOf((await delegations(t))[0]);
    expect(receipt.children.map((c) => c.id)).toEqual(
      lost.children.map((c) => c.id),
    );
    expect(receipt.children.map((c) => c.spent.pageReads)).toEqual([4, 4]);
    // Researcher 2's decision is lost too: its round is spent, and it is not asked again in it.
    crashAt(t, "stage-saved");
    expect(await t.advance()).toEqual({ state: "sleep", delayMs: 1000 });
    expect(childCalls(t, 2)).toHaveLength(1);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(childCalls(t, 2)).toHaveLength(1);
    expect(reader.sent.slice(8)).toEqual([FOLLOW.slotwise]);
    receipt = receiptOf((await delegations(t))[0]);
    expect(receipt.round).toBe(1);
    expect(receipt.children[1]).toMatchObject({
      rounds: 1,
      decidedRound: 0,
      pending: [],
      spent: { pageReads: 4, modelCalls: 1 },
    });
  }, 30_000);

  it("reports out of budget when a researcher's share runs out, and the parent reads the rest", async () => {
    hooks.receipt = (receipt) => ({
      ...receipt,
      children: [
        {
          ...receipt.children[0],
          share: {
            ...receipt.children[0].share,
            pageReads: 3,
            storedBytes: 3 * 36_000,
          },
        },
        receipt.children[1],
      ],
    });
    const t = await task(REQUEST, parent([DELEGATE, [read(MEETFOLD)]]));
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toEqual(LISTED.filter((url) => url !== MEETFOLD));
    const [delegation] = await delegations(t);
    expect(statuses(delegation)[0]).toEqual([
      "found",
      "accepted",
      "found",
      "budget",
    ]);
    expect(receiptOf(delegation).children[0].spent).toMatchObject({
      pageReads: 3,
    });
    await t.advanceMany(2);
    expect(reader.sent.at(-1)).toBe(MEETFOLD);
    expect((await t.load()).usage.pageReads).toBe(8);
  }, 30_000);

  it("reports a researcher whose provider fails as unavailable, charges its call in full, and the parent goes on", async () => {
    reader = stubReader(LINKS);
    const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
      children: {
        1: [
          () => {
            throw Error("PRIVATE-RESEARCHER-PROVIDER-DETAIL");
          },
        ],
        2: [[read(FOLLOW.tandem), read(FOLLOW.quorum)]],
      },
    });
    await t.advanceMany(3);
    expect(await t.advance()).toEqual({ state: "advance" });
    const row = (await attemptRows(t.id)).at(-1)!;
    expect(row.reservation).toMatchObject({ modelCalls: 1, attempts: 1 });
    expect(row.charged).toMatchObject(row.reservation);
    expect(receiptOf((await delegations(t))[0]).children[0]).toMatchObject({
      failed: true,
      rounds: 1,
    });
    expect((await t.load()).message).toBe("Researcher 1 could not continue");
    await t.advanceMany(2);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)).toEqual([
      ["stopped", "accepted", "found", "stopped"],
      ["found", "found", "found", "found"],
    ]);
    for (const record of [delegation!.result, delegation!.receipt])
      expect(JSON.stringify(record)).not.toContain("PRIVATE");
    expect((await t.load()).work.next).toBe("decide");
  }, 30_000);

  it("offers delegation only to eligible runs, once per goal version, at most three times a run with two researchers", async () => {
    const t = await task(REQUEST, parent([DELEGATE, DELEGATE, DELEGATE]));
    await t.advance();
    const run = await t.load();
    const ctx = await taskContext(run);
    const compose = (variant: RunRow, context = ctx, web = true) => {
      const capabilities = new Map<string, Capability>();
      const note = composeSpecialists(
        variant,
        context,
        new AbortController().signal,
        capabilities,
        { web },
      );
      return { note, tools: [...capabilities.keys()] };
    };
    const offered = (variant: RunRow, context = ctx) => {
      const { note, tools } = compose(variant, context);
      return { offered: note !== "", tools };
    };
    expect(offered(run)).toEqual({
      offered: true,
      tools: ["delegate_research"],
    });
    // A menu that offers no web reads never offers it (NX6).
    expect(compose(run, ctx, false)).toEqual({ note: "", tools: [] });
    const poem = "Write a two-line poem. Mention a river.";
    for (const variant of [
      {
        ...run,
        input: { ...run.input, text: poem },
        work: { ...run.work, requirements: compileGoal([poem]) },
      },
      { ...run, input: { ...run.input, calendar: {} as never } },
      { ...run, input: { ...run.input, focusContractId: randomUUID() } },
      { ...run, input: { ...run.input, compute: true as const } },
      {
        ...run,
        input: {
          ...run.input,
          text: `${REQUEST} Use a browser to check them.`,
        },
      },
      { ...run, runtimeVersion: 2 },
    ])
      expect(offered(variant)).toEqual({ offered: false, tools: [] });
    vi.stubEnv("CHAT_TASK_SPECIALISTS", "0");
    expect(offered(run)).toEqual({ offered: false, tools: [] });
    vi.stubEnv("CHAT_TASK_SPECIALISTS", "1");
    await t.advanceMany(2);
    // Not offered again at this goal version: the decision that reads the report gets only the
    // guide to its codes, which follows the report even once the switch is off.
    const after = await t.load();
    const reportContext = await taskContext(after);
    const guide = { note: researchReportNote(), tools: [] };
    expect(compose(after, reportContext)).toEqual(guide);
    vi.stubEnv("CHAT_TASK_SPECIALISTS", "0");
    expect(compose(after, reportContext)).toEqual(guide);
    vi.stubEnv("CHAT_TASK_SPECIALISTS", "1");
    // So does a menu that no longer reads the web (NX6).
    expect(compose(after, reportContext, false)).toEqual(guide);
    // Each new goal version may delegate once more, to the same two researchers.
    for (const goal of [2, 3]) {
      await t.command({
        type: "steer",
        text: `Amendment ${goal}: keep every row.`,
      });
      await t.advanceMany(3);
      expect(t.tools.at(-1)).toContain("delegate_research");
    }
    await t.command({ type: "steer", text: "Amendment 4: keep every row." });
    await t.advanceMany(2);
    expect(t.tools.at(-1)).not.toContain("delegate_research");
    const all = await delegations(t);
    expect(all.map((a) => [a.goalVersion, a.state])).toEqual([
      [1, "succeeded"],
      [2, "succeeded"],
      [3, "succeeded"],
    ]);
    expect(new Set(all.flatMap((a) => researchChildIds(a.receipt))).size).toBe(
      2,
    );
    expect(reader.sent).toHaveLength(8);
  }, 40_000);

  it("denies a second delegation in one batch after reserving only its attempt (A33)", async () => {
    const t = await task(REQUEST, parent([[...DELEGATE, ...DELEGATE]]));
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await delegations(t)).map((a) => a.state)).toEqual([
      "succeeded",
      "pending",
    ]);
    expect((await t.load()).work.next).toBe("act");
    const sent = reader.sent.length;
    expect(await t.advance()).toEqual({ state: "advance" });
    const [, second] = await delegations(t);
    expect(second).toMatchObject({
      state: "failed",
      receipt: null,
      result: {
        error:
          "Researchers already have this request. Use their report, or read the pages yourself.",
      },
    });
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      actionId: second!.id,
      operation: "read",
      reservation: { attempts: 1 },
      outcome: "failed",
    });
    expect(reader.sent).toHaveLength(sent);
    expect((await t.load()).work.next).toBe("decide");
  }, 30_000);

  it("denies a delegation whose switch was turned off after the proposal, and the parent completes alone (A34)", async () => {
    const vendors = oracle.steps[0]!.tool_calls!;
    const t = await task(REQUEST, parent([DELEGATE, vendors, correct, final]));
    await t.advanceMany(2);
    vi.stubEnv("CHAT_TASK_SPECIALISTS", "0");
    expect(await t.advance()).toEqual({ state: "advance" });
    const [denied] = await delegations(t);
    expect(denied).toMatchObject({
      state: "failed",
      receipt: null,
      result: { error: "This action is unavailable for the current task." },
    });
    expect(reader.sent).toEqual([]);
    await t.drain();
    expect((await t.snapshot())!.status).toBe("completed");
    expect(reader.sent).toHaveLength(8);
  }, 30_000);

  it("denies a delegation whose switch was turned off after its first stage, and keeps its receipt (A34)", async () => {
    reader = stubReader(LINKS);
    const t = await task(linksRequest("C5", true), parent([DELEGATE]));
    await t.advanceMany(3);
    const [staged] = await delegations(t);
    expect(staged!.state).toBe("pending");
    vi.stubEnv("CHAT_TASK_SPECIALISTS", "0");
    expect(await t.advance()).toEqual({ state: "advance" });
    const [denied] = await delegations(t);
    expect(denied).toMatchObject({
      state: "failed",
      result: { error: "This action is unavailable for the current task." },
    });
    expect(denied!.receipt).toEqual(staged!.receipt);
    expect(researchChildIds(denied!.receipt)).toHaveLength(2);
    // It never reported, so its researchers read as stopped, not as reported (W4 ODU-1).
    expect((await t.snapshot())!.researchers!.map((r) => r.status)).toEqual([
      "stopped",
      "stopped",
    ]);
  }, 30_000);

  it("holds one task slot during a delegation and still admits an interactive reply", async () => {
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(8));
    expect(await taskSlots(t.userId)).toBe(1);
    const claim = await claimChatAdmission(admissionLimits(t.userId));
    expect("release" in claim).toBe(true);
    if ("release" in claim) await claim.release();
    reader.releaseAll();
    expect(await running).toEqual({ state: "advance" });
    expect(await taskSlots(t.userId)).toBe(0);
  }, 30_000);

  it("shows the owner only each researcher's label, status and counts", async () => {
    reader = stubReader(LINKS);
    const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
      children: {
        1: [[read(FOLLOW.slotwise), read(FOLLOW.meetfold)]],
        2: [[read(FOLLOW.tandem), read(FOLLOW.quorum)]],
      },
    });
    await t.advanceMany(2);
    const view = async (status: "working" | "reported") => {
      const researchers = (await t.snapshot())!.researchers!;
      expect(researchers.map((r) => r.status)).toEqual([status, status]);
      const text = JSON.stringify(researchers);
      const receipt = receiptOf((await delegations(t))[0]);
      for (const hidden of [
        ...researchChildIds(receipt),
        "/plans",
        "/pricing",
        "https://",
        "Team plan",
        "Researcher 1 of 2",
        "read_url",
      ])
        expect(text).not.toContain(hidden);
      expect(text).not.toMatch(
        /private|annual|provider|slot_token|dispatch_key|retry|share|spent/i,
      );
      for (const researcher of researchers)
        expect(Object.keys(researcher).sort()).toEqual([
          "label",
          "pagesRead",
          "products",
          "status",
          "unreadable",
        ]);
      return researchers;
    };
    await t.advance();
    expect(await view("working")).toEqual([
      {
        label: "Researcher 1",
        status: "working",
        products: 4,
        pagesRead: 4,
        unreadable: ["cadencehub.example.net"],
      },
      {
        label: "Researcher 2",
        status: "working",
        products: 4,
        pagesRead: 4,
        unreadable: [],
      },
    ]);
    await t.advanceMany(3);
    expect((await view("reported")).map((r) => r.pagesRead)).toEqual([6, 6]);
  }, 30_000);

  it("runs a delegation's stages before the read after it in its batch, then folds the batch once", async () => {
    const extra = "https://slotwise.example.com/plans";
    const t = await task(REQUEST, parent([[...DELEGATE, read(extra)]]));
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await getActions(t)).map((a) => [a.tool, a.state])).toEqual([
      ["delegate_research", "succeeded"],
      ["read_url", "pending"],
    ]);
    const middle = await t.load();
    expect(middle.work.next).toBe("act");
    expect(reader.sent).not.toContain(extra);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.at(-1)).toBe(extra);
    const folded = await t.load();
    expect(folded.work.next).toBe("decide");
    const results = folded.work.history
      .filter((m) => m.role === "tool")
      .flatMap((m) => (m.role === "tool" ? m.content : []))
      .map((part) => (part.type === "tool-result" ? part.toolName : ""));
    expect(results).toEqual(["delegate_research", "read_url"]);
  }, 30_000);

  it("narrows a delegation's wave the daily cap refuses to one read in the same wake", async () => {
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    await db().query(
      `INSERT INTO chat_request_budgets(bucket,window_start,requests)
       VALUES($1,date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',$2)
       ON CONFLICT (bucket,window_start) DO UPDATE SET requests=excluded.requests`,
      [
        "tasks:" + admissionLimits(t.userId).principal,
        DAILY_OPERATIONS.owner - 1,
      ],
    );
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toEqual([SLOTWISE]);
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      operation: "read",
      reservation: { pageReads: 1, storedBytes: 36_000, attempts: 1 },
      outcome: "saved",
    });
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "pending" });
    expect(receiptOf(delegation).sends).toEqual({ [SLOTWISE]: 1 });
  }, 30_000);

  it("resolves the owner's providers for a researcher's decision when the worker gets no services, and stops researchers that have none (A3)", async () => {
    reader = stubReader(LINKS);
    const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
      children: { 1: [[read(FOLLOW.slotwise), read(FOLLOW.meetfold)]] },
    });
    await t.advanceMany(2);
    expect(hooks.providers).toBeDefined();
    hooks.bare = true;
    await t.advance();
    const resolved = hooks.resolved;
    expect(resolved).toBeGreaterThan(0);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(hooks.resolved).toBe(resolved + 1);
    expect(childCalls(t, 1)).toHaveLength(1);
    expect(receiptOf((await delegations(t))[0]).children[0].pending).toEqual([
      FOLLOW.slotwise,
      FOLLOW.meetfold,
    ]);

    // With no provider to take a decision, each researcher stops and the report says so.
    hooks.providers = [];
    hooks.bare = false;
    const u = await task(linksRequest("C5", true), parent([DELEGATE]));
    await u.advanceMany(2);
    hooks.bare = true;
    await u.advanceMany(2);
    const [stopped] = await delegations(u);
    expect(stopped).toMatchObject({ state: "succeeded" });
    expect(statuses(stopped)).toEqual([
      ["stopped", "accepted", "found", "stopped"],
      ["stopped", "found", "stopped", "found"],
    ]);
    expect(childCalls(u, 1)).toEqual([]);
    expect(childCalls(u, 2)).toEqual([]);
  }, 30_000);

  it("keeps a researcher's retry time through a Pause and Resume, and sends again only when it is due (A4)", async () => {
    reader.state.answer = (url, send) =>
      url === SLOTWISE && send === 1 ? throttled(3) : undefined;
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    const waited = await t.advance();
    expect(waited).toMatchObject({ state: "sleep" });
    const [pending] = await delegations(t);
    const receipt = receiptOf(pending);
    expect(Object.keys(receipt.retryAt)).toEqual([SLOTWISE]);
    expect(receipt.sends[SLOTWISE]).toBe(1);
    const run = await t.load();
    expect(run.status).toBe("waiting");
    const dueAt = Date.parse(receipt.retryAt[SLOTWISE]!);
    expect(dueAt - new Date(run.asOf).getTime()).toBeGreaterThan(1_500);
    await t.command({ type: "pause" });
    await t.command({ type: "resume" });
    const sent = reader.sent.length;
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    expect(reader.sent).toHaveLength(sent);
    expect(await t.load()).toMatchObject({
      status: "waiting",
      message: RETRY_WAIT,
    });
    await t.wake();
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(sent)).toEqual([SLOTWISE]);
    const [done] = await delegations(t);
    expect(done).toMatchObject({ state: "succeeded" });
    expect(statuses(done)[0]![0]).toBe("found");
  }, 30_000);

  it("waits a wave's retries for their planned delay, so the retries it scheduled together are read in one wave (A35)", async () => {
    // Two listed pages answer 429 with Retry-After: 1 once. Both are retried after the same
    // planned 2 s (the serial expression with no jitter), but each stored due time is its own
    // commit's time plus 2 s, so the second is due a few milliseconds after the first.
    hooks.jitter = 0;
    const [tandem, calendrome] = [LISTED[4]!, LISTED[5]!];
    reader.state.answer = (url, send) =>
      (url === tandem || url === calendrome) && send === 1
        ? throttled(1)
        : undefined;
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    // The stage waits the planned delay, not the first due time less its estimate of the clock.
    expect(await t.advance()).toEqual({ state: "sleep", delayMs: 2_000 });
    const [pending] = await delegations(t);
    expect(Object.keys(receiptOf(pending).retryAt).sort()).toEqual(
      [tandem, calendrome].sort(),
    );
    // Woken when that wait ends, as the Workflow wakes it, the run finds both due: one wave.
    await sleep(2_000);
    const sent = reader.sent.length;
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(sent)).toEqual([tandem, calendrome]);
    const [done] = await delegations(t);
    expect(done).toMatchObject({ state: "succeeded" });
    expect(statuses(done)[1]).toEqual(["found", "found", "found", "found"]);
  }, 30_000);

  it("waits only until a wave's retry is due when its planned delay would end past the deadline, so a retry its commit accepted is still read (A23, A35)", async () => {
    // Slotwise answers 429 with Retry-After: 6 at once, and its commit schedules the retry for
    // 6 s (no jitter) with 2 s to spare before the delegation's deadline (A23). Pinpoint Rooms is
    // held for 3.5 s, so the wave ends after those 2 s: 6 s more from the stage's end no longer
    // fits, but waiting until the stored due time, about 2.5 s, still does.
    const spare = 2_000;
    const held = 3_500;
    hooks.jitter = 0;
    hooks.receipt = (receipt, run) => ({
      ...receipt,
      stopAtRemainingMs: run.remainingMs - 6_000 - 35_000 - spare,
    });
    reader.state.answer = (url, send) =>
      url === SLOTWISE && send === 1 ? throttled(6) : undefined;
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    reader.state.hold = (url) => url === PINPOINT;
    const running = t.advance();
    await until(async () =>
      expect(Object.keys(receiptOf((await delegations(t))[0]).retryAt)).toEqual(
        [SLOTWISE],
      ),
    );
    await until(() =>
      expect(reader.held.map((h) => h.url)).toEqual([PINPOINT]),
    );
    await sleep(held);
    reader.release(PINPOINT);
    const waited = await running;
    expect(waited).toMatchObject({ state: "sleep" });
    const { delayMs } = waited as { delayMs: number };
    expect(delayMs).toBeGreaterThan(0);
    expect(delayMs).toBeLessThan(6_000 - held + spare);
    const [pending] = await delegations(t);
    expect(pending).toMatchObject({ state: "pending" });
    expect(receiptOf(pending).late).toEqual([]);
    await t.wake();
    const sent = reader.sent.length;
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(sent)).toEqual([SLOTWISE]);
    const [done] = await delegations(t);
    expect(done).toMatchObject({ state: "succeeded" });
    expect(statuses(done)[0]![0]).toBe("found");
  }, 30_000);

  it("charges a decision a steer interrupted to its researcher in the next delegation (A12)", async () => {
    reader = stubReader(LINKS);
    const gate = gated();
    try {
      const t = await task(linksRequest("C5"), parent([DELEGATE, DELEGATE]), {
        children: { 1: [gate.step, DONE] },
      });
      await t.advanceMany(3);
      const running = t.advance();
      await until(() => expect(gate.state.calls).toBe(1));
      await t.command({ type: "steer", text: TRIAL });
      expect(await running).toEqual({ state: "advance" });
      const lost = receiptOf((await delegations(t))[0]);
      expect(lost.inflight).toMatchObject({ stage: "decide", child: 1 });
      const reservation = lost.inflight!.reservations[1]!;
      await t.advanceMany(3);
      const [, next] = await delegations(t);
      const receipt = receiptOf(next);
      expect(receipt.children.map((c) => c.id)).toEqual(
        lost.children.map((c) => c.id),
      );
      // Its first stage is Researcher 1's second decision: the lost one counted as its first.
      expect(gate.state.calls).toBe(1);
      expect(childCalls(t, 1).map((call) => call.round)).toEqual([2]);
      expect(receipt.children[0]).toMatchObject({
        rounds: 2,
        decidedRound: 0,
      });
      expect(receipt.children[0].spent.modelCalls).toBe(
        reservation.modelCalls! + 1,
      );
      expect(receipt.children[0].spent.pageReads).toBe(4);
    } finally {
      gate.release();
    }
  }, 30_000);

  it("never asks a researcher that proposed nothing again (A28)", async () => {
    reader = stubReader(LINKS);
    const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
      children: {
        1: [DONE],
        2: [[read(FOLLOW.tandem)], [read(FOLLOW.quorum)]],
      },
    });
    await t.advanceMany(2);
    // The seed wave, both decisions, the first follow-up, a second decision and its read.
    await t.advanceMany(6);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(childCalls(t, 1)).toHaveLength(1);
    expect(childCalls(t, 2)).toHaveLength(2);
    expect(reader.sent.slice(8)).toEqual([FOLLOW.tandem, FOLLOW.quorum]);
    expect(receiptOf(delegation).children[0]).toMatchObject({
      done: true,
      rounds: 1,
    });
    expect(statuses(delegation)).toEqual([
      ["trial-unstated", "accepted", "found", "no-price"],
      ["found", "found", "found", "found"],
    ]);
  }, 30_000);

  it("stops sending a listed page that keeps failing after three sends (A29)", async () => {
    reader.state.answer = (url) => (url === SLOTWISE ? throttled() : undefined);
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    for (const send of [1, 2]) {
      expect(await t.advance()).toMatchObject({ state: "sleep" });
      expect(reader.sent.filter((url) => url === SLOTWISE)).toHaveLength(send);
      expect(receiptOf((await delegations(t))[0]).sends[SLOTWISE]).toBe(send);
      await t.wake();
    }
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.filter((url) => url === SLOTWISE)).toHaveLength(3);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)[0]![0]).toBe("temporary");
    expect(receiptOf(delegation).retryAt).toEqual({});
  }, 30_000);

  it("decides about nothing while a page waits for its retry, then about it once read (A30)", async () => {
    reader = stubReader(LINKS);
    reader.state.answer = (url, send) =>
      url === FOLLOW.meetfoldPlans && send === 1 ? throttled(3) : undefined;
    const t = await task(linksRequest("C5"), parent([DELEGATE]), {
      children: { 1: [[read(FOLLOW.meetfold)]], 2: [[read(FOLLOW.quorum)]] },
    });
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(childCalls(t, 2)).toHaveLength(1);
    expect(childCalls(t, 1)).toHaveLength(0);
    // Quorum Book's follow-up, then a wait for Meetfold's retry; still no decision about it.
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    expect(reader.sent.at(-1)).toBe(FOLLOW.quorum);
    expect(childCalls(t, 1)).toHaveLength(0);
    await t.wake();
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.at(-1)).toBe(FOLLOW.meetfoldPlans);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(childCalls(t, 1)).toHaveLength(1);
    expect(childCalls(t, 1)[0]!.prompt).toContain("1. Meetfold (");
    expect(await t.advance()).toEqual({ state: "advance" });
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)[0]).toEqual([
      "found",
      "accepted",
      "found",
      "found",
    ]);
  }, 30_000);

  it("asks a researcher that proposed nothing again about a product its retry opened (A28, A30)", async () => {
    reader = stubReader(LINKS);
    reader.state.answer = (url, send) =>
      url === FOLLOW.meetfoldPlans && send === 1 ? throttled(3) : undefined;
    const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
      children: { 1: [DONE, [read(FOLLOW.meetfold)]], 2: [DONE] },
    });
    await t.advanceMany(2);
    // The seed wave; then each researcher declines what it is asked while Meetfold waits.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(childCalls(t, 1)).toHaveLength(1);
    expect(childCalls(t, 1)[0]!.prompt).toContain("1. Slotwise (");
    expect(childCalls(t, 1)[0]!.prompt).not.toContain("Meetfold (");
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    expect(childCalls(t, 2)).toHaveLength(1);
    await t.wake();
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.at(-1)).toBe(FOLLOW.meetfoldPlans);
    // The retry opened Meetfold, which Researcher 1 was never asked about: it is asked now, alone.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(childCalls(t, 1)).toHaveLength(2);
    expect(childCalls(t, 1)[1]!.prompt).toContain("1. Meetfold (");
    expect(childCalls(t, 1)[1]!.prompt).not.toContain("Slotwise (");
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.at(-1)).toBe(FOLLOW.meetfold);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)).toEqual([
      ["trial-unstated", "accepted", "found", "found"],
      ["trial-unstated", "found", "no-price", "found"],
    ]);
    expect(childCalls(t, 2)).toHaveLength(1);
    t.checkScript();
  }, 30_000);

  it("cuts off only its own wave's reads at the network deadline, and the stage still saves (A31)", async () => {
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    reader.state.hold = (url) => url === PINPOINT;
    hooks.networkMs = 400;
    expect(await t.advance()).toEqual({ state: "advance" });
    hooks.networkMs = undefined;
    reader.state.hold = false;
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "pending" });
    expect((await readSources(t)).map((s) => s.url)).toEqual(
      LISTED.slice(0, 7),
    );
    expect(receiptOf(delegation).sends[PINPOINT]).toBe(1);
    // Its request may have been sent, so its read stays charged.
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      outcome: "saved",
      charged: { pageReads: 8, attempts: 8 },
    });
    expect(receiptOf(delegation).children[1].spent).toMatchObject({
      pageReads: 4,
    });
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.filter((url) => url === PINPOINT)).toHaveLength(2);
    expect((await delegations(t))[0]).toMatchObject({ state: "succeeded" });
  }, 30_000);

  it("reports only what its commits stored when a commit fails, never a capture that rolled back (AX1)", async () => {
    const bookwell = LISTED[2]!;
    hooks.commitFault = (commit) =>
      commit.sources?.some((s) => s.url === bookwell)
        ? Error("PRIVATE-DATABASE-DETAIL: connection terminated")
        : undefined;
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    hooks.commitFault = undefined;
    // Slotwise and Cadence Hub were stored; Bookwell's page was read, but its commit rolled back.
    const captures = await readSources(t);
    expect(captures.map((s) => s.url)).toEqual(LISTED.slice(0, 2));
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "failed" });
    expect((await t.load()).work.next).toBe("decide");
    expect(statuses(delegation)).toEqual([
      ["found", "accepted", "stopped", "stopped"],
      ["stopped", "stopped", "stopped", "stopped"],
    ]);
    // Every number is a stored capture, as the parent's next evidence numbers them.
    const report = delegation!.result as ResearchReport;
    expect(
      report.researchers.flatMap((r) =>
        r.products.flatMap((p) => p.sources ?? []),
      ),
    ).toEqual([1]);
    const receipt = receiptOf(delegation);
    const stored = new Set(captures.map((s) => s.id));
    const pages = receipt.children.flatMap((child) =>
      child.items.flatMap((item) => [
        ...(item.primary ? [item.primary] : []),
        ...(item.also ?? []),
      ]),
    );
    expect(pages.length).toBeGreaterThan(0);
    for (const id of pages) expect(stored.has(id)).toBe(true);
    expect(receipt.owner.map((o) => [o.status, o.pagesRead])).toEqual([
      ["reported", 2],
      ["reported", 0],
    ]);
    for (const record of [delegation!.result, delegation!.receipt])
      expect(JSON.stringify(record)).not.toContain("PRIVATE");
  }, 30_000);

  it("plans the next stage against the usage its save settles, so a reservation the stage did not use never ends a retry (NX3)", async () => {
    hooks.jitter = 0;
    reader.state.answer = (url, send) =>
      url === SLOTWISE && send <= 2 ? throttled(1) : undefined;
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "sleep", delayMs: 2_000 });
    // The run has nearly stored all it may: room for one read's reservation and 10,000 bytes more.
    const reserved = researchReservation("read_url").storedBytes!;
    await db().query(
      `UPDATE chat_runs SET usage_json=jsonb_set(usage_json,'{storedBytes}',to_jsonb($2::integer)) WHERE id=$1`,
      [t.id, TASK_LIMITS.storedBytes - reserved - 10_000],
    );
    await t.wake();
    // The retry fails again. Its page stored a few bytes, not its reservation, so the next retry
    // still fits once the stage is saved: the stage waits for it instead of reporting.
    expect(await t.advance()).toEqual({ state: "sleep", delayMs: 4_000 });
    expect(reader.sent.filter((url) => url === SLOTWISE)).toHaveLength(2);
    expect((await delegations(t))[0]).toMatchObject({ state: "pending" });
    expect((await t.load()).usage.storedBytes).toBeLessThan(
      TASK_LIMITS.storedBytes - reserved,
    );
    await t.wake();
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.filter((url) => url === SLOTWISE)).toHaveLength(3);
    const [done] = await delegations(t);
    expect(done).toMatchObject({ state: "succeeded" });
    expect(statuses(done)[0]![0]).toBe("found");
  }, 30_000);

  it("backs off and ends a page's retries by its captures in the run, even when the receipt counts fewer sends (NX7)", async () => {
    hooks.jitter = 0;
    reader.state.answer = (url) => (url === SLOTWISE ? throttled() : undefined);
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "sleep", delayMs: 2_000 });
    // A receipt with no send count for the page, as one saved before sends were counted per
    // address (A29): the run still holds its failed capture.
    const [pending] = await delegations(t);
    await db().query(
      `UPDATE chat_run_actions SET receipt_json=receipt_json #- ARRAY['sends',$3::text] WHERE run_id=$1 AND id=$2`,
      [t.id, pending!.id, SLOTWISE],
    );
    await t.wake();
    // The second send fails too. It is the page's second capture, so its retry waits twice as
    // long, as the serial rule's second retry does.
    expect(await t.advance()).toEqual({ state: "sleep", delayMs: 4_000 });
    await t.wake();
    // The third is the page's last send: it fails for good, and no retry is stored for it.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.filter((url) => url === SLOTWISE)).toHaveLength(3);
    const [done] = await delegations(t);
    expect(done).toMatchObject({ state: "succeeded" });
    expect(statuses(done)[0]![0]).toBe("temporary");
    expect(receiptOf(done).retryAt).toEqual({});
  }, 30_000);

  it("still explains a report to the decisions after a steer turns the web off, and shows its researchers as before your update (NX6, NX4)", async () => {
    const t = await task(
      REQUEST,
      parent([DELEGATE, "Here is what the researchers found."]),
    );
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await t.snapshot())!.researchers!.map((r) => r.status)).toEqual([
      "reported",
      "reported",
    ]);
    await t.command({
      type: "steer",
      text: "From now on, do not use the web.",
    });
    // The delegation reported on the earlier request.
    expect((await t.snapshot())!.researchers!.map((r) => r.status)).toEqual([
      "superseded",
      "superseded",
    ]);
    await t.advanceMany(2);
    expect(t.prompts).toHaveLength(2);
    expect(t.tools[1]).not.toContain("read_url");
    expect(t.tools[1]).not.toContain("delegate_research");
    expect(t.prompts[1]).toContain(
      JSON.stringify(researchReportNote()).slice(1, -1),
    );
  }, 30_000);

  it("never sends again at once a listed page the parent failed to read for good (AX4)", async () => {
    // Two minutes is longer than any read waits to be retried, so the parent's read is final.
    reader.state.answer = (url) =>
      url === SLOTWISE ? throttled(120) : undefined;
    const t = await task(REQUEST, parent([[read(SLOTWISE)], DELEGATE]));
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toEqual([SLOTWISE]);
    await t.advance();
    expect(t.tools.at(-1)).toContain("delegate_research");
    expect(await t.advance()).toEqual({ state: "advance" });
    // The seed wave reads the seven other listed pages; Slotwise is temporarily unavailable.
    expect(reader.sent).toEqual(LISTED);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)[0]).toEqual([
      "temporary",
      "accepted",
      "found",
      "found",
    ]);
    expect(receiptOf(delegation).owner[0]!.unreadable).toEqual([
      "slotwise.example.com",
      "cadencehub.example.net",
    ]);
  }, 30_000);

  it("drops a researcher's retry time once the parent has read the page since, so the next delegation never sends it at once (AX4)", async () => {
    hooks.jitter = 0;
    // Throttled briefly for the first delegation, then for two minutes for the parent.
    reader.state.answer = (url, send) =>
      url === SLOTWISE ? throttled(send === 1 ? 1 : 120) : undefined;
    const t = await task(
      REQUEST,
      parent([DELEGATE, [read(SLOTWISE)], DELEGATE]),
    );
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "sleep", delayMs: 2_000 });
    const [first] = await delegations(t);
    expect(Object.keys(receiptOf(first).retryAt)).toEqual([SLOTWISE]);
    await t.command({ type: "steer", text: "Amendment 2: keep every row." });
    // At the new goal the parent reads Slotwise itself, and that read is final.
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.filter((url) => url === SLOTWISE)).toHaveLength(2);
    await t.advance();
    expect(t.tools.at(-1)).toContain("delegate_research");
    // The next delegation takes over no retry time for it and never sends it.
    expect(await t.advance()).toEqual({ state: "advance" });
    const [, second] = await delegations(t);
    expect(second).toMatchObject({ state: "succeeded" });
    expect(receiptOf(second).retryAt).toEqual({});
    expect(reader.sent.filter((url) => url === SLOTWISE)).toHaveLength(2);
    expect(statuses(second)[0]![0]).toBe("temporary");
  }, 30_000);

  it("reads a researcher's proposal only at the address a page states, never as the model spelled it (NX1)", async () => {
    reader = stubReader(LINKS);
    // The same pages with another scheme, a www. host, a port or a trailing slash.
    const respelled = (url: string) => {
      const { host, pathname } = new URL(url);
      return [
        `http://${host}${pathname}`,
        `https://www.${host}:8443${pathname}/`,
      ];
    };
    const t = await task(linksRequest("C5"), parent([DELEGATE]), {
      children: {
        1: [respelled(FOLLOW.meetfold).map(read)],
        2: [respelled(FOLLOW.quorum).reverse().map(read)],
      },
    });
    await t.advanceMany(2);
    // The seed wave, each researcher's decision, then the follow-up wave that also reports.
    await t.advanceMany(4);
    expect(reader.sent.slice(8)).toEqual([FOLLOW.meetfold, FOLLOW.quorum]);
    for (const url of reader.sent)
      expect(url).toMatch(/^https:\/\/(?!www\.)[^/:]+\//);
    expect((await readSources(t)).slice(8).map((s) => s.url)).toEqual([
      FOLLOW.meetfold,
      FOLLOW.quorum,
    ]);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)).toEqual([
      ["found", "accepted", "found", "found"],
      ["found", "found", "found", "found"],
    ]);
    t.checkScript();
  }, 30_000);

  it("sends a follow-up's scheduled retry after a steer, in the next delegation, once it is due (W4 CS-1)", async () => {
    reader = stubReader(LINKS);
    hooks.jitter = 0;
    reader.state.answer = (url, send) =>
      url === FOLLOW.meetfold && send === 1 ? throttled(4) : undefined;
    const t = await task(linksRequest("C5"), parent([DELEGATE, DELEGATE]), {
      children: { 1: [[read(FOLLOW.meetfold)]], 2: [[read(FOLLOW.quorum)]] },
    });
    await t.advanceMany(2);
    // The seed wave and each researcher's decision; then the follow-up wave, where Meetfold's
    // monthly page answers 429 and waits for its retry.
    await t.advanceMany(3);
    expect(await t.advance()).toEqual({ state: "sleep", delayMs: 4_000 });
    const [first] = await delegations(t);
    expect(receiptOf(first).children[0].pending).toEqual([FOLLOW.meetfold]);
    await t.command({ type: "steer", text: "Amendment 2: keep every row." });
    await t.advanceMany(2);
    expect(t.tools.at(-1)).toContain("delegate_research");
    // The next delegation keeps the follow-up and its due time: it waits, with no request, then
    // reads it. Waiting in real time keeps the stored time that a collapsed wait would clear.
    const sent = reader.sent.length;
    const waited = await t.advance();
    expect(waited).toMatchObject({ state: "sleep" });
    const { delayMs } = waited as { delayMs: number };
    expect(delayMs).toBeLessThanOrEqual(4_000);
    expect(reader.sent).toHaveLength(sent);
    await sleep(delayMs + 250);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(sent)).toEqual([FOLLOW.meetfold]);
    const [, next] = await delegations(t);
    expect(next).toMatchObject({ state: "succeeded" });
    expect(statuses(next)).toEqual([
      ["found", "accepted", "found", "found"],
      ["found", "found", "found", "found"],
    ]);
    expect(receiptOf(next).children[0].pending).toEqual([]);
    t.checkScript();
  }, 30_000);

  it("asks no researcher when no page it could propose is left, and keeps the product's own gap (R1)", async () => {
    const strict = REQUEST.replace(
      "Mark unavailable prices as unknown.",
      "Every price must be confirmed.",
    );
    expect(strict).not.toBe(REQUEST);
    const t = await task(strict, parent([DELEGATE]));
    await t.advanceMany(2);
    // Cadence Hub's page is unreadable and nothing on its site links anywhere: no decision.
    expect(await t.advance()).toEqual({ state: "advance" });
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)).toEqual([
      ["found", "unreadable", "found", "found"],
      ["found", "found", "found", "found"],
    ]);
    expect(t.calls.filter((call) => call.role !== "parent")).toEqual([]);
    expect(reader.sent).toEqual(LISTED);
    t.checkScript();
  }, 30_000);

  it("asks no researcher whose only page to propose repeats a selected document's text (R1)", async () => {
    const text =
      "The blue river delivery schedule is confidential until Friday.";
    const leak =
      "https://slotwise.example.com/blue-river-delivery-schedule-is-confidential-until-friday";
    reader.state.answer = (url) =>
      url === SLOTWISE
        ? readerPage(
            url,
            `# Slotwise pricing\n\n## Team plan\n\n- Annual billing: $6.40 per user per month, charged as $76.80 per user each year.\n\nDelivery details: ${leak}\n\nPrices are in US dollars.`,
          )
        : undefined;
    const t = await task(REQUEST, parent([DELEGATE]), { document: text });
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(childCalls(t, 1)).toEqual([]);
    expect(reader.sent).toEqual(LISTED);
    expect(receiptOf(delegation).children[0]).not.toHaveProperty("done");
    expect(statuses(delegation)[0]![0]).toBe("no-price");
  }, 30_000);

  it("shows the parent in full the page that states a product's trial terms, beside its priced page (NX5)", async () => {
    reader = stubReader(LINKS);
    // Slotwise's trial page states its terms only after a long introduction, past the share of
    // the evidence each other page gets.
    const terms = "Try the Team plan free for 14 days. No card is required.";
    const intro = Array.from(
      { length: 60 },
      (_, i) =>
        `Booking note ${i + 1}: every person on a Slotwise team shares one booking page.`,
    ).join("\n");
    reader.state.answer = (url) =>
      url === FOLLOW.slotwise
        ? readerPage(url, `# Try Slotwise\n\n${intro}\n\n${terms}`)
        : undefined;
    const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
      children: {
        1: [[read(FOLLOW.slotwise), read(FOLLOW.meetfold)]],
        2: [[read(FOLLOW.tandem), read(FOLLOW.quorum)]],
      },
    });
    await t.advanceMany(2);
    await t.advanceMany(4);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)[0]![0]).toBe("found");
    const captures = await readSources(t);
    const trial = captures.find((s) => s.url === FOLLOW.slotwise)!;
    expect(trial.passage.indexOf(terms)).toBeGreaterThan(
      Math.floor(32_000 / captures.length),
    );
    const slotwise = receiptOf(delegation).children[0].items[0]!;
    expect(slotwise.primary).not.toBe(trial.id);
    expect(slotwise.also).toContain(trial.id);
    // The parent's next prompt holds the trial page's terms in full.
    await t.advance();
    expect(t.prompts[1]).toContain(terms);
    t.checkScript();
  }, 30_000);

  it("ends a round once its last unsent follow-up is dropped, so its researcher is asked again about a product still open (NX2)", async () => {
    // Slotwise's and Bookwell's listed pages give no price, but link to more pages on their sites.
    const team = "https://slotwise.example.com/plans/team";
    const business = "https://slotwise.example.com/plans/business";
    const enterprise = "https://slotwise.example.com/plans/enterprise";
    const bookwellBusiness = "https://bookwell.example.org/plans/business";
    const bookwellTeam = "https://bookwell.example.org/plans/team";
    const pages: Record<string, string> = {
      [SLOTWISE]: `# Slotwise pricing\n\nPlans for teams of every size.\n\nTeam: ${team}\nBusiness: ${business}\nEnterprise: ${enterprise}`,
      [team]: contentOf(FROZEN, "slotwise"),
      [business]: "# Slotwise Business\n\nContact sales for a quote.",
      [LISTED[2]!]: `# Bookwell plans\n\nBusiness: ${bookwellBusiness}\nTeam: ${bookwellTeam}`,
      [bookwellBusiness]: "# Bookwell Business\n\nContact sales for a quote.",
      [bookwellTeam]: contentOf(FROZEN, "bookwell"),
    };
    reader.state.answer = (url) => {
      const content = pages[url];
      return content === undefined ? undefined : readerPage(url, content);
    };
    const t = await task(REQUEST, parent([DELEGATE]), {
      children: {
        1: [
          [team, business, enterprise, bookwellBusiness].map(read),
          [read(bookwellTeam)],
        ],
      },
    });
    await t.advanceMany(2);
    // The seed wave, then Researcher 1's decision about Slotwise and Bookwell.
    await t.advanceMany(2);
    expect(reader.sent).toEqual(LISTED);
    expect(childCalls(t, 1)).toHaveLength(1);
    // A wave reads at most two pages of one host, so the third Slotwise page waits for the next.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(8)).toEqual([team, business, bookwellBusiness]);
    // The Team page priced Slotwise, so the third page is dropped unsent, and the round ends.
    const [between] = await delegations(t);
    expect(between).toMatchObject({ state: "pending" });
    expect(receiptOf(between).round).toBe(1);
    expect(receiptOf(between).children[0]).toMatchObject({
      pending: [],
      rounds: 1,
      decidedRound: 0,
    });
    // Researcher 1 is asked again, about Bookwell alone, and the last wave reads its choice.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(childCalls(t, 1).map((call) => call.round)).toEqual([1, 2]);
    expect(childCalls(t, 1)[1]!.prompt).toContain("1. Bookwell (");
    expect(childCalls(t, 1)[1]!.prompt).not.toContain("Slotwise (");
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(11)).toEqual([bookwellTeam]);
    expect(reader.sent).not.toContain(enterprise);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)).toEqual([
      ["found", "accepted", "found", "found"],
      ["found", "found", "found", "found"],
    ]);
    expect(childCalls(t, 2)).toEqual([]);
    t.checkScript();
  }, 30_000);

  it("charges no researcher and counts no send when a delegation's first stage fails to start, and the parent goes on alone (A18, A29)", async () => {
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    hooks.commitFault = (commit) =>
      stageStart(commit) ? dropped() : undefined;
    expect(await t.advance()).toEqual({ state: "advance" });
    hooks.commitFault = undefined;
    // Its start rolled back before any read: nothing was sent or captured.
    expect(reader.sent).toEqual([]);
    expect(await readSources(t)).toEqual([]);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "failed" });
    const receipt = receiptOf(delegation);
    expect(receipt.inflight).toBeUndefined();
    expect(receipt.children.map((c) => [c.spent, c.rounds])).toEqual([
      [{}, 0],
      [{}, 0],
    ]);
    expect(receipt.sends).toEqual({});
    expect(statuses(delegation)).toEqual([
      ["stopped", "stopped", "stopped", "stopped"],
      ["stopped", "stopped", "stopped", "stopped"],
    ]);
    expect((await t.load()).work.next).toBe("decide");
    for (const record of [delegation!.result, delegation!.receipt])
      expect(JSON.stringify(record)).not.toContain("PRIVATE");
  }, 30_000);

  it("keeps a page's send count and its researcher's spend when the wave that would retry it fails to start (A18, A29)", async () => {
    hooks.jitter = 0;
    reader.state.answer = (url, send) =>
      url === SLOTWISE && send === 1 ? throttled(1) : undefined;
    const t = await task(REQUEST, parent([DELEGATE]));
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "sleep", delayMs: 2_000 });
    const saved = receiptOf((await delegations(t))[0]);
    expect(saved.sends[SLOTWISE]).toBe(1);
    hooks.commitFault = (commit) =>
      stageStart(commit) ? dropped() : undefined;
    await t.wake();
    expect(await t.advance()).toEqual({ state: "advance" });
    hooks.commitFault = undefined;
    // The retry was never sent: it is no send, and its read is charged to no share.
    expect(reader.sent).toEqual(LISTED);
    const [failed] = await delegations(t);
    expect(failed).toMatchObject({ state: "failed" });
    const receipt = receiptOf(failed);
    expect(receipt.inflight).toBeUndefined();
    expect(receipt.sends).toEqual(saved.sends);
    expect(receipt.children.map((c) => [c.spent, c.rounds])).toEqual(
      saved.children.map((c) => [c.spent, c.rounds]),
    );
    expect(statuses(failed)[0]).toEqual([
      "stopped",
      "accepted",
      "found",
      "found",
    ]);
  }, 30_000);

  it("counts no round and asks no researcher when a decision's stage fails to start (A18)", async () => {
    reader = stubReader(LINKS);
    const t = await task(linksRequest("C5", true), parent([DELEGATE]));
    await t.advanceMany(2);
    // The seed wave; Researcher 1's decision comes next.
    expect(await t.advance()).toEqual({ state: "advance" });
    const saved = receiptOf((await delegations(t))[0]);
    hooks.commitFault = (commit) =>
      stageStart(commit) ? dropped() : undefined;
    expect(await t.advance()).toEqual({ state: "advance" });
    hooks.commitFault = undefined;
    // No researcher call was made: the run has no scripted one, so any call is a problem.
    expect(t.problems()).toEqual([]);
    expect(reader.sent).toHaveLength(8);
    const [failed] = await delegations(t);
    expect(failed).toMatchObject({ state: "failed" });
    const receipt = receiptOf(failed);
    expect(receipt.inflight).toBeUndefined();
    expect(receipt.children.map((c) => [c.spent, c.rounds])).toEqual(
      saved.children.map((c) => [c.spent, c.rounds]),
    );
    expect(receipt.children[0]).not.toHaveProperty("decidedRound");
    expect(receipt.sends).toEqual(saved.sends);
    expect(statuses(failed)).toEqual([
      ["stopped", "accepted", "found", "stopped"],
      ["stopped", "found", "stopped", "found"],
    ]);
    expect((await t.load()).work.next).toBe("decide");
  }, 30_000);

  it("drops a researcher's proposal of a page for a product it was not asked about, and never asks it again with the same prompt (N2-4)", async () => {
    reader = stubReader(LINKS);
    // Slotwise's listing also links a page of Bookwell, which its listing already prices.
    const listing = urlOf(LINKS, "slotwise-plans");
    const bookwell = "https://bookwell.example.org/plans/team";
    reader.state.answer = (url) =>
      url === listing
        ? readerPage(
            url,
            `${contentOf(LINKS, "slotwise-plans")}\n\nPartner plans: ${bookwell}`,
          )
        : undefined;
    const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
      children: {
        1: [[read(bookwell)]],
        2: [[read(FOLLOW.tandem), read(FOLLOW.quorum)]],
      },
    });
    await t.advanceMany(2);
    // The seed wave, then Researcher 1's decision about Slotwise and Meetfold: its one proposal
    // is for Bookwell, so it proposed nothing, and both products are declined (A28).
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await t.load()).message).toBe(
      "Researcher 1 found no other page to read",
    );
    const [decided] = await delegations(t);
    expect(receiptOf(decided).children[0]).toMatchObject({
      done: true,
      pending: [],
    });
    // Researcher 2 decides, and one wave reads its pages and reports. Researcher 1 is never asked
    // again, and Bookwell's page is never read.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(8)).toEqual([FOLLOW.tandem, FOLLOW.quorum]);
    expect(reader.sent).not.toContain(bookwell);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)).toEqual([
      ["trial-unstated", "accepted", "found", "no-price"],
      ["found", "found", "found", "found"],
    ]);
    expect(childCalls(t, 1)).toHaveLength(1);
    t.checkScript();
  }, 30_000);

  it("reads a follow-up that waited only for the run's room before asking its researcher again (N2-2)", async () => {
    reader = stubReader(LINKS);
    // Quorum Book's listing also links its enterprise plans, a page its researcher could still
    // propose while its monthly page waits to be read.
    const listing = urlOf(LINKS, "quorum-book-plans");
    const enterprise = "https://quorumbook.example.com/plans/enterprise";
    reader.state.answer = (url) =>
      url === listing
        ? readerPage(
            url,
            `${contentOf(LINKS, "quorum-book-plans")}\n\nEnterprise plans: ${enterprise}`,
          )
        : undefined;
    const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
      children: {
        1: [[read(FOLLOW.slotwise), read(FOLLOW.meetfold)]],
        2: [[read(FOLLOW.tandem), read(FOLLOW.quorum)]],
      },
    });
    await t.advanceMany(2);
    // The seed wave and each researcher's decision.
    await t.advanceMany(3);
    expect(reader.sent).toHaveLength(8);
    // The run has stored nearly all it may: the follow-up wave can reserve three of its four reads.
    const reserved = researchReservation("read_url").storedBytes!;
    await db().query(
      `UPDATE chat_runs SET usage_json=jsonb_set(usage_json,'{storedBytes}',to_jsonb($2::integer)) WHERE id=$1`,
      [t.id, TASK_LIMITS.storedBytes - 3 * reserved - 10_000],
    );
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(8)).toEqual([
      FOLLOW.slotwise,
      FOLLOW.meetfold,
      FOLLOW.tandem,
    ]);
    // Researcher 2's share still pays for Quorum Book's page, so the round waits for it.
    const [between] = await delegations(t);
    expect(between).toMatchObject({ state: "pending" });
    expect(receiptOf(between)).toMatchObject({ round: 0, roundOpen: true });
    expect(receiptOf(between).children[1].pending).toEqual([FOLLOW.quorum]);
    // The wave's pages stored far less than it reserved, so the next wave reads that page before
    // Researcher 2 is asked again, and reports.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(11)).toEqual([FOLLOW.quorum]);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)).toEqual([
      ["found", "accepted", "found", "found"],
      ["found", "found", "found", "found"],
    ]);
    expect(childCalls(t, 2)).toHaveLength(1);
    t.checkScript();
  }, 30_000);

  it("never reports a product temporarily unavailable after a steer for a follow-up its researcher's delegation had settled (N2-1)", async () => {
    reader = stubReader(LINKS);
    // Calendrome's listing gives only annual prices, states no trial terms and links two monthly
    // pages: Pro's answers 429 once, and Business's gives a monthly price.
    const listing = urlOf(LINKS, "calendrome-plans");
    const pro = urlOf(LINKS, "calendrome-pro-monthly");
    const business = urlOf(LINKS, "calendrome-business-monthly");
    const free =
      "## Free plan\n\nA free plan is available for a single user. Calendrome does not offer a trial of Pro.\n\n";
    expect(contentOf(LINKS, "calendrome-plans")).toContain(free);
    reader.state.answer = (url, send) =>
      url === listing
        ? readerPage(url, contentOf(LINKS, "calendrome-plans").replace(free, ""))
        : url === pro && send === 1
          ? throttled(4)
          : undefined;
    const t = await task(linksRequest("C6"), parent([DELEGATE, DELEGATE]), {
      children: { 2: [[read(pro), read(business)]] },
    });
    await t.advanceMany(2);
    // The seed wave, Researcher 2's decision, then one wave: Business's page prices Calendrome,
    // so Pro's page, waiting for its retry, is no longer needed and the delegation reports.
    await t.advanceMany(3);
    expect(reader.sent.slice(8)).toEqual([pro, business]);
    const [first] = await delegations(t);
    expect(first).toMatchObject({ state: "succeeded" });
    expect(statuses(first)[1]).toEqual(["found", "found", "found", "found"]);
    expect(receiptOf(first).children[1].pending).toEqual([]);
    expect(Object.keys(receiptOf(first).retryAt)).toEqual([pro]);
    // The owner then accepts only products with a free trial, and no Calendrome page states one.
    await t.command({ type: "steer", text: TRIAL });
    await t.advanceMany(2);
    expect(t.tools.at(-1)).toContain("delegate_research");
    expect(await t.advance()).toEqual({ state: "advance" });
    const [, second] = await delegations(t);
    expect(second).toMatchObject({ state: "succeeded" });
    // The new delegation keeps no time for Pro's page, which none of its waves could send, so
    // Calendrome keeps its own gap and is not reported as temporarily unavailable.
    expect(receiptOf(second).retryAt).toEqual({});
    expect(statuses(second)[1]).toEqual([
      "found",
      "trial-unstated",
      "found",
      "found",
    ]);
    expect(reader.sent.filter((url) => url === pro)).toHaveLength(1);
    t.checkScript();
  }, 30_000);

  it("asks no researcher about a link stated only past the part of its page its prompt holds (F5-R1)", async () => {
    reader = stubReader(LINKS);
    // Slotwise's and Meetfold's listings state the page that answers each only after some 9,000
    // characters about other things, and the parent first reads a Slotwise page as long. Researcher
    // 1's prompt then holds 8,000 characters of each of its three pages, and neither link.
    const filler =
      "Booking pages, reminders and routing for every team.\n".repeat(170);
    const blog = "https://slotwise.example.com/blog";
    const padded: Record<string, string> = {
      [blog]: filler,
      [urlOf(LINKS, "slotwise-plans")]:
        `${filler}\n${contentOf(LINKS, "slotwise-plans")}`,
      [urlOf(LINKS, "meetfold-plans")]:
        `${filler}\n${contentOf(LINKS, "meetfold-plans")}`,
    };
    reader.state.answer = (url) =>
      padded[url] === undefined ? undefined : readerPage(url, padded[url]);
    const t = await task(
      linksRequest("C5", true),
      parent([[read(blog)], DELEGATE]),
      { children: { 2: [[read(FOLLOW.tandem), read(FOLLOW.quorum)]] } },
    );
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toEqual([blog]);
    await t.advance();
    expect(t.tools.at(-1)).toContain("delegate_research");
    // The seed wave, Researcher 2's decision alone, then one wave that reads its pages and reports.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toHaveLength(9);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await t.load()).message).toBe(
      "Researcher 2 chose 2 follow-up pages",
    );
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(9)).toEqual([FOLLOW.tandem, FOLLOW.quorum]);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    // Researcher 1 was never asked, and its products keep their own gaps.
    expect(childCalls(t, 1)).toEqual([]);
    expect(statuses(delegation)).toEqual([
      ["trial-unstated", "accepted", "found", "no-price"],
      ["found", "found", "found", "found"],
    ]);
    t.checkScript();
  }, 30_000);

  it("reports a researcher's open product out of budget when the run fills while a round waits for a follow-up (F5-R2)", async () => {
    reader = stubReader(LINKS);
    const t = await task(linksRequest("C5", true), parent([DELEGATE]), {
      children: {
        // Researcher 1 proposes only Slotwise's trial page, so Meetfold's monthly page is one it
        // could still propose in the next round.
        1: [[read(FOLLOW.slotwise)]],
        2: [[read(FOLLOW.tandem), read(FOLLOW.quorum)]],
      },
    });
    await t.advanceMany(2);
    // The seed wave and each researcher's decision.
    await t.advanceMany(3);
    expect(reader.sent).toHaveLength(8);
    const stored = (bytes: number) =>
      db().query(
        `UPDATE chat_runs SET usage_json=jsonb_set(usage_json,'{storedBytes}',to_jsonb($2::integer)) WHERE id=$1`,
        [t.id, bytes],
      );
    // The run has stored nearly all it may: the follow-up wave can reserve two of its three reads,
    // and Quorum Book's page holds the round open (N2-2).
    const reserved = researchReservation("read_url").storedBytes!;
    await stored(TASK_LIMITS.storedBytes - 2 * reserved - 10_000);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(8)).toEqual([FOLLOW.slotwise, FOLLOW.tandem]);
    const [between] = await delegations(t);
    expect(between).toMatchObject({ state: "pending" });
    expect(receiptOf(between)).toMatchObject({ round: 0, roundOpen: true });
    // Then the run is full: Quorum Book's page is never read, so the round never ends and
    // Researcher 1 is never asked about Meetfold. Both are out of budget.
    await stored(TASK_LIMITS.storedBytes);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toHaveLength(10);
    const [delegation] = await delegations(t);
    expect(delegation).toMatchObject({ state: "succeeded" });
    expect(statuses(delegation)).toEqual([
      ["found", "accepted", "found", "budget"],
      ["found", "found", "budget", "found"],
    ]);
    expect(childCalls(t, 1)).toHaveLength(1);
    t.checkScript();
  }, 30_000);
});
