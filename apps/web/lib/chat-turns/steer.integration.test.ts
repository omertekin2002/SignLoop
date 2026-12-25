import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { afterwards, signIn, useModel } from "./test-route";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("./limits", async (original) => {
  const limits = await original<typeof import("./limits")>();
  return {
    ...limits,
    EVENT_FLUSH_MS: 20,
    TURN_LEASE: { ...limits.TURN_LEASE, watchMs: 50 },
    TURN_FOLLOW: { ...limits.TURN_FOLLOW, pollMs: 50 },
  };
});
import { POST } from "@/app/api/chat/route";
import { createAccountExport } from "../account-export";
import {
  deleteAccountForUser,
  getAccountExportForUser,
  upsertUserSettings,
} from "../server-db";
import { PLAN_FIRST_ERROR } from "../turn-tools/long-work";
import { unzip } from "../test-unzip";
import { INLINE_HOST, TURN_LEASE, TURN_LIMITS } from "./limits";
import { chatRequest, eventsOf, promptText, readLines, runOf, turnRowOf } from "./test-host";
import {
  account,
  analysedContract,
  ask,
  finish,
  inOrder,
  live,
  notesCall,
  notesOf,
  ownerSuite,
  rowsOf,
  send,
  threadOf,
} from "./test-owner";
import { OWNER_CONTRACT, TURN_CONTRACT } from "../chat-runs/runtime-fence";
import { openQuestion } from "../chat-turn-events";
import type { TurnOwner } from "./types";

/** Runs once right after a host has read what its owner answered, and before it acts on it. */
const afterRead = vi.hoisted(() => ({ run: null as null | (() => Promise<unknown>) }));
vi.mock("./approvals", async (original) => {
  const actual = await original<typeof import("./approvals")>();
  return {
    ...actual,
    readActions: async (...args: Parameters<typeof actual.readActions>) => {
      const actions = await actual.readActions(...args);
      const run = afterRead.run;
      afterRead.run = null;
      await run?.();
      return actions;
    },
  };
});

// What an owner says while a turn is at work: added messages, answers to its questions, and the plan
// of long work.

const plan = (...items: string[]) => ({
  name: "update_plan",
  input: { items: items.map((text) => ({ text, status: "in_progress" })) },
});
const never = new Promise<never>(() => {});
const steer = (id: string, text: string, commandId?: ReturnType<typeof randomUUID>) =>
  send(id, { type: "steer", text }, commandId);
const inboxOf = async (id: string) =>
  (await db().query("SELECT seq, text FROM chat_turn_inbox WHERE run_id=$1 ORDER BY seq", [id])).rows;

