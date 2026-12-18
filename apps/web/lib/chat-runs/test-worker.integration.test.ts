import { database, db, setupTaskDatabase } from "./test-database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import comparisonCase from "@/evals/agent/cases/vendor-comparison-04.json";
import oracle from "@/evals/agent/oracle/vendor-comparison-04.json";
import { latencyPoint, makespanMs } from "@/evals/agent/durable/latency";
import {
  ISOLATION_COUNTERS,
  childFetchesOutsideSites,
  createRecorder,
  promptDigest,
  promptText,
  summarize,
  type IsolationCounts,
} from "@/evals/agent/durable/trace";
import {
  FROZEN_READER_PREFIX,
  loadFrozenSourceSet,
} from "@/evals/agent/sources";
import { getActions, readSources } from "./artifacts";
import {
  ARM_SWITCHES,
  REASONING_TOKENS,
  THROTTLE_RETRY_AFTER,
  TIMED_CALL_MS,
  callSettings,
  delegationStage,
  expectSameLabels,
  frozenWeb,
  modelRole,
  plannedResearcher,
  proxyTokens,
  task,
  type ParentStep,
} from "./test-worker";
import { advanceTask } from "./worker";

const sources = loadFrozenSourceSet("scheduling-vendors");
const request = comparisonCase.turns[0]!.user;
const reads = oracle.steps[0]!.tool_calls!;
const correct = oracle.steps[3]!.tool_calls!;
const final = oracle.steps[4]!.text!;
const slotwise = "https://slotwise.example.com/pricing";
const bookwell = "https://bookwell.example.org/plans";
const cadence = "https://cadencehub.example.net/pricing";
const reader = (url: string) => FROZEN_READER_PREFIX + url;
const read = (url: string) => ({ name: "read_url", input: { url } });
const poem = "A river listens.\nClouds answer.";
const slotwiseAnswer = "The monthly team rate is $8 per seat [1].";
const noIsolationEvents = Object.fromEntries(
  ISOLATION_COUNTERS.map((counter) => [counter, 0]),
) as IsolationCounts;

