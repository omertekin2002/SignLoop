import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { afterwards, useModel } from "./test-route";
import { loseHost, resetWorkflow, runWorkflow, startedFor } from "./test-background";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { upsertUserSettings } from "../server-db";
import { dispatchTurn, recoverTurns } from "./dispatch";
import { account, ask, finish, inOrder, live, ownerSuite, queue, rowsOf, send, threadOf } from "./test-owner";
import { turnRowOf, chatRequest, readLines, runOf, promptText } from "./test-host";
import { POST } from "@/app/api/chat/route";
import { changeQueue, promoteNext } from "./queue";
import { sql } from "@vercel/postgres";
import { INLINE_HOST } from "./limits";
import type { TurnOwner } from "./types";

const hooks = vi.hoisted(() => ({
  beforeSave: null as null | ((id: string) => Promise<unknown>),
  afterRead: null as null | (() => Promise<unknown>),
}));
vi.mock("./lease", async (original) => {
  const real = await original<typeof import("./lease")>();
  return { ...real, checkpointTurn: async (...args: Parameters<typeof real.checkpointTurn>) => {
    const hook = hooks.beforeSave;
    hooks.beforeSave = null;
    await hook?.(args[0].id);
    return real.checkpointTurn(...args);
  }};
});
vi.mock("./approvals", async (original) => {
  const real = await original<typeof import("./approvals")>();
  return { ...real, readActions: async (...args: Parameters<typeof real.readActions>) => {
    const actions = await real.readActions(...args);
    const hook = hooks.afterRead;
    hooks.afterRead = null;
    await hook?.();
    return actions;
  }};
});

const question = { name: "ask_owner", input: { question: "Which?", blocking: true } };
const plan = { name: "update_plan", input: { items: ["Search", "Read", "Write"].map(text => ({ text, status: "in_progress" })) } };
const searches = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({
  name: "search_web", input: { query: "topic " + (from + i) },
}));

