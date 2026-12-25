import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { afterwards, resetRoute, signIn, useImages, useModel } from "./test-route";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/chat/route";
import { POST as command } from "@/app/api/chat/runs/[id]/commands/route";
import { applyTurnEvent, foldTurnEvent, type LiveTurn } from "../chat-turn-events";
import { admissionLimits } from "../inference-policy";
import {
  getChatThreadByIdForUser,
  getChatThreadPlanForUser,
  listChatThreadsByUserId,
} from "../server-db";
import { INLINE_HOST, TURN_LIMITS } from "./limits";
import { ALREADY_DONE_ERROR } from "../turn-tools/grants";
import { FINAL_ANSWER_NOTE, FLAT_PROGRESS_NOTE } from "./note";
import { loadLiveTurn } from "./store";
import {
  accountState,
  chatRequest,
  commandRequest,
  eventsOf,
  promptText,
  readLines,
  runOf,
  shownText,
  turnOwner,
  turnRowOf,
  type Reply,
} from "./test-host";
import type { TurnOwner } from "./types";

// A turn at work in its request: saved steps, Stop, disconnects, lost hosts, pauses and limits.

const plan = (text: string, status = "in_progress") => ({
  name: "update_plan",
  input: { items: [{ text, status }] },
});
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const send = (id: string, type: string, commandId?: ReturnType<typeof randomUUID>) =>
  command(commandRequest({ type }, commandId), params(id));
const account = (owner: TurnOwner) =>
  accountState(admissionLimits(owner.userId).principal);
const messagesOf = async (owner: TurnOwner) =>
  (await getChatThreadByIdForUser(owner.userId, owner.threadId))!.messages;
/** What a crash leaves: the host's process is gone and its lease has run out. */
const loseHost = (id: string) =>
  db().query("UPDATE chat_runs SET lease_until=clock_timestamp() WHERE id=$1", [id]);
const never = new Promise<never>(() => {});

