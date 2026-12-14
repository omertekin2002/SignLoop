import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import {
  gradeComparison,
  openDownloadedFile,
} from "@/evals/agent/deliverables";
import {
  frozenReaderResponse,
  loadFrozenSourceSet,
  type FrozenRead,
} from "@/evals/agent/sources";
import comparisonCase from "@/evals/agent/cases/vendor-comparison-04.json";
import oracle from "@/evals/agent/oracle/vendor-comparison-04.json";
import { GET as download } from "@/app/api/chat/threads/[id]/files/[fileId]/route";
import {
  getChatTurnByTurnId,
  getRecentChatMessagesForThreadForUser,
  getInferenceQuota,
  saveChatFileForUser,
} from "../server-db";
import { getActions, latestDrafts, readSources } from "./artifacts";
import { claimOperation } from "./operations";
import { submitCommand } from "./commands";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  getRunEvents,
  getRunSnapshot,
  loadWorkerRun,
} from "./store";
import { advanceTask, settleAbandonedTask } from "./worker";
import type { RunInput, RunRow, RunCommand } from "./types";

const auth = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/api-auth", () => ({ requireUserId: async () => auth }));
const sources = loadFrozenSourceSet("scheduling-vendors");
const request = comparisonCase.turns[0]!.user;
const correct = oracle.steps[3]!.tool_calls!;
const final = oracle.steps[4]!.text!;
const reads = oracle.steps[0]!.tool_calls!;
const served: FrozenRead[] = [];
const steer = "Only recommend products with a confirmed free trial.";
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
type Output = string | readonly Call[];
type Script = (
  step: number,
  run: RunRow,
  prompt: string,
) => Output | Promise<Output>;

async function task(
  text: string,
  script: Script,
  options: {
    review?: Script;
    document?: string;
    fallback?: boolean;
  } = {},
) {
  const owner = await taskOwner();
  vi.stubEnv("CHAT_TASK_OWNER_IDS", owner.userId);
  const turnId = randomUUID();
  const files: RunInput["files"] = [];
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
  const input: RunInput = { text, files, budgetMinutes: 30 };
  const result = await acceptRun(owner, turnId, input);
  if (!("id" in result)) throw Error("unexpected replay");
  const { id } = result;
  const register = async () => {
    const dispatch = (await claimDispatches(id))[0]!;
    const worker = { ...dispatch, workflowId: randomUUID() };
    expect(await confirmDispatch(worker)).toBe(true);
    return worker;
  };
  let worker = await register();
  async function load() {
    const run = await loadWorkerRun(worker);
    if (!run) throw new Error("Expected a live run");
    return run;
  }
  const prompts: string[] = [];
  const reviews: string[] = [];
  const tools: string[][] = [];
  const candidate = (primary: boolean): ChatProviderCandidate => ({
    kind: "language-model",
    model: "stub",
    provider: primary ? "failed-primary" : "scripted",
    languageModel: new MockLanguageModelV4({
      doGenerate: async (args) => {
        if (primary) throw Error("PRIVATE-SYNTHETIC-PROVIDER-DETAIL");
        const run = await load();
        const names = args.tools?.map((t) => t.name) ?? [];
        const prompt = JSON.stringify(args.prompt);
        tools.push(names);
        let output: Output;
        if (names.includes("submit_review")) {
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
        } else {
          prompts.push(prompt);
          output = await script(prompts.length - 1, run, prompt);
        }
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
          usage,
        };
      },
    }),
  });
  const providers = [
    ...(options.fallback ? [candidate(true)] : []),
    candidate(false),
  ];
  const advance = () => advanceTask(worker, { providers });
  async function advanceMany(n: number) {
    for (let i = 0; i < n; i++)
      expect(await advance()).toEqual({ state: "advance" });
  }
  async function restart() {
    const previous = worker;
    await db().query(
      "UPDATE chat_runs SET recover_at=now(),lease_until=CASE WHEN slot_token IS NULL THEN NULL ELSE now()-interval '1 second' END WHERE id=$1",
      [id],
    );
    worker = await register();
    expect(await advanceTask(previous, { providers })).toEqual({
      state: "done",
    });
  }
  const turn = () => getChatTurnByTurnId(owner.userId, owner.threadId, turnId);
  const snapshot = () => getRunSnapshot(owner.userId, id);
  const command = async (action: RunCommand, expectedVersion?: number) =>
    submitCommand(owner.userId, id, {
      commandId: randomUUID(),
      action,
      expectedVersion: expectedVersion ?? (await load()).version,
    });
  const drain = async (limit = 35) => {
    for (let i = 0; i < limit; i++) {
      const step = await advance();
      if (step.state === "done") return;
      if (step.state === "sleep") {
        const run = await load();
        expect(
          run.status,
          JSON.stringify({ next: run.work.next, message: run.message }),
        ).toBe("waiting");
        await db().query(
          "UPDATE chat_runs SET next_wake_at=now() WHERE id=$1",
          [id],
        );
      }
    }
    throw Error("The task did not finish in the expected number of steps.");
  };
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
    drain,
    command,
    prompts,
    reviews,
    tools,
  };
}

