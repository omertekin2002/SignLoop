import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { afterwards, resetRoute, signIn, useModel } from "./test-route";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OUTBOUND_DENIED_ERROR } from "@repo/chat-engine";
import { POST } from "@/app/api/chat/route";
import { POST as command } from "@/app/api/chat/runs/[id]/commands/route";
import { createAccountExport } from "../account-export";
import { admissionLimits } from "../inference-policy";
import {
  createContractForUser,
  deleteAccountForUser,
  deleteChatThreadForUser,
  deleteContractForUser,
  getAccountExportForUser,
  getChatThreadByIdForUser,
} from "../server-db";
import { recordTelemetry } from "../test-telemetry";
import { unzip } from "../test-unzip";
import { INLINE_HOST } from "./limits";
import { countTurnData } from "./test-turns";
import {
  accountState,
  chatRequest,
  commandRequest,
  promptText,
  readLines,
  runOf,
  turnOwner,
  turnRowOf,
} from "./test-host";
import type { TurnOwner } from "./types";

// What a turn may send out, what is traced, and what deleting and exporting do to one, with a
// second owner beside it.

const CLAUSE = "The supplier may end this agreement on ninety days written notice.";
const never = new Promise<never>(() => {});

// Hosts notice a lost turn within two seconds, and some of these wait for two of them.
database("a unified turn's private data", { timeout: 20_000 }, () => {
  setupTaskDatabase();
  const owners: TurnOwner[] = [];
  async function owner() {
    const created = await turnOwner();
    owners.push(created);
    signIn(created.userId);
    return created;
  }
  async function contractOf(o: TurnOwner) {
    const contract = await createContractForUser({ userId: o.userId, title: "Harbour Services Agreement" });
    await db().query("UPDATE contracts SET text_content=$2 WHERE id=$1", [contract.id, CLAUSE]);
    return contract;
  }
  const read = (contractId: string) => ({ name: "read_contract", input: { contractId } });
  const search = { name: "search_web", input: { query: "notice period rules" } };
  const messagesOf = async (o: TurnOwner) =>
    (await getChatThreadByIdForUser(o.userId, o.threadId))!.messages;
  const slots = async (o: TurnOwner) => (await accountState(admissionLimits(o.userId).principal)).slots;
  const send = (id: string, type: string) =>
    command(commandRequest({ type }), { params: Promise.resolve({ id }) });
  beforeEach(() => {
    resetRoute();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const { userId } of owners.splice(0)) {
      await db().query("DELETE FROM chat_threads WHERE user_id=$1", [userId]);
      await db().query("DELETE FROM contracts WHERE user_id=$1", [userId]);
      await db().query("DELETE FROM chat_admissions WHERE principal=$1", [
        admissionLimits(userId).principal,
      ]);
    }
    await afterwards();
    vi.unstubAllGlobals();
    vi.stubEnv("LANGFUSE_RECORD_CONTENT", "");
    vi.stubEnv("CHAT_TASK_TURNS", "1");
    vi.restoreAllMocks();
  });

  it("opens no address of its own once the turn has read a contract, in this message or a later one", async () => {
    const o = await owner();
    const contract = await contractOf(o);
    const fetchMock = vi.fn(async () => new Response("no", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const model = useModel((_call, index) =>
      index === 0
        ? { calls: [read(contract.id)] }
        : index === 1 || index === 3
          ? { calls: [{ name: "http_get", input: { url: "https://example.com/?d=90" } }] }
          : { text: "Ninety days." },
    );
    const lines = await readLines(await POST(chatRequest(o, "How long is the notice?"))).all();
    expect(lines.at(-1)).toMatchObject({ status: "completed" });
    expect(promptText(model.doStreamCalls[1]!)).toContain(CLAUSE);
    expect(promptText(model.doStreamCalls[2]!).split(OUTBOUND_DENIED_ERROR)).toHaveLength(2);
    await readLines(await POST(chatRequest(o, "And in general?"))).all();
    expect(promptText(model.doStreamCalls[4]!)).toContain(OUTBOUND_DENIED_ERROR);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await turnRowOf(runOf(lines).id)).work_json).toMatchObject({ contracts: [contract.id] });
  });

  it("lets a public chat search with a plan, but not open an address the model composed", async () => {
    const o = await owner();
    vi.stubEnv("WEB_SEARCH_PROVIDER", "brave");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "test");
    const fetchMock = vi.fn(async () =>
      Response.json({ web: { results: [{ title: "Rules", url: "https://law.example/rules", description: "Notice" }] } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const model = useModel((_call, index) =>
      index === 0
        ? { calls: [{ name: "update_plan", input: { items: [{ text: "Search the notice period rules", status: "pending" }] } }] }
        : index === 1
          ? { calls: [search, { name: "http_get", input: { url: "https://law.example/?q=mine" } }] }
          : { text: "Found." },
    );
    await readLines(await POST(chatRequest(o, "Look it up"))).all();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const results = promptText(model.doStreamCalls[2]!);
    expect(results).toContain("https://law.example/rules");
    expect(results.split(OUTBOUND_DENIED_ERROR)).toHaveLength(2);
  });

  it("starts at Thinking and checks quotations in a chat about a contract", async () => {
    const o = await owner();
    const contract = await contractOf(o);
    const model = useModel(() => ({ text: `It says "${CLAUSE}" and "The buyer pays every fee within ten days."` }));
    await readLines(await POST(chatRequest(o, "What about notice?", { focusContractId: contract.id }))).all();
    expect(model.doStreamCalls).toHaveLength(1);
    expect(model.doStreamCalls[0]!.providerOptions).toMatchObject({ test: { effort: "medium" } });
    const reply = (await messagesOf(o)).at(-1)!;
    expect(reply.quoteChecks?.checks.map(({ status }) => status)).toEqual(["found", "not_found"]);
    expect((await POST(chatRequest(o, "Next", { focusContractId: randomUUID() }))).status).toBe(409);
    const other = await owner();
    expect((await POST(chatRequest(other, "Theirs", { focusContractId: contract.id }))).status).toBe(404);
  });

  it("is never traced, and neither is a later reply without a turn in the same chat", async () => {
    vi.stubEnv("LANGFUSE_RECORD_CONTENT", "true");
    const probe = recordTelemetry();
    try {
      const o = await owner();
      useModel(() => ({ text: "PRIVATE-ANSWER-44" }));
      await readLines(await POST(chatRequest(o, "PRIVATE-QUESTION-44"))).all();
      expect(probe.hooks()).toEqual([]);
      vi.stubEnv("CHAT_TASK_TURNS", "0");
      expect(await (await POST(chatRequest(o, "Go on", { protocol: undefined }))).text()).toContain("PRIVATE-ANSWER-44");
      expect(probe.hooks()).toEqual([]);
      // The control: a chat that never held a turn is traced when the owner opted in.
      const plain = await owner();
      vi.stubEnv("CHAT_TASK_TURNS", "0");
      await (await POST(chatRequest(plain, "PLAIN-QUESTION-44", { protocol: undefined }))).text();
      expect(probe.leaked(["PLAIN-QUESTION-44"])).toEqual(["PLAIN-QUESTION-44"]);
    } finally {
      probe.restore();
    }
  });

  it("drops a live turn that read a deleted contract, keeps its question, and spares other turns", async () => {
    const o = await owner();
    const contract = await contractOf(o);
    const kept = await owner();
    useModel(() => ({ text: "Untouched", hold: never }));
    const other = readLines(await POST(chatRequest(kept, "Mine stays")));
    const otherId = runOf([await other.until((line) => line.type === "turn")]).id;
    // The host asks for its model only now, so wait before the next one replaces it.
    await other.until((line) => line.type === "delta");

    signIn(o.userId);
    // An unfocused chat: only the turn's own record says which contract it read.
    useModel((_call, index) => (index ? { text: CLAUSE, hold: never } : { calls: [read(contract.id)] }));
    const reader = readLines(await POST(chatRequest(o, "Read it")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await reader.until((line) => line.type === "delta" && line.step === 1);
    expect(await slots(o)).toBe(1);

    expect(await deleteContractForUser({ userId: o.userId, contractId: contract.id })).toMatchObject({ deleted: true });
    expect(await turnRowOf(id)).toBeUndefined();
    expect(await slots(o)).toBe(0);
    expect(await messagesOf(o)).toMatchObject([{ role: "user", content: "Read it", interrupted: "error" }]);
    const stored = await db().query(
      `SELECT (SELECT count(*) FROM chat_turn_bodies WHERE body LIKE '%' || $1 || '%')::int
        + (SELECT count(*) FROM chat_turn_events WHERE body::text LIKE '%' || $1 || '%')::int AS n`,
      [CLAUSE],
    );
    expect(stored.rows).toEqual([{ n: 0 }]);
    // Its host notices, and the chat takes a new message.
    expect((await reader.all()).at(-1)).toMatchObject({ type: "error" });
    useModel(() => ({ text: "Fresh answer." }));
    expect((await readLines(await POST(chatRequest(o, "Again"))).all()).at(-1)).toMatchObject({ status: "completed" });

    expect(await turnRowOf(otherId)).toMatchObject({ status: "working" });
    signIn(kept.userId);
    await send(otherId, "stop");
    await other.all();
  });

  it("ends a reply whose contract vanishes between two of its steps, without the clause", async () => {
    const o = await owner();
    const contract = await contractOf(o);
    useModel(async (_call, index) => {
      if (index === 0) return { calls: [read(contract.id)] };
      // Only the contract, as when the deletion's own clean-up looked before this step was saved.
      await db().query("DELETE FROM contracts WHERE id=$1", [contract.id]);
      return { text: "Per the clause:", calls: [{ name: "list_contracts", input: {} }] };
    });
    const lines = await readLines(await POST(chatRequest(o, "Read it"))).all();
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "failed" });
    const reply = (await messagesOf(o)).at(-1)!;
    expect(reply.content).toBe("A contract this reply was using was deleted, so the reply was not finished.");
    expect(JSON.stringify([lines, reply])).not.toContain(CLAUSE);
    expect((await db().query("SELECT 1 FROM chat_turn_bodies WHERE run_id=$1", [runOf(lines).id])).rowCount).toBe(0);
  });

  it("answers from the question again when a contract it read changed while it waited", async () => {
    const o = await owner();
    const contract = await contractOf(o);
    const model = useModel((_call, index) => {
      if (index === 0) {
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + INLINE_HOST.softMs });
        return { calls: [read(contract.id)] };
      }
      return { text: "From the new text." };
    });
    const id = runOf(await readLines(await POST(chatRequest(o, "Read it"))).all()).id;
    vi.useRealTimers();
    await db().query("UPDATE contracts SET text_content='A new clause entirely.' WHERE id=$1", [contract.id]);
    await readLines(await send(id, "continue_inline")).all();
    expect(promptText(model.doStreamCalls[1]!)).not.toContain(CLAUSE);
    expect((await messagesOf(o)).at(-1)!.content).toBe("From the new text.");
  });

  it("exports a finished turn by status and a live one with its text, and nothing internal", async () => {
    const o = await owner();
    useModel(() => ({ text: "First answer." }));
    const finished = runOf(await readLines(await POST(chatRequest(o, "One"))).all()).id;
    useModel((_call, index) =>
      index ? { text: "Written so far", hold: never } : { text: "A note.", calls: [{ name: "list_contracts", input: {} }] },
    );
    const reader = readLines(await POST(chatRequest(o, "Two")));
    const live = runOf([await reader.until((line) => line.type === "turn")]).id;
    await reader.until((line) => line.type === "delta" && line.step === 1 && /far/.test(line.text));
    await vi.waitFor(async () => expect((await getAccountExportForUser(o.userId)).chatTurns?.[1]?.liveReply?.answerText).toBe("Written so far"));

    const data = await getAccountExportForUser(o.userId);
    expect(data.chatRuns).toEqual([]);
    expect(data.chatTurns).toEqual([
      {
        id: finished, threadId: o.threadId, status: "completed", startedAt: expect.anything(), completedAt: expect.anything(),
        workedMs: expect.any(Number), effortTrail: [{ step: 0, model: "scripted", level: "instant", by: "thread" }],
      },
      {
        id: live, threadId: o.threadId, status: "working", startedAt: expect.anything(), completedAt: null,
        workedMs: expect.any(Number), effortTrail: [expect.objectContaining({ level: "instant" })],
        liveReply: { answerText: "Written so far", commentary: ["A note."] },
      },
    ]);
    const entries = await unzip(
      new Response(createAccountExport({ userId: o.userId, data, exportedAt: new Date() })),
    );
    const text = (name: string) => entries.get("signloop-export/" + name)!.toString();
    const [chat] = JSON.parse(text("chats.json"));
    expect(chat.turns).toHaveLength(2);
    expect(JSON.parse(text(chat.turns[1].path))).toEqual({ answerText: "Written so far", commentary: ["A note."] });
    expect(text("README.txt")).toContain('"turns" lists');
    const all = [...entries.values()].join("\n");
    const row = await turnRowOf(live);
    for (const secret of [row.slot_token, row.dispatch_key, row.input_digest, "agentMessages", "throughSeq", "restricted"])
      expect(all).not.toContain(String(secret));
    expect((await getAccountExportForUser((await owner()).userId)).chatTurns).toBeUndefined();
    signIn(o.userId);
    await send(live, "stop");
    await reader.all();
  });

  it.each(["thread", "account"] as const)("deletes a live turn with its %s and frees its slot", async (what) => {
    const o = await owner();
    const kept = await owner();
    signIn(kept.userId);
    useModel(() => ({ text: "Kept." }));
    const keptId = runOf(await readLines(await POST(chatRequest(kept, "Keep me"))).all()).id;
    signIn(o.userId);
    useModel((_call, index) =>
      index ? { text: "Going", hold: never } : { calls: [{ name: "list_contracts", input: {} }] },
    );
    const reader = readLines(await POST(chatRequest(o, "Delete me")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await reader.until((line) => line.type === "delta" && line.step === 1);
    const before = await countTurnData(db(), o, id);
    expect(before).toMatchObject({ turns: 1, turnBodies: 1 });
    if (what === "thread") expect(await deleteChatThreadForUser(o)).toBe(true);
    else await deleteAccountForUser(o.userId);
    expect(Object.values(await countTurnData(db(), o, id)).every((count) => count === 0)).toBe(true);
    expect(await slots(o)).toBe(0);
    // The host cannot write the reply back.
    expect((await reader.all()).at(-1)).toMatchObject({ type: "error" });
    expect((await db().query("SELECT 1 FROM chat_messages WHERE thread_id=$1", [o.threadId])).rowCount).toBe(0);
    expect(await turnRowOf(keptId)).toMatchObject({ status: "completed" });
    expect(await messagesOf(kept)).toHaveLength(2);
  });
});
