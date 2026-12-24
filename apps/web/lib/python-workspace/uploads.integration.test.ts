import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { randomBytes } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
import { GET as download } from "@/app/api/chat/threads/[id]/files/[fileId]/route";
import { GET as cellRoute } from "@/app/api/chat/threads/[id]/cells/[cellId]/route";
import { POST, PUT } from "@/app/api/chat/threads/[id]/uploads/route";
import { GET as fileRoute } from "@/app/api/chat/threads/[id]/workspace/[versionId]/route";
import type { TurnOwner } from "../chat-turns/types";
import { flushWorkspaceObjects } from "./cleanup";
import { FILES } from "./limits";
import { KEY_BYTES } from "./store";
import { cellsOf, fakeObjects, filesOf, hostOf, workspaceSuite } from "./test-workspace";

// Attachments in parts, and what the owner's own routes give out, against real SQL.

const MIB = 1024 * 1024;

database("workspace routes", () => {
  setupTaskDatabase();
  const suite = workspaceSuite();
  beforeEach(() => vi.stubEnv("CHAT_TASK_TURN_PYTHON", "1"));
  const signIn = (userId: string | null) => mocks.auth.mockResolvedValue({ userId });
  const at = (id: string) => ({ params: Promise.resolve({ id }) });
  const post = async (o: TurnOwner, body: object) => {
    const response = await POST(
      new Request("http://localhost/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      at(o.threadId),
    );
    return { status: response.status, body: (await response.json()) as Record<string, never> & { file?: { id: string; name: string; size: number } } };
  };
  const put = (o: TurnOwner, upload: string, part: number, data: Uint8Array) =>
    PUT(new Request(`http://localhost/x?upload=${upload}&part=${part}`, { method: "PUT", body: new Uint8Array(data), duplex: "half" } as RequestInit), at(o.threadId));
  async function send(o: TurnOwner, name: string, data: Buffer) {
    const about = { name, size: data.length };
    const { status, body } = await post(o, about);
    if (status !== 200) return { status, body, uploadId: "" };
    const uploadId = String(body.uploadId);
    for (let part = 0; part * FILES.uploadPartBytes < data.length; part += 1)
      expect((await put(o, uploadId, part, data.subarray(part * FILES.uploadPartBytes, (part + 1) * FILES.uploadPartBytes))).status).toBe(200);
    return { ...(await post(o, { ...about, uploadId })), uploadId };
  }

  it("takes a file of several parts into the private store, once, and gives it back whole", async () => {
    const o = await suite.owner();
    signIn(o.userId);
    const data = Buffer.from("a,b\n" + randomBytes(5 * MIB).toString("hex"));
    const { status, body, uploadId } = await send(o, "Büyük tablo.csv", data);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.file).toMatchObject({ name: "Büyük tablo.csv", size: data.length, warning: expect.stringContaining("first part") });
    const response = await download(new Request("http://localhost/x"), { params: Promise.resolve({ id: o.threadId, fileId: body.file!.id }) });
    expect(Buffer.from(await response.arrayBuffer()).equals(data)).toBe(true);
    expect((await post(o, { name: "Büyük tablo.csv", size: data.length, uploadId })).status).toBe(409);
    // Only the file itself stays once the parts are swept.
    await flushWorkspaceObjects();
    expect(fakeObjects.size).toBeGreaterThan(1);
    const { rowCount } = await db().query("UPDATE storage_deletions SET available_at=now() WHERE storage_key LIKE $1 AND available_at>now()+interval '9 minutes'", [`up/${uploadId}/%`]);
    expect(rowCount).toBe(fakeObjects.size - 1);
    await flushWorkspaceObjects();
    expect(fakeObjects.size).toBe(1);
    const turn = await suite.turn(o);
    const { result } = await hostOf(turn).run(`data = pd.read_csv("uploads/${body.file!.id}.csv")`);
    expect(result.status).toBe("ok");
  });

  it("counts an upload's parts and the file itself against the service's space while it is open", async () => {
    const o = await suite.owner();
    signIn(o.userId);
    const size = 10 * MIB;
    const used = async () => (await db().query<{ n: number }>(`SELECT coalesce(sum(${KEY_BYTES("storage_key")}),0)::float8 AS n FROM storage_deletions WHERE backend='r2'`)).rows[0]!.n;
    const before = await used();
    expect((await post(o, { name: "a.csv", size })).status).toBe(200);
    expect((await used()) - before).toBe(2 * size);
  });

  it("keeps a small file inline, and reads the text of tables, documents and archives", async () => {
    const o = await suite.owner();
    signIn(o.userId);
    const zip = Buffer.from(zipSync({ "in/a.txt": strToU8("x") }));
    const text = async (id: string) => (await db().query("SELECT text_content AS text, file_data IS NOT NULL AS inline FROM chat_files WHERE id=$1", [id])).rows[0];
    for (const [name, data, expected] of [["a.json", Buffer.from('{"ş":1}'), '{"ş":1}'], ["a.zip", zip, "in/a.txt"], ["a.xml", Buffer.from("<a>b</a>"), "<a>b</a>"], ["a.py", Buffer.from("print(1)"), "print(1)"]] as const) {
      const { status, body } = await send(o, name, data);
      expect(status, name + JSON.stringify(body)).toBe(200);
      expect(await text(body.file!.id)).toEqual({ text: expected, inline: true });
    }
  });

  it("refuses what is not the type it says, too large, incomplete or an entity attack", async () => {
    const o = await suite.owner();
    signIn(o.userId);
    expect((await send(o, "a.exe", Buffer.from("MZ"))).status).toBe(400);
    expect((await post(o, { name: "a.csv", size: FILES.uploadBytes + 1 })).status).toBe(413);
    expect((await send(o, "a.xlsx", Buffer.from("not a zip"))).status).toBe(422);
    expect((await send(o, "a.csv", Buffer.from([0, 1, 2, 3]))).status).toBe(422);
    expect((await send(o, "a.xml", Buffer.from('<!DOCTYPE a [<!ENTITY b SYSTEM "file:///etc/passwd">]><a>&b;</a>'))).status).toBe(422);
    const { body } = await post(o, { name: "a.csv", size: 10 });
    // More than it asked room for, in one part or in a further one.
    expect((await put(o, String(body.uploadId), 0, new Uint8Array(FILES.inlineBytes + 2))).status).toBe(400);
    expect((await put(o, String(body.uploadId), 1, new Uint8Array(1))).status).toBe(400);
    expect((await post(o, { name: "a.csv", size: 10, uploadId: String(body.uploadId) })).status).toBe(409);
    expect((await put(o, String(body.uploadId), 0, new Uint8Array(FILES.uploadPartBytes + 1))).status).toBe(413);
    expect((await db().query("SELECT 1 FROM chat_files WHERE thread_id=$1", [o.threadId])).rowCount).toBe(0);
  });

  it("belongs to one chat of one owner, and is closed without Python, a store, or in a trial's storage", async () => {
    const [o, other] = [await suite.owner(), await suite.owner()];
    signIn(o.userId);
    const { body } = await post(o, { name: "a.csv", size: 3 });
    const uploadId = String(body.uploadId);
    expect((await put(other, uploadId, 0, Buffer.from("a,b"))).status).toBe(409);
    signIn(other.userId);
    expect((await put(o, uploadId, 0, Buffer.from("a,b"))).status).toBe(409);
    expect((await put(other, uploadId, 0, Buffer.from("a,b"))).status).toBe(409);
    expect((await post(o, { name: "a.csv", size: 3 })).status).toBe(404);
    signIn(null);
    expect((await post(o, { name: "a.csv", size: 3 })).status).toBe(401);
    signIn(o.userId);
    for (const [name, value, back] of [["CHAT_TASK_TURN_PYTHON", "0", "1"], ["SIGNLOOP_SANDBOX_FAKE_STORE", "none", ""], ["BLOB_KEY_PREFIX", "trial-0a1b2c3d", ""]] as const) {
      vi.stubEnv(name, value);
      expect((await post(o, { name: "a.csv", size: 3 })).status, name).toBe(404);
      vi.stubEnv(name, back);
    }
  });

  it("gives a chart, its table and a cell's code to their owner only, and no other file", async () => {
    const turn = await suite.turn();
    const other = await suite.owner();
    const { threadId, userId } = turn.owner;
    signIn(userId);
    const file = (await send(turn.owner, "t.csv", Buffer.from("m,t\nJan,1\nFeb,2"))).body.file!;
    await hostOf(turn).run(`data = pd.read_csv("uploads/${file.id}.csv")\nplt.bar(data.iloc[:, 0].astype(str), data.iloc[:, 1])\ndisplay(plt.gcf(), data=data)\nPath("own.txt").write_text("private")\nPath("bad.png").write_text("x")`);
    const files = await filesOf(threadId);
    const get = (id: string, thread = threadId) => fileRoute(new Request("http://localhost/x"), { params: Promise.resolve({ id: thread, versionId: id }) });
    const of = (path: string) => files.find((item) => item.path === path)!.id;
    const chart = await get(of(".display/c1/1.png"));
    expect(chart.status).toBe(200);
    expect(Object.fromEntries(chart.headers)).toMatchObject({
      "content-type": "image/png", "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff", "content-disposition": "inline",
    });
    const table = await get(of(".display/c1/1.csv"));
    expect(await table.text()).toBe("m,t\nJan,1\nFeb,2\n");
    expect(table.headers.get("content-disposition")).toContain("attachment");
    for (const path of ["own.txt", "bad.png", `uploads/${file.id}.csv`, ".logs/c1.txt"])
      if (files.some((item) => item.path === path)) expect((await get(of(path))).status, path).toBe(404);
    const [cell] = await cellsOf(threadId);
    const read = (thread = threadId) => cellRoute(new Request("http://localhost/x"), { params: Promise.resolve({ id: thread, cellId: cell!.id }) });
    expect(((await (await read()).json()) as { data: { code: string } }).data.code).toContain("read_csv");
    signIn(other.userId);
    for (const thread of [threadId, other.threadId]) {
      expect((await get(of(".display/c1/1.png"), thread)).status).toBe(404);
      expect((await read(thread)).status).toBe(404);
    }
    signIn(null);
    expect((await get(of(".display/c1/1.png"))).status).toBe(401);
    expect((await read()).status).toBe(401);
  });
});