database("B5 • durable decision, action, verification and settlement", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("JINA_API_KEY", "");
    served.length = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const res = frozenReaderResponse(
        sources,
        input instanceof Request ? input.url : String(input),
      );
      if (!res) throw Error("Unexpected network request");
      served.push(res.read);
      return res.response;
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("recovers after read four, reuses its evidence after steering, repairs the annual price and missing PDF, then delivers once", async () => {
    const badTable = correct[0]!.input as { content: string };
    const broken = {
      name: "create_file",
      input: {
        ...badTable,
        content: badTable.content.replace(
          "$9 per user per month, month to month | 108.00",
          "$7 per user per month | 84.00",
        ),
      },
    };
    const script = [
      reads.slice(0, 4),
      reads.slice(4),
      [broken],
      final,
      correct,
      final,
    ];
    const t = await task(request, (i) => script[i] ?? "Unexpected extra step");
    await t.advanceMany(2);
    const initial = await t.load();
    expect((await getActions(initial)).map((a) => a.state)).toEqual(
      Array(4).fill("pending"),
    );
    expect(served).toHaveLength(0);
    await t.advanceMany(3);
    const phone = (await t.snapshot())!;
    expect(phone.sources).toHaveLength(3);
    expect(await t.turn()).toBeNull();
    await t.advanceMany(1);
    const before = await readSources(initial);
    await t.restart();
    expect(before).toHaveLength(4);
    expect((await t.load()).usage.pageReads).toBe(4);
    await t.command({ type: "steer", text: steer });
    await t.advanceMany(1 + 1 + 4 + 1 + 1 + 1 + 1);
    const correction = await t.load();
    expect(correction.work.next).toBe("decide");
    expect(correction.work.feedback).toMatch(/PDF/);
    expect(correction.work.feedback).toMatch(/Calendrome.+annual/i);
    expect(await latestDrafts(initial)).toHaveLength(1);
    expect(await t.turn()).toBeNull();
    await t.drain();
    expect(t.prompts).toHaveLength(6);
    expect(t.prompts[4]).toContain("Calendrome");
    expect(t.prompts[4]).toContain("no readable PDF");
    expect(t.reviews).toHaveLength(1);
    expect(t.reviews[0]).toContain(steer);
    expect(t.reviews[0]).toContain("62.00 USD");
    expect(t.tools.at(-1)).toEqual(["submit_review"]);
    expect(served).toHaveLength(8);
    expect((await readSources(initial)).slice(0, 4)).toEqual(before);
    expect(await t.snapshot()).toMatchObject({
      status: "completed",
      goalVersion: 2,
    });
    const events = (await getRunEvents(t.userId, t.id, phone.lastSeq))!;
    expect(events.events[0]?.seq).toBe(phone.lastSeq + 1);
    expect(events.events.at(-1)?.status).toBe("completed");
    expect(JSON.stringify(events)).not.toMatch(
      /private|annual|provider|slot_token|dispatch_key/i,
    );
    const pair = (await t.turn())!;
    expect(pair).toHaveLength(2);
    expect(pair[0]!.content).toContain(steer);
    const message = pair[1]!;
    expect(message.content).toContain("Cadence Hub");
    expect(message.model).toBe("stub");
    expect(message.files).toHaveLength(2);
    expect(message.webSources).toBeUndefined();
    expect(message.content).toContain(
      "https://tandemslots.example.net/pricing",
    );
    expect(
      (
        await getRecentChatMessagesForThreadForUser(t.userId, t.threadId, 2)
      )?.[1]?.webSources,
    ).toHaveLength(7);
    const other = await taskOwner();
    const files = [];
    for (const [order, file] of message.files!.entries()) {
      const get = async (userId: string) => {
        auth.userId = userId;
        return download(new Request("https://test.invalid" + file.url), {
          params: Promise.resolve({ id: t.threadId, fileId: file.id }),
        });
      };
      const owner = await get(t.userId),
        foreign = await get(other.userId);
      expect(owner.status).toBe(200);
      expect(foreign.status).toBe(404);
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
    const grade = gradeComparison(
      {
        sources,
        vendors: sources.pages.map((p) => p.id),
        seats: 12,
        unknownAllowed: true,
        briefMaxPages: 1,
      },
      { files, answer: message.content, served },
    );
    expect(
      Object.values(grade.metrics).every((n) => n === 0),
      JSON.stringify(grade.metrics),
    ).toBe(true);
    expect(grade.recommended).toMatch(/Tandem Slots|tandem-slots/);
    expect(await t.advance()).toEqual({ state: "done" });
    expect(await acceptRun(t, t.turnId, t.input)).toMatchObject({
      id: t.id,
      duplicate: true,
    });
    expect((await getInferenceQuota(t.userId)).account.used).toBe(1);
    expect(
      (
        await db().query(
          "SELECT count(*)::int AS n FROM chat_messages WHERE thread_id=$1",
          [t.threadId],
        )
      ).rows[0].n,
    ).toBe(2);
    expect(
      (
        await db().query(
          "SELECT work_json AS work,usage_json AS usage FROM chat_runs WHERE id=$1",
          [t.id],
        )
      ).rows[0],
    ).toMatchObject({
      work: {
        checks: expect.arrayContaining([
          expect.objectContaining({ status: "exception" }),
        ]),
      },
      usage: { pageReads: 8, draftRevisions: 3, modelCalls: 7 },
    });
  }, 20_000);

  it("finishes a correct comparison immediately and never verifies an unpermitted unknown", async () => {
    const first = await task(
      request,
      (i) => [reads, correct, final][i] ?? "Unexpected",
    );
    await first.drain();
    expect((await first.snapshot())?.status).toBe("completed");
    expect(first.prompts).toHaveLength(3);
    expect(first.reviews).toHaveLength(1);
    const strict = await task(
      request.replace(
        "Mark unavailable prices as unknown.",
        "Every price must be confirmed.",
      ),
      (i) => [reads, correct][i] ?? final,
    );
    await strict.drain();
    expect((await strict.snapshot())?.status).toBe("partial");
    expect(strict.reviews).toHaveLength(0);
    expect(strict.prompts).toHaveLength(5);
    const answer = (await strict.turn())![1]!;
    expect(answer.files ?? []).toHaveLength(0);
    expect(answer.content).not.toContain("Both files are attached");
    expect(answer.content).toContain("could not read");
  }, 20_000);

  it("charges an uncertain read only once per attempt and ignores a late scheduler", async () => {
    const t = await task("Research Slotwise", (i) =>
      i === 0 ? reads.slice(0, 1) : "The monthly team rate is $8 per seat [1].",
    );
    await t.advanceMany(2);
    const run = await t.load();
    const action = (await getActions(run))[0]!;
    await claimOperation(run, {
      kind: "read",
      actionId: action.id,
      amount: { pageReads: 1, storedBytes: 36000 },
    });
    await t.restart();
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(served).toHaveLength(1);
    expect(await readSources(run)).toHaveLength(1);
    expect(
      (
        await db().query(
          "SELECT usage_json AS usage FROM chat_runs WHERE id=$1",
          [t.id],
        )
      ).rows[0].usage.pageReads,
    ).toBe(2);
  });

  it("fails closed when the independent reviewer is unavailable or misses a requirement", async () => {
    for (const review of [
      () => {
        throw Error("PRIVATE-REVIEW-DETAIL");
      },
      () => [{ name: "submit_review", input: { items: [] } }],
    ]) {
      const t = await task(
        "Write a two-line poem. Mention a river.",
        () => "A river listens.\nClouds answer.",
        { review },
      );
      await t.drain();
      expect((await t.snapshot())?.status).toBe("blocked");
      expect(t.prompts).toHaveLength(1);
      expect(t.reviews).toHaveLength(3);
      expect((await t.turn())![1]!.content).not.toMatch(/PRIVATE|Clouds/);
    }
  });

  it("rejects injected writes and fake links, then independently checks the corrected answer", async () => {
    const script: Output[] = [
      [{ name: "record_decision", input: { state: "resolved" } }],
      "I sent the invitation.",
      "Done. [PDF](/api/chat/threads/anything/files/fake)",
      "Refer to https://invented.example.org/x or [99].",
      "A quiet river flows.",
    ];
    const t = await task(
      "Write a sentence about a river.",
      (i) => script[i] ?? "Unexpected",
    );
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(t.tools.flat()).not.toContain("record_decision");
    expect(
      (
        await db().query("SELECT id FROM chat_run_actions WHERE run_id=$1", [
          t.id,
        ])
      ).rowCount,
    ).toBe(0);
    expect(t.reviews).toHaveLength(1);
    expect(t.reviews[0]).not.toContain("invented.example");
    expect((await t.turn())![1]!.content).toBe("A quiet river flows.");
  });

  it("honors owner waits, survives a replacement worker and protects an earlier private document", async () => {
    const text =
      "The blue river delivery schedule is confidential until Friday.";
    const t = await task(
      "Use my attached document to write a short note.",
      (i, run) => {
        if (i === 0)
          return [
            { name: "read_file", input: { fileId: run.input.files[0]!.id } },
            {
              name: "ask_owner",
              input: { question: "Who should read this note?" },
            },
          ];
        if (i === 1)
          return [
            {
              name: "read_url",
              input: { url: "https://example.org/" + encodeURIComponent(text) },
            },
          ];
        return "For the team, please keep the delivery schedule private until Friday.";
      },
      { document: text },
    );
    await t.advanceMany(4);
    expect(await t.snapshot()).toMatchObject({
      status: "needs_input",
      message: "Who should read this note?",
    });
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    await db().query("UPDATE chat_runs SET recover_at=now() WHERE id=$1", [
      t.id,
    ]);
    expect(await claimDispatches(t.id)).toEqual([]);
    await t.command({ type: "steer", text: "For the team." });
    await t.restart();
    const run = await t.load();
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect((await getActions(run)).at(-1)).toMatchObject({
      tool: "read_url",
      state: "failed",
    });
    expect(served).toHaveLength(0);
    expect(
      (
        await db().query(
          "SELECT usage_json AS usage FROM chat_runs WHERE id=$1",
          [t.id],
        )
      ).rows[0].usage.pageReads,
    ).toBe(0);
  });

  it("keeps a second Stop idempotent and lets the sweep settle without a scheduler or workers", async () => {
    const t = await task("Review this.", () => "Unexpected");
    await t.command({ type: "stop" }, 999);
    vi.stubEnv("CHAT_TASK_WORKERS", "0");
    expect(await t.command({ type: "stop" }, 1)).toMatchObject({
      duplicate: true,
    });
    const [claim] = await claimDispatches(t.id);
    expect(claim?.terminal).toBe(true);
    expect(await claimDispatches(t.id)).toEqual([]);
    expect(await settleAbandonedTask(claim!)).toEqual({ state: "done" });
    expect(await settleAbandonedTask(claim!)).toBeUndefined();
    expect(await t.advance()).toEqual({ state: "done" });
    expect(await t.command({ type: "stop" }, 1)).toMatchObject({
      duplicate: true,
    });
    expect(await t.snapshot()).toMatchObject({ status: "cancelled" });
    expect(t.prompts).toHaveLength(0);
    expect((await t.turn())![1]!.content).toContain("Cancelled");
  });

  it("expires a long owner wait and an undispatched run through recovery alone", async () => {
    for (const pause of [true, false]) {
      const t = await task("Check this.", () => "Unexpected");
      if (pause) await t.command({ type: "pause" });
      await db().query(
        `UPDATE chat_runs SET recover_at=now(), workflow_id=NULL,
        deadline_at=now()-interval '1 minute', frozen_at=CASE WHEN $2 THEN now()-interval '25 hours' END WHERE id=$1`,
        [t.id, pause],
      );
      const [claim] = await claimDispatches(t.id);
      expect(claim?.terminal).toBe(true);
      expect(await settleAbandonedTask(claim!)).toEqual({ state: "done" });
      expect((await t.turn())![1]!.content).toContain(
        pause ? "24-hour" : "Time ran out",
      );
      expect((await t.snapshot())?.status).toBe("blocked");
      expect(t.prompts).toHaveLength(0);
    }
  });

  it("disabling starts preserves an existing run and rejects new and queued charges", async () => {
    const t = await task("Say hello.", () => "Hello.");
    const other = await taskOwner();
    vi.stubEnv("CHAT_TASK_STARTS", "0");
    await expect(acceptRun(other, randomUUID(), t.input)).rejects.toMatchObject(
      { code: "gone" },
    );
    await expect(
      t.command({ type: "queue_next", text: "One more thing." }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await acceptRun(t, t.turnId, t.input)).toEqual({
      id: t.id,
      duplicate: true,
    });
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect((await getInferenceQuota(t.userId)).account.used).toBe(1);
    expect((await getInferenceQuota(other.userId)).account.used).toBe(0);
  });

  it("fences permission withdrawal at publication and does not leak the reviewed answer", async () => {
    const t = await task("Say hello.", () => "PRIVATE-CANDIDATE");
    await t.advanceMany(4);
    expect((await t.load()).work.next).toBe("publish");
    vi.stubEnv("CHAT_TASK_OWNER_IDS", "not-this-owner");
    expect(await t.advance()).toEqual({ state: "done" });
    expect((await t.snapshot())?.status).toBe("blocked");
    expect((await t.turn())![1]!.content).not.toContain("PRIVATE-CANDIDATE");
  });

  it("checks every source and selected document again under the final publication lock", async () => {
    for (const publicRead of [true, false]) {
      const t = await task(
        publicRead ? "Research Slotwise." : "Read my attached document.",
        (i, run) => {
          if (i === 0)
            return publicRead
              ? reads.slice(0, 1)
              : [
                  {
                    name: "read_file",
                    input: { fileId: run.input.files[0]!.id },
                  },
                ];
          return "PRIVATE-CANDIDATE";
        },
        publicRead ? {} : { document: "Only the original text." },
      );
      await t.advanceMany(6);
      expect((await t.load()).work.next).toBe("publish");
      if (publicRead)
        await db().query(
          "UPDATE chat_run_sources SET status=403 WHERE run_id=$1",
          [t.id],
        );
      else
        await db().query("DELETE FROM chat_files WHERE thread_id=$1", [
          t.threadId,
        ]);
      await t.drain();
      expect((await t.snapshot())?.status).toBe("blocked");
      expect((await t.turn())![1]!.content).not.toContain("PRIVATE-CANDIDATE");
    }
  });

  it("aborts a slow page read on Stop and ignores the provider's late result", async () => {
    const t = await task("Research Slotwise", () => reads.slice(0, 1));
    await t.advanceMany(2);
    let started!: () => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const aborted = vi.fn();
    vi.stubGlobal(
      "fetch",
      async (_input: RequestInfo | URL, options?: RequestInit) => {
        started();
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener(
            "abort",
            () => {
              aborted();
              resolve();
            },
            { once: true },
          ),
        );
        return Response.json({ data: { content: "PRIVATE-LATE-PAGE" } });
      },
    );
    const running = t.advance();
    await reading;
    await t.command({ type: "stop" }, 1);
    await running;
    expect(aborted).toHaveBeenCalledTimes(1);
    const run = await t.load();
    expect(run.slot).toBeNull();
    expect(run.usage.pageReads).toBe(1);
    expect(await readSources(run)).toEqual([]);
    expect((await getActions(run))[0]?.state).toBe("obsolete");
    await t.drain();
    expect((await t.snapshot())?.status).toBe("cancelled");
    expect((await t.turn())![1]!.content).not.toContain("PRIVATE-LATE-PAGE");
    expect(t.reviews).toHaveLength(0);
  }, 10_000);

  it("a live reviewer cannot publish a superseded goal and the new decision sees the amendment", async () => {
    let enter!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const proceed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = await task(
      "Name a river.",
      (i) => (i === 0 ? "Thames" : "Seine"),
      {
        review: async (i, run) => {
          if (i === 0) {
            enter();
            await proceed;
          }
          return [
            {
              name: "submit_review",
              input: {
                items: run.work.requirements.map((r) => ({
                  requirementId: r.id,
                  status: "passed",
                  feedback: "The named river meets the request.",
                  sourceIds: [],
                })),
              },
            },
          ];
        },
      },
    );
    await t.advanceMany(3);
    const pending = t.advance();
    await started;
    await t.command({ type: "steer", text: "Choose a river in France." });
    release();
    await pending;
    const steered = await t.load();
    expect(steered.work.checks).toEqual([]);
    expect(steered.work.candidate).toBeUndefined();
    expect(steered.goalVersion).toBe(2);
    await t.drain();
    expect(t.prompts[1]).toContain("France");
    expect((await t.turn())![1]!.content).toBe("Seine");
    expect(t.reviews).toHaveLength(2);
  });

  it("counts failed provider attempts conservatively in decisions and independent reviews", async () => {
    const t = await task("Say hello.", () => "Hello.", { fallback: true });
    await t.drain();
    const { rows } = await db().query(
      "SELECT usage_json AS usage FROM chat_runs WHERE id=$1",
      [t.id],
    );
    expect(rows[0].usage.modelCalls).toBe(4);
    expect(rows[0].usage.outputTokens).toBe(16384 + 8192 + 60);
    expect(rows[0].usage.inputTokens).toBeGreaterThan(2 * 8192 + 240);
    expect(t.prompts).toHaveLength(1);
    expect(t.reviews).toHaveLength(1);
    expect((await t.snapshot())?.status).toBe("completed");
    expect(JSON.stringify(await t.snapshot())).not.toContain(
      "PRIVATE-SYNTHETIC",
    );
  });

  it("gives each retry a single provider's full time and token reservation", async () => {
    const t = await task(
      "Say hello.",
      (i) => {
        if (i === 0) throw Error("Synthetic temporary failure");
        return "Hello.";
      },
      { fallback: true },
    );
    await t.drain();
    const { rows } = await db().query(
      `SELECT reservation, charged FROM chat_run_attempts
         WHERE run_id=$1 AND operation='decision' ORDER BY generation`,
      [t.id],
    );
    expect(rows.map((r) => r.reservation.modelCalls)).toEqual([2, 1]);
    expect(rows.map((r) => r.charged.modelCalls)).toEqual([2, 1]);
    expect((await t.snapshot())?.status).toBe("completed");
  });

  it("shows complete document windows to the next decision and reviewer after compaction and restart", async () => {
    const marker = "The approved date is December twenty-third.";
    const text =
      "Account details. ".repeat(640) +
      marker +
      " ".repeat(1500) +
      "A second window.";
    const t = await task(
      "Use my attached document only. Report its approved date.",
      (i, run) => {
        if (i < 2)
          return [
            {
              name: "read_file",
              input: { fileId: run.input.files[0]!.id, offset: i * 12000 },
            },
          ];
        return marker;
      },
      { document: text },
    );
    await t.advanceMany(3);
    await t.restart();
    await t.drain();
    expect(t.prompts[1]).toContain(marker);
    expect(t.prompts[2]).toContain("A second window.");
    expect(t.reviews[0]).toContain(marker);
    expect(t.reviews[0]).toContain("A second window.");
    expect(t.tools.flat()).not.toContain("http_get");
    expect((await t.snapshot())?.status).toBe("completed");
  });

  it("continues after a changed strategy finds a new document range in a batch", async () => {
    const absent = randomUUID();
    const t = await task(
      "Use only my attached document. Tell me the season.",
      (i, run) => {
        if (i < 2) return [{ name: "read_file", input: { fileId: absent } }];
        if (i === 2)
          return [
            { name: "read_file", input: { fileId: run.input.files[0]!.id } },
            { name: "read_file", input: { fileId: absent } },
          ];
        return "Spring.";
      },
      { document: "The season is spring." },
    );
    await t.drain();
    expect(t.prompts[2]).toContain("This approach has stalled");
    expect(t.prompts[3]).toContain("The season is spring.");
    expect((await t.snapshot())?.status).toBe("completed");
  });

  it("does not count a window already covered by two previous reads as new progress", async () => {
    const t = await task(
      "Use only this document. Identify its season.",
      (i, run) =>
        (i === 0 ? [0, 12_000] : [6_000]).map((offset) => ({
          name: "read_file",
          input: { fileId: run.input.files[0]!.id, offset },
        })),
      { document: "Spring. ".repeat(3000) },
    );
    await t.advanceMany(4);
    expect((await t.load()).work.progress.at(-1)?.progress).toBe(true);
    await t.restart();
    await t.advanceMany(2);
    expect((await t.load()).work.progress.at(-1)?.progress).toBe(false);
    await t.drain();
    expect(t.prompts).toHaveLength(4);
    expect(t.prompts[3]).toContain("This approach has stalled");
    expect((await t.snapshot())?.status).toBe("blocked");
  });

  it("cannot pause, steer or queue a new charge after a deadline, and still accepts Stop", async () => {
    const t = await task("Say hello.", () => "Unexpected");
    await db().query(
      "UPDATE chat_runs SET deadline_at=now()-interval '1 second' WHERE id=$1",
      [t.id],
    );
    for (const command of [
      { type: "pause" },
      { type: "steer", text: "Another instruction." },
      { type: "queue_next", text: "Another task." },
    ] as const)
      await expect(t.command(command)).rejects.toMatchObject({ code: "stale" });
    expect((await getInferenceQuota(t.userId)).account.used).toBe(1);
    await t.command({ type: "stop" }, 999);
    expect(await t.advance()).toEqual({ state: "done" });
    expect((await t.snapshot())?.status).toBe("cancelled");
    expect(t.prompts).toHaveLength(0);
  });

  it("can recover from repeated verification failures by excluding an extra draft", async () => {
    const t = await task(
      "Create one TXT file containing the word Spring.",
      async (i, run) => {
        if (i === 0)
          return ["extra", "correct"].map((name) => ({
            name: "create_file",
            input: {
              name,
              format: "txt",
              content: name === "extra" ? "Old private version" : "Spring",
            },
          }));
        if (i === 3) {
          const files = await latestDrafts(run);
          return [
            {
              name: "discard_draft",
              input: { id: files.find((f) => f.name === "extra.txt")!.id },
            },
          ];
        }
        return "The requested file is ready.";
      },
    );
    await t.drain();
    expect(t.prompts[2]).toContain("Deliver a single file");
    expect(t.prompts[3]).toContain("This approach has stalled");
    expect((await t.snapshot())?.status).toBe("completed");
    expect((await t.snapshot())?.files.map((f) => f.name)).toEqual([
      "correct.txt",
    ]);
    expect((await t.turn())![1]!.files?.map((f) => f.name)).toEqual([
      "correct.txt",
    ]);
    const versions = await latestDrafts(t);
    expect(versions).toHaveLength(2);
    const used = (
      await db().query(
        "SELECT usage_json AS usage FROM chat_runs WHERE id=$1",
        [t.id],
      )
    ).rows[0].usage;
    expect(used.storedBytes).toBe(
      versions.reduce((n, f) => n + f.size, 0) + Buffer.byteLength("Spring"),
    );
    expect(t.reviews[0]).not.toContain("Old private version");
  });

  it("detects a create and discard cycle despite fresh draft and call IDs", async () => {
    const t = await task("Create a TXT file.", async (i, run) => {
      if (i % 2 === 0)
        return [
          {
            name: "create_file",
            input: { name: "note", format: "txt", content: "Spring" },
          },
        ];
      const current = (await latestDrafts(run)).find(
        (f) => !run.work.discardedDrafts?.includes(f.id),
      );
      return [{ name: "discard_draft", input: { id: current!.id } }];
    });
    await t.drain();
    expect(t.prompts).toHaveLength(6);
    expect(t.prompts[5]).toContain("This approach has stalled");
    expect((await t.snapshot())?.status).toBe("blocked");
    expect((await t.turn())![1]!.files ?? []).toEqual([]);
  });

  it("refuses to report a requested send on a private-draft worker", async () => {
    const t = await task(
      "Send an invitation to the team.",
      () => "The invitation was sent.",
    );
    await t.drain();
    expect((await t.snapshot())?.status).toBe("blocked");
    expect(t.reviews).toHaveLength(0);
    expect((await t.turn())![1]!.content).not.toContain("was sent");
    expect(t.prompts).toHaveLength(3);
  });

  it("persists a capacity wait without billing and releases the slot before model backoff", async () => {
    const t = await task("Say hello.", (i) => {
      if (i === 0) throw Error("Transient");
      return "Hello.";
    });
    const { claimTaskSlot, releaseTaskSlot } = await import("./admission");
    const token = randomUUID();
    const connection = await db().connect();
    try {
      const client = connection as unknown as Parameters<
        typeof claimTaskSlot
      >[0];
      expect(await claimTaskSlot(client, t.userId, token, 60)).toBe(true);
      expect(await t.advance()).toMatchObject({ state: "sleep" });
      const row = await t.load();
      expect(row.status).toBe("waiting");
      expect(row.usage.attempts).toBe(0);
      expect(row.slot).toBeNull();
      expect(row.wakeInMs).toBeGreaterThan(0);
      expect(await claimDispatches(t.id)).toEqual([]);
      await releaseTaskSlot(client, token);
    } finally {
      connection.release();
    }
    await db().query("UPDATE chat_runs SET next_wake_at=now() WHERE id=$1", [
      t.id,
    ]);
    await t.advanceMany(1);
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    expect((await t.load()).slot).toBeNull();
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
  });

  it("persists transient reads, respects Retry-After and stops after two retries across restarts", async () => {
    for (const succeeds of [true, false]) {
      const t = await task("Research Slotwise.", (i) =>
        i === 0 ? reads.slice(0, 1) : "The source gives a price.",
      );
      const fetch = vi.fn(async () => {
        if (succeeds && fetch.mock.calls.length === 3)
          return Response.json({ data: { content: "The price is $8." } });
        return new Response(null, {
          status: 429,
          headers: { "retry-after": "11" },
        });
      });
      vi.stubGlobal("fetch", fetch);
      await t.advanceMany(2);
      for (let i = 1; i <= 2; i++) {
        const result = await t.advance();
        expect(result).toMatchObject({
          state: "sleep",
          delayMs: expect.any(Number),
        });
        if (result.state === "sleep")
          expect(result.delayMs).toBeGreaterThanOrEqual(11000);
        const run = await t.load();
        expect(run.usage.pageReads).toBe(i);
        expect(run.slot).toBeNull();
        expect((await getActions(run))[0]?.state).toBe("pending");
        expect(await readSources(run)).toHaveLength(i);
        expect((await t.advance()).state).toBe("sleep");
        expect(fetch).toHaveBeenCalledTimes(i);
        await t.restart();
        await db().query(
          "UPDATE chat_runs SET next_wake_at=now() WHERE id=$1",
          [t.id],
        );
      }
      await t.advanceMany(1);
      const run = await t.load();
      expect(run.usage.pageReads).toBe(3);
      expect(run.work.next).toBe("decide");
      expect((await getActions(run))[0]?.state).toBe(
        succeeds ? "succeeded" : "failed",
      );
      expect((await readSources(run)).map((s) => s.status)).toEqual([
        429,
        429,
        succeeds ? 200 : 429,
      ]);
      await t.drain();
      expect(fetch).toHaveBeenCalledTimes(3);
      expect((await t.snapshot())?.status).toBe(
        succeeds ? "completed" : "blocked",
      );
    }
  });

  it("uses a negative review to repair the affected criterion and checks the new version once", async () => {
    const t = await task(
      "Write a two-line poem. Mention a river.",
      (i) =>
        i ? "A river listens.\nClouds answer." : "Clouds drift.\nThe sun sets.",
      {
        review: (i, run) => [
          {
            name: "submit_review",
            input: {
              items: run.work.requirements.map((r, n) => ({
                requirementId: r.id,
                status: !i && n === 1 ? "failed" : "passed",
                sourceIds: [],
                feedback:
                  !i && n === 1
                    ? "The poem needs to mention a river."
                    : "The two lines meet this part of the request.",
              })),
            },
          },
        ],
      },
    );
    await t.advanceMany(4);
    expect((await t.snapshot())?.requirements.every((r) => !r.checked)).toBe(
      true,
    );
    expect(await t.turn()).toBeNull();
    await t.drain();
    expect(t.prompts[1]).toContain("The poem needs to mention a river.");
    expect(t.reviews).toHaveLength(2);
    expect((await t.turn())![1]!.content).toBe(
      "A river listens.\nClouds answer.",
    );
    expect((await t.snapshot())?.requirements.every((r) => r.checked)).toBe(
      true,
    );
  });

  it("rejects a made-up quotation even when the model would pass its own work", async () => {
    const document = "The final delivery is due on Friday at noon.";
    const t = await task(
      "Quote the delivery deadline from the attached document.",
      (i, run) => {
        if (!i)
          return [
            { name: "read_file", input: { fileId: run.input.files[0]!.id } },
          ];
        if (i === 1) return "“The final delivery is due on Monday at noon.”";
        return "“" + document + "”";
      },
      { document },
    );
    await t.drain();
    expect(t.prompts[2]).toContain("absent from the sources");
    expect(t.reviews).toHaveLength(1);
    expect((await t.turn())![1]!.content).toContain("Friday");
    expect((await t.snapshot())?.status).toBe("completed");
  });

  it("keeps Stop in force during reconciliation and permits no further model work", async () => {
    const t = await task("Write a poem.", () => "Poem");
    await t.command({ type: "stop" });
    const run = await t.load();
    const lease = await claimOperation(run, { kind: "reconcile" });
    const { saveStep } = await import("./operations");
    await saveStep(lease, { work: run.work, status: "working", message: "" });
    expect((await t.snapshot())?.status).toBe("stopping");
    await t.drain();
    expect((await t.snapshot())?.status).toBe("cancelled");
    expect(t.prompts).toHaveLength(0);
  });
});
