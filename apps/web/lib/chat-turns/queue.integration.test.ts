import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { afterwards, signIn, useModel as scriptModel } from "./test-route";
import { resetWorkflow, runWorkflow, startedFor } from "./test-background";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/chat/route";
import { createAccountExport } from "../account-export";
import { admissionLimits } from "../inference-policy";
import { deleteAccountForUser, getAccountExportForUser } from "../server-db";
import { unzip } from "../test-unzip";
import { nextTurnWake, recoverTurns } from "./dispatch";
import { TURN_LIMITS } from "./limits";
import { chatRequest, promptText, readLines, runOf, turnRowOf } from "./test-host";
import { account, ask, finish, inOrder, live, ownerSuite, queue, send, threadOf } from "./test-owner";
import type { TurnOwner } from "./types";

// Messages lined up behind a reply: kept with the chat, sent in order after the reply is saved, each
// charged once, with background work and without.

const hours = (n: number) => new Date(Date.now() + n * 3_600_000);

database("a chat's queue", { timeout: 20_000 }, () => {
  setupTaskDatabase();
  const { owner } = ownerSuite();
  beforeEach(() => {
    resetWorkflow();
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "1");
  });
  const waiting = async (o: TurnOwner) => ((await threadOf(o)).queue ?? []).map(({ text }) => text);
  const said = async (o: TurnOwner) => (await threadOf(o)).messages.map(({ content }) => content);
  /** A reply at work until `open` is called. */
  async function busy(o: TurnOwner, answers: string[]) {
    let open = () => {};
    const hold = new Promise<void>((resolve) => (open = resolve));
    const model = scriptModel((_call, index) =>
      index === 0 ? { text: "First answer.", hold } : { text: answers[index - 1]! },
    );
    const reader = readLines(await POST(chatRequest(o, "First")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await reader.until((line) => line.type === "delta");
    return { model, reader, id, open: () => open() };
  }
  const add = (o: TurnOwner, text: string, commandId?: ReturnType<typeof randomUUID>) =>
    queue(o.threadId, { type: "queue", text }, commandId);
  const latest = async (o: TurnOwner) =>
    (await db().query<{ id: string }>("SELECT id FROM chat_runs WHERE thread_id=$1 ORDER BY created_at DESC LIMIT 1", [o.threadId])).rows[0]!.id;

  it("sends queued messages one after another in the background, each charged once", async () => {
    const o = await owner();
    const { reader, open, model } = await busy(o, ["Second answer.", "Third answer."]);
    const second = randomUUID();
    expect(await (await add(o, "Second", second)).json()).toEqual({ ok: true });
    // The same request again does not add it twice.
    await add(o, "Second", second);
    await add(o, "Third");
    expect(await waiting(o)).toEqual(["Second", "Third"]);
    expect((await account(o)).charged).toBe(1);
    open();
    await reader.all();
    await afterwards();
    const next = await latest(o);
    expect(await turnRowOf(next)).toMatchObject({ turn_id: second, host: "background", status: "working" });
    expect(await waiting(o)).toEqual(["Third"]);
    // Nor once it has been sent.
    await add(o, "Second", second);
    expect(await waiting(o)).toEqual(["Third"]);
    await runWorkflow(startedFor(next)[0]!);
    const last = await latest(o);
    expect(last).not.toBe(next);
    await runWorkflow(startedFor(last)[0]!);
    expect(await said(o)).toEqual(["First", "First answer.", "Second", "Second answer.", "Third", "Third answer."]);
    expect(promptText(model.doStreamCalls[1]!)).toContain("First answer.");
    expect(await waiting(o)).toEqual([]);
    expect(await account(o)).toEqual({ charged: 3, slots: 0 });
  });

  it("does not count a queued message's wait for a host as work", async () => {
    const o = await owner();
    const { reader, open } = await busy(o, ["Second answer."]);
    await add(o, "Second");
    open();
    await reader.all();
    await afterwards();
    const next = await latest(o);
    await db().query("UPDATE chat_runs SET lease_until=lease_until-interval '50 minutes', deadline_at=deadline_at-interval '50 minutes' WHERE id=$1", [next]);
    expect((await live(o, next)).activeMs).toBeLessThan(60_000);
    await runWorkflow(startedFor(next)[0]!);
    expect((await threadOf(o)).messages[3]!.turn!.workedMs).toBeLessThan(60_000);
  });

  it("keeps, edits and deletes messages with no reply at work, for their owner only", async () => {
    const o = await owner();
    const { reader, id } = await busy(o, []);
    for (const text of ["Two", "Three", "Four"]) await add(o, text);
    // Someone who stops a reply does not get the next one at once.
    await send(id, { type: "stop" });
    await reader.all();
    await afterwards();
    const { queue: kept } = await threadOf(o);
    expect(kept).toMatchObject([{ text: "Two", blocked: "stopped" }, { text: "Three" }, { text: "Four" }]);
    await queue(o.threadId, { type: "queue_update", itemId: kept![2]!.id, text: "Four, edited" });
    await queue(o.threadId, { type: "queue_delete", itemId: kept![1]!.id });
    expect(await waiting(o)).toEqual(["Two", "Four, edited"]);
    expect((await queue(o.threadId, { type: "queue_update", itemId: kept![1]!.id, text: "Gone" })).status).toBe(409);
    const other = await owner();
    for (const body of [{ type: "queue", text: "Mine" }, { type: "queue_delete", itemId: kept![0]!.id }, { type: "queue_send_now", itemId: kept![0]!.id }])
      expect((await queue(o.threadId, body)).status).toBe(404);
    expect((await queue(other.threadId, { type: "queue_send_now", itemId: kept![0]!.id })).status).toBe(409);
    signIn(o.userId);
    expect(await waiting(o)).toEqual(["Two", "Four, edited"]);
    await recoverTurns();
    expect((await threadOf(o)).liveTurn).toBeUndefined();
  });

  it("takes five messages", async () => {
    const o = await owner();
    const { reader, id } = await busy(o, []);
    for (const n of [1, 2, 3, 4, 5]) expect((await add(o, `Number ${n}`)).status).toBe(200);
    expect(await (await add(o, "Number 6")).json()).toMatchObject({ code: "queue_full" });
    await send(id, { type: "stop" });
    await reader.all();
  });

  it("sends one now: into the reply at work, or first of the line in this very request", async () => {
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "0");
    const o = await owner();
    const { reader, id, model } = await busy(o, ["Took it in.", "Second answer."]);
    await add(o, "Later");
    await add(o, "Now, please");
    const [later, now] = (await threadOf(o)).queue!;
    await queue(o.threadId, { type: "queue_send_now", itemId: now!.id });
    expect(await waiting(o)).toEqual(["Later"]);
    await reader.all();
    expect(promptText(model.doStreamCalls[1]!)).toContain("Now, please");
    expect((await turnRowOf(id)).status).toBe("completed");
    await afterwards();
    const { lines } = await finish(await queue(o.threadId, { type: "queue_send_now", itemId: later!.id }));
    expect(lines[0]).toMatchObject({ type: "turn", run: { turnId: later!.id }, userMessage: { content: "Later" } });
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect(await said(o)).toHaveLength(4);
  });

  it.each(["0", "1"])(
    "wakes a reply that waits for its owner when a queued message joins it (background work %s)",
    async (handoff) => {
      vi.stubEnv("CHAT_TASK_TURN_HANDOFF", handoff);
      const o = await owner();
      const model = inOrder([
        { calls: [{ name: "ask_owner", input: { question: "Which one?", blocking: true } }] },
        { text: "All of them, then." },
      ]);
      const { id } = await ask(o, "Compare them");
      await add(o, "Just do all of them");
      const [item] = (await threadOf(o)).queue!;
      const { lines } = await finish(await queue(o.threadId, { type: "queue_send_now", itemId: item!.id }));
      expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
      expect(promptText(model.doStreamCalls[1]!)).toContain("Just do all of them");
      expect(await turnRowOf(id)).toMatchObject({ status: "completed" });
      expect((await account(o)).charged).toBe(1);
      expect(await waiting(o)).toEqual([]);
    },
  );

  it("starts a new reply with a queued message when the one that waited has run out of time", async () => {
    const o = await owner();
    inOrder([
      { calls: [{ name: "ask_owner", input: { question: "Which one?", blocking: true } }] },
      { text: "A fresh answer." },
    ]);
    const { id } = await ask(o, "Compare them");
    await add(o, "Never mind, summarise them");
    const [item] = (await threadOf(o)).queue!;
    await db().query("UPDATE chat_runs SET next_wake_at=clock_timestamp() WHERE id=$1", [id]);
    const { lines } = await finish(await queue(o.threadId, { type: "queue_send_now", itemId: item!.id }));
    expect(lines[0]).toMatchObject({ type: "turn", run: { turnId: item!.id } });
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect((await turnRowOf(id)).status).toBe("partial");
    expect(await waiting(o)).toEqual([]);
    expect((await account(o)).charged).toBe(2);
  });

  it("still saves the answer when starts close while it ends, and keeps the queue until they open", async () => {
    const o = await owner();
    const { reader, open, id } = await busy(o, ["Second answer."]);
    await add(o, "Second");
    await db().query("SELECT set_chat_turn_controls(false, NULL)");
    open();
    expect((await reader.all()).at(-1)).toMatchObject({ type: "done", status: "completed" });
    await afterwards();
    expect(await said(o)).toEqual(["First", "First answer."]);
    expect((await threadOf(o)).queue).toMatchObject([{ text: "Second", blocked: "closed", retryAt: expect.any(String) }]);
    expect((await account(o)).charged).toBe(1);
    await db().query("SELECT set_chat_turn_controls(true, NULL)");
    // Not before its time, and then without anyone looking.
    await recoverTurns();
    expect((await threadOf(o)).liveTurn).toBeUndefined();
    expect((await nextTurnWake(id))!.getTime()).toBeLessThan(hours(0.1).getTime());
    await db().query("UPDATE chat_thread_queue SET next_wake_at=clock_timestamp()");
    await recoverTurns();
    await runWorkflow(startedFor(await latest(o))[0]!);
    expect(await said(o)).toHaveLength(4);
  });

  it("sends a message that ran into the hourly limit once, after the limit is renewed, with no page open", async () => {
    const o = await owner();
    const { reader, open } = await busy(o, ["Second answer."]);
    await add(o, "Second");
    const { principal } = admissionLimits(o.userId);
    const spend = (by: number) =>
      db().query("UPDATE chat_request_budgets SET requests=requests+$2 WHERE bucket=$1", [principal, by]);
    await spend(10_000);
    open();
    await reader.all();
    await afterwards();
    const [item] = (await threadOf(o)).queue!;
    expect(item).toMatchObject({ blocked: "quota" });
    expect(Date.parse(item!.retryAt!)).toBeGreaterThan(Date.now());
    await spend(-10_000);
    await db().query("UPDATE chat_thread_queue SET next_wake_at=clock_timestamp()");
    await Promise.all([recoverTurns(), recoverTurns(), recoverTurns()]);
    const next = await latest(o);
    expect(startedFor(next)).toHaveLength(1);
    await runWorkflow(startedFor(next)[0]!);
    expect(await said(o)).toEqual(["First", "First answer.", "Second", "Second answer."]);
    expect((await account(o)).charged).toBe(2);
  });

  it("does not let a new message overtake one that is due", async () => {
    const o = await owner();
    inOrder([{ text: "First answer." }]);
    await ask(o, "First");
    await db().query("INSERT INTO chat_thread_queue(thread_id,position,text) VALUES ($1,0,'Second')", [o.threadId]);
    const refused = await POST(chatRequest(o, "Third"));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "queued" });
    // In line it goes behind, and what is due is answered in the same request.
    const { lines } = await finish(await add(o, "Third"));
    expect(lines[0]).toMatchObject({ userMessage: { content: "Second" } });
    await afterwards();
    const third = await latest(o);
    expect((await live(o, third)).turnId).not.toBe((lines[0] as { run: { turnId: string } }).run.turnId);
    expect(await said(o)).toEqual(["First", "First answer.", "Second", "First answer.", "Third"]);
  });

  it("without background work leaves the next message to the open page", async () => {
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "0");
    const o = await owner();
    const { reader, open } = await busy(o, ["Second answer."]);
    await add(o, "Second");
    open();
    await reader.all();
    await afterwards();
    const [item] = (await threadOf(o)).queue!;
    expect(item).toMatchObject({ text: "Second", blocked: "handoff_off" });
    // Two pages may both send it.
    const both = await Promise.all([1, 2].map(() => queue(o.threadId, { type: "queue_send_now", itemId: item!.id })));
    await Promise.all(both.map(finish));
    await afterwards();
    expect(await said(o)).toEqual(["First", "First answer.", "Second", "Second answer."]);
    expect((await account(o)).charged).toBe(2);
  });

  it("puts a message the reply could not read first in line", async () => {
    const o = await owner();
    let open = () => {};
    const hold = new Promise<void>((resolve) => (open = resolve));
    const model = scriptModel((_call, index) =>
      index ? { hold, error: new Error("provider") } : { text: "Half", error: new Error("provider") },
    );
    const reader = readLines(await POST(chatRequest(o, "First")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await add(o, "Queued before");
    // Its last try is under way, so what is added now cannot be read by it.
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(2));
    await send(id, { type: "steer", text: "Added late" });
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "0");
    open();
    await reader.all();
    await afterwards();
    const { messages, queue: left } = await threadOf(o);
    expect(messages.at(-1)!.turn!.steers).toMatchObject([{ text: "Added late", state: "received" }]);
    expect(left!.map(({ text }) => text)).toEqual(["Added late", "Queued before"]);
  });

  it("sends a queued message with its files, and says when a file is gone", async () => {
    const o = await owner();
    const { reader, open, model } = await busy(o, ["Read it."]);
    const file = randomUUID();
    await db().query(
      "INSERT INTO chat_files(id,thread_id,filename,media_type,file_data,text_content) VALUES ($1,$2,'terms.txt','text/plain','x','PRIVATE-TERMS')",
      [file, o.threadId],
    );
    expect((await queue(o.threadId, { type: "queue", text: "Read this", files: [randomUUID()] })).status).toBe(400);
    await queue(o.threadId, { type: "queue", text: "Read this", files: [file] });
    expect((await threadOf(o)).queue).toMatchObject([{ files: [{ id: file, name: "terms.txt" }] }]);
    // Files cannot join a reply that is already at work.
    const [item] = (await threadOf(o)).queue!;
    expect((await queue(o.threadId, { type: "queue_send_now", itemId: item!.id })).status).toBe(409);
    open();
    await reader.all();
    await afterwards();
    const next = await latest(o);
    await runWorkflow(startedFor(next)[0]!);
    expect(promptText(model.doStreamCalls[1]!)).toContain("terms.txt");
    expect((await turnRowOf(next)).status).toBe("completed");
  });

  it("exports and deletes the queue with its owner's account, beside a second owner", async () => {
    const o = await owner();
    const kept = await owner();
    for (const [who, words] of [[o, "MINE-QUEUED"], [kept, "THEIRS-QUEUED"]] as const)
      await db().query("INSERT INTO chat_thread_queue(thread_id,position,text) VALUES ($1,0,$2)", [who.threadId, words]);
    const data = await getAccountExportForUser(o.userId);
    const entries = await unzip(new Response(createAccountExport({ userId: o.userId, data, exportedAt: new Date() })));
    const [chat] = JSON.parse(entries.get("signloop-export/chats.json")!.toString());
    expect(JSON.parse(entries.get("signloop-export/" + chat.queued.path)!.toString())).toMatchObject([{ text: "MINE-QUEUED" }]);
    expect([...entries.values()].join("\n")).not.toContain("THEIRS-QUEUED");
    await deleteAccountForUser(o.userId);
    const { rows } = await db().query("SELECT text FROM chat_thread_queue WHERE text LIKE '%-QUEUED'");
    expect(rows).toEqual([{ text: "THEIRS-QUEUED" }]);
  });


  it("does not open a limited reply again once the next message in line was sent, or its log is gone", async () => {
    const o = await owner();
    const limited = { text: "Note.", calls: [{ name: "update_plan", input: { items: [{ text: "Half", status: "in_progress" }] } }], usage: { input: TURN_LIMITS.inputTokens, output: 1 } };
    let open = () => {};
    const hold = new Promise<void>((resolve) => (open = resolve));
    scriptModel((_call, index) =>
      index === 0 ? { ...limited, hold } : { text: index === 1 ? "As far as I got." : `Answer ${index}.` },
    );
    const reader = readLines(await POST(chatRequest(o, "Huge")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await reader.until((line) => line.type === "delta");
    await add(o, "Then this");
    open();
    expect((await reader.all()).at(-1)).toMatchObject({ type: "done", status: "partial" });
    const before = await turnRowOf(id);
    await afterwards();
    const next = await latest(o);
    expect(next).not.toBe(id);
    // The offer stood on the chat's last reply, and that is not the last thing in it any more.
    expect((await send(id, { type: "keep_working" })).status).toBe(409);
    await runWorkflow(startedFor(next)[0]!);
    await db().query("DELETE FROM chat_turn_events WHERE run_id=$1", [id]);
    expect((await send(id, { type: "keep_working" })).status).toBe(409);
    expect(await turnRowOf(id)).toMatchObject({ status: "partial", completed_at: before.completed_at, segment: before.segment, lease_generation: before.lease_generation });
    expect(await said(o)).toEqual(["Huge", "As far as I got.", "Then this", "Answer 2."]);
    expect((await account(o)).charged).toBe(2);
  });
});
