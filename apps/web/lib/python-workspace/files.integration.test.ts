import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createAccountExport } from "../account-export";
import { createContractForUser, deleteChatThreadForUser, deleteContractForUser, getAccountExportForUser } from "../server-db";
import { unzip } from "../test-unzip";
import type { TurnOwner } from "../chat-turns/types";
import { flushWorkspaceObjects } from "./cleanup";
import { currentFiles, readWorkspaceFile } from "./files";
import { GUEST, type Receipt } from "./guest-protocol";
import { FILES } from "./limits";
import { digestOf } from "./store";
import {
  cellsOf,
  endTurn,
  fakeControl,
  fakeObjects,
  filesOf,
  hostOf,
  python,
  sessionsOf,
  workspaceSuite,
} from "./test-workspace";
import { vi } from "vitest";

// Workspace files between the machine, PostgreSQL and the private store, against real SQL.

const MIB = 1024 * 1024;

database("workspace files", () => {
  setupTaskDatabase();
  const suite = workspaceSuite();
  const paths = async (threadId: string) =>
    (await filesOf(threadId)).filter(({ origin }) => origin === "sandbox").map(({ path }) => path);
  const upload = async (o: TurnOwner, name: string, text: string) => {
    const id = randomUUID();
    await db().query(
      "INSERT INTO chat_files(id,thread_id,filename,media_type,file_data,text_content) VALUES ($1,$2,$3,'text/csv',$4,$5)",
      [id, o.threadId, name, Buffer.from(text), text],
    );
    return id;
  };
  const contract = async (o: TurnOwner, text: string, title = "Secret gym agreement") => {
    const { id } = await createContractForUser({ userId: o.userId, title });
    await db().query("UPDATE contracts SET text_content=$2 WHERE id=$1", [id, text]);
    return id;
  };

  it("brings every saved file back byte for byte after the machine ended", async () => {
    const turn = await suite.turn();
    const host = hostOf(turn);
    await host.run('Path("Şirket özeti.txt").write_text("ğüşöçİ")\nPath("big.bin").write_bytes(b"x" * 200000)');
    await host.run('Path("Şirket özeti.txt").write_text("v2")', { step: 2 });
    const before = await currentFiles(turn.owner.threadId);
    fakeControl.machines.clear();
    expect((await host.run('print(Path("Şirket özeti.txt").read_text())', { step: 3 })).result.stdout).toContain("v2");
    const [machine] = fakeControl.machines.values();
    for (const file of before.filter(({ origin }) => origin === "sandbox"))
      expect(digestOf(machine!.work.get(file.path)!)).toBe(file.digest);
    const versions = (await filesOf(turn.owner.threadId)).filter(({ path }) => path.startsWith("Ş"));
    expect(versions.map(({ revision, display_name }) => [revision, display_name])).toEqual([
      [1, "Şirket özeti.txt"], [2, "Şirket özeti.txt"],
    ]);
  });

  it("keeps 64 KiB in PostgreSQL and more in the private store, a chart above 128 KiB included, never in Blob", async () => {
    vi.stubEnv("CHAT_TASK_FILES", "0");
    const turn = await suite.turn();
    const { result } = await hostOf(turn).run(
      `Path("edge.txt").write_bytes(b"a" * ${FILES.inlineBytes})\nPath("over.txt").write_bytes(b"a" * ${FILES.inlineBytes + 1})\ndisplay(Image.new("RGB", (400, 400)))`,
    );
    expect(result.displays).toEqual(["fig:1-1 chart 400×400, shown to the user"]);
    const files = await filesOf(turn.owner.threadId);
    const of = (path: string) => files.find((file) => file.path === path)!;
    expect(of("edge.txt")).toMatchObject({ object_id: null, inline_data: expect.any(Buffer) });
    expect(of("over.txt")).toMatchObject({ inline_data: null, object_id: of("over.txt").id });
    const chart = of(".display/c1/1.png");
    expect(chart).toMatchObject({ inline_data: null, display_ok: true, media_type: "image/png" });
    expect((await readWorkspaceFile(chart.id))!.length).toBeGreaterThan(128 * 1024);
    const { rows } = await db().query("SELECT backend, storage_key FROM chat_file_objects WHERE thread_id=$1", [turn.owner.threadId]);
    expect(rows.map(({ backend }) => backend)).toEqual(["r2", "r2"]);
    expect([...fakeObjects.keys()].sort()).toEqual(rows.map(({ storage_key }) => storage_key).sort());
    // Every save consumed its clean-up intent.
    expect((await db().query("SELECT 1 FROM storage_deletions WHERE backend='r2'")).rowCount).toBe(0);
  });

  it("deletes stored objects with the chat, through its own outbox", async () => {
    const [a, b] = [await suite.turn(), await suite.turn()];
    for (const turn of [a, b]) await hostOf(turn).run('Path("big.bin").write_bytes(b"x" * 100000)');
    expect(fakeObjects.size).toBe(2);
    await db().query("INSERT INTO storage_deletions(storage_key) VALUES ('blob:test-other')");
    await deleteChatThreadForUser(a.owner);
    expect(await flushWorkspaceObjects()).toEqual({ claimed: 1, completed: 1 });
    expect(fakeObjects.size).toBe(1);
    const [kept] = (await filesOf(b.owner.threadId)).filter(({ path }) => path === "big.bin");
    expect(await readWorkspaceFile(kept!.id)).toHaveLength(100_000);
    expect((await db().query("DELETE FROM storage_deletions WHERE storage_key='blob:test-other'")).rowCount).toBe(1);
  });

  it("refuses new versions over the chat's and the service's limits, and says so", async () => {
    const turn = await suite.turn();
    const host = hostOf(turn);
    await host.run('Path("a.txt").write_text("first")');
    const object = async (size: number) => {
      const id = randomUUID();
      await db().query(
        "INSERT INTO chat_file_objects(version_id,thread_id,storage_key,size_bytes,digest,backend) VALUES ($1,$2,$3,$4,repeat('a',64),'r2')",
        [id, turn.owner.threadId, `ws/${id}.${size}`, size],
      );
      return id;
    };
    // Objects that wait to be deleted, or are still being written, count as well.
    const total = Math.ceil((FILES.totalBytes - 50_000) / (64 * MIB));
    await db().query(
      "INSERT INTO storage_deletions(storage_key,backend,available_at) SELECT 'ws/'||gen_random_uuid()||'.'||$1::bigint,'r2',now()+interval '1 day' FROM generate_series(1,$2::integer)",
      [64 * MIB, total],
    );
    const full = await host.run('Path("b.bin").write_bytes(b"x" * 100000)\nPath("a.txt").write_text("second")', { step: 2 });
    expect(full.result.note).toContain("storage is full");
    expect(full.result.files).toContain("b.bin (98 KB) — not saved");
    expect(await paths(turn.owner.threadId)).toEqual(["a.txt", "a.txt"]);
    await db().query("DELETE FROM storage_deletions WHERE backend='r2'");
    // The chat's own limit counts every version it keeps.
    for (let n = 0; n < 4; n += 1) {
      const id = await object(n < 3 ? 64 * MIB : 8 * MIB);
      await db().query(
        "INSERT INTO chat_workspace_files(thread_id,path,display_name,revision,origin,object_id,media_type,size_bytes,digest,private) VALUES ($1,'old.bin','old.bin',$2,'sandbox',$3,'x',$4,repeat('a',64),false)",
        [turn.owner.threadId, n + 1, id, n < 3 ? 64 * MIB : 8 * MIB],
      );
    }
    await db().query("INSERT INTO chat_workspace_files(thread_id,path,display_name,revision,origin,media_type,size_bytes,digest,private,deleted) VALUES ($1,'old.bin','old.bin',5,'sandbox','x',0,repeat('a',64),false,true)", [turn.owner.threadId]);
    expect((await host.run('Path("a.txt").write_text("third")', { step: 3 })).result.note).toContain("storage is full");
    fakeControl.machines.clear();
    expect((await host.run('print(Path("a.txt").read_text())', { step: 4 })).result.stdout).toContain("second");
  });

  it("without a store keeps only names, and says that files end with the machine", async () => {
    vi.stubEnv("SIGNLOOP_SANDBOX_FAKE_STORE", "none");
    const turn = await suite.turn();
    const host = hostOf(turn);
    const { result } = await host.run('Path("a.txt").write_text("gone")');
    expect(result.note).toContain("disappear when Python restarts");
    expect(result.files).toContain("not saved");
    expect((await filesOf(turn.owner.threadId))[0]).toMatchObject({ path: "a.txt", sync_state: "unsynced", inline_data: null });
    fakeControl.machines.clear();
    expect((await host.run('print(Path("a.txt").read_text())', { step: 2 })).result.error).toContain("FileNotFoundError");
    expect((await filesOf(turn.owner.threadId))[0]).toMatchObject({ sync_state: "missing" });
    expect(fakeObjects.size).toBe(0);
  });

  it("never saves bytes that are not the ones the receipt names, nor brings changed ones back", async () => {
    const turn = await suite.turn();
    const host = hostOf(turn);
    fakeControl.after = (command, name) => {
      if (command !== GUEST.cell) return;
      const { root } = fakeControl.machines.get(name)!;
      for (const key of root.keys()) if (key.startsWith(GUEST.outbox)) root.set(key, Buffer.from("other"));
    };
    const changed = await host.run('Path("a.txt").write_text("right")');
    expect(changed.result.files).toContain("a.txt (5 B) — not saved");
    expect(await paths(turn.owner.threadId)).toEqual([]);
    delete fakeControl.after;
    await host.run('Path("b.bin").write_bytes(b"x" * 100000)', { step: 2 });
    for (const key of fakeObjects.keys()) fakeObjects.set(key, Buffer.alloc(100_000, "y"));
    fakeControl.machines.clear();
    const { result } = await host.run("x = 1", { step: 3 });
    expect(result.note).toContain("could not be put into the workspace: b.bin");
  });

  it("takes no path but a plain one of the workspace's own from a receipt", async () => {
    const turn = await suite.turn();
    const reserved = ["uploads/forged", "Uploads/forged", "contracts/x.txt", "sources/1", "scratch/a", ".display/c9/1.png"];
    const broken = ["../etc/passwd", "/etc/passwd", "a/../../b", "a\nb", "S\u0327irket.txt", "x".repeat(256), "a//b", "."];
    let paths_: string[] = reserved;
    fakeControl.forge = (receipt: Receipt) => {
      const [file] = receipt.observed.files;
      return {
        ...receipt,
        observed: {
          ...receipt.observed,
          files: [file, ...paths_.map((path) => ({ ...file!, path }))],
          removed: ["uploads/x"],
          unsynced: [{ path: "../z", size: 1, reason: "not_regular" }],
          unsyncedCount: 1,
        },
      };
    };
    const host = hostOf(turn);
    const { result } = await host.run('Path("good.txt").write_text("a")');
    expect(result.status).toBe("ok");
    expect(await paths(turn.owner.threadId)).toEqual(["good.txt"]);
    expect(String(result.files)).not.toMatch(/forged|scratch/);
    // Root's program never writes these, so a receipt with one is not its receipt.
    for (const [index, path] of broken.entries()) {
      paths_ = [path];
      expect((await host.run(`Path("${index}.txt").write_text("a")`, { step: index + 2 })).result, path).toMatchObject({ status: "unknown" });
    }
    expect(await paths(turn.owner.threadId)).toEqual(["good.txt"]);
  });

  it("treats a receipt that breaks the protocol as no receipt", async () => {
    const forgeries: ((receipt: Receipt) => unknown)[] = [
      (receipt) => ({ ...receipt, cellId: "c999" }),
      (receipt) => ({ ...receipt, extra: 1 }),
      (receipt) => ({ ...receipt, reported: { ...receipt.reported, value: "x".repeat(5_000) } }),
      (receipt) => ({ ...receipt, reported: { ...receipt.reported, displays: Array(9).fill({ kind: "image", path: ".display/c4/1.png" }) } }),
      (receipt) => ({ ...receipt, observed: { ...receipt.observed, files: [{ path: "a", size: 1, sha256: "a".repeat(64), outbox: "/etc/shadow", change: "added" }] } }),
    ];
    const turn = await suite.turn();
    const host = hostOf(turn);
    for (const [index, forge] of forgeries.entries()) {
      fakeControl.forge = forge;
      expect((await host.run(`x = ${index}`, { step: index + 1 })).result, String(index)).toMatchObject({ status: "unknown" });
    }
    delete fakeControl.forge;
    expect((await host.run("x = 1", { step: 9 })).result).toMatchObject({ status: "ok", sessionRestarted: true });
  });

  it("reports a file over 64 MB and files past the number one cell saves", async () => {
    const turn = await suite.turn();
    const host = hostOf(turn);
    const large = await host.run(`Path("huge.bin").write_bytes(b"x" * ${65 * MIB})`);
    expect(large.result.files).toContain("huge.bin (65.0 MB) — not saved");
    expect(large.result.note).toContain("huge.bin is larger than 64 MB");
    const many = await host.run('for i in range(3000): Path(f"many/{i}.txt").write_text(str(i))', { step: 2 });
    expect(many.result.note).toMatch(/^2937 files were not saved\. .*the next cell saves more of them/);
    expect(await paths(turn.owner.threadId)).toHaveLength(FILES.savedPerCell);
    await host.run("x = 1", { step: 3 });
    expect(await paths(turn.owner.threadId)).toHaveLength(2 * FILES.savedPerCell);
  });

  it("tries a file again that a passing fault kept from being saved, and never puts the older one over it", async () => {
    const turn = await suite.turn();
    const host = hostOf(turn);
    await host.run('Path("a.txt").write_text("first")');
    const write = fakeObjects.set.bind(fakeObjects);
    const broken = vi.spyOn(fakeObjects, "set").mockImplementation(() => {
      throw new Error("The store does not answer");
    });
    const failed = await host.run('Path("a.txt").write_bytes(b"x" * 100000)', { step: 2 });
    expect(failed.result.files).toContain("not saved");
    expect(failed.result.note).toContain("next cell tries again");
    broken.mockImplementation(write);
    // Nothing changes in this cell, and yet the file is saved with it.
    const { result } = await host.run('print(Path("a.txt").read_text())', { step: 3 });
    expect(result.stdout).toContain("xxx");
    expect(result.files).toContain("a.txt");
    const [first, second] = (await filesOf(turn.owner.threadId)).filter(({ path }) => path === "a.txt");
    expect([first!.inline_data?.toString(), second!.object_id]).toEqual(["first", expect.any(String)]);
    expect((await host.run("x = 1", { step: 4 })).result.files).toBeUndefined();
  });

  it("says why files could not be put in place, however many there are", async () => {
    const turn = await suite.turn();
    await db().query(
      `INSERT INTO chat_workspace_files(thread_id,path,display_name,revision,origin,inline_data,media_type,size_bytes,digest,private)
       SELECT $1,'a-folder-with-a-long-name/'||n||'.txt',n::text,1,'sandbox','x','text/plain',1,encode(sha256('x'),'hex'),false FROM generate_series(1,300) AS n`,
      [turn.owner.threadId],
    );
    fakeControl.refuseStaged = "not_contained";
    const { result } = await hostOf(turn).run("x = 1");
    expect(result.status).toBe("ok");
    expect(result.note).toMatch(/300 saved files could not be put into the workspace: .*code put a link in its folder's place/);
  });

  it("restores 3,000 files over two cells and names what was still missing in the first", async () => {
    const turn = await suite.turn();
    await db().query(
      `INSERT INTO chat_workspace_files(thread_id,path,display_name,revision,origin,inline_data,media_type,size_bytes,digest,private)
       SELECT $1,'many/'||n||'.txt',n::text,1,'sandbox',convert_to(n::text,'UTF8'),'text/plain',length(n::text),encode(sha256(convert_to(n::text,'UTF8')),'hex'),false
       FROM generate_series(1,3000) AS n`,
      [turn.owner.threadId],
    );
    const host = hostOf(turn);
    expect((await host.run("x = 1")).result.note).toContain("1000 saved files could not be put");
    expect((await host.run("x = 2", { step: 2 })).result.note).toBeUndefined();
    const [machine] = fakeControl.machines.values();
    expect(machine!.work.size).toBe(3000);
  }, 20_000);

  it("shows uploads read-only under their id, with two of the same name apart", async () => {
    const turn = await suite.turn();
    const ids = [await upload(turn.owner, "Müşteri.csv", "a,b\n1,2"), await upload(turn.owner, "Müşteri.csv", "a,b\n3,4")];
    const host = hostOf(turn);
    const { result, privacy } = await host.run(`print(Path("uploads/${ids[1]}.csv").read_text())`);
    expect(result.stdout).toContain("3,4");
    expect(privacy.private).toBe(true);
    expect((await host.run(`Path("uploads/${ids[0]}.csv").write_text("x")`, { step: 2 })).result.error).toContain("PermissionError");
    const rows = (await filesOf(turn.owner.threadId)).filter(({ origin }) => origin === "upload");
    expect(rows.map(({ display_name }) => display_name)).toEqual(["Müşteri.csv", "Müşteri.csv"]);
    // What code writes beside private files is private too, also after a cold start.
    await host.run('Path("derived.txt").write_text("3")', { step: 3 });
    fakeControl.machines.clear();
    expect((await host.run('Path("later.txt").write_text("4")', { step: 4 })).privacy.private).toBe(true);
    expect((await filesOf(turn.owner.threadId)).every((file) => file.private)).toBe(true);
  });

  it("refuses another chat's files and contracts", async () => {
    const [a, b] = [await suite.turn(), await suite.turn()];
    const theirs = await upload(b.owner, "b.csv", "secret");
    const agreement = await contract(b.owner, "secret terms");
    const host = hostOf(a);
    for (const [step, ref] of [`contract:${agreement}`, `file:${theirs}`, `ws:${randomUUID()}`].entries())
      expect((await host.run(python("x = 1", { attach: [ref] }), { step: step + 1 })).result.error, ref).toMatch(/not (?:found|in this chat)/);
    expect(await filesOf(a.owner.threadId)).toEqual([]);
  });

  it("removes a deleted contract's text from a warm and from a rebuilt machine, and all that came from it", async () => {
    const [first, other] = [await suite.turn(), await suite.turn()];
    await hostOf(first).run('Path("before.txt").write_text("mine")');
    await endTurn(first);
    const turn = await suite.turn(first.owner);
    const host = hostOf(turn);
    const id = await contract(turn.owner, "The fee is ZEPHYR-42.");
    const cell = await host.run(
      python(`print(Path("contracts/${id}.txt").read_text())\nPath("copy.txt").write_text("ZEPHYR-42")`, { attach: [`contract:${id}`] }),
      { step: 2 },
    );
    expect(cell.result.stdout).toContain("ZEPHYR-42");
    expect(cell.contracts).toMatchObject([{ id }]);
    expect(cell.privacy.phrases).toContain("Secret gym agreement");
    await hostOf(other).run('Path("copy.txt").write_text("theirs")');
    const [warm] = await sessionsOf(turn.owner.threadId);
    await deleteContractForUser({ userId: turn.owner.userId, contractId: id });
    expect(fakeControl.machines.get(warm!.name)?.work.get("copy.txt")).toBeDefined();

    const next = hostOf(await suite.turn(turn.owner));
    const { result } = await next.run('print(Path("before.txt").read_text())');
    expect(result.stdout).toContain("mine");
    // Number 2 went with the contract. An older answer may still name its chart, so it is not given again.
    expect((await cellsOf(turn.owner.threadId)).map(({ seq }) => seq)).toEqual([1, 3]);
    const live = (await sessionsOf(turn.owner.threadId)).find(({ state }) => state === "ready")!;
    expect(live.name).not.toBe(warm!.name);
    expect([...fakeControl.machines.get(live.name)!.work.keys()].filter((path) => !path.startsWith("."))).toEqual(["before.txt"]);
    for (const table of ["chat_python_cells", "chat_workspace_files"])
      expect(JSON.stringify((await db().query(`SELECT t.* FROM ${table} t WHERE thread_id=$1`, [turn.owner.threadId])).rows)).not.toContain("ZEPHYR");
    expect((await cellsOf(other.owner.threadId))).toHaveLength(1);
    expect(await paths(other.owner.threadId)).toEqual(["copy.txt"]);
  });

  it("exports one owner's cells and every kept version, by name and byte for byte, and nothing operational", async () => {
    const [turn, other] = [await suite.turn(), await suite.turn()];
    await hostOf(other).run('Path("theirs.txt").write_text("theirs")');
    const host = hostOf(turn);
    await host.run(python('Path("outputs/özet.txt").write_text("one")\nprint("said")', { description: "First\nline" }));
    await host.run('Path("outputs/özet.txt").write_text("two")\nPath("big.bin").write_bytes(b"x" * 100000)\ndisplay(Image.new("RGB", (30, 30)))', { step: 2 });
    await host.run('Path("big.bin").unlink()', { step: 3 });
    const data = await getAccountExportForUser(turn.owner.userId);
    const entries = await unzip(createAccountExport({ userId: turn.owner.userId, data, exportedAt: new Date() }));
    const text = (name: string) => Buffer.from(entries.get(name)!).toString("utf8");
    const at = `signloop-export/files/chats/${turn.owner.threadId}/workspace/`;
    expect([...entries.keys()].filter((name) => name.startsWith(at)).map((name) => name.slice(at.length)).sort()).toEqual([
      "big.bin", "cells.json", "display/c2/1.png", "logs/c1.txt", "notebook.py", "outputs/özet (2).txt", "outputs/özet.txt",
    ]);
    expect(text(at + "outputs/özet.txt") + text(at + "outputs/özet (2).txt")).toBe("onetwo");
    expect(entries.get(at + "big.bin")).toHaveLength(100_000);
    expect(text(at + "notebook.py")).toContain('# %% Cell 1: First line (ok)\nPath("outputs/özet.txt").write_text("one")');
    const cells = JSON.parse(text(at + "cells.json")) as Record<string, unknown>[];
    expect(cells).toMatchObject([{ cell: 1, status: "ok", stdout: "said\n" }, { cell: 2 }, { cell: 3 }]);
    const all = [...entries.values()].map((entry) => Buffer.from(entry).toString("utf8")).join("\n");
    for (const secret of ["theirs", "sl-w-", "receipt", "synced", "ws/", turn.lease.slot]) expect(all, secret).not.toContain(secret);
    expect(text("signloop-export/README.txt")).toContain("Python workspace");
  });

  it("saves nothing of a cell whose contract is deleted while it runs", async () => {
    const turn = await suite.turn();
    const id = await contract(turn.owner, "The fee is ZEPHYR-42.");
    fakeControl.after = async (command) => {
      if (command === GUEST.cell) await deleteContractForUser({ userId: turn.owner.userId, contractId: id });
    };
    const answer = await hostOf(turn)
      .run(python(`Path("copy.txt").write_text("ZEPHYR-42")`, { attach: [`contract:${id}`] }))
      .catch(() => null);
    delete fakeControl.after;
    expect(JSON.stringify(answer?.result ?? "")).not.toContain("ZEPHYR");
    expect(await paths(turn.owner.threadId)).toEqual([]);
    expect(await cellsOf(turn.owner.threadId)).toEqual([]);
    expect((await sessionsOf(turn.owner.threadId)).filter(({ state }) => ["ready", "busy"].includes(state))).toEqual([]);
  });

  it("attaches a contract again at its new text, and never brings the old one back", async () => {
    const turn = await suite.turn();
    const id = await contract(turn.owner, "old wording");
    const host = hostOf(turn);
    const show = python(`print(Path("contracts/${id}.txt").read_text())`, { attach: [`contract:${id}`] });
    expect((await host.run(show)).result.stdout).toContain("old wording");
    await db().query("UPDATE contracts SET text_content='new wording' WHERE id=$1", [id]);
    fakeControl.machines.clear();
    expect((await host.run(`print(Path("contracts/${id}.txt").read_text())`, { step: 2 })).result).toMatchObject({
      status: "error", note: expect.stringContaining("could not be put"),
    });
    expect((await host.run(show, { step: 3 })).result.stdout).toContain("new wording");
    await endTurn(turn);
  });
});