database("a unified turn in its request", () => {
  setupTaskDatabase();
  const owners: TurnOwner[] = [];
  async function owner() {
    const created = await turnOwner();
    owners.push(created);
    signIn(created.userId);
    return created;
  }
  beforeEach(() => {
    resetRoute();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.useRealTimers();
    const left = owners.splice(0);
    for (const { userId } of left)
      await db().query("DELETE FROM chat_threads WHERE user_id=$1", [userId]);
    await afterwards();
    // A slot left by a failed test would count against every later suite's limits.
    for (const { userId } of left)
      await db().query("DELETE FROM chat_admissions WHERE principal=$1", [
        admissionLimits(userId).principal,
      ]);
    vi.restoreAllMocks();
  });

  it("shows a generated image in the answer when another step comes in between", async () => {
    const o = await owner();
    useImages("iVBORw0KGgo=");
    const script: Reply[] = [
      { calls: [{ name: "generate_image", input: { prompt: "A lighthouse" } }] },
      { text: "Noting it.", calls: [plan("Describe it")] },
      { text: "Here is the lighthouse." },
    ];
    useModel((_call, index) => script[index]!);
    await readLines(await POST(chatRequest(o, "Draw a lighthouse"))).all();
    const reply = (await messagesOf(o)).at(-1)!;
    const { rows } = await db().query<{ id: string }>(
      "SELECT id FROM chat_attachments WHERE thread_id=$1",
      [o.threadId],
    );
    expect(rows).toHaveLength(1);
    expect(reply.content).toBe(
      `![Generated image](/api/chat/threads/${o.threadId}/images/${rows[0]!.id})\n\nHere is the lighthouse.`,
    );
    expect(reply.turn?.commentary).toEqual([{ step: 1, text: "Noting it." }]);
  });

  it("saves every step, and a reload mid-answer shows what the live page shows", async () => {
    const o = await owner();
    let release = () => {};
    const hold = new Promise<void>((resolve) => (release = resolve));
    const script: Reply[] = [
      { text: "Making a plan.", calls: [plan("Read"), plan("Compare")] },
      { text: "Second note.", calls: [plan("Compare", "done")] },
      { text: "The answer is ready now.", hold },
    ];
    const model = useModel((_call, index) => script[index]!);
    const reader = readLines(await POST(chatRequest(o, "Work it out")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await reader.until((line) => line.type === "delta" && line.step === 2 && /now/.test(line.text));
    const live = await vi.waitFor(async () => {
      const turn = (await loadLiveTurn(o.userId, id))!;
      expect(turn.answerText).toMatch(/now/);
      return turn;
    });
    expect(live).toMatchObject({
      status: "working",
      answerText: "The answer is ready now.",
      commentary: [
        { step: 0, text: "Making a plan." },
        { step: 1, text: "Second note." },
      ],
      plan: { items: [{ text: "Compare", status: "done" }] },
    });
    expect(live.toolActivity).toHaveLength(3);
    // Folding every saved event from the start gives what the checkpoint and its tail give.
    const start: LiveTurn = {
      ...live, lastSeq: 0, answerText: "", commentary: [], toolActivity: [], effortTrail: [], plan: null, model: "",
    };
    const replayed = (await eventsOf(id)).reduce<LiveTurn>((turn, event) => {
      const next = applyTurnEvent(turn, { ...event.body, seq: event.seq } as never);
      if (next === "resync") throw new Error("gap");
      return next;
    }, start);
    expect(replayed).toEqual(live);
    // And so does what the page was sent.
    const shown = reader.lines.slice(1).reduce<LiveTurn>(
      (turn, line) => ("seq" in line ? turn : foldTurnEvent(turn, line)),
      { ...start },
    );
    expect({ ...shown, lastSeq: live.lastSeq }).toEqual(live);

    const saved = (await turnRowOf(id)).work_json as unknown as {
      checkpoint: { step: number; steps: string[][]; throughSeq: number };
    };
    expect(saved.checkpoint.step).toBe(2);
    expect(saved.checkpoint.steps).toHaveLength(2);
    expect((await listChatThreadsByUserId(o.userId)).data[0]).toMatchObject({ activity: "working" });

    release();
    const lines = await reader.all();
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    const [, reply] = await messagesOf(o);
    expect(reply).toMatchObject({
      content: "The answer is ready now.",
      turn: { commentary: [{ text: "Making a plan." }, { text: "Second note." }] },
    });
    expect(model.doStreamCalls).toHaveLength(3);
    // The menu and the instructions never change within a turn, and no contract write is on it.
    const [first, ...rest] = model.doStreamCalls;
    for (const call of rest) {
      expect(call.tools).toEqual(first!.tools);
      expect(call.prompt[0]).toEqual(first!.prompt[0]);
    }
    const names = first!.tools!.map((item) => item.name);
    expect(names).toEqual(expect.arrayContaining(["search_web", "read_url", "http_get", "read_contract", "create_file", "update_plan"]));
    expect(names).not.toEqual(expect.arrayContaining(["record_decision"]));
    expect(names.filter((name) => /save_notes|set_party|set_jurisdiction|find_tools/.test(name))).toEqual([]);
    // Nothing private stays behind once the reply holds the answer.
    expect(
      (await db().query("SELECT 1 FROM chat_turn_bodies WHERE run_id=$1", [id])).rowCount,
    ).toBe(0);
    expect((await turnRowOf(id)).work_json).toMatchObject({ checkpoint: null, setup: null });
  });

  it("stops within three seconds, keeps the streamed text, and ends the model call", async () => {
    const o = await owner();
    const model = useModel(() => ({ text: "Half of an answer", hold: never }));
    const reader = readLines(await POST(chatRequest(o, "Long question")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await reader.until((line) => line.type === "delta");
    await reader.until((line) => line.type === "sync" && line.seq >= 3);
    expect(await turnRowOf(id)).toMatchObject({ workflow_id: null, host: "request", status: "working" });

    const started = performance.now();
    const response = await send(id, "stop");
    const settledIn = performance.now() - started;
    expect(await response.json()).toMatchObject({ ok: true, status: "cancelled" });
    const lines = await reader.all();
    const reportedIn = performance.now() - started;
    expect(settledIn).toBeLessThan(1_000);
    expect(reportedIn).toBeLessThan(3_000);
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "cancelled" });
    expect(model.doStreamCalls[0]!.abortSignal!.aborted).toBe(true);
    expect((await messagesOf(o))[1]).toMatchObject({
      content: "Half of an answer",
      interrupted: "stopped",
      turn: { status: "cancelled" },
    });
    expect(await account(o)).toEqual({ charged: 1, slots: 0 });
    // Pressing Stop again changes nothing.
    expect(await (await send(id, "stop")).json()).toMatchObject({ status: "cancelled" });
    expect(await messagesOf(o)).toHaveLength(2);
    expect((await eventsOf(id)).filter(({ kind }) => kind === "done")).toHaveLength(1);
  });

  it("goes on after the reader leaves, and the function stays up until it has ended", async () => {
    const o = await owner();
    let release = () => {};
    const hold = new Promise<void>((resolve) => (release = resolve));
    useModel((_call, index) =>
      index ? { text: "Finished alone." } : { calls: [plan("Go on")], hold },
    );
    const reader = readLines(await POST(chatRequest(o, "Keep at it")));
    await reader.until((line) => line.type === "sync");
    await reader.cancel();
    let ended = false;
    const function_ = afterwards().then(() => (ended = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ended).toBe(false);
    release();
    await function_;
    expect((await messagesOf(o)).at(-1)).toMatchObject({
      content: "Finished alone.",
      turn: { status: "completed" },
    });
  });

  it("waits when its request runs out of time, and two Continue clicks resume it once", async () => {
    const o = await owner();
    const model = useModel((_call, index) => {
      if (index === 1)
        // Only the application's clock moves: the lease is on the database's.
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + INLINE_HOST.softMs });
      return index < 2
        ? { text: `Note ${index}.`, calls: [plan(`Item ${index}`)] }
        : { text: "All done." };
    });
    const lines = await readLines(await POST(chatRequest(o, "Slow work"))).all();
    vi.useRealTimers();
    const id = runOf(lines).id;
    expect(lines.at(-1)).toMatchObject({ type: "handoff", status: "waiting" });
    expect(model.doStreamCalls).toHaveLength(2);
    expect(await turnRowOf(id)).toMatchObject({
      status: "waiting",
      wait_reason: "handoff_off",
      lease_until: null,
      slot_token: null,
      next_wake_at: "infinity",
    });
    expect(await account(o)).toEqual({ charged: 1, slots: 0 });
    expect(await loadLiveTurn(o.userId, id)).toMatchObject({
      status: "waiting",
      waitReason: "handoff_off",
      answerText: "",
    });
    expect((await listChatThreadsByUserId(o.userId)).data[0]).toMatchObject({ activity: "needs_you" });
    // The clock does not run while it waits.
    await db().query(
      "UPDATE chat_runs SET frozen_at=frozen_at-interval '2 hours', deadline_at=deadline_at-interval '2 hours' WHERE id=$1",
      [id],
    );

    const clicks = await Promise.all([send(id, "continue_inline"), send(id, "continue_inline")]);
    const streams = clicks.filter((response) =>
      response.headers.get("Content-Type")?.includes("ndjson"),
    );
    expect(streams).toHaveLength(1);
    const other = clicks.find((response) => response !== streams[0])!;
    expect(await other.json()).toMatchObject({ ok: true });
    const resumed = await readLines(streams[0]!).all();
    expect(resumed[0]).toMatchObject({ liveTurn: { segment: 2, commentary: [{ step: 0 }, { step: 1 }] } });
    expect(resumed.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect(model.doStreamCalls).toHaveLength(3);
    const before = promptText(model.doStreamCalls[1]!);
    const after = promptText(model.doStreamCalls[2]!);
    expect(before).toContain("Item 0");
    expect(after).toContain("Item 0");
    expect(after).toContain("Item 1");
    expect(model.doStreamCalls[2]!.prompt[0]).toEqual(model.doStreamCalls[0]!.prompt[0]);
    expect((await messagesOf(o))[1]).toMatchObject({
      content: "All done.",
      turn: { commentary: [{ text: "Note 0." }, { text: "Note 1." }] },
    });
    expect((await account(o)).charged).toBe(1);
    const row = await turnRowOf(id);
    expect(row.segment).toBe(2);
    expect((row.work_json as unknown as { settled: { workedMs: number } }).settled.workedMs).toBeLessThan(60_000);
  });

  it("resumes after a host lost between a flush and its checkpoint, repeating only that step", async () => {
    const o = await owner();
    const model = useModel((_call, index) =>
      index === 0
        ? { text: "First note.", calls: [plan("Kept")] }
        : index === 1
          ? { text: "Doomed words", hold: never }
          : { text: "The real answer." },
    );
    const reader = readLines(await POST(chatRequest(o, "Survive this")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await reader.until((line) => line.type === "delta" && line.step === 1 && /words/.test(line.text));
    await vi.waitFor(async () =>
      expect(JSON.stringify(await eventsOf(id))).toContain("Doomed words"),
    );
    await loseHost(id);
    expect(await loadLiveTurn(o.userId, id)).toMatchObject({
      status: "waiting",
      waitReason: "interrupted",
      answerText: "Doomed words",
    });
    // The old host finds out by itself and writes nothing more.
    expect((await reader.all()).at(-1)).toMatchObject({ type: "handoff", status: "waiting" });

    const resumed = await readLines(await send(id, "continue_inline")).all();
    expect(shownText(resumed)).toBe("The real answer.");
    const kinds = (await eventsOf(id)).map(({ kind }) => kind);
    expect(kinds).toContain("rewind");
    const reply = (await messagesOf(o)).at(-1)!;
    expect(reply).toMatchObject({
      content: "The real answer.",
      turn: { status: "completed", commentary: [{ text: "First note." }] },
    });
    expect(model.doStreamCalls).toHaveLength(3);
    expect((await account(o)).charged).toBe(1);
    const { usage } = (await turnRowOf(id)).work_json as unknown as { usage: { modelCalls: number } };
    // Two finished calls and the lost one, which stays spent.
    expect(usage.modelCalls).toBe(3);
  });

  it("publishes a saved answer without another model call when its settlement was lost", async () => {
    const o = await owner();
    const model = useModel(() => ({ text: "Saved before the crash." }));
    await db().query(`CREATE FUNCTION fail_test_reply() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.role='assistant' THEN RAISE EXCEPTION 'reply refused'; END IF; RETURN NEW; END $$`);
    await db().query(
      "CREATE TRIGGER fail_test_reply BEFORE INSERT ON chat_messages FOR EACH ROW EXECUTE FUNCTION fail_test_reply()",
    );
    let id: string;
    try {
      const lines = await readLines(await POST(chatRequest(o, "Question"))).all();
      id = runOf(lines).id;
      expect(lines.at(-1)).toMatchObject({ type: "error" });
      expect(JSON.stringify(lines)).not.toContain("reply refused");
    } finally {
      await db().query("DROP TRIGGER fail_test_reply ON chat_messages");
      await db().query("DROP FUNCTION fail_test_reply()");
    }
    expect((await turnRowOf(id)).work_json).toMatchObject({ next: "publish" });
    expect(await messagesOf(o)).toHaveLength(1);
    // While the lease lives, Continue finds the turn held.
    expect(await (await send(id, "continue_inline")).json()).toMatchObject({ ok: true });
    await loseHost(id);
    const lines = await readLines(await send(id, "continue_inline")).all();
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect((await messagesOf(o)).at(-1)).toMatchObject({ content: "Saved before the crash." });
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it("retries a step that broke off once, then ends with what it has", async () => {
    const o = await owner();
    const broken = { text: "Broken off", error: new Error("upstream secret") };
    const model = useModel((_call, index) =>
      index === 0
        ? { text: "Noted.", calls: [plan("One")] }
        : index === 1
          ? broken
          : { text: "Whole answer." },
    );
    const lines = await readLines(await POST(chatRequest(o, "Question"))).all();
    expect(lines.at(-1)).toMatchObject({ status: "completed" });
    expect((await messagesOf(o)).at(-1)!.content).toBe("Whole answer.");
    expect(model.doStreamCalls).toHaveLength(3);

    useModel((_call, index) => (index ? broken : { calls: [plan("Two")] }));
    const failed = await readLines(await POST(chatRequest(o, "Again"))).all();
    expect(failed.at(-1)).toMatchObject({ type: "done", status: "partial" });
    expect(JSON.stringify(failed)).not.toContain("upstream secret");
    expect((await messagesOf(o)).at(-1)).toMatchObject({
      interrupted: "error",
      content: expect.stringMatching(/^Broken off\n\nThe model stopped/),
    });

    useModel(() => ({ error: new Error("upstream secret") }));
    const dead = await readLines(await POST(chatRequest(o, "Third"))).all();
    expect(dead.at(-1)).toMatchObject({ status: "failed" });
    expect((await account(o)).slots).toBe(0);
  });

  it("ends partial at 60 active minutes and offers one linked continuation", async () => {
    const o = await owner();
    const model = useModel((_call, index) => {
      if (index === 0)
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + INLINE_HOST.softMs });
      return index === 0
        ? { text: "Working.", calls: [plan("Half")] }
        : { text: index === 1 ? "What I have so far." : "And the rest." };
    });
    const started = await readLines(await POST(chatRequest(o, "Huge work", { level: "thinking" }))).all();
    vi.useRealTimers();
    const id = runOf(started).id;
    // 60 minutes of work, 30 of them before this pause.
    await db().query(
      "UPDATE chat_runs SET deadline_at=frozen_at WHERE id=$1",
      [id],
    );
    expect(await loadLiveTurn(o.userId, id)).toMatchObject({ activeMs: TURN_LIMITS.activeMs });
    const lines = await readLines(await send(id, "continue_inline")).all();
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "partial" });
    const final = model.doStreamCalls[1]!;
    expect(final.toolChoice).toEqual({ type: "none" });
    expect(promptText(final)).toContain(JSON.stringify(FINAL_ANSWER_NOTE).slice(1, -1));
    const reply = (await messagesOf(o)).at(-1)!;
    expect(reply).toMatchObject({
      content: "What I have so far.",
      turn: { status: "partial", continuation: { expiresAt: expect.any(String) } },
    });
    expect(reply.interrupted).toBeUndefined();
    expect((await account(o)).charged).toBe(1);

    const commandId = randomUUID();
    const [kept, other] = await Promise.all([
      send(id, "keep_working", commandId),
      send(id, "keep_working"),
    ]);
    const [won, lost] = kept.status === 200 ? [kept, other] : [other, kept];
    expect(lost.status).toBe(409);
    const next = await readLines(won).all();
    expect(next.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect(runOf(next).id).not.toBe(id);
    expect(await turnRowOf(runOf(next).id)).toMatchObject({
      input_json: { continues: id, level: "thinking" },
      effort_level: "thinking",
      segment: 1,
    });
    expect(promptText(model.doStreamCalls[2]!)).toContain("What I have so far.");
    expect((await account(o)).charged).toBe(2);
    expect((await send(id, "keep_working")).status).toBe(409);
    expect((await messagesOf(o)).map(({ content }) => content)).toEqual([
      "Huge work", "What I have so far.", "Keep working", "And the rest.",
    ]);
  });

  it("answers the same Keep working request again without a second turn, and lets the offer expire", async () => {
    const o = await owner();
    const limited = () => ({
      text: "Note.", calls: [plan("Half")], usage: { input: TURN_LIMITS.inputTokens, output: 1 },
    });
    const model = useModel((_call, index) => (index % 2 === 0 ? limited() : { text: "Partial." }));
    const id = runOf(await readLines(await POST(chatRequest(o, "Too big"))).all()).id;
    expect(model.doStreamCalls).toHaveLength(2);
    expect((await messagesOf(o)).at(-1)).toMatchObject({ turn: { status: "partial" } });
    await db().query(
      `UPDATE chat_messages SET metadata_json=jsonb_set(metadata_json,'{turn,continuation,expiresAt}','"2020-01-01T00:00:00.000Z"') WHERE thread_id=$1 AND role='assistant'`,
      [o.threadId],
    );
    expect((await send(id, "keep_working")).status).toBe(409);
    await db().query(
      `UPDATE chat_messages SET metadata_json=jsonb_set(metadata_json,'{turn,continuation,expiresAt}','"2999-01-01T00:00:00.000Z"') WHERE thread_id=$1 AND role='assistant'`,
      [o.threadId],
    );
    const commandId = randomUUID();
    await (await send(id, "keep_working", commandId)).text();
    const repeat = await send(id, "keep_working", commandId);
    expect(await repeat.json()).toMatchObject({ ok: true, status: "partial" });
    expect((await account(o)).charged).toBe(2);
    expect(await messagesOf(o)).toHaveLength(4);
    // Used stays used, even if the reply becomes the chat's last message again.
    await db().query("DELETE FROM chat_messages WHERE thread_id=$1 AND position>2", [o.threadId]);
    expect((await send(id, "keep_working")).status).toBe(409);
  });

  it("tells a model that goes in circles, refuses its repeated call, then makes it answer", async () => {
    const o = await owner();
    const model = useModel((call) =>
      call.toolChoice?.type === "none"
        ? { text: "All I found." }
        : { calls: [{ name: "list_contracts", input: {} }] },
    );
    const lines = await readLines(await POST(chatRequest(o, "Go round"))).all();
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "partial" });
    // One step with something new, then the flat ones, then the answer.
    const flat = TURN_LIMITS.flatSteps + TURN_LIMITS.flatStepsAfterNote;
    expect(model.doStreamCalls).toHaveLength(1 + flat + 1);
    const text = promptText(model.doStreamCalls.at(-1)!);
    expect(text.split(JSON.stringify(FLAT_PROGRESS_NOTE).slice(1, -1))).toHaveLength(2);
    expect(text.split(ALREADY_DONE_ERROR)).toHaveLength(1 + 1 + flat - TURN_LIMITS.identicalCalls);
  });

  it("asks the model once to finish when most of the time is used", async () => {
    const o = await owner();
    const model = useModel((_call, index) => {
      if (index === 0)
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + INLINE_HOST.softMs });
      return index < 3 ? { calls: [plan(`Item ${index}`)] } : { text: "Done." };
    });
    const id = runOf(await readLines(await POST(chatRequest(o, "Long work"))).all()).id;
    vi.useRealTimers();
    await db().query("UPDATE chat_runs SET deadline_at=frozen_at+interval '10 minutes' WHERE id=$1", [id]);
    const lines = await readLines(await send(id, "continue_inline")).all();
    expect(lines.at(-1)).toMatchObject({ status: "completed" });
    expect(promptText(model.doStreamCalls[0]!)).not.toContain("time is used");
    expect(promptText(model.doStreamCalls[3]!).split("time is used")).toHaveLength(2);
  });

  it("does not let a stopped host change the chat's plan or files", async () => {
    const o = await owner();
    let release = () => {};
    const hold = new Promise<void>((resolve) => (release = resolve));
    useModel(() => ({
      calls: [plan("Late"), { name: "create_file", input: { name: "late", format: "txt", content: "Late" } }],
      hold,
    }));
    const reader = readLines(await POST(chatRequest(o, "Write")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await send(id, "stop");
    release();
    await reader.all();
    expect(await getChatThreadPlanForUser(o.userId, o.threadId)).toBeNull();
    expect((await db().query("SELECT 1 FROM chat_files WHERE thread_id=$1", [o.threadId])).rowCount).toBe(0);
    expect((await messagesOf(o)).at(-1)).toMatchObject({ content: "Stopped before an answer was written." });
  });

  it("attaches a created file with the step that made it", async () => {
    const o = await owner();
    useModel((_call, index) =>
      index
        ? { text: "Attached." }
        : { calls: [{ name: "create_file", input: { name: "summary", format: "txt", content: "Fees are 3%." } }] },
    );
    const lines = await readLines(await POST(chatRequest(o, "Make a file"))).all();
    const file = lines.find((line) => line.type === "file");
    expect(file).toMatchObject({ file: { name: "summary.txt" } });
    expect((await messagesOf(o)).at(-1)).toMatchObject({
      files: [{ name: "summary.txt" }],
    });
    const { rows } = await db().query("SELECT id, text_content AS text FROM chat_files WHERE thread_id=$1", [o.threadId]);
    expect(rows).toEqual([{ id: file!.type === "file" ? file!.file.id : "", text: "Fees are 3%." }]);
  });

  it("shows another owner nothing and takes no command from them", async () => {
    const o = await owner();
    useModel(() => ({ text: "Private words", hold: never }));
    const reader = readLines(await POST(chatRequest(o, "Mine")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    const other = await turnOwner();
    owners.push(other);
    signIn(other.userId);
    for (const type of ["stop", "continue_inline", "keep_working"])
      expect((await send(id, type)).status).toBe(404);
    expect(await loadLiveTurn(other.userId, id)).toBeNull();
    signIn(o.userId);
    expect((await send(id, "stop")).status).toBe(200);
    await reader.all();
  });
});
