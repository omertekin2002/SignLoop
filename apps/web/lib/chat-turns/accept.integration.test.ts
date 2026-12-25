import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { afterwards, resetRoute, routeMocks, signIn, useModel } from "./test-route";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/chat/route";
import { GET as getThread } from "@/app/api/chat/threads/[id]/route";
import { GET as getUsage } from "@/app/api/usage/route";
import { admissionLimits } from "../inference-policy";
import {
  appendChatMessagesToThread,
  claimGenerationOperation,
  createChatThreadForUser,
  getChatThreadByIdForUser,
} from "../server-db";
import { acceptRun } from "../chat-runs/store";
import {
  accountState,
  chatRequest,
  readLines,
  runOf,
  shownText,
  turnOwner,
  turnRowOf,
} from "./test-host";
import type { TurnOwner } from "./types";

// Accepting a message as a turn, through POST /api/chat and real SQL.

const principal = (owner: TurnOwner) => admissionLimits(owner.userId).principal;
const account = (owner: TurnOwner) => accountState(principal(owner));
const written = async (owner: TurnOwner) =>
  (
    await db().query(
      `SELECT (SELECT count(*) FROM chat_messages WHERE thread_id=$1)::int AS messages,
        (SELECT count(*) FROM chat_runs WHERE thread_id=$1)::int AS runs`,
      [owner.threadId],
    )
  ).rows[0];
const threadDetail = async (owner: TurnOwner) =>
  (
    await (
      await getThread(new Request("http://localhost/api/chat/threads/x"), {
        params: Promise.resolve({ id: owner.threadId }),
      })
    ).json()
  ).data;
const holdSlots = async (owner: TurnOwner, count: number, background: boolean) => {
  for (let i = 0; i < count; i++)
    await db().query(
      `INSERT INTO chat_admissions(token,principal,expires_at,slot_kind,background)
       VALUES ($1,$2,now()+interval '1 minute','turn',$3)`,
      [randomUUID(), principal(owner), background],
    );
};

