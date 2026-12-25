import {
  database,
  db,
  setupTaskDatabase,
  taskOwner,
} from "../chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { reclaimSandboxes } from "../chat-runs/compute/cleanup";
import { insertRow, seedTurnData } from "../chat-turns/test-turns";

// The rules migrations 045 and 046 put on workspace rows, against real SQL.

const { removeSandbox } = vi.hoisted(() => ({ removeSandbox: vi.fn() }));
vi.mock("../chat-runs/compute/sandbox", () => ({ removeSandbox }));

database("workspace schema", () => {
  setupTaskDatabase();
  const seeded: Awaited<ReturnType<typeof seed>>[] = [];
  async function seed() {
    const owner = await taskOwner();
    return { ...owner, ...(await seedTurnData(db(), owner)) };
  }
  const workspace = async () => {
    const data = await seed();
    seeded.push(data);
    return data;
  };
  afterEach(async () => {
    for (const o of seeded.splice(0)) {
      await db().query("DELETE FROM chat_threads WHERE id=$1", [o.threadId]);
      await db().query("DELETE FROM chat_sandbox_cleanup WHERE name=$1", [
        o.machine,
      ]);
      await db().query(
        "DELETE FROM storage_deletions WHERE storage_key=ANY($1::text[])",
        [[o.objectKey, o.uploadKey]],
      );
    }
  });
  const file = (threadId: string, row: Record<string, unknown>) =>
    insertRow(db(), "chat_workspace_files", {
      thread_id: threadId,
      display_name: "file",
      revision: 1,
      origin: "sandbox",
      media_type: "text/plain",
      size_bytes: 1,
      digest: "f".repeat(64),
      private: false,
      ...row,
    });
  const cell = (threadId: string, row: Record<string, unknown>) =>
    insertRow(db(), "chat_python_cells", {
      thread_id: threadId,
      turn_id: randomUUID(),
      tool_call_id: "call",
      logical_step: 1,
      cell_index: 0,
      input_digest: "d".repeat(64),
      base_revision: 0,
      seq: 50,
      code: "1",
      status: "pending",
      ...row,
    });

  it("takes only normalized relative paths, and each origin's own folder", async () => {
    const { threadId } = await workspace();
    for (const [path, origin] of [
      ["report.txt", "sandbox"],
      ["outputs/Şirket özeti.xlsx", "sandbox"],
      ["...", "sandbox"],
      ["uploads/" + randomUUID(), "upload"],
      ["contracts/" + randomUUID() + ".txt", "contract"],
      ["sources/1-a.html", "source"],
      ["sources/2-b.csv", "download"],
      [".display/1/1.png", "display"],
      [".logs/1.txt", "log"],
    ])
      await file(threadId, { path, origin });
    for (const [path, origin] of [
      ["", "sandbox"],
      ["/etc/passwd", "sandbox"],
      ["../a", "sandbox"],
      ["a/../b", "sandbox"],
      ["a/./b", "sandbox"],
      ["a//b", "sandbox"],
      ["a/", "sandbox"],
      ["a\\b", "sandbox"],
      ["a\nb", "sandbox"],
      ["S\u0327irket.csv", "sandbox"],
      ["x".repeat(256), "sandbox"],
      ["a/".repeat(600) + "b", "sandbox"],
      // Code cannot write what only the server may, in any case.
      ["uploads/forged", "sandbox"],
      ["Contracts/forged.txt", "sandbox"],
      ["sources", "sandbox"],
      [".display/1/2.png", "sandbox"],
      ["scratch/a", "sandbox"],
      ["outputs/a", "upload"],
      ["uploads/../outputs/a", "upload"],
    ])
      await expect(
        file(threadId, { path, origin }),
        JSON.stringify(path),
      ).rejects.toMatchObject({ code: "23514" });
  });

  it("refuses references into another thread, and lets a cascade clear its own", async () => {
    const [a, b] = [await workspace(), await workspace()];
    const refused = {
      code: "23503",
      constraint: "chat_workspace_same_thread",
    };
    for (const row of [{ session_id: b.session }, { run_id: b.run.id }])
      await expect(cell(a.threadId, row)).rejects.toMatchObject(refused);
    for (const row of [
      { cell_id: b.cell },
      { chat_file_id: b.file },
      { object_id: b.object },
    ])
      await expect(
        file(a.threadId, { path: "x", ...row }),
      ).rejects.toMatchObject(refused);
    await expect(
      db().query("UPDATE chat_python_cells SET run_id=$2 WHERE id=$1", [
        a.cell,
        b.run.id,
      ]),
    ).rejects.toMatchObject(refused);
    // The run goes (as when a contract is deleted); its cells stay with the thread.
    await db().query("DELETE FROM chat_runs WHERE id=$1", [a.run.id]);
    await db().query("DELETE FROM chat_sandbox_sessions WHERE id=$1", [
      a.session,
    ]);
    expect(
      (
        await db().query(
          "SELECT run_id, session_id FROM chat_python_cells WHERE id=$1",
          [a.cell],
        )
      ).rows,
    ).toEqual([{ run_id: null, session_id: null }]);
  });

  it("runs a cell once per turn, step and index, with steps counted per turn", async () => {
    const { threadId } = await workspace();
    const turn_id = randomUUID();
    await cell(threadId, { turn_id });
    await expect(
      cell(threadId, { turn_id, seq: 51, tool_call_id: "retried" }),
    ).rejects.toMatchObject({ code: "23505" });
    // The thread's next turn starts at step 1 again.
    await cell(threadId, { seq: 51 });
  });

  it("allows one live session per thread and a lease only while busy", async () => {
    const { threadId } = await workspace();
    const session = (row: Record<string, unknown>) =>
      insertRow(db(), "chat_sandbox_sessions", {
        thread_id: threadId,
        generation: 2,
        name: "sl-w-" + randomUUID(),
        image: "registry.test/python@sha256:" + "b".repeat(64),
        manifest_sha256: "c".repeat(64),
        state: "creating",
        ...row,
      });
    await expect(session({})).rejects.toMatchObject({
      constraint: "chat_sandbox_one_live",
    });
    await session({ state: "gone" });
    await db().query(
      "UPDATE chat_sandbox_sessions SET state='lost' WHERE thread_id=$1 AND generation=1",
      [threadId],
    );
    await expect(
      session({ generation: 3, state: "busy" }),
    ).rejects.toMatchObject({ code: "23514" });
    await session({ generation: 3, state: "busy", lease_until: new Date() });
  });

  it("keeps an object while a workspace file, a download or both name it", async () => {
    const { threadId, object, objectKey } = await workspace();
    const present = async () =>
      (
        await db().query("SELECT 1 FROM chat_file_objects WHERE version_id=$1", [
          object,
        ])
      ).rowCount;
    await insertRow(db(), "chat_files", {
      id: object,
      thread_id: threadId,
      filename: "data.csv",
      media_type: "text/csv",
      text_content: "",
      object_size: 5_000_000,
      object_digest: "e".repeat(64),
    });
    await db().query("DELETE FROM chat_files WHERE id=$1", [object]);
    expect(await present()).toBe(1);
    await file(threadId, { path: "copy.csv", object_id: object });
    await db().query(
      "UPDATE chat_workspace_files SET object_id=NULL, deleted=true WHERE object_id=$1 AND path='copy.csv'",
      [object],
    );
    expect(await present()).toBe(1);
    await db().query("DELETE FROM chat_workspace_files WHERE object_id=$1", [
      object,
    ]);
    expect(await present()).toBe(0);
    expect(
      (
        await db().query(
          "SELECT backend FROM storage_deletions WHERE storage_key=$1",
          [objectKey],
        )
      ).rows,
    ).toEqual([{ backend: "r2" }]);
  });

  it("stores the new file types and image versions, and still wants text for documents", async () => {
    const { threadId } = await workspace();
    const save = (row: Record<string, unknown>) =>
      insertRow(db(), "chat_files", {
        thread_id: threadId,
        filename: "file",
        file_data: Buffer.from("x"),
        text_content: "",
        ...row,
      });
    await save({
      media_type:
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    await save({ media_type: "application/zip" });
    await save({ media_type: "image/svg+xml" });
    for (const media_type of [
      "application/json",
      "application/xml",
      "text/xml",
      "text/html",
    ])
      await save({ media_type, text_content: "x" });
    await expect(save({ media_type: "text/plain" })).rejects.toMatchObject({
      constraint: "chat_files_content_check",
    });
    await expect(
      save({ media_type: "application/x-sh", text_content: "x" }),
    ).rejects.toMatchObject({ constraint: "chat_files_media_type_check" });
    // 4 MiB stays the inline limit.
    await expect(
      save({
        media_type: "application/zip",
        file_data: Buffer.alloc(4 * 1024 * 1024 + 1),
      }),
    ).rejects.toMatchObject({ constraint: "chat_files_file_data_check" });

    const image = randomUUID();
    const digest = "1".repeat(64);
    await insertRow(db(), "chat_file_objects", {
      version_id: image,
      thread_id: threadId,
      storage_key: "image-" + image,
      size_bytes: 67_108_864,
      digest,
    });
    await save({
      id: image,
      media_type: "image/png",
      file_data: null,
      object_size: 67_108_864,
      object_digest: digest,
    });
    await expect(
      insertRow(db(), "chat_file_objects", {
        version_id: randomUUID(),
        thread_id: threadId,
        storage_key: "big-" + image,
        size_bytes: 67_108_865,
        digest,
      }),
    ).rejects.toMatchObject({ code: "23514" });
    await db().query("DELETE FROM chat_files WHERE id=$1", [image]);
    await db().query("DELETE FROM storage_deletions WHERE storage_key=$1", [
      "image-" + image,
    ]);
  });

  it("stores no preview for a version that is gone", async () => {
    const { threadId, file: version } = await workspace();
    const preview = () =>
      insertRow(db(), "chat_artifact_previews", {
        thread_id: threadId,
        file_id: version,
        revision: 1,
        renderer_version: "test-2",
        kind: "text",
        payload: Buffer.from("x"),
      });
    await preview();
    await db().query("DELETE FROM chat_files WHERE id=$1", [version]);
    expect(
      (
        await db().query(
          "SELECT 1 FROM chat_artifact_previews WHERE thread_id=$1",
          [threadId],
        )
      ).rowCount,
    ).toBe(0);
    await expect(preview()).rejects.toMatchObject({ code: "23503" });
  });

  it("leaves workspace machines to their own reaper", async () => {
    const { machine } = await workspace();
    const computation = "sl-c-" + randomUUID();
    await db().query(
      "UPDATE chat_sandbox_cleanup SET due_at=to_timestamp(0) WHERE name=$1",
      [machine],
    );
    await insertRow(db(), "chat_sandbox_cleanup", {
      name: computation,
      due_at: new Date(0),
    });
    removeSandbox.mockResolvedValue(true);
    await reclaimSandboxes();
    const removed = removeSandbox.mock.calls.map(([name]) => name);
    expect(removed).toContain(computation);
    expect(removed).not.toContain(machine);
    expect(
      (
        await db().query("SELECT attempts FROM chat_sandbox_cleanup WHERE name=$1", [
          machine,
        ])
      ).rows,
    ).toEqual([{ attempts: 0 }]);
    for (const name of ["sl-x-" + randomUUID(), "sl-w-short"])
      await expect(
        insertRow(db(), "chat_sandbox_cleanup", { name }),
      ).rejects.toMatchObject({ constraint: "chat_sandbox_cleanup_name_check" });
  });
});