database("review races", { timeout: 20_000 }, () => {
  setupTaskDatabase();
  const { owner } = ownerSuite();
  beforeEach(() => {
    hooks.afterRead = hooks.beforeSave = null;
    resetWorkflow();
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "1");
    vi.stubEnv("CHAT_TASK_ALARM_URL", "");
  });
  async function longWork(o: TurnOwner) {
    await upsertUserSettings({ userId: o.userId, longWorkAsk: true });
    vi.stubEnv("WEB_SEARCH_PROVIDER", "brave");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "test");
    const fetchMock = vi.fn(async () => Response.json({ web: { results: [{ title: "A", url: "https://a.example/", description: "a" }] } }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  async function waiting(o: TurnOwner) {
    inOrder([{ calls: [question] }, { text: "Finished." }]);
    const { id } = await ask(o, "Compare them");
    const questionId = (await live(o, id)).questions[0]!.id;
    return { id, questionId };
  }
  const add = (o: TurnOwner, text: string, commandId = randomUUID()) =>
    queue(o.threadId, { type: "queue", text }, commandId);

  it("does not reset the three unapproved searches on losing the first host", async () => {
    const o = await owner();
    const fetchMock = await longWork(o);
    inOrder([{ calls: searches(1, 3) }, { calls: searches(4, 3) }, { text: "Done." }]);
    hooks.beforeSave = loseHost;
    const { id } = await ask(o, "Look into it");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await dispatchTurn(id)).toBe(true);
    await runWorkflow(startedFor(id)[0]!);
    expect(await rowsOf(id)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("a host that lost its lease cannot mark a plan started ahead of a withdrawal", async () => {
    const o = await owner();
    const fetchMock = await longWork(o);
    inOrder([{ calls: [plan] }, { calls: searches(1, 5) }, { text: "Done." }]);
    const { id } = await ask(o, "Investigate");
    const operationId = (await live(o, id)).approvals[0]!.operationId;
    hooks.afterRead = () => loseHost(id);
    await finish(await send(id, { type: "start_plan", operationId }));
    expect(hooks.afterRead).toBeNull();
    await finish(await send(id, { type: "steer", text: "Wait, change that plan." }));
    expect(await dispatchTurn(id)).toBe(true);
    await runWorkflow(startedFor(id)[0]!);
    expect({ firstPlan: (await rowsOf(id))[0]?.state, searches: fetchMock.mock.calls.length })
      .toEqual({ firstPlan: "obsolete", searches: 3 });
  });

  it("deleting the first queued message after Stop keeps the rest stopped", async () => {
    const o = await owner();
    const { id } = await waiting(o);
    const first = randomUUID();
    await add(o, "First", first);
    await add(o, "Second");
    await send(id, { type: "stop" });
    await afterwards();
    expect((await threadOf(o)).queue?.[0]?.blocked).toBe("stopped");
    await queue(o.threadId, { type: "queue_delete", itemId: first });
    await recoverTurns();
    expect((await account(o)).charged).toBe(1);
  });

  it("does not resurrect a queue command retried after Send now consumed it", async () => {
    const o = await owner();
    await waiting(o);
    const itemId = randomUUID();
    await add(o, "Use both", itemId);
    await finish(await queue(o.threadId, { type: "queue_send_now", itemId }));
    const reply = (await threadOf(o)).messages[1]!;
    expect(reply.turn!.steers).toMatchObject([{ state: "applied", text: "Use both" }]);
    await finish(await add(o, "Use both", itemId));
    expect((await account(o)).charged).toBe(1);
  });

  it("does not accept a new queued turn with CHAT_TASK_TURNS off", async () => {
    const o = await owner();
    const { id, questionId } = await waiting(o);
    await add(o, "Queued");
    vi.stubEnv("CHAT_TASK_TURNS", "0");
    await finish(await send(id, { type: "answer", questionId, text: "Both" }));
    await afterwards();
    expect((await turnRowOf(id)).status).toBe("completed");
    expect((await account(o)).charged).toBe(1);
  });

  it("does not acknowledge an answer lost to another device's Stop", async () => {
    const o = await owner();
    const { id, questionId } = await waiting(o);
    await send(id, { type: "stop" });
    const answer = await finish(await send(id, { type: "answer", questionId, text: "Just the first" }));
    expect((await rowsOf(id))[0]!.result_json).toBeNull();
    expect(answer.status).toBe(409);
  });

  it("a stale Continue does not extend an expired owner wait", async () => {
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "0");
    const o = await owner();
    useModel((_, index) => {
      if (index === 0) vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + INLINE_HOST.softMs });
      return { calls: [index ? question : plan] };
    });
    const { id } = await ask(o, "Compare");
    vi.useRealTimers();
    expect((await turnRowOf(id)).status).toBe("waiting");
    await finish(await send(id, { type: "continue_inline" }));
    expect((await turnRowOf(id)).status).toBe("needs_input");
    await db().query("UPDATE chat_runs SET next_wake_at=clock_timestamp() WHERE id=$1", [id]);
    await finish(await send(id, { type: "continue_inline" }));
    await recoverTurns();
    expect((await turnRowOf(id)).status).toBe("partial");
  });

  it("does not publish superseded commentary when the replacement returns no text", async () => {
    const o = await owner();
    const model = inOrder([{ text: "Pay the old price.", hold: new Promise<never>(() => {}) }, {}, { text: "New price." }]);
    const reader = readLines(await POST(chatRequest(o, "What to pay?")));
    const id = runOf([await reader.until(line => line.type === "turn")]).id;
    await reader.until(line => line.type === "delta");
    await send(id, { type: "steer", text: "Ignore the old price" });
    await reader.all();
    expect(promptText(model.doStreamCalls[1]!)).toContain("Ignore the old price");
    const reply = (await threadOf(o)).messages[1]!;
    expect({ text: reply.content, status: reply.turn!.status }).not.toEqual({ text: "Pay the old price.", status: "completed" });
  });

  it("a second promoter delayed after its stopped check cannot undo Stop", async () => {
    const o = await owner();
    // State after the first turn has settled, before its queue is promoted.
    await changeQueue(o, randomUUID(), { type: "queue", text: "First", files: [], level: "auto" });
    await changeQueue(o, randomUUID(), { type: "queue", text: "Second", files: [], level: "auto" });
    const query = sql.query.bind(sql);
    let stopped = false;
    const spy = vi.spyOn(sql, "query").mockImplementation(async (...args: Parameters<typeof query>) => {
      const result = await query(...args);
      if (String(args[0]).includes("AS stopped FROM chat_thread_queue")) {
        spy.mockRestore();
        await promoteNext(o);
        const first = (await threadOf(o)).liveTurn!;
        await send(first.runId, { type: "stop" });
        stopped = (await threadOf(o)).queue?.[0]?.blocked === "stopped";
      }
      return result;
    });
    await promoteNext(o);
    expect(stopped).toBe(true);
    expect((await account(o)).charged).toBe(1);
  });

  it("a sweep stalled while ending a wait cannot begin new promotions after it returned", async () => {
    const o = await owner();
    const { id } = await waiting(o);
    await db().query("UPDATE chat_runs SET next_wake_at=clock_timestamp() WHERE id=$1", [id]);
    const another = await owner();
    const item = randomUUID();
    await changeQueue(another, item, { type: "queue", text: "Later", files: [], level: "auto" });
    const lock = await db().connect();
    try {
      await lock.query("BEGIN");
      await lock.query("SELECT id FROM chat_threads WHERE id=$1 FOR UPDATE", [o.threadId]);
      const result = await recoverTurns({ maxRuns: 8, claimMs: 200, returnMs: 500 });
      expect(result.failed).toBe(true);
      expect((await account(another)).charged).toBe(0);
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    await vi.waitFor(async () => expect((await turnRowOf(id)).status).toBe("partial"));
    await new Promise(resolve => setTimeout(resolve, 250));
    expect((await account(another)).charged).toBe(0);
  });

  it("a duplicate add delivered after Stop does not release the queue", async () => {
    const o = await owner();
    const { id } = await waiting(o);
    const item = randomUUID();
    await add(o, "Hold this", item);
    await send(id, { type: "stop" });
    expect((await threadOf(o)).queue?.[0]?.blocked).toBe("stopped");
    await finish(await add(o, "Hold this", item));
    expect((await account(o)).charged).toBe(1);
  });
});