database("accepting a unified turn", () => {
  setupTaskDatabase();
  const owners: TurnOwner[] = [];
  async function owner() {
    const created = await turnOwner();
    owners.push(created);
    signIn(created.userId);
    return created;
  }
  beforeEach(resetRoute);
  afterEach(async () => {
    await afterwards();
    await db().query(
      "SELECT set_chat_turn_controls(true, NULL), set_chat_task_controls(p_restore => 'local')",
    );
    for (const { userId, threadId } of owners.splice(0)) {
      await db().query("DELETE FROM chat_threads WHERE user_id=$1", [userId]);
      await db().query("DELETE FROM chat_admissions WHERE principal=$1", [
        principal({ userId, threadId }),
      ]);
    }
    vi.unstubAllEnvs();
    vi.stubEnv("SKIP_SCHEMA_BOOTSTRAP", "1");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("CHAT_TASK_OWNER_IDS", "");
  });

  it("saves the question, one run and one charge, and shows the question before the answer ends", async () => {
    const o = await owner();
    let release = () => {};
    const hold = new Promise<void>((resolve) => (release = resolve));
    useModel(() => ({ text: "Renewal extends the term.", hold }));
    const response = await POST(chatRequest(o, "Explain renewal\nin one line"));
    expect(response.status).toBe(200);
    expect(response.headers.get("RateLimit")).toMatch(/r=29/);
    const reader = readLines(response);
    await reader.until((line) => line.type === "delta");

    const during = await threadDetail(o);
    expect(during.messages).toMatchObject([
      { role: "user", content: "Explain renewal\nin one line" },
    ]);
    expect(during.title).toMatch(/^(Explain renewal|A better title)$/);
    expect(during.liveTurn).toMatchObject({ status: "working", level: "instant" });
    expect(await account(o)).toEqual({ charged: 1, slots: 1 });

    release();
    const lines = await reader.all();
    expect(lines[0]).toMatchObject({
      type: "turn",
      seq: 1,
      userMessage: { content: "Explain renewal\nin one line" },
    });
    expect(shownText(lines)).toBe("Renewal extends the term.");
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    await afterwards();
    const after = await threadDetail(o);
    expect(after.liveTurn).toBeUndefined();
    expect(after.title).toBe("A better title");
    expect(after.messages).toMatchObject([
      { role: "user" },
      {
        role: "assistant",
        content: "Renewal extends the term.",
        turn: { status: "completed", runId: runOf(lines).id },
      },
    ]);
    expect(JSON.stringify(after)).not.toContain("restricted");
    expect(await account(o)).toEqual({ charged: 1, slots: 0 });
    expect(await written(o)).toEqual({ messages: 2, runs: 1 });
  });

  it("calls no provider and keeps nothing when the commit itself fails", async () => {
    const o = await owner();
    const model = useModel(() => ({ text: "Never" }));
    // Fires at COMMIT, after every statement of the acceptance has succeeded.
    await db().query(`CREATE FUNCTION fail_test_turn() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'commit refused by the test'; END $$`);
    await db().query(`CREATE CONSTRAINT TRIGGER fail_test_turn AFTER INSERT ON chat_runs
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_test_turn()`);
    try {
      const response = await POST(chatRequest(o, "Explain renewal"));
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("refused by the test");
    } finally {
      await db().query("DROP TRIGGER fail_test_turn ON chat_runs");
      await db().query("DROP FUNCTION fail_test_turn()");
    }
    expect(model.doStreamCalls).toHaveLength(0);
    expect(routeMocks.title).not.toHaveBeenCalled();
    expect(await written(o)).toEqual({ messages: 0, runs: 0 });
    expect(await account(o)).toEqual({ charged: 0, slots: 0 });
  });

  it("answers a repeated request from the turn it already has, without a model or a charge", async () => {
    const o = await owner();
    let release = () => {};
    const hold = new Promise<void>((resolve) => (release = resolve));
    const model = useModel(() => ({ text: "One answer.", hold }));
    const turnId = randomUUID();
    const send = (text = "Question", extra = {}) =>
      POST(chatRequest(o, text, { turnId, ...extra }));
    const first = readLines(await send());
    await first.until((line) => line.type === "delta");
    // Let the text reach the log, which is what another device reads.
    await first.until((line) => line.type === "sync" && line.seq >= 2);

    const again = await readLines(await send()).all();
    expect(again).toMatchObject([
      { type: "turn", run: { turnId }, liveTurn: { status: "working" } },
      { type: "handoff", status: "working" },
    ]);
    expect((await send("Another question")).status).toBe(409);
    expect((await send("Question", { level: "deep" })).status).toBe(409);
    // A fresh message waits for the live turn too.
    expect((await POST(chatRequest(o, "Next"))).status).toBe(409);

    release();
    const done = (await first.all()).at(-1);
    expect(await readLines(await send()).all()).toMatchObject([
      { type: "turn", run: { turnId } },
      done!,
    ]);
    expect(model.doStreamCalls).toHaveLength(1);
    expect((await account(o)).charged).toBe(1);
  });

  it("accepts one of two messages sent together, and one of two copies of a message", async () => {
    const o = await owner();
    const model = useModel(() => ({ text: "Answer." }));
    const responses = await Promise.all([
      POST(chatRequest(o, "First")),
      POST(chatRequest(o, "Second")),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    await Promise.all(responses.map((response) => response.text()));
    expect(model.doStreamCalls).toHaveLength(1);
    expect((await account(o)).charged).toBe(1);

    const turnId = randomUUID();
    const copies = await Promise.all([1, 2].map(() => POST(chatRequest(o, "Copy", { turnId }))));
    expect(copies.map((response) => response.status)).toEqual([200, 200]);
    await Promise.all(copies.map((response) => response.text()));
    expect(model.doStreamCalls).toHaveLength(2);
    expect((await account(o)).charged).toBe(2);
    expect(await written(o)).toEqual({ messages: 4, runs: 2 });
  });

  it("lets an account have three unfinished turns, however many chats ask at once", async () => {
    const o = await owner();
    let release = () => {};
    const hold = new Promise<void>((resolve) => (release = resolve));
    const model = useModel(() => ({ text: "Answer.", hold }));
    const threads = [o];
    for (let i = 0; i < 3; i++)
      threads.push({
        userId: o.userId,
        threadId: (await createChatThreadForUser({ userId: o.userId })).id,
      });
    const responses = await Promise.all(
      threads.map((thread) => POST(chatRequest(thread, "At once"))),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([200, 200, 200, 409]);
    const refused = responses.findIndex((response) => response.status === 409);
    expect(await responses[refused]!.json()).toMatchObject({ code: "too_many" });
    expect(await written(threads[refused]!)).toEqual({ messages: 0, runs: 0 });
    expect(await account(o)).toEqual({ charged: 3, slots: 3 });
    release();
    await Promise.all(
      responses.filter(({ status }) => status === 200).map((response) => response.text()),
    );
    expect(model.doStreamCalls).toHaveLength(3);
  });

  it("starts at once while two background attempts hold slots, and refuses only a full account", async () => {
    const o = await owner();
    useModel(() => ({ text: "Straight away." }));
    await holdSlots(o, 2, true);
    const lines = await readLines(await POST(chatRequest(o, "Quick one"))).all();
    expect(shownText(lines)).toBe("Straight away.");
    expect(lines.at(-1)).toMatchObject({ status: "completed" });

    await holdSlots(o, 2, false);
    const full = await POST(chatRequest(o, "One too many"));
    expect(full.status).toBe(429);
    expect(Number(full.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await full.json()).toMatchObject({ reason: "busy" });
    expect(await written(o)).toEqual({ messages: 2, runs: 1 });
    expect((await account(o)).charged).toBe(1);
  });

  it("refuses over the hourly allowance with nothing written", async () => {
    const o = await owner();
    const model = useModel(() => ({ text: "Never" }));
    await db().query(
      "INSERT INTO chat_request_budgets(bucket,window_start,requests) VALUES ($1,date_trunc('hour',now()),30)",
      [principal(o)],
    );
    const response = await POST(chatRequest(o, "One more"));
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ reason: "hourly", quota: { remaining: 0 } });
    expect(await written(o)).toEqual({ messages: 0, runs: 0 });
    expect((await account(o)).slots).toBe(0);
    expect(model.doStreamCalls).toHaveLength(0);
  });

  it.each([
    ["turn starts are closed", "SELECT set_chat_turn_controls(false, NULL)"],
    ["this deployment is draining", "SELECT set_chat_task_controls(p_drain => 'local')"],
  ])("replies in the request without a run when %s", async (_why, change) => {
    const o = await owner();
    useModel(() => ({ text: "Still answered." }));
    expect(await (await getUsage()).json()).toMatchObject({
      turns: {},
      account: { concurrency: { limit: 4 } },
    });
    await db().query(change);
    expect((await (await getUsage()).json()).turns).toEqual({ paused: "closed" });
    const turnId = randomUUID();
    const text = await (await POST(chatRequest(o, "Question", { turnId }))).text();
    const lines = text.trim().split("\n").map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({ type: "delta" });
    expect(lines.at(-1)).toMatchObject({ type: "done", message: "Still answered.", persisted: true });
    expect(await written(o)).toEqual({ messages: 2, runs: 0 });

    // Once turns are open again, the same request finds that reply instead of asking twice.
    await db().query(
      "SELECT set_chat_turn_controls(true, NULL), set_chat_task_controls(p_restore => 'local')",
    );
    const replay = await (await POST(chatRequest(o, "Question", { turnId }))).text();
    expect(JSON.parse(replay)).toMatchObject({ type: "done", message: "Still answered." });
    expect(await written(o)).toEqual({ messages: 2, runs: 0 });
  });

  it("asks an old page to update, and leaves an owner without turns as they were", async () => {
    const o = await owner();
    const model = useModel(() => ({ text: "Answer." }));
    for (const extra of [
      { protocol: undefined },
      { stream: false },
      { task: "short" },
      { task: 30 },
      { taskCompute: true },
      { turnId: undefined },
    ]) {
      const response = await POST(chatRequest(o, "Question", extra));
      expect(response.status, JSON.stringify(extra)).toBe(400);
    }
    expect(model.doStreamCalls).toHaveLength(0);
    vi.stubEnv("CHAT_TASK_TURNS", "0");
    expect(await (await getUsage()).json()).not.toHaveProperty("turns");
    const text = await (
      await POST(chatRequest(o, "Question", { protocol: undefined, task: "short" }))
    ).text();
    expect(text).toMatch(/^\{"type":"delta"/);
    expect(await written(o)).toEqual({ messages: 2, runs: 0 });
  });

  it("waits for a request-bound reply or a background task in the same chat", async () => {
    const o = await owner();
    useModel(() => ({ text: "Answer." }));
    const release = await claimGenerationOperation(o.userId, "chat", o.threadId, 60);
    expect((await POST(chatRequest(o, "Question"))).status).toBe(409);
    await release!();
    await acceptRun(o, randomUUID(), { text: "A task", files: [], budgetMinutes: 30 });
    expect((await POST(chatRequest(o, "Question"))).status).toBe(409);
    expect((await written(o)).messages).toBe(0);
  });

  it("still continues an older paused reply in its own way", async () => {
    const o = await owner();
    const model = useModel(() => ({ text: "The rest." }));
    await appendChatMessagesToThread({
      ...o,
      turnId: randomUUID(),
      messages: [
        { role: "user", content: "Long question" },
        {
          role: "assistant",
          content: "Part",
          metadata: {
            paused: "out_of_time",
            contractEvidence: [],
            agentMessages: [
              { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "list_contracts", input: {} }] },
              { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "list_contracts", output: { type: "json", value: [] } }] },
            ],
          },
        },
      ],
    });
    const request = new Request("http://localhost/api/chat", {
      method: "POST",
      body: JSON.stringify({ threadId: o.threadId, continue: true, stream: true }),
    });
    const text = await (await POST(request)).text();
    expect(text).toContain("The rest.");
    expect(model.doStreamCalls).toHaveLength(1);
    expect(await written(o)).toEqual({ messages: 2, runs: 0 });
    expect((await getChatThreadByIdForUser(o.userId, o.threadId))?.messages.at(-1)).toMatchObject({
      content: "The rest.",
    });
  });

  it("starts at the level the message asks for, or the one the chat last used", async () => {
    const o = await owner();
    const model = useModel(() => ({ text: "Answer." }));
    const effort = () => model.doStreamCalls.at(-1)?.providerOptions?.test?.effort;
    const ask = async (extra = {}) =>
      runOf(await readLines(await POST(chatRequest(o, "Question", extra))).all()).id;
    await ask();
    expect(effort()).toBe("low");
    const id = await ask({ level: "deep" });
    expect(effort()).toBe("high");
    expect(await turnRowOf(id)).toMatchObject({ effort_level: "deep", required_contract: 4 });
    await ask({ level: "auto" });
    expect(effort()).toBe("high");
  });

  it("adds at most 50 ms to the first words of an answer on PostgreSQL", { timeout: 60_000 }, async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    useModel(() => ({ text: "Quick answer." }));
    const PAIRS = 50;
    const times: number[][] = [[], []];
    for (let pair = 0; pair < PAIRS + 2; pair++) {
      const o = await owner();
      for (const turn of pair % 2 ? [0, 1] : [1, 0]) {
        const thread = { ...o, threadId: (await createChatThreadForUser({ userId: o.userId })).id };
        vi.stubEnv("CHAT_TASK_TURNS", String(turn));
        const started = performance.now();
        const reader = readLines(await POST(chatRequest(thread, "Quick one", turn ? {} : { protocol: undefined })));
        await reader.until((line) => line.type === "delta");
        if (pair > 1) times[turn]!.push(performance.now() - started);
        await reader.all();
        await afterwards();
      }
    }
    const median = (list: number[]) => [...list].sort((a, b) => a - b)[list.length >> 1]!;
    const [reply, turn] = [median(times[0]!), median(times[1]!)];
    process.stderr.write(`First words, median of ${PAIRS} pairs: reply ${reply.toFixed(1)} ms, turn ${turn.toFixed(1)} ms\n`);
    expect(turn - reply).toBeLessThanOrEqual(50);
  });
});