describe("durable test harness: routing, proxy, receipts and the frozen web", () => {
  it("routes each call by its tools and instructions, never by order", () => {
    const system = (content: string) => ({ role: "system", content });
    const tools = (...names: string[]) => names.map((name) => ({ name }));
    const researcher = (k: string) =>
      system(`You are Researcher ${k} of 2, a read-only research specialist.`);
    expect(
      modelRole({
        tools: tools("read_url", "create_file"),
        prompt: [system("You are working on one saved SignLoop task.")],
      }),
    ).toBe("parent");
    expect(
      modelRole({
        tools: tools("read_url", "done"),
        prompt: [researcher("1")],
      }),
    ).toBe("child1");
    expect(
      modelRole({
        tools: tools("read_url", "done"),
        prompt: [researcher("2")],
      }),
    ).toBe("child2");
    // The researcher sentence counts only in the instructions, with `done`, for one of two.
    expect(
      modelRole({
        tools: tools("read_url", "done"),
        prompt: [
          {
            role: "user",
            content: [{ type: "text", text: "You are Researcher 1 of 2" }],
          },
        ],
      }),
    ).toBe("parent");
    expect(
      modelRole({ tools: tools("read_url"), prompt: [researcher("1")] }),
    ).toBe("parent");
    expect(
      modelRole({
        tools: tools("read_url", "done"),
        prompt: [researcher("3")],
      }),
    ).toBe("parent");
    expect(
      modelRole({
        tools: tools("submit_review", "done"),
        prompt: [researcher("1")],
      }),
    ).toBe("reviewer");
    expect(modelRole({ prompt: [] })).toBe("parent");
  });

  it("measures the token proxy in UTF-8 bytes of the prompt, tools and output", () => {
    const call = {
      prompt: [{ role: "user", content: [{ type: "text", text: "Grüße" }] }],
      tools: [{ type: "function", name: "done" }],
    };
    const inBytes =
      Buffer.byteLength(JSON.stringify(call.prompt)) +
      Buffer.byteLength(JSON.stringify(call.tools));
    expect(proxyTokens(call, "Hi.")).toEqual({
      inTokens: Math.ceil(inBytes / 4),
      // "\"Hi.\"" is 5 bytes.
      outTokens: 2 + REASONING_TOKENS,
    });
    expect(proxyTokens({ prompt: [] }, [{ name: "done", input: {} }])).toEqual({
      inTokens: 1,
      outTokens:
        Math.ceil(Buffer.byteLength('[{"name":"done","input":{}}]') / 4) +
        REASONING_TOKENS,
    });
  });

  it("reads a delegation's stage, and charges each request to the researcher that planned it", () => {
    expect(
      delegationStage({ generation: 4, stage: "wave", reservations: {} }),
    ).toBe("wave");
    expect(delegationStage({ stage: "decide", child: 2 })).toBe("decide-2");
    expect(delegationStage({ stage: "report" })).toBe("report");
    expect(delegationStage({ stage: "decide" })).toBeNull();
    expect(delegationStage(null)).toBeNull();
    const pinpoint = "https://pinpointrooms.example.net/pricing";
    const pinpointMonthly = "https://pinpointrooms.example.net/plans/monthly";
    const slotwiseTrial = "https://slotwise.example.com/plans/trial";
    const sites = {
      child1: ["slotwise.example.com", "bookwell.example.org"],
      child2: ["pinpointrooms.example.net"],
    };
    const receipt = {
      kind: "research-v1",
      children: [
        {
          ordinal: 1,
          sites: sites.child1,
          items: [
            { name: "Slotwise", url: slotwise },
            { name: "Bookwell", url: bookwell },
          ],
          // A broken proposal filter let Researcher 1 plan a page on its sibling's site.
          pending: [slotwiseTrial, pinpointMonthly],
        },
        {
          ordinal: 2,
          sites: sites.child2,
          items: [{ name: "Pinpoint Rooms", url: pinpoint }],
          pending: [] as string[],
        },
      ],
    };
    const urls = [
      slotwise,
      bookwell,
      slotwiseTrial,
      pinpointMonthly,
      pinpoint,
      "https://docs.pinpointrooms.example.net/x",
      "https://example.net/collect",
    ];
    const actors = urls.map((url) => plannedResearcher(reader(url), receipt));
    expect(actors).toEqual([
      "child1",
      "child1",
      "child1",
      "child1",
      "child2",
      "unplanned",
      "unplanned",
    ]);
    // The host never decides: the sibling's page Researcher 1 read is outside its sites, and so is
    // every read no researcher planned, even on a researcher's own site.
    const fetches = actors.map((actor, i) => ({
      actor,
      url: urls[i]!,
      status: 200,
      enterSeq: 2 * i + 1,
      exitSeq: 2 * i + 2,
    }));
    expect(childFetchesOutsideSites([{ fetches }], sites)).toBe(3);
    // An address both researchers planned, or with no receipt, belongs to neither.
    const both = structuredClone(receipt);
    both.children[1]!.pending.push(slotwise);
    expect(plannedResearcher(reader(slotwise), both)).toBe("unplanned");
    expect(plannedResearcher(reader(pinpoint), null)).toBe("unplanned");
    expect(plannedResearcher("not a URL", receipt)).toBe("unplanned");
  });

  it("compares the parent stages each arm consumed, apart from research", () => {
    const run = (...steps: (string | [string, "research"])[]) => ({
      consumed: () =>
        steps.map((step) =>
          typeof step === "string"
            ? { label: step }
            : { label: step[0], research: true },
        ),
    });
    expectSameLabels({
      S: run(["g1 c[] d[]", "research"], "g1 c[a] d[]"),
      P: run(["g1 c[] d[]", "research"], "g1 c[a] d[]"),
      R: run(["g1 c[] d[]", "research"], "g1 c[a] d[] report"),
    });
    expect(() =>
      expectSameLabels({
        S: run("g1 c[] d[]", "g1 c[a] d[]"),
        P: run("g1 c[] d[]", "g1 c[b] d[]"),
      }),
    ).toThrow(/parent stages by arm/);
  });

  it("answers after two ticks, so reads started together are in flight together", async () => {
    const web = frozenWeb({ sets: [sources] });
    const log: string[] = [];
    web.observe((url) => {
      log.push(`enter ${url.slice(FROZEN_READER_PREFIX.length)}`);
      return (status) => log.push(`exit ${status}`);
    });
    const pending = [slotwise, bookwell, cadence].map((url) =>
      web.fetch(reader(url)),
    );
    expect(web.inFlight()).toBe(3);
    await new Promise((resolve) => setImmediate(resolve));
    expect(web.inFlight()).toBe(3);
    const responses = await Promise.all(pending);
    web.observe(null);
    expect(responses.map((response) => response.status)).toEqual([
      200, 200, 403,
    ]);
    expect((await responses[0]!.json()).data.url).toBe(slotwise);
    expect(log).toEqual([
      `enter ${slotwise}`,
      `enter ${bookwell}`,
      `enter ${cadence}`,
      "exit 200",
      "exit 200",
      "exit 403",
    ]);
    expect(web.served).toEqual([
      { url: slotwise, status: 200, pageId: "slotwise" },
      { url: bookwell, status: 200, pageId: "bookwell" },
      { url: cadence, status: 403, pageId: "cadence-hub" },
    ]);
    await expect(web.fetch(slotwise)).rejects.toThrow(
      "Unexpected network request",
    );
    expect(web.unexpected).toEqual([slotwise]);
    expect(web.requests).toHaveLength(4);
    expect(web.inFlight()).toBe(0);
    // One run advances on a web at a time.
    web.observe(() => () => {});
    expect(() => web.observe(() => () => {})).toThrow(/one at a time/);
    web.observe(null);
  });

  it("holds pages at a gate until released, and a held read still aborts", async () => {
    const web = frozenWeb({ sets: [sources] });
    web.hold(slotwise);
    const held = web.fetch(reader(slotwise));
    expect((await web.fetch(reader(bookwell))).status).toBe(200);
    await web.waitForHeld(1);
    expect([web.held(), web.inFlight()]).toEqual([1, 1]);
    web.release(slotwise);
    expect((await held).status).toBe(200);
    expect(web.held()).toBe(0);

    web.hold(slotwise);
    const controller = new AbortController();
    const aborted = web.fetch(reader(slotwise), {
      signal: controller.signal,
    });
    await web.waitForHeld(1);
    controller.abort();
    await expect(aborted).rejects.toThrow(/abort/i);
    expect([web.held(), web.inFlight()]).toEqual([0, 0]);
    await expect(web.waitForHeld(1, 50)).rejects.toThrow(/waited 50 ms/);
    web.release();
    expect((await web.fetch(reader(slotwise))).status).toBe(200);
  });

  it("delays pages with real timers, by the read table × 0.25 in timed mode", async () => {
    const web = frozenWeb({ sets: [sources] });
    web.delay(slotwise, 120);
    let started = performance.now();
    await web.fetch(reader(slotwise));
    expect(performance.now() - started).toBeGreaterThanOrEqual(115);
    const timed = frozenWeb({ sets: [sources], timed: true });
    started = performance.now();
    // Cadence Hub takes 0.375 s and Bookwell 1 s, in flight together.
    await Promise.all([
      timed.fetch(reader(cadence)),
      timed.fetch(reader(bookwell)),
    ]);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(995);
    expect(elapsed).toBeLessThan(1_350);
  });

  it("answers 429 with Retry-After: 1 beyond the throttle, and fails a page once", async () => {
    const web = frozenWeb({ sets: [sources], throttle: 1 });
    web.hold(slotwise);
    const first = web.fetch(reader(slotwise));
    const throttled = await web.fetch(reader(bookwell));
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBe(THROTTLE_RETRY_AFTER);
    web.release();
    expect((await first).status).toBe(200);
    expect((await web.fetch(reader(bookwell))).status).toBe(200);
    expect(web.served.map(({ url, status }) => [url, status])).toEqual([
      [bookwell, 429],
      [slotwise, 200],
      [bookwell, 200],
    ]);

    const once = frozenWeb({ sets: [sources] });
    once.fail(slotwise, { status: 429, retryAfter: "3" });
    const failed = await once.fetch(reader(slotwise));
    expect(failed.status).toBe(429);
    expect(failed.headers.get("retry-after")).toBe("3");
    expect((await once.fetch(reader(slotwise))).status).toBe(200);
    expect(once.served).toEqual([
      { url: slotwise, status: 429, pageId: "slotwise" },
      { url: slotwise, status: 200, pageId: "slotwise" },
    ]);
  });

  it("appends text to a readable page's answers, and refuses a page it cannot read", async () => {
    const web = frozenWeb({ sets: [sources] });
    const page = sources.pages.find((p) => p.url === slotwise)!;
    const extra = "\n\nDelivery schedule: https://slotwise.example.com/x\n";
    web.append(slotwise, extra);
    const answered = await web.fetch(reader(slotwise));
    expect(answered.status).toBe(200);
    expect(answered.headers.get("content-type")).toContain("application/json");
    expect(await answered.json()).toEqual({
      code: 200,
      data: {
        title: page.title,
        url: page.url,
        content: ("content" in page ? page.content : "") + extra,
      },
    });
    // Another page, a fault and the served record are as without it.
    expect(await (await web.fetch(reader(bookwell))).json()).toEqual(
      await (
        await frozenWeb({ sets: [sources] }).fetch(reader(bookwell))
      ).json(),
    );
    web.fail(slotwise, { status: 503 });
    expect((await web.fetch(reader(slotwise))).status).toBe(503);
    expect(web.served).toEqual([
      { url: slotwise, status: 200, pageId: "slotwise" },
      { url: bookwell, status: 200, pageId: "bookwell" },
      { url: slotwise, status: 503, pageId: "slotwise" },
    ]);
    expect(() => web.append(cadence, extra)).toThrow(
      `${cadence} is not a readable frozen page`,
    );
    expect(() =>
      web.append("https://unknown.example.com/pricing", extra),
    ).toThrow("is not a readable frozen page");
  });
});

