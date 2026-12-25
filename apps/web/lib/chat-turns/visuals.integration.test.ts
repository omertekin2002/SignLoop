import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { signIn } from "./test-route";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/chat/threads/[id]/visuals/[visualId]/route";
import { createAccountExport } from "../account-export";
import { VISUALS_CONTRACT } from "../chat-runs/runtime-fence";
import { VISUAL_LIMITS, visualRef, type TurnVisual } from "../chat-visuals";
import { deleteAccountForUser, deleteChatThreadForUser, deleteContractForUser, getAccountExportForUser } from "../server-db";
import { unzip } from "../test-unzip";
import { PAGE_NOT_KEPT, VISUAL_ERRORS } from "../visuals/tool";
import { promptText, turnRowOf } from "./test-host";
import { analysedContract, ask, inOrder, ownerSuite, threadOf } from "./test-owner";

// Visuals of a unified turn: made by a tool, saved with the step, read by their owner only, and deleted
// with a contract that had reached the chat.

const show = (title = "Fees by month", html = "<p>MARKER-PAGE</p>") => ({
  name: "show_visual",
  input: { title, description: `In words: ${title}.`, html },
});

database("visuals of a unified turn", { timeout: 20_000 }, () => {
  setupTaskDatabase();
  const { owner } = ownerSuite();
  beforeEach(() => vi.stubEnv("CHAT_TASK_TURN_VISUALS", "1"));

  type Owner = Awaited<ReturnType<typeof owner>>;
  const shown = async (o: Owner): Promise<TurnVisual[]> => (await threadOf(o)).messages.at(-1)!.turn!.visuals ?? [];
  const page = (thread: string, id: string) =>
    GET(new Request("http://localhost/"), { params: Promise.resolve({ id: thread, visualId: id }) });
  const count = async (o: Owner) =>
    (await db().query("SELECT 1 FROM chat_visuals WHERE thread_id=$1", [o.threadId])).rowCount;

  it("shows a page in the reply, serves it as data to its owner only, and gives it back to a later reply", async () => {
    const [o, other] = [await owner(), await owner()];
    signIn(o.userId);
    const model = inOrder([{ calls: [show()] }, { text: "See the chart." }]);
    const { lines, id } = await ask(o, "Show the fees");
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect(lines.filter((line) => line.type === "visual")).toHaveLength(1);
    const [visual] = await shown(o);
    expect(visual).toEqual({ id: expect.any(String), callId: expect.any(String), title: "Fees by month", url: `/api/chat/threads/${o.threadId}/visuals/${visual!.id}` });
    expect(promptText(model.doStreamCalls[1]!)).toContain(visualRef(visual!));
    expect((await turnRowOf(id)).required_contract).toBe(VISUALS_CONTRACT);

    const served = await page(o.threadId, visual!.id);
    expect(served.headers.get("content-type")).toContain("application/json");
    expect(await served.json()).toEqual({ data: { title: "Fees by month", description: "In words: Fees by month.", html: "<p>MARKER-PAGE</p>", chart: false } });
    expect((await page(o.threadId, randomUUID())).status).toBe(404);
    signIn(other.userId);
    expect((await page(o.threadId, visual!.id)).status).toBe(404);

    signIn(o.userId);
    const next = inOrder([{ calls: [{ name: "read_visual", input: { visual: visualRef(visual!) } }, { name: "read_visual", input: { visual: "visual:00000000" } }] }, { text: "Changed." }]);
    await ask(o, "Make it green");
    // The page is not in what the next reply starts from, only where it asks for it.
    expect(promptText(next.doStreamCalls[0]!)).toContain(PAGE_NOT_KEPT);
    expect(promptText(next.doStreamCalls[0]!)).not.toContain("MARKER-PAGE");
    expect(promptText(next.doStreamCalls[1]!)).toContain("MARKER-PAGE");
    expect(promptText(next.doStreamCalls[1]!)).toContain(VISUAL_ERRORS.gone);
  });

  it("offers nothing with the switch off, and refuses what cannot work with a reason", async () => {
    const o = await owner();
    const model = inOrder([
      { calls: [show("Loads", '<script src="https://cdn.example/x.js"></script><p>a</p>')] },
      { text: "In words then." },
    ]);
    await ask(o, "Show it");
    expect(promptText(model.doStreamCalls[1]!)).toContain("Scripts cannot be loaded");
    expect(await shown(o)).toEqual([]);
    expect(await count(o)).toBe(0);
    vi.stubEnv("CHAT_TASK_TURN_VISUALS", "0");
    const off = inOrder([{ text: "Words." }]);
    const { id } = await ask(o, "Again");
    expect(off.doStreamCalls[0]!.tools!.map(({ name }) => name)).not.toContain("show_visual");
    expect((await turnRowOf(id)).required_contract).toBeLessThan(VISUALS_CONTRACT);
  });

  it("stops at its limit for one reply, also within one step", async () => {
    const o = await owner();
    const model = inOrder([
      { calls: Array.from({ length: VISUAL_LIMITS.perReply + 1 }, (_, n) => show(`Chart ${n}`)) },
      { calls: [show("One more")] },
      { text: "Done." },
    ]);
    await ask(o, "Show everything");
    expect(await count(o)).toBe(VISUAL_LIMITS.perReply);
    expect(await shown(o)).toHaveLength(VISUAL_LIMITS.perReply);
    expect(promptText(model.doStreamCalls[2]!).split(VISUAL_ERRORS.reply)).toHaveLength(3);
  });

  it("goes with a contract that had reached the chat, and stays when it came before", async () => {
    const o = await owner();
    inOrder([{ calls: [show("Before")] }, { text: "One." }]);
    await ask(o, "First");
    const { id: contractId } = await analysedContract(o.userId);
    inOrder([{ calls: [{ name: "read_contract", input: { contractId } }] }, { calls: [show("After")] }, { text: "Two." }]);
    await ask(o, "Now from the contract");
    expect(await count(o)).toBe(2);
    await deleteContractForUser({ userId: o.userId, contractId });
    const { rows } = await db().query("SELECT title FROM chat_visuals WHERE thread_id=$1", [o.threadId]);
    expect(rows).toEqual([{ title: "Before" }]);
    const { messages } = await threadOf(o);
    expect(messages.map(({ turn }) => turn?.visuals?.map(({ title }) => title))).toEqual([undefined, ["Before"], undefined, []]);
    expect(messages.at(-1)!.content).toContain("Two.");
  });

  it("is exported as text to its owner, and deleted with the chat and the account", async () => {
    const [o, other] = [await owner(), await owner()];
    for (const each of [o, other]) {
      signIn(each.userId);
      inOrder([{ calls: [show(each === o ? "Mine" : "Theirs", `<p>${each === o ? "PAGE-MINE" : "PAGE-THEIRS"}</p>`)] }, { text: "There." }]);
      await ask(each, "Show it");
    }
    const data = await getAccountExportForUser(o.userId);
    const archive = await unzip(createAccountExport({ userId: o.userId, data, exportedAt: new Date() }));
    const names = [...archive.keys()].filter((name) => name.includes("/visuals/"));
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/Mine\.html\.txt$/);
    const all = Buffer.concat([...archive.values()]).toString("utf8");
    expect(all).toContain("PAGE-MINE");
    expect(all).not.toContain("PAGE-THEIRS");
    await deleteChatThreadForUser({ userId: o.userId, threadId: o.threadId });
    expect(await count(o)).toBe(0);
    expect(await count(other)).toBe(1);
    await deleteAccountForUser(other.userId);
    expect(await count(other)).toBe(0);
  });
});
