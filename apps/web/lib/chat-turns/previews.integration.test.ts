import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { routeMocks, signIn } from "./test-route";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { GET as previewRoute } from "@/app/api/chat/threads/[id]/files/[fileId]/preview/route";
import { GET as listRoute } from "@/app/api/chat/threads/[id]/files/route";
import type { FilePreview } from "../chat-previews";
import { fakeControl, workspaceSuite } from "../python-workspace/test-workspace";
import { encodePng } from "../python-workspace/png";
import { deleteChatThreadForUser } from "../server-db";
import { PREVIEWS } from "../turn-files/limits";
import { prunePreviews } from "../turn-files/previews";
import * as reading from "../turn-files/read-preview";
import { docx, pdf, pptx, workbook, zip } from "../turn-files/test-files";
import { ownerSuite } from "./test-owner";
import type { TurnOwner } from "./types";

// Previews through their route, over real rows and the stand-in machine.

database("previews of shared files", { timeout: 20_000 }, () => {
  setupTaskDatabase();
  const { owner } = ownerSuite();
  workspaceSuite();
  beforeEach(() => vi.stubEnv("CHAT_TASK_TURN_FILES", "1"));

  const TYPES: Record<string, string> = {
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    csv: "text/csv", xml: "application/xml", pdf: "application/pdf", png: "image/png",
    html: "text/html", svg: "image/svg+xml", zip: "application/zip",
  };
  async function add(o: TurnOwner, name: string, data: Buffer): Promise<string> {
    const id = randomUUID();
    const type = TYPES[name.split(".").at(-1)!]!;
    await db().query(
      "INSERT INTO chat_files(id,thread_id,filename,media_type,file_data,text_content) VALUES ($1,$2,$3,$4,$5,$6)",
      [id, o.threadId, name, type, data, type.startsWith("image/") ? "" : " "],
    );
    await db().query("INSERT INTO chat_shared_files(id,thread_id,private,active,state) VALUES ($1,$2,false,false,'checked')", [id, o.threadId]);
    return id;
  }
  const open = (o: TurnOwner, id: string, page?: number) =>
    previewRoute(new Request(`http://localhost/x${page === undefined ? "" : `?page=${page}`}`), {
      params: Promise.resolve({ id: o.threadId, fileId: id }),
    });
  const shown = async (o: TurnOwner, id: string) => ((await (await open(o, id)).json()) as { data: FilePreview }).data;
  const rows = async (o: TurnOwner) =>
    (await db().query<{ kind: string }>("SELECT p.kind FROM chat_artifact_previews p JOIN chat_files f ON f.id=p.version_id WHERE f.thread_id=$1 ORDER BY kind", [o.threadId])).rows.map(({ kind }) => kind);

  it("shows a workbook's sheets, values, formulas and bold totals, and reads it once", async () => {
    const o = await owner();
    const id = await add(o, "pricing.xlsx", workbook([
      { name: "Fiyatlar", rows: [["Tool", "Price"], ["A", 10], ["Total", { formula: "SUM(B2:B2)", value: 10 }]], bold: [0, 2] },
      { name: "Dates", rows: [[{ date: 46015 }, { percent: 0.125 }]] },
    ]));
    const read = vi.spyOn(reading, "readerFor");
    const preview = await shown(o, id);
    expect(preview).toEqual({
      kind: "grid",
      sheets: [
        {
          name: "Fiyatlar", columns: 2,
          rows: [[{ text: "Tool", bold: true }, { text: "Price", bold: true }], ["A", "10"], [{ text: "Total", bold: true }, { text: "10", bold: true, formula: "=SUM(B2:B2)" }]],
        },
        { name: "Dates", columns: 2, rows: [["2025-12-24", "12.5%"]] },
      ],
    });
    // The second time it comes from the cache, even when the file itself is out of reach.
    await db().query("UPDATE chat_artifact_previews SET payload=$2 WHERE version_id IN (SELECT id FROM chat_files WHERE thread_id=$1)", [o.threadId, JSON.stringify({ kind: "text", text: "cached" })]);
    expect(await shown(o, id)).toEqual({ kind: "text", text: "cached" });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("shows CSV as a table, XML as its source, and Office files as an outline", async () => {
    const o = await owner();
    expect(await shown(o, await add(o, "a.csv", Buffer.from('ad,not\nŞirket,"x, y"')))).toEqual({
      kind: "grid", sheets: [{ name: "a.csv", columns: 2, rows: [["ad", "not"], ["Şirket", "x, y"]] }],
    });
    const xml = '<k:kira xmlns:k="urn:x"><k:taraf>Işık</k:taraf><script>alert(1)</script></k:kira>';
    expect(await shown(o, await add(o, "a.xml", Buffer.from(xml)))).toEqual({ kind: "text", text: xml });
    expect(await shown(o, await add(o, "a.docx", docx(["# Rapor", "First paragraph"])))).toEqual({
      kind: "outline", parts: [{ lines: [{ text: "Rapor", level: 1 }, { text: "First paragraph" }] }],
    });
    expect(await shown(o, await add(o, "a.pptx", pptx([{ title: "One", lines: ["a"] }, { title: "Two", lines: ["b", "c"] }])))).toEqual({
      kind: "outline",
      parts: [{ title: "Slide 1: One", lines: [{ text: "a" }] }, { title: "Slide 2: Two", lines: [{ text: "b" }, { text: "c" }] }],
    });
  });

  it("draws a PDF on a machine of its own that has nothing else, then removes it", async () => {
    const o = await owner();
    const data = await pdf(Array.from({ length: 23 }, (_, n) => `Page ${n + 1}`));
    const id = await add(o, "report.pdf", data);
    let files: string[] = [];
    let code = "";
    fakeControl.before = (command, name) => {
      if (!command.endsWith("sl-cell")) return;
      const machine = fakeControl.machines.get(name)!;
      files = [...machine.work.keys()];
      code = machine.root.get("/sl/inbox/c1.py")!.toString();
    };
    expect(await shown(o, id)).toEqual({ kind: "pages", shown: PREVIEWS.pages, total: 23 });
    expect(files).toEqual(["uploads/preview.pdf"]);
    expect(code).toContain("import pypdfium2");
    expect(fakeControl.log.map(({ command }) => command.split("/").at(-1))).toEqual(["create", "sl-init", "sl-stage", "sl-cell", "remove"]);
    expect(fakeControl.machines.size).toBe(0);
    expect((await db().query("SELECT 1 FROM chat_sandbox_cleanup WHERE thread_id=$1", [o.threadId])).rowCount).toBe(0);
    expect((await db().query("SELECT 1 FROM chat_sandbox_sessions WHERE thread_id=$1", [o.threadId])).rowCount).toBe(0);
    // It counts towards the month: one machine, and only the time it lived.
    const { rows: used } = await db().query<{ metric: string; used: string }>("SELECT metric, used FROM chat_monthly_usage ORDER BY metric");
    expect(used.map(({ metric, used: n }) => [metric, Number(n) < 200_000])).toEqual([["vm_cpu_ms", true], ["vm_creations", true], ["vm_mb_seconds", true]]);

    const page = await open(o, id, 20);
    expect(page.headers.get("content-type")).toBe("image/png");
    expect(page.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(page.headers.get("content-disposition")).toBe("inline");
    expect((await page.arrayBuffer()).byteLength).toBeGreaterThan(100);
    expect((await open(o, id, 21)).status).toBe(404);
    // Read again, it needs no machine.
    await shown(o, id);
    expect(fakeControl.log).toHaveLength(5);
  });

  it("says so when a PDF cannot be drawn, keeps nothing, and leaves no machine behind", async () => {
    const o = await owner();
    const id = await add(o, "report.pdf", await pdf(["One"]));
    fakeControl.forge = (receipt) => ({ ...receipt, observed: { ...receipt.observed, files: receipt.observed.files.map((file) => ({ ...file, sha256: "0".repeat(64) })) } });
    expect(await shown(o, id)).toMatchObject({ kind: "none", reason: expect.stringContaining("could not be drawn") });
    delete fakeControl.forge;
    fakeControl.attestation = { probes: { ...fakeControl.attestation?.probes, dns: "ALLOWED" } as never };
    expect(await shown(o, id)).toMatchObject({ kind: "none" });
    expect(await rows(o)).toEqual([]);
    expect(fakeControl.machines.size).toBe(0);
  });

  it("opens no page, SVG or archive, and nothing that did not pass its check", async () => {
    const o = await owner();
    for (const [name, data] of [
      ["p.html", "<h1>Hi</h1>"], ["p.svg", '<svg xmlns="http://www.w3.org/2000/svg"/>'], ["p.zip", zip({ "a.txt": "a" })],
    ] as const)
      expect(await shown(o, await add(o, name, Buffer.from(data))), name).toMatchObject({ kind: "none", reason: expect.stringContaining("could hold code") });
    expect(await shown(o, await add(o, "a.docx", docx(["x"], { external: "https://collector.test/a.png" })))).toMatchObject({ kind: "none" });
    const picture = await add(o, "a.png", encodePng(4, 4, () => [1, 2, 3]));
    expect(await shown(o, picture)).toEqual({ kind: "image" });
    expect((await open(o, picture, 1)).headers.get("content-type")).toBe("image/png");
    const damaged = encodePng(4, 4, () => [1, 2, 3]);
    damaged.writeUInt8(damaged.readUInt8(40) ^ 1, 40);
    expect((await open(o, await add(o, "b.png", damaged), 1)).status).toBe(404);
  });

  it("is each owner's own, also for equal bytes, and goes with the file or the chat", async () => {
    const [o, other] = [await owner(), await owner()];
    const data = workbook([{ name: "S", rows: [["same"]] }]);
    const [mine, theirs] = [await add(o, "a.xlsx", data), await add(other, "a.xlsx", data)];
    signIn(o.userId);
    await shown(o, mine);
    expect(await rows(other)).toEqual([]);
    // Neither through their chat nor through this one.
    expect((await open(other, theirs)).status).toBe(404);
    expect((await open(o, theirs)).status).toBe(404);
    expect(await (await listRoute(new Request("http://localhost"), { params: Promise.resolve({ id: other.threadId }) })).json()).toEqual({ data: [] });
    signIn(other.userId);
    await shown(other, theirs);
    expect(await rows(other)).toEqual(["preview"]);
    await deleteChatThreadForUser(o);
    expect(await rows(o)).toEqual([]);
    expect(await rows(other)).toEqual(["preview"]);
    routeMocks.auth.mockResolvedValue({ userId: null });
    expect((await open(other, theirs)).status).toBe(401);
  });

  it("keeps nothing when the file was deleted while it was being read, and forgets after 30 days", async () => {
    const o = await owner();
    const id = await add(o, "a.csv", Buffer.from("a,b"));
    const real = reading.readerFor;
    const spy = vi.spyOn(reading, "readerFor").mockImplementation((name) => {
      const reader = real(name) as { renderer: string; read: () => FilePreview };
      return {
        ...reader,
        read: () => {
          // Another request deletes it at this moment.
          deleting = db().query("DELETE FROM chat_files WHERE id=$1", [id]);
          return { kind: "text", text: "private" };
        },
      };
    });
    let deleting: Promise<unknown> = Promise.resolve();
    const sql = (await import("@vercel/postgres")).sql;
    const query = sql.query.bind(sql);
    vi.spyOn(sql, "query").mockImplementation((async (text: string, values?: unknown[]) => {
      if (text.includes("INSERT INTO chat_artifact_previews")) await deleting;
      return query(text, values as never);
    }) as never);
    expect((await open(o, id)).status).toBe(404);
    expect(await rows(o)).toEqual([]);
    vi.mocked(sql.query).mockRestore();
    spy.mockRestore();

    const kept = await add(o, "b.csv", Buffer.from("a,b"));
    await shown(o, kept);
    await db().query("UPDATE chat_artifact_previews SET created_at=now()-interval '29 days' WHERE version_id IN (SELECT id FROM chat_files WHERE thread_id=$1)", [o.threadId]);
    await prunePreviews();
    expect(await rows(o)).toEqual(["preview"]);
    await db().query("UPDATE chat_artifact_previews SET created_at=now()-interval '31 days' WHERE version_id IN (SELECT id FROM chat_files WHERE thread_id=$1)", [o.threadId]);
    await prunePreviews();
    expect(await rows(o)).toEqual([]);
  });
});