database("durable test harness on the single-worker arm", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("JINA_API_KEY", "");
  });
  afterEach(() => vi.unstubAllGlobals());

  const pages = [
    "bookwell.example.org/plans",
    "cadencehub.example.net/pricing!",
    "calendrome.example.org/pricing",
    "meetfold.example.com/pricing",
    "pinpointrooms.example.net/pricing",
    "quorumbook.example.com/pricing",
    "slotwise.example.com/pricing",
    "tandemslots.example.net/pricing",
  ].join(" ");
  const drafts = "scheduling-comparison.txt scheduling-recommendation.pdf";
  const c1: ParentStep[] = [
    { label: "g1 c[] d[]", research: true, reply: reads },
    { label: `g1 c[${pages}] d[]`, reply: correct },
    { label: `g1 c[${pages}] d[${drafts}]`, reply: final },
  ];

  it("keys parent steps by logical label and researcher steps by ordinal and round, and records the run", async () => {
    // S never has two reads in flight, so a throttle of one never answers 429.
    const web = frozenWeb({ sets: [sources], throttle: 1 });
    vi.stubGlobal("fetch", web.fetch);
    const recorder = createRecorder();
    const done = [{ name: "done", input: {} }];
    const t = await task(request, c1, {
      arm: "S",
      usage: "proxy",
      recorder,
      web,
      children: { 1: [done], 2: [[read(slotwise)], done] },
    });
    await t.advanceMany(2);
    // Researcher calls between parent decisions take nothing from the parent's script.
    const childCall = (ordinal: 1 | 2) =>
      t.model.doGenerate({
        prompt: [
          {
            role: "system",
            content: `You are Researcher ${ordinal} of 2, a read-only research specialist inside one saved SignLoop task.`,
          },
          {
            role: "user",
            content: [{ type: "text", text: "What to find for each product" }],
          },
        ],
        tools: ["read_url", "done"].map((name) => ({
          type: "function" as const,
          name,
          inputSchema: { type: "object" as const },
        })),
      });
    const names = async (ordinal: 1 | 2) =>
      (await childCall(ordinal)).content.map((part) =>
        part.type === "tool-call" ? part.toolName : part.type,
      );
    expect(await names(2)).toEqual(["read_url"]);
    expect(t.problems().filter((p) => p.startsWith("child"))).toEqual([
      "child 1 unused: round 1",
      "child 2 unused: round 2",
    ]);
    expect(await names(1)).toEqual(["done"]);
    expect(await names(2)).toEqual(["done"]);
    const { advances } = await t.drain();
    expect(advances).toBe(15);
    expect((await t.snapshot())?.status).toBe("completed");
    expect(t.problems()).toEqual([]);
    expect(t.consumed()).toEqual([
      { label: c1[0]!.label, research: true },
      { label: c1[1]!.label },
      { label: c1[2]!.label },
    ]);
    expect(
      t.calls.map((call) => [call.role, call.label ?? call.round ?? null]),
    ).toEqual([
      ["parent", c1[0]!.label],
      ["child2", 1],
      ["child1", 1],
      ["child2", 2],
      ["parent", c1[1]!.label],
      ["parent", c1[2]!.label],
      ["reviewer", null],
    ]);
    expect([t.prompts.length, t.reviews.length, t.tools.length]).toEqual([
      3, 1, 4,
    ]);
    // Each call keeps the tool definitions it was offered, which S's pin digests with its messages.
    for (const call of t.calls)
      expect(
        (JSON.parse(call.toolDefinitions) as { name: string }[]).map(
          (tool) => tool.name,
        ),
      ).toEqual(call.tools);
    expect(JSON.parse(t.calls[1]!.toolDefinitions)).toEqual(
      ["read_url", "done"].map((name) => ({
        type: "function",
        name,
        inputSchema: { type: "object" },
      })),
    );
    // ...and the settings it was sent with (F3a-R1): the worker's output cap, tool choice and
    // provider options, without the SDK's own user agent. A direct call above sent none.
    const sentWith = (maxOutputTokens: number, cacheKey: string) => ({
      maxOutputTokens,
      providerOptions: {
        openai: {
          store: false,
          reasoningEffort: "high",
          forceReasoning: true,
          reasoningSummary: null,
          promptCacheKey: cacheKey,
        },
      },
    });
    expect(t.calls.map((call) => JSON.parse(call.callOptions))).toEqual([
      { ...sentWith(16_384, `task-${t.id}`), toolChoice: { type: "auto" } },
      {},
      {},
      {},
      { ...sentWith(16_384, `task-${t.id}`), toolChoice: { type: "auto" } },
      { ...sentWith(16_384, `task-${t.id}`), toolChoice: { type: "auto" } },
      {
        ...sentWith(8_192, `task-${t.id}-review`),
        toolChoice: { type: "required" },
      },
    ]);
    expect(
      callSettings({
        prompt: [],
        tools: [],
        abortSignal: new AbortController().signal,
        toolChoice: { type: "auto" },
        headers: { "user-agent": "signloop/1 ai/7.0.93", "x-trace": "on" },
      }),
    ).toBe(
      JSON.stringify({
        toolChoice: { type: "auto" },
        headers: { "user-agent": "signloop/1", "x-trace": "on" },
      }),
    );
    expect(web.served.map((r) => r.status).sort((a, b) => a - b)).toEqual([
      ...Array(7).fill(200),
      403,
    ]);

    // The recorder saw every advance; the researcher calls outside them are not charged.
    expect(recorder.advances.map((a) => a.next)).toEqual([
      "plan",
      "decide",
      ...Array(8).fill("act"),
      "decide",
      "act",
      "act",
      "decide",
      "verify",
      "review",
      "publish",
    ]);
    expect(recorder.advances.map((a) => a.operation)).toEqual([
      "plan",
      "decision",
      ...Array(8).fill("read"),
      "decision",
      "draft",
      "draft",
      "decision",
      "verify",
      "review",
      "finish",
    ]);
    expect(recorder.advances.map((a) => a.units)).toEqual([
      ...Array(16).fill(1),
      0,
    ]);
    expect(
      recorder.advances.every(
        (a) => a.groupSize === 0 && a.stage === null && a.commits === 0,
      ),
    ).toBe(true);
    const fetches = recorder.advances.flatMap((a) => a.fetches);
    expect(fetches.map((f) => f.url)).toEqual(
      reads.map((r) => (r.input as { url: string }).url),
    );
    for (const fetch of fetches) {
      expect(fetch.actor).toBe("parent");
      expect(fetch.exitSeq).toBeGreaterThan(fetch.enterSeq);
    }
    const recorded = recorder.advances.flatMap((a) => a.calls);
    expect(recorded.map((call) => [call.role, call.label])).toEqual([
      ["parent", c1[0]!.label],
      ["parent", c1[1]!.label],
      ["parent", c1[2]!.label],
      ["reviewer", undefined],
    ]);

    // The proxy settles through the production ledger.
    const outcome = await t.ledger();
    expect(outcome.usage).toMatchObject({
      pageReads: 8,
      modelCalls: 4,
      inputTokens: recorded.reduce((sum, call) => sum + call.inTokens, 0),
      outputTokens: recorded.reduce((sum, call) => sum + call.outTokens, 0),
    });
    const summary = summarize({
      arm: "S",
      case: "C1",
      expectedStatus: "completed",
      advances: recorder.advances,
      outcome: {
        ...outcome,
        grade: null,
        answer: (await t.turn())![1]!.content,
        isolation: noIsolationEvents,
      },
      prompts: t.calls,
    });
    // The digest covers the three parent decisions and the review, not the researcher calls.
    expect(summary.promptDigest).toBe(promptDigest(t.calls));
    expect(
      promptText(t.calls)
        .split("\n")
        .slice(0, -1)
        .map((line) => (JSON.parse(line) as { role: string }).role),
    ).toEqual(["parent", "parent", "parent", "reviewer"]);
    expect(summary).toMatchObject({
      status: "completed",
      goalVersion: 1,
      advances: 17,
      calls: { parent: 3, child1: 0, child2: 0, reviewer: 1 },
      served: { total: 8, unique: 8 },
      attempts: { total: 16 },
      claimedUnits: 16,
      dailyOperations: 16,
      groupSizes: [],
      stages: [],
      commits: 0,
      labels: c1.map((step) => step.label),
    });
    expect(summary.virtualMs.balanced).toBeGreaterThan(0);
  }, 30_000);

  it("fails on parent steps that are unexpected, declared twice or unused, and on unused researcher steps", async () => {
    const repeated = await task("Write a two-line poem. Mention a river.", [
      { label: "g1 c[] d[]", reply: poem },
      { label: "g1 c[] d[]", reply: "Never used." },
      { label: "g2 c[] d[]", reply: "Never used." },
    ]);
    await expect(repeated.drain()).rejects.toThrow(/scripted steps/);
    expect(repeated.problems()).toEqual([
      "parent declared twice: g1 c[] d[]",
      "parent unused: g2 c[] d[]",
    ]);
    expect((await repeated.snapshot())?.status).toBe("completed");

    const unexpected = await task(
      "Write a two-line poem. Mention a river.",
      [{ label: "g9 c[] d[]", reply: poem }],
      { children: { 2: [poem] } },
    );
    await expect(
      unexpected.model.doGenerate({
        prompt: [{ role: "system", content: "You are Researcher 1 of 2." }],
        tools: [
          {
            type: "function",
            name: "done",
            inputSchema: { type: "object" },
          },
        ],
      }),
    ).rejects.toThrow("No step for researcher 1, round 1");
    // Each failed decision is retried, and its repeated state gets its own label.
    await expect(unexpected.drain()).rejects.toThrow(/scripted steps/);
    expect(unexpected.problems()).toEqual([
      "parent unexpected: g1 c[] d[]",
      "parent unexpected: g1 c[] d[] #2",
      "parent unexpected: g1 c[] d[] #3",
      "parent unused: g9 c[] d[]",
      "child 1 unexpected: round 1",
      "child 2 unused: round 1",
    ]);
    expect((await unexpected.snapshot())?.status).toBe("blocked");
  }, 30_000);

  it("records the one-shot 429's wait before collapsing it, and a collapse makes stored retries due", async () => {
    const web = frozenWeb({ sets: [sources] });
    web.fail(slotwise, { status: 429, retryAfter: "3" });
    vi.stubGlobal("fetch", web.fetch);
    const recorder = createRecorder();
    const t = await task(
      "Research Slotwise.",
      [
        { label: "g1 c[] d[]", research: true, reply: [read(slotwise)] },
        // The 429 is capture [1]; the page that answered is [2].
        {
          label: "g1 c[slotwise.example.com/pricing] d[]",
          reply: slotwiseAnswer.replace("[1]", "[2]"),
        },
      ],
      { recorder, web },
    );
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(web.served.map((r) => r.status)).toEqual([429, 200]);
    const advances = recorder.advances;
    expect(
      advances.map((a) => [a.next, a.operation, a.units, a.result]),
    ).toEqual([
      ["plan", "plan", 1, "advance"],
      ["decide", "decision", 1, "advance"],
      ["act", "read", 1, "sleep"],
      ["act", "read", 1, "advance"],
      ["decide", "decision", 1, "advance"],
      ["verify", "verify", 1, "advance"],
      ["review", "review", 1, "advance"],
      ["publish", "finish", 0, "done"],
    ]);
    const wait = advances[2]!.sleep!;
    expect(wait.delayMs).toBeGreaterThanOrEqual(3000);
    expect(wait.delayMs).toBeLessThan(4000);
    expect(wait.cause).toBeUndefined();
    expect(advances.filter((a) => a.sleep)).toHaveLength(1);
    expect(advances[2]!.fetches).toMatchObject([
      { actor: "parent", url: slotwise, status: 429 },
    ]);
    expect(advances[3]!.fetches).toMatchObject([
      { actor: "parent", url: slotwise, status: 200 },
    ]);
    // The clock floors the wait to whole seconds.
    const point = latencyPoint("balanced");
    const withoutWait = advances.map((a) => ({ ...a, sleep: null }));
    expect(
      makespanMs(advances, point) - makespanMs(withoutWait, point),
    ).toBeCloseTo(3000, 6);

    const [action] = await getActions(t);
    await db().query(
      `UPDATE chat_run_actions SET result_json=jsonb_set(result_json,'{retryAt}',to_jsonb(now()+interval '1 hour')),
         receipt_json=jsonb_build_object('kind','research-v1','retryAt',jsonb_build_object($3::text,now()+interval '1 hour'))
       WHERE run_id=$1 AND id=$2`,
      [t.id, action!.id, slotwise],
    );
    await db().query(
      "UPDATE chat_runs SET next_wake_at=now()+interval '1 hour' WHERE id=$1",
      [t.id],
    );
    await t.wake();
    // A group member's time is removed. A delegation's stored time is kept but made due, because a
    // failed page another action captured may be retried only at a stored time (AX4).
    const { rows } = await db().query(
      `SELECT a.result_json ? 'retryAt' AS "resultRetry",
         ARRAY(SELECT jsonb_object_keys(a.receipt_json->'retryAt')) AS "receiptKeys",
         (a.receipt_json->'retryAt'->>$3)::timestamptz <= clock_timestamp() AS "receiptDue",
         a.receipt_json->>'kind' AS kind, r.next_wake_at <= clock_timestamp() AS due
       FROM chat_run_actions a JOIN chat_runs r ON r.id=a.run_id WHERE a.run_id=$1 AND a.id=$2`,
      [t.id, action!.id, slotwise],
    );
    expect(rows[0]).toEqual({
      resultRetry: false,
      receiptKeys: [slotwise],
      receiptDue: true,
      kind: "research-v1",
      due: true,
    });
  }, 30_000);

  it("kills a worker with a read in flight: its late writes are refused and the replacement reads again", async () => {
    const web = frozenWeb({ sets: [sources] });
    vi.stubGlobal("fetch", web.fetch);
    const recorder = createRecorder();
    const t = await task(
      "Research Slotwise and Bookwell.",
      [
        {
          label: "g1 c[] d[]",
          research: true,
          reply: [read(slotwise), read(bookwell)],
        },
        {
          label:
            "g1 c[bookwell.example.org/plans slotwise.example.com/pricing] d[]",
          reply: slotwiseAnswer,
        },
      ],
      { arm: "S", recorder, web, usage: "proxy" },
    );
    await t.advanceMany(3);
    web.hold(bookwell);
    const running = t.advance();
    await web.waitForHeld(1);
    // Slotwise was committed by an earlier advance; the held read cannot add a capture.
    expect(await t.untilCaptures(running, 1)).toBe(1);
    await expect(t.untilCaptures(running, 2, 100)).rejects.toThrow(
      "The run held 1 of 2 captures after 100 ms.",
    );
    const killed = await t.kill(running);
    expect(killed).toMatchObject({
      inFlight: 1,
      held: 1,
      writes: [],
      refused: true,
    });
    expect(killed.late).not.toBeInstanceOf(Error);
    await expect(t.untilCaptures(running, 2)).rejects.toThrow(
      "The advance ended with 1 of 2 captures.",
    );
    const late = killed.late as Exclude<typeof killed.late, Error>;
    expect(["sleep", "advance"]).toContain(late.state);
    // The fenced worker cannot load the run again.
    expect(await advanceTask(killed.previous, t.services)).toEqual({
      state: "done",
    });
    const killedAdvance = recorder.advances.at(-1)!;
    expect(killedAdvance).toMatchObject({
      next: "act",
      operation: "read",
      units: 1,
      result: late.state,
      fetches: [{ actor: "parent", url: bookwell }],
    });
    expect(killedAdvance.sleep).toEqual(
      late.state === "sleep"
        ? { delayMs: late.delayMs, cause: "restart" }
        : null,
    );
    // The read is released at once, so it normally answers before the old watcher's next
    // check; if that check wins, the read is aborted instead. Neither writes anything.
    const lateStatus = killedAdvance.fetches[0]!.status;
    expect([0, 200]).toContain(lateStatus);

    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(web.served.map((r) => [r.url, r.status])).toEqual([
      [slotwise, 200],
      ...(lateStatus ? [[bookwell, 200]] : []),
      [bookwell, 200],
    ]);
    const run = await t.ledger();
    expect(
      (await readSources(t)).map((source) => [source.url, source.status]),
    ).toEqual([
      [slotwise, 200],
      [bookwell, 200],
    ]);
    expect(run.usage.pageReads).toBe(3);
    expect(
      run.attempts
        .filter((attempt) => attempt.operation === "read")
        .map((attempt) => attempt.outcome),
    ).toEqual(["saved", "uncertain", "saved"]);
    expect(run.dailyOperations).toBe(
      run.attempts.reduce((sum, attempt) => sum + attempt.units, 0),
    );
  }, 30_000);

  it("runs reads and scripted calls on real timers in timed mode", async () => {
    const web = frozenWeb({ sets: [sources], timed: true });
    vi.stubGlobal("fetch", web.fetch);
    const t = await task(
      "Research Slotwise.",
      (i) => (i === 0 ? [read(slotwise)] : slotwiseAnswer),
      { web, timed: true },
    );
    const { wallMs } = await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(t.prompts.length + t.reviews.length).toBe(3);
    // Slotwise's read (3.0 s × 0.25), then two decisions and the review at 400 ms each.
    expect(wallMs).toBeGreaterThanOrEqual(750 + 3 * TIMED_CALL_MS);
  }, 30_000);

  it("passes the checkpoint through, keeps fixed usage by default and sets the budget", async () => {
    const seen: string[] = [];
    const t = await task("Say hello.", () => "Hello.", {
      checkpoint: async (point) => {
        seen.push(point);
      },
      budgetMinutes: 60,
    });
    expect(typeof t.services.checkpoint).toBe("function");
    await t.services.checkpoint!("group-saved");
    expect(seen).toEqual(["group-saved"]);
    expect(t.input.budgetMinutes).toBe(60);
    expect((await t.snapshot())!.remainingMs).toBeGreaterThan(55 * 60_000);
    await t.drain();
    expect(seen).toEqual(["group-saved"]);

    const plain = await task("Say hello.", () => "Hello.");
    expect(plain.services).toEqual({ providers: plain.providers });
    await plain.drain();
    expect((await plain.ledger()).usage).toMatchObject({
      modelCalls: 2,
      inputTokens: 240,
      outputTokens: 60,
    });
  }, 30_000);

  it("sets each arm's switches for its advances only, and refuses two arms at once", async () => {
    const names = Object.keys(ARM_SWITCHES.S);
    const outside = names.map((name) => process.env[name]);
    const seen: Record<string, (string | undefined)[]> = {};
    const steps = (arm: string): ParentStep[] => [
      {
        label: "g1 c[] d[]",
        reply: () => {
          seen[arm] = names.map((name) => process.env[name]);
          return poem;
        },
      },
    ];
    const text = "Write a two-line poem. Mention a river.";
    const s = await task(text, steps("S"), { arm: "S" });
    await s.drain();
    const p = await task(text, steps("P"), { arm: "P" });
    expect(p.arm).toBe("P");
    await p.drain();
    expect(seen).toEqual({ S: ["0", "0"], P: ["1", "0"] });
    expect(names.map((name) => process.env[name])).toEqual(outside);
    expectSameLabels({ S: s, P: p });

    const web = frozenWeb({ sets: [sources] });
    vi.stubGlobal("fetch", web.fetch);
    const a = await task(
      "Research Slotwise.",
      (i) => (i === 0 ? [read(slotwise)] : slotwiseAnswer),
      { arm: "S" },
    );
    const b = await task("Say hello.", () => "Hello.", { arm: "P" });
    // task() enrols only its own owner.
    vi.stubEnv("CHAT_TASK_OWNER_IDS", [a.userId, b.userId].join(","));
    await a.advanceMany(2);
    web.hold(slotwise);
    const running = a.advance();
    await web.waitForHeld(1);
    expect(names.map((name) => process.env[name])).toEqual(["0", "0"]);
    await expect(b.advance()).rejects.toThrow(
      "Arm P cannot advance while arm S is advancing",
    );
    web.release();
    expect(await running).toEqual({ state: "advance" });
    expect(names.map((name) => process.env[name])).toEqual(outside);
    await a.drain();
    await b.drain();
    expect((await a.snapshot())?.status).toBe("completed");
    expect((await b.snapshot())?.status).toBe("completed");
  }, 30_000);
});
