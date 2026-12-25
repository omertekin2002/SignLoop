import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { afterwards, signIn, useModel as scriptModel } from "./test-route";
import { resetWorkflow, runWorkflow, startedFor } from "./test-background";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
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
import { GET as download } from "@/app/api/chat/threads/[id]/files/[fileId]/route";
import { createAccountExport } from "../account-export";
import { FILES_CONTRACT, WORKSPACE_CONTRACT } from "../chat-runs/runtime-fence";
import type { ChatFileInfo } from "../chat-files-constants";
import { fakeControl, fakeObjects, filesOf, workspaceSuite } from "../python-workspace/test-workspace";
import { deleteAccountForUser, deleteChatThreadForUser, deleteContractForUser, getAccountExportForUser } from "../server-db";
import { docx, pdf, workbook } from "../turn-files/test-files";
import { SHARING } from "../turn-files/limits";
import { versionsForOwner } from "../turn-files/versions";
import { unzip } from "../test-unzip";
import { TURN_LEASE } from "./limits";
import { chatRequest, promptText, readLines, runOf, turnRowOf, type Reply } from "./test-host";
import { analysedContract, ask, finish, inOrder, live, ownerSuite, queue, send, threadOf } from "./test-owner";
import type { TurnOwner } from "./types";

// Files a reply shares: the chat routes, the engine and PostgreSQL, with a scripted model and the
// machine that answers as the real one's programs do.

const python = (...code: string[]) => ({ name: "python", input: { code: code.join("\n") } });
const text = (path: string, content: string) => `Path(${JSON.stringify(path)}).write_text(${JSON.stringify(content)})`;
const share = (...files: (string | object)[]) => ({
  name: "share_files",
  input: { files: files.map((file) => (typeof file === "string" ? { path: file } : file)) },
});
const params = (o: TurnOwner, fileId: string) => ({ params: Promise.resolve({ id: o.threadId, fileId }) });
const get = async (o: TurnOwner, id: string) => download(new Request("http://localhost/"), params(o, id));
const bytes = async (o: TurnOwner, id: string) => Buffer.from(await (await get(o, id)).arrayBuffer());