database("what the owner says to a unified turn", { timeout: 20_000 }, () => {
  setupTaskDatabase();
  const { owner } = ownerSuite();
  /** Starts a reply and reads until its model call holds. */
  async function start(o: TurnOwner, text = "Work on it") {
    const reader = readLines(await POST(chatRequest(o, text)));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    return { reader, id };
  }
  const gate = () => {
    let open = () => {};
    const hold = new Promise<void>((resolve) => (open = resolve));
    return { hold, open: () => open() };
  };

  it("reads a message added during a tool step at the next step, without ending the tool", async () => {
    const o = await owner();
    const { hold, open } = gate();
    const model = useModel((_call, index) =>
      index === 0 ? { calls: [plan("One")], hold } : { text: "Mid-market it is." },
    );
    const { reader, id } = await start(o);
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    const commandId = randomUUID();
    expect(await (await steer(id, "Focus on mid-market", commandId)).json()).toMatchObject({ ok: true });
    // The same request again adds nothing, and its id takes no other words.
    await steer(id, "Focus on mid-market", commandId);
    expect((await steer(id, "Something else", commandId)).status).toBe(409);
    expect(await inboxOf(id)).toEqual([{ seq: 1, text: "Focus on mid-market" }]);
    expect((await live(o, id)).steers).toEqual([{ id: "1", text: "Focus on mid-market", state: "received" }]);
    open();
    const lines = await reader.all();
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect(model.doStreamCalls).toHaveLength(2);
    expect(model.doStreamCalls[0]!.abortSignal!.aborted && !lines.length).toBe(false);
    const next = promptText(model.doStreamCalls[1]!);
    expect(next).toContain("The owner added while you were working:\\n\\nFocus on mid-market");
    expect(next).toContain('"total":1');
    expect(lines).toContainEqual({ type: "steer", id: "1", text: "Focus on mid-market", state: "applied", step: 1 });
    expect((await threadOf(o)).messages[1]!.turn!.steers).toEqual([
      { id: "1", text: "Focus on mid-market", state: "applied", step: 1 },
    ]);
    // It is one turn with one charge, and the next turn knows what was added.
    expect((await account(o)).charged).toBe(1);
    const later = inOrder([{ text: "Yes." }]);
    await ask(o, "Did you do that?");
    expect(promptText(later.doStreamCalls[0]!)).toContain("Focus on mid-market");
  });

  it("ends only the model call when the answer is already being written, and writes it again", async () => {
    const o = await owner();
    const model = useModel((_call, index) =>
      index === 0
        ? { text: "Enterprise firms", hold: never }
        : { text: "Mid-market firms." },
    );
    const { reader, id } = await start(o);
    await reader.until((line) => line.type === "delta");
    await steer(id, "Mid-market only");
    const lines = await reader.all();
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect(model.doStreamCalls[0]!.abortSignal!.aborted).toBe(true);
    expect(promptText(model.doStreamCalls[1]!)).toContain("Mid-market only");
    const reply = (await threadOf(o)).messages[1]!;
    // What had been written stays as a note, and is not part of the answer.
    expect(reply.content).toBe("Mid-market firms.");
    expect(reply.turn!.commentary).toEqual([{ step: 0, text: "Enterprise firms" }]);
    expect((await turnRowOf(id)).work_json).toMatchObject({ faults: 0, usage: { modelCalls: 2 } });
    expect((await account(o)).charged).toBe(1);
  });

  it("lets a slow answer that already follows the message finish, and stops only for a newer one", async () => {
    const o = await owner();
    const gates = [gate(), gate()];
    const model = useModel((_call, index) =>
      index === 0
        ? { text: "Enterprise firms", hold: never }
        : { text: index === 1 ? "Mid-market firms" : "Mid-market firms in Europe.", hold: gates[index - 1]!.hold },
    );
    const { reader, id } = await start(o);
    await reader.until((line) => line.type === "delta");
    await steer(id, "Mid-market only");
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(2), { timeout: 5_000 });
    // Several of the host's checks pass while the second answer is written.
    await new Promise((resolve) => setTimeout(resolve, TURN_LEASE.watchMs * 2.5));
    expect(model.doStreamCalls).toHaveLength(2);
    expect(model.doStreamCalls[1]!.abortSignal!.aborted).toBe(false);
    await steer(id, "Only in Europe");
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(3), { timeout: 5_000 });
    expect(promptText(model.doStreamCalls[2]!)).toContain("Only in Europe");
    gates.forEach(({ open }) => open());
    expect((await reader.all()).at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect((await threadOf(o)).messages[1]!.content).toBe("Mid-market firms in Europe.");
    expect((await turnRowOf(id)).work_json).toMatchObject({ usage: { modelCalls: 3 } });
  }, 25_000);

  it("reads a message that arrives after the answer was written but before it is published", async () => {
    const o = await owner();
    const { hold, open } = gate();
    const model = useModel((_call, index) =>
      index === 0 ? { hold, text: "First answer." } : { text: "Second answer." },
    );
    // Inserted as the answer's step ends, which the host's own check has not seen.
    const { reader, id } = await start(o);
    await reader.until((line) => line.type === "delta");
    const added = steer(id, "One more thing");
    open();
    await added;
    expect((await reader.all()).at(-1)).toMatchObject({ type: "done", status: "completed" });
    const { messages } = await threadOf(o);
    expect(messages).toHaveLength(2);
    expect(messages[1]!.content).toBe("Second answer.");
    expect(messages[1]!.turn!.steers).toMatchObject([{ state: "applied" }]);
    expect(model.doStreamCalls).toHaveLength(2);
  });

  it("does not lose a message to a checkpoint or a lost host", async () => {
    const o = await owner();
    const { hold, open } = gate();
    const model = useModel((_call, index) =>
      index === 0
        ? { calls: [plan("One")], hold }
        : index === 1
          ? { text: "Doomed", hold: never }
          : { text: "Done." },
    );
    const { reader, id } = await start(o);
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    await steer(id, "Remember this");
    open();
    // Read by the second step, whose host is lost before it saves anything.
    await reader.until((line) => line.type === "delta");
    expect((await turnRowOf(id)).work_json).toMatchObject({ consumedInbox: 0 });
    await db().query("UPDATE chat_runs SET lease_until=clock_timestamp() WHERE id=$1", [id]);
    await reader.all();
    await finish(await send(id, { type: "continue_inline" }));
    expect(promptText(model.doStreamCalls[2]!).split("Remember this")).toHaveLength(2);
    expect((await threadOf(o)).messages[1]!.turn!.steers).toMatchObject([{ state: "applied" }]);
    expect((await turnRowOf(id)).work_json).toMatchObject({ consumedInbox: 1 });
  });

  it("withdraws unanswered and approved requests when a message arrives, and keeps what was done", async () => {
    const o = await owner();
    const { id: contractId } = await analysedContract(o.userId);
    const model = inOrder([
      { calls: [notesCall(contractId, "First"), notesCall(contractId, "Second")] },
      { calls: [notesCall(contractId, "Third")] },
      { text: "Saved the third." },
    ]);
    const { id } = await ask(o, "Save them");
    const [first, second] = (await live(o, id)).approvals;
    await send(id, { type: "approval", operationId: first!.operationId, approved: true });
    const { lines } = await finish(await steer(id, "Wait, only the third"));
    expect(lines.at(-1)).toMatchObject({ type: "handoff", status: "needs_input" });
    // Approved or not, neither was carried out.
    expect(await notesOf(contractId)).toEqual([]);
    expect(await rowsOf(id)).toMatchObject([{ state: "obsolete", approved: true }, { state: "obsolete" }, { state: "proposed" }]);
    expect((await send(id, { type: "approval", operationId: second!.operationId, approved: true })).status).toBe(409);
    const prompt = promptText(model.doStreamCalls[1]!);
    expect(prompt).toContain("the user added a message before it could be");
    expect(prompt).toContain("Wait, only the third");
    const [third] = (await live(o, id)).approvals;
    await finish(await send(id, { type: "approval", operationId: third!.operationId, approved: true }));
    expect(await notesOf(contractId)).toMatchObject([{ open_questions: "Third" }]);
    expect((await threadOf(o)).messages[1]!.turn!.effects).toMatchObject([
      { state: "obsolete", summary: expect.stringContaining("was not made") },
      { state: "succeeded" },
    ]);
  });

  it("does not show a request whose owner wrote while it was being made", async () => {
    const o = await owner();
    const { id: contractId } = await analysedContract(o.userId);
    const { hold, open } = gate();
    const model = useModel((_call, index) =>
      index === 0 ? { calls: [notesCall(contractId)], hold } : { text: "As you wish." },
    );
    const { reader, id } = await start(o);
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    await steer(id, "Do not save anything");
    open();
    // The step made its request without the message, so the answer to both is the message.
    const lines = await reader.all();
    const statuses = lines.flatMap((line) => (line.type === "status" ? [line.status] : []));
    expect(statuses).not.toContain("needs_input");
    expect(lines.at(-1)).toMatchObject({ type: "done" });
    expect(await rowsOf(id).then((rows) => rows.every(({ state }) => state === "obsolete"))).toBe(true);
    expect(await notesOf(contractId)).toEqual([]);
  });

  it("sends a message that came after the end as the next one, once", async () => {
    const o = await owner();
    inOrder([{ text: "First answer." }, { text: "Second answer." }]);
    const { id } = await ask(o, "One");
    const commandId = randomUUID();
    const { lines } = await finish(await steer(id, "Too late?", commandId));
    expect(lines[0]).toMatchObject({ type: "turn", run: { turnId: commandId }, userMessage: { content: "Too late?" } });
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect((await finish(await steer(id, "Too late?", commandId))).body).toMatchObject({ ok: true });
    expect((await threadOf(o)).messages.map(({ content }) => content)).toEqual([
      "One", "First answer.", "Too late?", "Second answer.",
    ]);
    expect((await account(o)).charged).toBe(2);
  });

  it("takes twelve messages for one reply, and none from another owner", async () => {
    const o = await owner();
    useModel(() => ({ text: "Working", hold: never }));
    const { reader, id } = await start(o);
    await vi.waitFor(async () => expect((await turnRowOf(id)).status).toBe("working"));
    await db().query("UPDATE chat_runs SET inbox_seq=$2 WHERE id=$1", [id, TURN_LIMITS.steers]);
    expect(await (await steer(id, "Thirteenth")).json()).toMatchObject({ code: "steers" });
    await owner();
    expect((await steer(id, "Not yours")).status).toBe(404);
    signIn(o.userId);
    expect(await inboxOf(id)).toEqual([]);
    for (const text of ["", "   ", "x".repeat(8_001), "nul\0"])
      expect((await steer(id, text)).status).toBe(400);
    await send(id, { type: "stop" });
    await reader.all();
  });

  it("keeps an unread message on a stopped reply without sending it", async () => {
    const o = await owner();
    const { reader, id } = await (useModel(() => ({ calls: [plan("One")], hold: never })), start(o));
    await steer(id, "Never mind");
    await send(id, { type: "stop" });
    await reader.all();
    const { messages, queue } = await threadOf(o);
    expect(messages[1]!.turn!.steers).toEqual([{ id: "1", text: "Never mind", state: "received" }]);
    expect(queue).toBeUndefined();
  });

  it("waits for the answer to a question with its clock stopped, and goes on with the owner's words", async () => {
    const o = await owner();
    const model = inOrder([
      { calls: [{ name: "ask_owner", input: { question: "Monthly or yearly?", options: ["Monthly", "Yearly"], blocking: true } }] },
      { text: "Yearly, then." },
    ]);
    const { id, lines } = await ask(o, "What does it cost?");
    expect(lines.at(-1)).toMatchObject({ type: "handoff", status: "needs_input" });
    const waiting = await live(o, id);
    const [question] = waiting.questions;
    expect(question).toMatchObject({ text: "Monthly or yearly?", options: ["Monthly", "Yearly"], blocking: true });
    expect(waiting.toolActivity).toMatchObject([{ tool: "ask_owner", status: "running" }]);
    await db().query("UPDATE chat_runs SET frozen_at=frozen_at-interval '5 hours', deadline_at=deadline_at-interval '5 hours' WHERE id=$1", [id]);
    // Its id is no approval, and an approval's id is no question.
    expect((await send(id, { type: "approval", operationId: question!.id, approved: true })).status).toBe(409);
    const answer = { type: "answer", questionId: question!.id, text: "Yearly" };
    const replies = await Promise.all([send(id, answer), send(id, { ...answer, text: "Monthly" })]);
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
    await Promise.all(replies.map(finish));
    const said = replies[0]!.status === 200 ? "Yearly" : "Monthly";
    expect(promptText(model.doStreamCalls[1]!)).toContain(`"answer":"${said}"`);
    expect(promptText(model.doStreamCalls[1]!)).not.toContain('"waiting":true');
    const reply = (await threadOf(o)).messages[1]!;
    expect(reply.turn).toMatchObject({ status: "completed", questions: [{ text: "Monthly or yearly?", answer: said }] });
    expect(reply.turn!.workedMs).toBeLessThan(60_000);
  });

  it("goes on with an assumption it only states", async () => {
    const o = await owner();
    inOrder([
      { calls: [{ name: "ask_owner", input: { question: "Assuming monthly billing unless you say otherwise", blocking: false } }] },
      { text: "Twelve euros." },
    ]);
    const { lines } = await ask(o, "What does it cost?");
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect((await threadOf(o)).messages[1]!.turn!.questions).toMatchObject([
      { text: "Assuming monthly billing unless you say otherwise", blocking: false },
    ]);
  });

  it("can ask again after a message took the first question's place", async () => {
    const o = await owner();
    inOrder([
      { calls: [{ name: "ask_owner", input: { question: "Which firm?", blocking: true } }] },
      { calls: [{ name: "ask_owner", input: { question: "Which year?", blocking: true } }] },
      { text: "2026 it is." },
    ]);
    const { id } = await ask(o, "Compare them");
    await finish(await steer(id, "All firms"));
    const waiting = await live(o, id);
    expect(waiting.questions).toMatchObject([{ text: "Which firm?", withdrawn: true }, { text: "Which year?" }]);
    const open = openQuestion(waiting)!;
    expect(open.text).toBe("Which year?");
    expect((await send(id, { type: "answer", questionId: waiting.questions[0]!.id, text: "x" })).status).toBe(409);
    expect((await finish(await send(id, { type: "answer", questionId: open.id, text: "2026" }))).lines.at(-1)).toMatchObject({
      type: "done", status: "completed",
    });
  });

  it("keeps builds that cannot read an answer or an added message away from the turn", async () => {
    const o = await owner();
    inOrder([
      { calls: [{ name: "ask_owner", input: { question: "Which one?", blocking: true } }] },
      { text: "That one." },
    ]);
    const { id } = await ask(o, "Compare them");
    expect((await turnRowOf(id)).required_contract).toBe(OWNER_CONTRACT);
    const [question] = (await live(o, id)).questions;
    await finish(await send(id, { type: "answer", questionId: question!.id, text: "The first" }));
    expect((await turnRowOf(id)).required_contract).toBe(OWNER_CONTRACT);

    // A turn nobody was asked about, and nothing was added to, needs no newer build.
    const plain = await owner();
    useModel((_call, index) => (index ? { text: "Second." } : { text: "First", hold: never }));
    const { reader, id: other } = await start(plain);
    await reader.until((line) => line.type === "delta");
    expect((await turnRowOf(other)).required_contract).toBe(TURN_CONTRACT);
    await steer(other, "Shorter");
    expect((await turnRowOf(other)).required_contract).toBe(OWNER_CONTRACT);
    await reader.all();
  });

  it("takes a message in place of an answer", async () => {
    const o = await owner();
    const model = inOrder([
      { calls: [{ name: "ask_owner", input: { question: "Which one?", blocking: true } }] },
      { text: "All of them." },
    ]);
    const { id } = await ask(o, "Compare them");
    expect((await finish(await steer(id, "Just do all"))).lines.at(-1)).toMatchObject({ type: "done" });
    const prompt = promptText(model.doStreamCalls[1]!);
    expect(prompt).toContain('"answered":false');
    expect(prompt).toContain("Just do all");
  });

  async function asksFirst() {
    const o = await owner();
    await upsertUserSettings({ userId: o.userId, longWorkAsk: true });
    vi.stubEnv("WEB_SEARCH_PROVIDER", "brave");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "test");
    const fetchMock = vi.fn(async () => Response.json({ web: { results: [{ title: "A", url: "https://a.example/", description: "a" }] } }));
    vi.stubGlobal("fetch", fetchMock);
    return { o, fetchMock };
  }
  const search = (query: string) => ({ name: "search_web", input: { query } });

  it("starts long work only once its owner started the plan", async () => {
    const { o, fetchMock } = await asksFirst();
    const model = inOrder([
      { calls: [plan("Search", "Read", "Write")] },
      { calls: [1, 2, 3, 4, 5].map((n) => search(`topic ${n}`)) },
      { text: "The report." },
    ]);
    const { id, lines } = await ask(o, "Write a long report");
    expect(lines.at(-1)).toMatchObject({ type: "handoff", status: "needs_input" });
    expect(fetchMock).not.toHaveBeenCalled();
    const [card] = (await live(o, id)).approvals;
    expect(card).toMatchObject({ kind: "plan", items: ["Search", "Read", "Write"] });
    // A plan is started with its own command only.
    expect((await send(id, { type: "approval", operationId: card!.operationId, approved: true })).status).toBe(409);
    expect((await finish(await send(id, { type: "start_plan", operationId: card!.operationId }))).lines.at(-1)).toMatchObject({ status: "completed" });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(promptText(model.doStreamCalls[1]!)).toContain("the user started this plan");
  });

  it("does not start a plan that a message withdrew at the last moment", async () => {
    const { o, fetchMock } = await asksFirst();
    const model = inOrder([
      { calls: [plan("Search", "Read", "Write")] },
      { calls: [1, 2, 3, 4, 5].map((n) => search(`topic ${n}`)) },
      { text: "The report." },
    ]);
    const { id } = await ask(o, "Write a long report");
    const [card] = (await live(o, id)).approvals;
    afterRead.run = () => steer(id, "Wait, only the summary");
    const { lines } = await finish(await send(id, { type: "start_plan", operationId: card!.operationId }));
    expect(afterRead.run).toBeNull();
    expect(promptText(model.doStreamCalls[1]!)).not.toContain("the user started this plan");
    // The long work was not allowed, so the owner is asked again.
    expect(fetchMock.mock.calls.length).toBeLessThan(5);
    expect(lines.at(-1)).toMatchObject({ type: "handoff", status: "needs_input" });
    expect((await live(o, id)).steers).toMatchObject([{ text: "Wait, only the summary", state: "applied" }]);
    expect((await rowsOf(id))[0]).toMatchObject({ tool: "start_plan", state: "obsolete" });
    await send(id, { type: "stop" });
  });

  it("changes the plan as its owner says, and asks again about the new one", async () => {
    const { o } = await asksFirst();
    const model = inOrder([
      { calls: [plan("Search", "Read", "Write")] },
      { calls: [plan("Search", "Read", "Write", "Translate")] },
      { text: "Done." },
    ]);
    const { id } = await ask(o, "Write a long report");
    const [card] = (await live(o, id)).approvals;
    const { lines } = await finish(
      await send(id, { type: "change_plan", operationId: card!.operationId, text: "Add a translation" }),
    );
    expect(lines.at(-1)).toMatchObject({ type: "handoff", status: "needs_input" });
    expect(promptText(model.doStreamCalls[1]!)).toContain("Add a translation");
    expect((await live(o, id)).approvals).toMatchObject([{ kind: "plan", items: ["Search", "Read", "Write", "Translate"] }]);
    await send(id, { type: "stop" });
  });

  it("stops a model that starts long work without a plan, also among parallel calls", async () => {
    const { o, fetchMock } = await asksFirst();
    const model = inOrder([
      { calls: [1, 2, 3, 4, 5].map((n) => search(`topic ${n}`)) },
      { calls: [plan("Go on searching"), search("topic 6")] },
      { text: "Done." },
    ]);
    const { id, lines } = await ask(o, "Look into it");
    // Three are a quick look. The rest, and the one beside the plan, have to wait.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(promptText(model.doStreamCalls[1]!).split(PLAN_FIRST_ERROR)).toHaveLength(3);
    expect(lines.at(-1)).toMatchObject({ type: "handoff", status: "needs_input" });
    expect((await live(o, id)).approvals).toMatchObject([{ kind: "plan", items: ["Go on searching"] }]);
    await send(id, { type: "stop" });
  });

  it("does not ask about long work unless its owner chose that", async () => {
    const { o, fetchMock } = await asksFirst();
    await upsertUserSettings({ userId: o.userId, longWorkAsk: false });
    inOrder([
      { calls: [plan("Search", "Read", "Write"), ...[1, 2, 3, 4, 5].map((n) => search(`topic ${n}`))] },
      { text: "Done." },
    ]);
    expect((await ask(o, "Write a long report")).lines.at(-1)).toMatchObject({ status: "completed" });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("reads a message added while the turn waits for Continue", async () => {
    const o = await owner();
    const model = useModel((_call, index) => {
      if (index === 0) vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + INLINE_HOST.softMs });
      return index ? { text: "Done." } : { calls: [plan("One")] };
    });
    const { id } = await ask(o, "Slow work");
    vi.useRealTimers();
    expect(await (await steer(id, "And this")).json()).toMatchObject({ status: "waiting" });
    await finish(await send(id, { type: "continue_inline" }));
    expect(promptText(model.doStreamCalls[1]!)).toContain("And this");
  });

  it("exports added messages, questions, answers and decisions, and deletes them with the account", async () => {
    const o = await owner();
    const kept = await owner();
    signIn(o.userId);
    const { id: contractId } = await analysedContract(o.userId);
    inOrder([
      { calls: [{ name: "ask_owner", input: { question: "Which side are you?", blocking: true } }] },
      { calls: [notesCall(contractId)] },
      { text: "Done." },
    ]);
    const { id } = await ask(o, "Help me");
    const [question] = (await live(o, id)).questions;
    await finish(await send(id, { type: "answer", questionId: question!.id, text: "The Member" }));
    await finish(await steer(id, "Wait a moment"));
    const data = await getAccountExportForUser(o.userId);
    expect(data.chatTurns![0]).toMatchObject({
      addedMessages: [{ text: "Wait a moment", read: true }],
      questions: [{ question: "Which side are you?", answer: "The Member" }],
      approvals: [{ tool: "save_notes", state: "obsolete", approved: null, proposal: { contractTitle: "Gym membership" }, input: { openQuestions: "Who pays?" } }],
    });
    const entries = await unzip(new Response(createAccountExport({ userId: o.userId, data, exportedAt: new Date() })));
    const all = [...entries.values()].join("\n");
    expect(all).toContain("Wait a moment");
    expect(all).not.toMatch(/binding|approvalId|goalVersion/);
    expect((await getAccountExportForUser(kept.userId)).chatTurns).toBeUndefined();
    await deleteAccountForUser(o.userId);
    const left = await db().query(
      `SELECT (SELECT count(*) FROM chat_turn_inbox WHERE run_id=$1)::int + (SELECT count(*) FROM chat_run_actions WHERE run_id=$1)::int AS n`,
      [id],
    );
    expect(left.rows).toEqual([{ n: 0 }]);
  });

  it("logs the same story a snapshot tells", async () => {
    const o = await owner();
    inOrder([
      { calls: [{ name: "ask_owner", input: { question: "Which?", blocking: true } }] },
      { text: "Done." },
    ]);
    const { id } = await ask(o, "Go");
    const [question] = (await live(o, id)).questions;
    await finish(await send(id, { type: "answer", questionId: question!.id, text: "Both" }));
    await afterwards();
    const kinds = (await eventsOf(id)).map(({ kind }) => kind);
    expect(kinds.filter((kind) => kind === "question")).toHaveLength(2);
    expect(kinds.at(-1)).toBe("done");
  });
});