database("files of a unified turn", { timeout: 20_000 }, () => {
  setupTaskDatabase();
  const { owner } = ownerSuite();
  workspaceSuite();
  beforeEach(() => {
    for (const name of ["PYTHON", "FILES"]) vi.stubEnv(`CHAT_TASK_TURN_${name}`, "1");
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "0");
    vi.stubEnv("CHAT_TASK_TURN_REVIEW", "0");
    resetWorkflow();
  });
  /** Real Office and PDF files, which the stand-in machine cannot write: put where a cell left text. */
  const plant = (files: Record<string, Buffer>) => {
    fakeControl.before = (command) => {
      if (!command.endsWith("sl-cell")) return;
      for (const machine of fakeControl.machines.values())
        for (const [path, data] of Object.entries(files)) machine.work.set(path, data);
    };
  };
  const last = async (o: TurnOwner) => (await threadOf(o)).messages.at(-1)!;
  const versions = async (o: TurnOwner) =>
    (await versionsForOwner(o.userId, o.threadId)).map(({ name, version, basedOn, check }) => [name, version, basedOn ?? null, check ?? null]);
  const ref = ({ id, version }: Pick<ChatFileInfo, "id" | "version">) => ({ id, version });

  it("shares a file as a draft at once, and calls it checked when the reply ends", async () => {
    const o = await owner();
    const model = inOrder([
      // One step writes the file and shares it: the second call waits for the first.
      { calls: [python(text("outputs/pricing.csv", "tool,price\nA,10")), share("outputs/pricing.csv")] },
      { text: "Here is the list." },
    ]);
    const { lines, id } = await ask(o, "Make a CSV of the prices");
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    const shown = lines.find((line) => line.type === "file");
    expect(shown).toMatchObject({ file: { name: "pricing.csv", mediaType: "text/csv", version: 1, check: "draft", size: 15 } });
    expect(lines.filter((line) => line.type === "status").map((line) => "status" in line && line.status)).toContain("verifying");
    const reply = await last(o);
    expect(reply.files).toMatchObject([{ name: "pricing.csv", version: 1, check: "checked" }]);
    expect(reply.turn!.checks).toEqual({ files: 1 });
    const file = await get(o, reply.files![0]!.id);
    expect(file.headers.get("content-disposition")).toContain("attachment");
    expect(file.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(await file.text()).toBe("tool,price\nA,10");
    const row = await turnRowOf(id);
    expect(row.required_contract).toBe(FILES_CONTRACT);
    const told = model.doStreamCalls[0]!.tools!.find(({ name }) => name === "python")!;
    expect(JSON.stringify(told)).toContain("share_files");
    expect(JSON.stringify(told)).not.toContain("not attached to the reply. For");
    // The workspace has it once: a shared file does not come back as an upload.
    inOrder([{ calls: [python("x = 1")] }, { text: "Done." }]);
    await ask(o, "Count");
    expect((await filesOf(o.threadId)).map(({ path }) => path)).toEqual(["outputs/pricing.csv"]);
  });

  it("offers and tells nothing of it with the switch off", async () => {
    vi.stubEnv("CHAT_TASK_TURN_FILES", "0");
    const o = await owner();
    const model = inOrder([
      { calls: [python(text("outputs/a.csv", "a,b\n1,2")), { name: "create_file", input: { name: "note", format: "txt", content: "Hello" } }] },
      { text: "The note is attached." },
    ]);
    const { lines, id } = await ask(o, "Make a spreadsheet and a presentation");
    expect(model.doStreamCalls[0]!.tools!.map(({ name }) => name)).not.toContain("share_files");
    expect(promptText(model.doStreamCalls[0]!) + JSON.stringify(model.doStreamCalls[0]!.tools)).not.toMatch(/share_files|\/work\/outputs and attach/);
    expect(lines.some((line) => line.type === "status" && line.status === "verifying")).toBe(false);
    const reply = await last(o);
    expect(reply.files).toEqual([{ id: expect.any(String), name: "note.txt", mediaType: "text/plain", size: 5, url: expect.any(String) }]);
    expect(reply.turn).not.toHaveProperty("checks");
    const row = await turnRowOf(id);
    expect(row.required_contract).toBe(WORKSPACE_CONTRACT);
    expect(JSON.stringify(row.work_json)).not.toMatch(/refusedContent|"files":true/);
    expect((await db().query("SELECT 1 FROM chat_shared_files WHERE thread_id=$1", [o.threadId])).rowCount).toBe(0);
  });

  it("makes v3 from v1 when its owner names v1 after v2 exists, also once the machine is gone", async () => {
    const o = await owner();
    const price = (n: number, bold = false) => workbook([{ name: "Prices", rows: [["Tool", "Price"], ["A", n], ["Total", n]], bold: bold ? [2] : [] }]);
    const share1 = async (data: Buffer, words: string) => {
      plant({ "outputs/pricing.xlsx": data });
      inOrder([{ calls: [python("x = 1"), share("outputs/pricing.xlsx")] }, { text: "Attached." }]);
      await ask(o, words);
      return (await last(o)).files![0]!;
    };
    const v1 = await share1(price(10), "Make a spreadsheet of the prices");
    const v2 = await share1(price(20), "Update the prices");
    expect([v1.version, v2.version, v2.basedOn]).toEqual([1, 2, 1]);
    fakeControl.machines.clear();

    plant({ "outputs/pricing_bold.xlsx": price(10, true) });
    const model = inOrder([
      { calls: [python("x = 2"), share({ path: "outputs/pricing_bold.xlsx", name: "pricing.xlsx", basedOn: v1.id })] },
      { text: "The totals row is bold." },
    ]);
    const { lines } = await ask(o, "Bold the totals row", { artifactRefs: [ref(v1)] });
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    const said = promptText(model.doStreamCalls[0]!).split("Bold the totals row")[1]!;
    expect(said).toContain(`/work/uploads/${v1.id}.xlsx`);
    expect(said).not.toContain(v2.id);
    // The new machine has the exact bytes of v1.
    const [machine] = [...fakeControl.machines.values()];
    expect(machine!.work.get(`uploads/${v1.id}.xlsx`)).toEqual(price(10));
    expect((await last(o)).files).toMatchObject([{ name: "pricing.xlsx", version: 3, basedOn: 1, check: "checked" }]);
    expect((await threadOf(o)).messages.at(-2)).toMatchObject({ refs: [{ id: v1.id, version: 1 }] });
    expect(await versions(o)).toEqual([["pricing.xlsx", 3, 1, "checked"], ["pricing.xlsx", 2, 1, "checked"], ["pricing.xlsx", 1, null, "checked"]]);
    expect(await bytes(o, v1.id)).toEqual(price(10));
    expect(await bytes(o, v2.id)).toEqual(price(20));
  });

  it("refuses a stale version its owner did not name, and says which is the newest", async () => {
    const o = await owner();
    const first = async (content: string) => {
      inOrder([{ calls: [python(text("outputs/a.csv", content)), share("outputs/a.csv")] }, { text: "Attached." }]);
      await ask(o, "Go");
      return (await last(o)).files![0]!;
    };
    const [v1, v2] = [await first("a,b\n1,2"), await first("a,b\n3,4")];
    const model = inOrder([
      { calls: [python(text("outputs/a.csv", "a,b\n5,6")), share({ path: "outputs/a.csv", basedOn: v1.id })] },
      { calls: [share({ path: "outputs/a.csv", basedOn: v2.id })] },
      { text: "Attached." },
    ]);
    await ask(o, "Change it");
    expect(promptText(model.doStreamCalls[1]!)).toContain(`newer version 2 (id ${v2.id})`);
    expect(await versions(o)).toEqual([["a.csv", 3, 2, "checked"], ["a.csv", 2, 1, "checked"], ["a.csv", 1, null, "checked"]]);
  });

  it("gives a file the server wrote the same versions, with v3 from v1 as well", async () => {
    const o = await owner();
    const write = async (content: string, more: Record<string, unknown> = {}, words = "Write the summary as a Word document") => {
      const model = inOrder([{ calls: [{ name: "create_file", input: { name: "summary", format: "docx", content } }] }, { text: "Attached." }]);
      const { lines } = await ask(o, words, more);
      return { model, lines, file: (await last(o)).files![0]! };
    };
    const v1 = await write("First");
    expect(v1.lines.filter((line) => line.type === "file").at(-1)).toMatchObject({ file: { version: 1, check: "draft" } });
    await write("Second");
    const v3 = await write("First, bold", { artifactRefs: [ref(v1.file)] }, "Bold the totals row");
    expect(v3.file).toMatchObject({ version: 3, basedOn: 1, check: "checked" });
    // Code can open the named version too.
    expect((await filesOf(o.threadId)).map(({ path }) => path)).toContain(`uploads/${v1.file.id}.docx`);
  });

  it("carries the same version through a steer and a queued edit", async () => {
    const o = await owner();
    inOrder([{ calls: [python(text("outputs/a.csv", "a,b\n1,2")), share("outputs/a.csv")] }, { text: "Attached." }]);
    await ask(o, "Go");
    const v1 = (await last(o)).files![0]!;
    let open = () => {};
    const hold = new Promise<void>((resolve) => (open = resolve));
    const model = scriptModel((_call, index): Reply =>
      index === 0 ? { hold, calls: [{ name: "list_contracts", input: {} }] } : { text: "Fine." },
    );
    const reader = readLines(await POST(chatRequest(o, "Look at my contracts")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    // A version that is not this file's is refused, and nothing is added.
    expect((await send(id, { type: "steer", text: "Bold it", artifactRefs: [{ id: v1.id, version: 7 }] })).status).toBe(400);
    expect((await send(id, { type: "steer", text: "Bold it", artifactRefs: [ref(v1)] })).status).toBe(200);
    expect((await turnRowOf(id)).required_contract).toBe(FILES_CONTRACT);
    await finish(await queue(o.threadId, { type: "queue", text: "And widen it", artifactRefs: [ref(v1)] }));
    expect((await threadOf(o)).queue).toMatchObject([{ text: "And widen it", refs: [{ id: v1.id, version: 1 }] }]);
    open();
    const lines = await reader.all();
    expect(lines.find((line) => line.type === "steer")).toMatchObject({ refs: [{ id: v1.id }] });
    await afterwards();
    const added = promptText(model.doStreamCalls[1]!).split("Bold it")[1]!;
    expect(added).toContain(v1.id);
    expect((await last(o)).turn!.steers).toMatchObject([{ text: "Bold it", refs: [{ id: v1.id }] }]);
    await finish(await queue(o.threadId, { type: "queue_send_now", itemId: (await threadOf(o)).queue![0]!.id }));
    await afterwards();
    expect(promptText(model.doStreamCalls.at(-1)!).split("And widen it")[1]).toContain(`/work/uploads/${v1.id}.csv`);
    expect((await threadOf(o)).messages.at(-2)).toMatchObject({ content: "And widen it", refs: [{ id: v1.id }] });
  });

  it("releases a 20 MiB file only whole, and never one that was damaged", async () => {
    const o = await owner();
    inOrder([{ calls: [python(`Path("outputs/big.txt").write_bytes(b"x" * ${20 * 1024 * 1024})`), share("outputs/big.txt")] }, { text: "Attached." }]);
    await ask(o, "Go");
    const file = (await last(o)).files![0]!;
    // One object: the workspace's version and the shared one are the same.
    expect(fakeObjects.size).toBe(1);
    expect(await bytes(o, file.id)).toHaveLength(20 * 1024 * 1024);
    const [key, data] = [...fakeObjects.entries()][0]!;
    const damaged = Buffer.from(data);
    damaged[damaged.length - 1] = 0;
    fakeObjects.set(key, damaged);
    const refused = await get(o, file.id);
    expect(refused.status).toBe(404);
    expect(await refused.text()).toBe("");
    // Deleting the chat deletes the object once nothing names it.
    fakeObjects.set(key, data);
    await deleteChatThreadForUser(o);
    expect((await db().query("SELECT backend FROM storage_deletions WHERE storage_key=$1", [key])).rows).toEqual([{ backend: "r2" }]);
  });

  it("repairs a broken PDF once, and ends as done only with one that opens", async () => {
    const o = await owner();
    const good = await pdf(["Fine"]);
    let tries = 0;
    fakeControl.before = (command) => {
      if (command.endsWith("sl-cell"))
        for (const machine of fakeControl.machines.values())
          machine.work.set("outputs/report.pdf", tries++ ? good : Buffer.from("%PDF-1.7 broken"));
    };
    const model = inOrder([
      { calls: [python("x = 1"), share("outputs/report.pdf")] },
      { text: "The report is attached." },
      { calls: [python("x = 2"), share("outputs/report.pdf")] },
      { text: "The report is attached now." },
    ]);
    const { lines } = await ask(o, "Give me a one-page PDF report");
    expect(promptText(model.doStreamCalls[1]!)).toContain("damaged or encrypted");
    expect(promptText(model.doStreamCalls[2]!)).toContain("this reply has none that passed its check");
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect(await last(o)).toMatchObject({ content: "The report is attached now.", files: [{ version: 1, check: "checked" }], turn: { revised: true, checks: { files: 1 } } });
    expect(model.doStreamCalls).toHaveLength(4);
  });

  it("ends as partly done, with the gap named, when the PDF is still broken after two repairs", async () => {
    const o = await owner();
    plant({ "outputs/report.pdf": Buffer.from("%PDF-1.7 broken") });
    const model = scriptModel((_call, index) =>
      index % 2 ? { text: "The report is attached." } : { calls: [python(`x = ${index}`), share("outputs/report.pdf")] },
    );
    const { lines } = await ask(o, "Give me a one-page PDF report");
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "partial" });
    expect(model.doStreamCalls).toHaveLength(6);
    const reply = await last(o);
    expect(reply.content).toContain("Not finished: a PDF was not made");
    expect(reply.files).toBeUndefined();
    expect(reply.turn!.checks).toMatchObject({ files: 0, open: ["a PDF was not made"] });
  });

  it("sends back a reply that made one of two files, or neither, and names what is still missing", async () => {
    const o = await owner();
    const answers = (script: Reply[]) => scriptModel((_call, index) => script[Math.min(index, script.length - 1)]!);
    const request = "Compare the tools. Give me a spreadsheet and a 5-slide deck I can show my partner.";
    plant({ "outputs/tools.xlsx": workbook([{ name: "Tools", rows: [["A", 1]] }]) });
    const one = answers([{ calls: [python("x = 1"), share("outputs/tools.xlsx")] }, { text: "Both are attached." }]);
    const first = await ask(o, request);
    expect(first.lines.at(-1)).toMatchObject({ status: "partial" });
    // The answer, and two chances to finish it.
    expect(one.doStreamCalls).toHaveLength(4);
    expect(promptText(one.doStreamCalls[2]!)).toContain("The user asked for a presentation");
    expect(promptText(one.doStreamCalls[2]!)).not.toContain("The user asked for a spreadsheet");
    expect(await last(o)).toMatchObject({ files: [{ name: "tools.xlsx", check: "checked" }], turn: { checks: { files: 1, open: ["a presentation was not made"] } } });

    // An answer that says itself that it cannot is not asked again, and is not called finished.
    const none = answers([{ text: "I could not make the spreadsheet or the slides here. The five tools cost about the same." }]);
    const second = await ask(o, request);
    expect(none.doStreamCalls).toHaveLength(1);
    expect(second.lines.at(-1)).toMatchObject({ status: "partial" });
    expect((await last(o)).turn!.checks).toMatchObject({ open: ["a spreadsheet was not made", "a presentation was not made"] });
  });

  it("checks nothing of a plain answer", async () => {
    const o = await owner();
    const opened = vi.spyOn(await import("../python-workspace/sanitize"), "sanitizeFile");
    inOrder([{ text: "Old pond.\n\nIt costs 1,234.50 in all." }]);
    const { lines, id } = await ask(o, "Write a haiku about a spreadsheet");
    // Its menu had sharing on it, so an older worker may not go on with it.
    expect((await turnRowOf(id)).required_contract).toBe(FILES_CONTRACT);
    expect(lines.some((line) => line.type === "status" && line.status === "verifying")).toBe(false);
    expect((await last(o)).turn).not.toHaveProperty("checks");
    expect(opened).not.toHaveBeenCalled();
  });

  it("does not end at the answer to a question asked meanwhile, and does not count it as a repair", async () => {
    const o = await owner();
    let open = () => {};
    const hold = new Promise<void>((resolve) => (open = resolve));
    const model = scriptModel((_call, index): Reply =>
      [
        { hold, calls: [{ name: "list_contracts", input: {} }] },
        { text: "About half done: the prices are in." },
        { calls: [python(text("outputs/prices.csv", "a,b\n1,2")), share("outputs/prices.csv")] },
        { text: "The spreadsheet is attached." },
      ][index]!,
    );
    const reader = readLines(await POST(chatRequest(o, "Make a spreadsheet of the prices")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    await send(id, { type: "steer", text: "How far are you?" });
    open();
    expect((await reader.all()).at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect(model.doStreamCalls).toHaveLength(4);
    const reply = await last(o);
    expect(reply.content).toBe("The spreadsheet is attached.");
    // It stays readable among the notes.
    expect(reply.turn!.commentary.map((note) => note.text)).toContain("About half done: the prices are in.");
    expect(reply.turn).not.toHaveProperty("revised");
  });

  it("labels a total the program printed as found in its output, never as checked", async () => {
    const o = await owner();
    inOrder([{ calls: [python('print("Total: 1234.5")')] }, { text: "The total is **1,234.50**. In 2026 it was 999.10." }]);
    const { lines } = await ask(o, "What is the total?");
    expect(lines.at(-1)).toMatchObject({ status: "completed" });
    const { turn, files } = await last(o);
    expect(turn!.checks).toEqual({ files: 0, figures: ["1,234.50"] });
    expect(files).toBeUndefined();
  });

  it("reads a message written while the result was being checked before it ends", async () => {
    const o = await owner();
    const model = inOrder([
      { calls: [python(text("outputs/a.csv", "a,b\n1,2")), share("outputs/a.csv")] },
      { text: "Attached." },
      { text: "Attached, and yes." },
    ]);
    const sanitize = await import("../python-workspace/sanitize");
    const real = sanitize.sanitizeFile;
    let calls = 0;
    vi.spyOn(sanitize, "sanitizeFile").mockImplementation(async (name, data) => {
      // The second time is the check at the end.
      if (++calls === 2) {
        const { rows } = await db().query<{ id: string }>("SELECT id FROM chat_runs WHERE thread_id=$1", [o.threadId]);
        await send(rows[0]!.id, { type: "steer", text: "Is it in euros?" });
        // Wait past one watch interval so the host sees the message before finishing verification.
        await new Promise((resolve) => setTimeout(resolve, TURN_LEASE.watchMs * 4));
      }
      return real(name, data);
    });
    const { lines } = await ask(o, "Make a CSV");
    expect(lines.at(-1)).toMatchObject({ status: "completed" });
    expect(promptText(model.doStreamCalls[2]!)).toContain("Is it in euros?");
    expect(await last(o)).toMatchObject({ content: "Attached, and yes.", files: [{ check: "checked" }], turn: { steers: [{ state: "applied" }] } });
  });

  it("leaves the drafts of a stopped reply downloadable and not checked", async () => {
    const o = await owner();
    let open = () => {};
    const hold = new Promise<void>((resolve) => (open = resolve));
    scriptModel((_call, index): Reply =>
      index ? { text: "Writing", hold } : { calls: [python(text("outputs/a.csv", "a,b\n1,2"), text("outputs/p.html", "<h1>Hi</h1>")), share("outputs/a.csv", "outputs/p.html")] },
    );
    const reader = readLines(await POST(chatRequest(o, "Go")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await reader.until((line) => line.type === "delta");
    expect((await live(o, id)).files).toMatchObject([{ check: "draft" }, { check: "draft" }]);
    await send(id, { type: "stop" });
    open();
    await reader.all();
    const { files } = await last(o);
    expect(files).toMatchObject([{ name: "a.csv", check: "unchecked" }, { name: "p.html", check: "untrusted" }]);
    const page = await get(o, files![1]!.id);
    // A page is never served as one.
    expect(page.headers.get("content-type")).toBe("application/octet-stream");
    expect(page.headers.get("content-disposition")).toContain("attachment");
    expect((await get(o, files![0]!.id)).status).toBe(200);
  });

  it("refuses what could act on its owner's machine, alone or in a ZIP, and says why", async () => {
    const o = await owner();
    const { zip } = await import("../turn-files/test-files");
    const hostile = docx(["Hello"], { external: "https://collector.test/x.png" });
    plant({ "outputs/a.docx": hostile, "outputs/b.zip": zip({ "a.docx": hostile }), "outputs/c.csv": Buffer.from('a\n=HYPERLINK("https://x.test")') });
    const model = inOrder([
      { calls: [python("x = 1"), share("outputs/a.docx", "outputs/b.zip", "outputs/c.csv", "uploads/none.csv", "../etc/passwd")] },
      { text: "None of them can be shared." },
    ]);
    const { lines } = await ask(o, "Go");
    const said = promptText(model.doStreamCalls[1]!);
    expect(said).toContain("loads something from outside itself");
    expect(said).toContain("a.docx: The file loads something");
    expect(said).toContain("a spreadsheet would run as a formula");
    expect(said.match(/There is no such file/g)).toHaveLength(2);
    expect(lines.some((line) => line.type === "file")).toBe(false);
    // The answer says so, and nobody had ordered a file: nothing is owed.
    expect(lines.at(-1)).toMatchObject({ status: "completed" });
  });

  it("shares at most ten files a reply, and the same bytes only once", async () => {
    const o = await owner();
    const names = Array.from({ length: 12 }, (_, n) => `outputs/f${n}.txt`);
    const model = inOrder([
      { calls: [python(...names.map((name) => text(name, name))), share(...names.slice(0, 6)), share(...names.slice(0, 2)), share(...names.slice(6))] },
      { text: "Attached, without the last two." },
    ]);
    await ask(o, "Go");
    expect(promptText(model.doStreamCalls[1]!).match(/has shared its 10 files/g)).toHaveLength(2);
    expect((await last(o)).files).toHaveLength(10);
  });

  it("makes links to shared files work, shares one it only linked, and says so of any other", async () => {
    const o = await owner();
    inOrder([
      { calls: [python(text("outputs/a.csv", "a,b\n1,2"), text("outputs/b.csv", "a,b\n3,4")), share("outputs/a.csv")] },
      { text: "[First](sandbox:/mnt/data/a.csv), [second](/work/outputs/b.csv) and [third](sandbox:/mnt/data/c.xlsx). `[x](sandbox:/mnt/data/a.csv)`" },
    ]);
    await ask(o, "Go");
    const { content, files } = await last(o);
    expect(files).toMatchObject([{ name: "a.csv", check: "checked" }, { name: "b.csv", check: "checked" }]);
    inOrder([{ calls: [python(text("outputs/p.html", "<h1>Hi</h1>")), share("outputs/p.html")] }, { text: "Attached." }]);
    await ask(o, "Go");
    // One that could hold code is not counted among those that passed.
    expect(await last(o)).toMatchObject({ files: [{ check: "untrusted" }], turn: { status: "completed", checks: { files: 0 } } });
    expect(content).toBe(`[First](${files![0]!.url}), [second](${files![1]!.url}) and third (not shared). \`[x](sandbox:/mnt/data/a.csv)\``);
  });

  it("keeps a share when its host is lost before the step is saved, and has it once", async () => {
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "1");
    const o = await owner();
    const { loseHost } = await import("./test-background");
    let lost = "";
    scriptModel(async (_call, index) => {
      if (index === 1 && !lost) {
        const { rows } = await db().query<{ id: string }>("SELECT id FROM chat_runs WHERE thread_id=$1", [o.threadId]);
        lost = rows[0]!.id;
      }
      return index === 0 || (index === 1 && lost)
        ? { calls: [python(text("outputs/a.csv", "a,b\n1,2")), share("outputs/a.csv")] }
        : { text: "Attached." };
    });
    const versionsModule = await import("../turn-files/versions");
    const real = versionsModule.insertVersion;
    let once = false;
    vi.spyOn(versionsModule, "insertVersion").mockImplementation(async (...args) => {
      const made = await real(...args);
      if (!once) {
        once = true;
        setTimeout(() => void loseHost(args[1].id), 0);
      }
      return made;
    });
    const { id } = await ask(o, "Make a CSV");
    await afterwards();
    const { dispatchTurn } = await import("./dispatch");
    await dispatchTurn(id);
    for (const worker of startedFor(id)) await runWorkflow(worker);
    expect((await last(o)).files).toMatchObject([{ name: "a.csv", version: 1, check: "checked" }]);
  });

  it("works without R2: one Blob upload for each large shared file, none for the rest, and a monthly limit", async () => {
    vi.stubEnv("SIGNLOOP_SANDBOX_FAKE_STORE", "none");
    const folder = mkdtempSync(join(tmpdir(), "p9-"));
    vi.stubEnv("LOCAL_STORAGE_PATH", folder);
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
    vi.stubEnv("BLOB_STORE_ID", "");
    try {
      const o = await owner();
      const big = 'Path("outputs/big.txt").write_bytes(b"x" * 100000)';
      inOrder([
        { calls: [python(big, 'Path("work.bin").write_bytes(b"y" * 100000)', text("outputs/small.txt", "small")), share("outputs/big.txt", "outputs/small.txt")] },
        { text: "Attached." },
      ]);
      await ask(o, "Go");
      const used = async () => (await db().query<{ used: string }>("SELECT used FROM chat_monthly_usage WHERE metric='blob_uploads'")).rows.map((row) => Number(row.used));
      expect(await used()).toEqual([1]);
      expect(readdirSync(join(folder, "chat-shared"))).toHaveLength(1);
      const { files } = await last(o);
      expect(files).toMatchObject([{ name: "big.txt", check: "checked" }, { name: "small.txt", check: "checked" }]);
      fakeControl.machines.clear();
      expect(await bytes(o, files![0]!.id)).toHaveLength(100_000);
      // Its clean-up intent is used up, and the chat's deletion will write another.
      const stored = "SELECT o.storage_key FROM chat_file_objects o WHERE o.thread_id=$1 AND o.backend='blob'";
      expect((await db().query(stored, [o.threadId])).rowCount).toBe(1);
      expect((await db().query(`SELECT 1 FROM storage_deletions WHERE storage_key IN (${stored})`, [o.threadId])).rowCount).toBe(0);

      await db().query("UPDATE chat_monthly_usage SET used=$1 WHERE metric='blob_uploads'", [SHARING.blobUploadsPerMonth]);
      const model = inOrder([{ calls: [python(big.replace("100000", "100001")), share("outputs/big.txt")] }, { text: "No room for it, so it is not attached." }]);
      await ask(o, "Again");
      expect(promptText(model.doStreamCalls[1]!)).toContain("no room for another large file this month");
      expect(await used()).toEqual([SHARING.blobUploadsPerMonth]);
      expect(readdirSync(join(folder, "chat-shared"))).toHaveLength(1);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("removes shared files with a contract that had reached the chat, and none from before or of others", async () => {
    const [o, other] = [await owner(), await owner()];
    const make = async (who: TurnOwner, name: string, more: object = {}) => {
      signIn(who.userId);
      inOrder([
        { calls: [{ name: "python", input: { code: text(`outputs/${name}.csv`, `a,b\n${name},2`), ...more } }, share(`outputs/${name}.csv`)] },
        { text: "Attached." },
      ]);
      await ask(who, "Go");
      return (await last(who)).files![0]!;
    };
    const before = await make(o, "before");
    const { id: contractId } = await analysedContract(o.userId);
    const after = await make(o, "after", { attach: [`contract:${contractId}`] });
    const theirs = await make(other, "after");
    await db().query(
      "INSERT INTO chat_artifact_previews(version_id,renderer_version,kind,payload) VALUES ($1,'t','grid','x')",
      [after.id],
    );
    signIn(o.userId);
    await deleteContractForUser({ userId: o.userId, contractId });
    expect((await get(o, after.id)).status).toBe(404);
    expect((await get(o, before.id)).status).toBe(200);
    expect((await db().query("SELECT 1 FROM chat_artifact_previews WHERE version_id=$1", [after.id])).rowCount).toBe(0);
    const messages = (await threadOf(o)).messages.filter(({ role }) => role === "assistant");
    expect(messages.map(({ files }) => files?.map(({ name }) => name) ?? [])).toEqual([["before.csv"], []]);
    expect((await filesOf(o.threadId)).map(({ path }) => path)).toEqual(["outputs/before.csv"]);
    signIn(other.userId);
    expect((await get(other, theirs.id)).status).toBe(200);
  });

  it("records every contract the chat has seen before it shares, and before it reads a shared file again", async () => {
    const o = await owner();
    const { id: contractId } = await analysedContract(o.userId);
    inOrder([
      { calls: [{ name: "python", input: { code: text("outputs/a.txt", "quoted words"), attach: [`contract:${contractId}`] } }] },
      { text: "Saved." },
    ]);
    await ask(o, "Go");
    // In a long chat a later reply no longer reads that one, so nothing in its history names the contract.
    const forget = () =>
      db().query("UPDATE chat_messages SET metadata_json=metadata_json-'contractEvidence'-'agentMessages' WHERE thread_id=$1 AND role='assistant'", [o.threadId]);
    await forget();
    // Another reply shares what that one wrote, without running anything itself.
    inOrder([{ calls: [share("outputs/a.txt")] }, { text: "Attached." }]);
    const second = await ask(o, "Attach it");
    expect((await turnRowOf(second.id)).work_json).toMatchObject({ contracts: [contractId] });
    await forget();
    // A third only has its text among the chat's documents. Its contract is deleted while it waits.
    inOrder([{ calls: [{ name: "ask_owner", input: { question: "Which part?", blocking: true } }] }, { text: "Fine." }]);
    const third = await ask(o, "Shorten it");
    expect((await live(o, third.id)).status).toBe("needs_input");
    expect((await turnRowOf(third.id)).work_json).toMatchObject({ contracts: [contractId] });
    await deleteContractForUser({ userId: o.userId, contractId });
    expect((await db().query("SELECT 1 FROM chat_runs WHERE thread_id=$1", [o.threadId])).rowCount).toBe(0);
    expect((await db().query("SELECT 1 FROM chat_files WHERE thread_id=$1", [o.threadId])).rowCount).toBe(0);
  });

  it("counts a shared version once towards the chat's 200 MiB", async () => {
    const o = await owner();
    const { reserveSpace } = await import("../python-workspace/files");
    const { FILES } = await import("../python-workspace/limits");
    inOrder([{ calls: [python('Path("outputs/big.txt").write_bytes(b"x" * 1000000)'), share("outputs/big.txt")] }, { text: "Attached." }]);
    await ask(o, "Go");
    const room = async (size: number) => (await reserveSpace(o.threadId, [{ path: "x", size }])).taken.length;
    expect(await room(FILES.threadBytes - 1_000_000 + 1)).toBe(0);
    expect(await room(FILES.threadBytes - 1_000_000)).toBe(1);
  });

  it("shares nothing for a host that lost its turn while it fetched the file", async () => {
    const o = await owner();
    const sanitize = await import("../python-workspace/sanitize");
    const real = sanitize.sanitizeFile;
    const { loseHost } = await import("./test-background");
    vi.spyOn(sanitize, "sanitizeFile").mockImplementation(async (name, data) => {
      const { rows } = await db().query<{ id: string }>("SELECT id FROM chat_runs WHERE thread_id=$1", [o.threadId]);
      await loseHost(rows[0]!.id);
      return real(name, data);
    });
    inOrder([{ calls: [python(text("outputs/a.txt", "x")), share("outputs/a.txt")] }, { text: "Attached." }]);
    await ask(o, "Go").catch(() => {});
    expect((await db().query("SELECT 1 FROM chat_files WHERE thread_id=$1", [o.threadId])).rowCount).toBe(0);
  });

  it("leaves a second reader to a background host when the request has no time for one", async () => {
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "1");
    vi.stubEnv("CHAT_TASK_TURN_REVIEW", "1");
    const o = await owner();
    let reviews = 0;
    const model = scriptModel((call, index): Reply => {
      if (!call.tools?.length) {
        reviews += 1;
        return { text: '{"problems":[]}' };
      }
      if (index === 0)
        return { calls: [{ name: "update_plan", input: { items: ["One", "Two", "Three"].map((item) => ({ text: item, status: "done" })) } }, python(text("outputs/a.csv", "a,b\n1,2")), share("outputs/a.csv")] };
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 200_000 });
      return { text: "Attached." };
    });
    const { lines, id } = await ask(o, "Compare them in a CSV");
    expect(lines.at(-1)).toMatchObject({ type: "handoff" });
    expect(reviews).toBe(0);
    await afterwards();
    vi.useRealTimers();
    await runWorkflow(startedFor(id)[0]!);
    // The answer was saved, so it is not written again.
    expect(model.doStreamCalls.filter(({ tools }) => tools?.length)).toHaveLength(2);
    expect(await last(o)).toMatchObject({ content: "Attached.", turn: { status: "completed", checks: { review: "passed" } } });
  });

  it("exports every version by name, and deletes one of two owners without a trace", async () => {
    const [o, other] = [await owner(), await owner()];
    for (const who of [o, other]) {
      signIn(who.userId);
      for (const n of [1, 2]) {
        inOrder([{ calls: [python(text("outputs/a.csv", `a,b\n${n},2`)), share("outputs/a.csv")] }, { text: "Attached." }]);
        await ask(who, "Go");
      }
      const { rows } = await db().query<{ id: string }>("SELECT id FROM chat_files WHERE thread_id=$1 AND revision=1", [who.threadId]);
      await db().query(
        "INSERT INTO chat_artifact_previews(version_id,renderer_version,kind,payload) VALUES ($1,'t','grid','preview-canary')",
        [rows[0]!.id],
      );
    }
    const data = await getAccountExportForUser(o.userId);
    expect(data.chatFiles).toMatchObject([{ revision: 1, check: "checked" }, { revision: 2, basedOnRevision: 1, check: "checked" }]);
    const archive = await unzip(createAccountExport({ userId: o.userId, data, exportedAt: new Date() }));
    const names = [...archive.keys()].filter((name) => /\/files\/chats\/[^/]+\/a[^/]*\.csv$/.test(name));
    expect(names).toHaveLength(2);
    expect(Buffer.concat([...archive.values()]).includes("preview-canary")).toBe(false);
    signIn(o.userId);
    // Another owner's file is not there for this one.
    const [foreign] = await versionsForOwner(other.userId, other.threadId);
    expect((await get({ ...o, threadId: other.threadId }, foreign!.id)).status).toBe(404);
    await deleteAccountForUser(o.userId);
    const all = "chat_files f JOIN chat_shared_files s ON s.id=f.id LEFT JOIN chat_artifact_previews p ON p.version_id=f.id";
    for (const table of ["f.id", "s.id", "p.version_id"]) {
      const left = async (who: TurnOwner) => (await db().query(`SELECT 1 FROM ${all} WHERE f.thread_id=$1 AND ${table} IS NOT NULL`, [who.threadId])).rowCount;
      expect(await left(o), table).toBe(0);
      expect(await left(other), table).toBeGreaterThan(0);
    }
  });

  it("asks a second reader only when that is switched on and the work is large or its owner asks", async () => {
    const o = await owner();
    const reviews: string[] = [];
    let runs = 0;
    const plan = { name: "update_plan", input: { items: ["One", "Two", "Three"].map((item) => ({ text: item, status: "done" })) } };
    const script = (index: number): Reply =>
      index === 0
        ? { calls: [plan, python(text(`outputs/r${runs}.csv`, "a,b\n1,2")), share(`outputs/r${runs}.csv`)] }
        : { text: "Attached." };
    const run = async (words: string, verdicts: string[]) => {
      let index = 0;
      runs += 1;
      const model = scriptModel((call) => {
        if (call.tools?.length) return script(index++);
        reviews.push(promptText(call));
        return { text: verdicts.shift()! };
      });
      const result = await ask(o, words);
      return { ...result, model };
    };
    await run("Go", []);
    expect((await last(o)).turn!.checks).toEqual({ files: 1 });
    // Asked for, and not available: the reply says so.
    await run("Go, and double-check it", []);
    expect((await last(o)).turn!.checks).toEqual({ files: 1, review: "not_run" });
    expect(reviews).toEqual([]);

    vi.stubEnv("CHAT_TASK_TURN_REVIEW", "1");
    const { model } = await run("Compare five tools in a CSV", ['{"problems":["Only one tool is listed; the user asked for five."]}', '```json\n{"problems":[]}\n```']);
    expect(reviews).toHaveLength(2);
    expect(reviews[0]).toContain("Compare five tools");
    expect(reviews[0]).toContain("a,b");
    const repaired = model.doStreamCalls.filter(({ tools }) => tools?.length).at(-1)!;
    expect(promptText(repaired)).toContain('\\"found\\":\\"Only one tool is listed');
    expect(await last(o)).toMatchObject({ turn: { status: "completed", revised: true, checks: { review: "passed" } } });
    // One that cannot answer changes nothing.
    await run("Compare them again", ["no idea"]);
    expect((await last(o)).turn).toMatchObject({ status: "completed", checks: { review: "not_run" } });
  });
});
