import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { task } from "./test-worker";
import {
  getActions,
  latestDrafts,
  openDraft,
  savedVersions,
  saveDraft,
} from "./artifacts";
import {
  appendChatMessagesToThread,
  getChatFileForUser,
  getChatRunFileForUser,
  saveChatFileForUser,
  deleteChatThreadForUser,
} from "../server-db";
import { generateChatFile } from "../chat-file-generation";
import { acceptRun, digest, lockRun, runTransaction } from "./store";
import { stageChatObject } from "../chat-file-storage";
import { deleteObject } from "../object-storage";
import { taskContext } from "./context";
import { taskMenu } from "./task-tools";
import { canonicalDigest } from "./store";

const initial =
  "## Section one\nRed\n## Section two\nBlue\n## Section three\nForty days\n## Section four\nKeep this.";
const call = (name: string, input: unknown) => [{ name, input }];
const create = call("create_file", {
  name: "notes",
  format: "txt",
  content: initial,
});
const target = ({ id, fileId }: { id: string; fileId: string }) => ({
  expectedVersion: id,
  fileId,
});

database("saved workspace versions", () => {
  setupTaskDatabase();
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "signloop-versions-"));
    vi.stubEnv("CHAT_TASK_FILES", "1");
    vi.stubEnv("LOCAL_STORAGE_PATH", dir);
    for (const key of [
      "BLOB_READ_WRITE_TOKEN",
      "BLOB_STORE_ID",
      "BRAVE_SEARCH_API_KEY",
      "GEMINI_API_KEY",
      "FIRECRAWL_API_KEY",
      "JINA_API_KEY",
    ])
      vi.stubEnv(key, "");
    vi.stubEnv("BLOB_ACCESS", "private");
    vi.stubGlobal("fetch", async () => {
      throw new Error("Unexpected network call");
    });
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });
  it("edits section three in a later saved turn, exports only the chosen version and retains every prior byte", async () => {
    const t = await task("Write a TXT file with four sections.", (i) =>
      i === 0 ? create : "The notes are attached.",
    );
    await t.drain();
    const owner = { userId: t.userId, threadId: t.threadId };
    const [original] = await savedVersions(t.userId, t.threadId);
    expect(original).toMatchObject({
      name: "notes.txt",
      latest: true,
      revision: 1,
      digest: digest(initial),
    });
    const ref = target(original!);
    const later = await task(
      "Change section three to thirty days. Export a Markdown file only. Offline only.",
      async (i, run) => {
        if (i === 0) return call("inspect_file", ref);
        if (i === 1)
          return call("read_file_range", {
            ...ref,
            offset: initial.indexOf("## Section three"),
            length: 28,
          });
        if (i === 2)
          return call("edit_file", {
            ...ref,
            find: "Forty days",
            replace: "Thirty days",
          });
        const drafts = await latestDrafts(run);
        if (i === 3)
          return call("export_file", {
            ...target(drafts[0]!),
            format: "md",
            name: "Revised notes",
          });
        if (i === 4)
          return call("deliver_file", {
            versionIds: [drafts.find((f) => f.name === "Revised notes.md")!.id],
          });
        return "Section three now says thirty days. The Markdown file is attached.";
      },
      { owner, files: [original!] },
    );
    await later.advanceMany(5);
    await later.restart();
    await later.drain();
    const next = initial.replace("Forty days", "Thirty days");
    expect((await later.snapshot())?.status).toBe("completed");
    expect(later.reviews[0]).toContain("Thirty days");
    expect(later.prompts[2]).toContain("Forty days");
    expect((await later.turn())![1]!.files).toMatchObject([
      { name: "Revised notes.md" },
    ]);
    const draft = (await latestDrafts(later)).find(
      (f) => f.fileId === original!.fileId,
    )!;
    expect(draft.revision).toBe(2);
    expect(await getChatFileForUser(t.userId, t.threadId, draft.id)).toBeNull();
    expect((await openDraft(later, draft.id))?.data.toString()).toBe(next);
    const [delivered, untouched] = await savedVersions(t.userId, t.threadId);
    expect(delivered!.name).toBe("Revised notes.md");
    expect(untouched).toEqual(original);
    expect(
      (
        await getChatFileForUser(t.userId, t.threadId, delivered!.id)
      )?.data.toString(),
    ).toBe(next);
    expect(
      (
        await getChatFileForUser(t.userId, t.threadId, original!.id)
      )?.data.toString(),
    ).toBe(initial);
  });
  it("rejects stale, unselected, foreign and ambiguous edits at dispatch and rechecks the exact version under the thread lock", async () => {
    const t = await task(
      "Offline only. Change section three to thirty days.",
      (i, run) =>
        i === 0
          ? call("edit_file", {
              fileId: run.input.files[0]!.id,
              expectedVersion: run.input.files[0]!.id,
              find: "Forty days",
              replace: "Thirty days",
            })
          : "Section three now says thirty days.",
      { document: initial },
    );
    await t.drain();
    const [current, prior] = await savedVersions(t.userId, t.threadId);
    expect(current).toMatchObject({
      revision: 2,
      fileId: prior!.id,
      latest: true,
    });
    expect(prior!.latest).toBe(false);
    expect(
      (
        await getChatFileForUser(t.userId, t.threadId, prior!.id)
      )?.data.toString(),
    ).toBe(initial);
    await expect(
      db().query("UPDATE chat_files SET filename='new.txt' WHERE id=$1", [
        prior!.id,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
    const other = await taskOwner();
    expect(await savedVersions(other.userId, t.threadId)).toEqual([]);
    const check = await task("Change the earlier document.", () => "Pending", {
      owner: { userId: t.userId, threadId: t.threadId },
      files: [prior!],
    });
    const run = await check.load();
    const context = await taskContext(run);
    const menu = taskMenu(run, context, new AbortController().signal);
    for (const ref of [
      target(prior!),
      target(current!),
      { fileId: randomUUID(), expectedVersion: randomUUID() },
    ]) {
      const input = { ...ref, find: "Forty", replace: "Fifty" };
      const result = await menu.execute({
        id: randomUUID(),
        callId: "edit",
        goalVersion: 1,
        batch: 1,
        ordinal: 0,
        state: "pending",
        effect: "draft",
        tool: "edit_file",
        input,
        digest: canonicalDigest(["edit_file", input]),
        receipt: null,
        result: null,
      });
      expect(result.failed).toBe(true);
      expect(result.drafts).toBeUndefined();
    }
    const file = await generateChatFile({
      format: "txt",
      name: "bypass",
      content: "Stale.",
    });
    await expect(
      runTransaction(async (c) =>
        saveDraft(c, await lockRun(c, run), {
          file,
          fileId: prior!.fileId,
          expectedRevision: 1,
          expectedVersion: prior!.id,
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(await latestDrafts(check)).toEqual([]);
    await check.command({ type: "stop" });
    await check.drain();
  });
  it("stores large uploads and drafts privately, verifies both handles, and enqueues the shared object only once", async () => {
    const text =
      "Header\n" + "First row of notes.\n".repeat(6900) + "The last word.";
    const t = await task(
      "Change the last line to done. Offline only.",
      (i, run) => {
        const fileId = run.input.files[0]!.id;
        if (i === 0)
          return call("read_file_range", {
            fileId,
            expectedVersion: fileId,
            offset: text.length - 20,
            length: 20,
          });
        if (i === 1)
          return call("edit_file", {
            fileId,
            expectedVersion: fileId,
            find: "The last word.",
            replace: "Done.",
          });
        return "The last line now reads Done.";
      },
      { document: text },
    );
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    const [version] = await savedVersions(t.userId, t.threadId);
    const bytes = Buffer.from(text.replace("The last word.", "Done."));
    expect(version).toMatchObject({
      digest: digest(bytes),
      revision: 2,
      external: true,
    });
    expect(
      (
        await getChatFileForUser(t.userId, t.threadId, version!.id)
      )?.data.equals(bytes),
    ).toBe(true);
    expect(
      (
        await getChatRunFileForUser(t.userId, t.threadId, t.id, version!.id)
      )?.equals(bytes),
    ).toBe(true);
    const { rows } = await db().query<{
      storage_key: string;
      version_id: string;
    }>(
      "SELECT version_id,storage_key FROM chat_file_objects WHERE thread_id=$1",
      [t.threadId],
    );
    const keys = rows.map((row) => row.storage_key);
    expect(keys).toHaveLength(2);
    const queued = () =>
      db().query(
        "SELECT storage_key FROM storage_deletions WHERE storage_key=ANY($1::text[])",
        [keys],
      );
    expect((await queued()).rowCount).toBe(0);
    const path = join(
      dir,
      rows.find((row) => row.version_id === version!.id)!.storage_key,
    );
    expect(JSON.stringify(await getActions(t))).not.toContain(
      "chat-workspace/",
    );
    expect(JSON.stringify(await getActions(t))).not.toContain(
      bytes.toString("base64").slice(0, 120),
    );
    await writeFile(path, Buffer.alloc(bytes.length, 66));
    expect(
      await getChatFileForUser(t.userId, t.threadId, version!.id),
    ).toBeNull();
    await expect(openDraft(t, version!.id)).rejects.toMatchObject({
      code: "unverified",
    });
    await writeFile(path, Buffer.alloc(bytes.length + 1));
    expect(
      await getChatFileForUser(t.userId, t.threadId, version!.id),
    ).toBeNull();
    await rm(path);
    expect(
      await getChatFileForUser(t.userId, t.threadId, version!.id),
    ).toBeNull();
    await deleteChatThreadForUser(t);
    expect((await queued()).rowCount).toBe(2);
    for (const key of keys) {
      await deleteObject(key);
      await expect(readFile(join(dir, key))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  }, 15000);
  it("blocks publication if a verified external version disappears before the finish lease", async () => {
    const t = await task(
      "Change the last line. Offline only.",
      (i, run) => {
        const fileId = run.input.files[0]!.id;
        return i === 0
          ? call("edit_file", {
              fileId,
              expectedVersion: fileId,
              find: "Old last line.",
              replace: "Changed.",
            })
          : "The last line has changed.";
      },
      { document: "Original text.\n".repeat(9000) + "Old last line." },
    );
    await t.advanceMany(6);
    expect((await t.load()).work.next).toBe("publish");
    const [draft] = await latestDrafts(t);
    const key = (
      await db().query(
        "SELECT storage_key FROM chat_file_objects WHERE version_id=$1",
        [draft!.id],
      )
    ).rows[0]!.storage_key;
    await rm(join(dir, key));
    await t.drain();
    expect((await t.snapshot())?.status).toBe("blocked");
    expect((await t.turn())![1]!.files ?? []).toEqual([]);
  }, 15000);
  it("leaves a durable deletion intent on failed persistence and never uploads to a public bucket", async () => {
    const owner = await taskOwner();
    const text = "A".repeat(150000);
    const file = {
      id: randomUUID(),
      name: "notes.txt",
      size: text.length,
      text,
      mediaType: "text/plain",
    };
    const data = Buffer.from(text);
    vi.stubEnv("BLOB_ACCESS", "public");
    await expect(
      stageChatObject(owner.userId, file.mediaType, data),
    ).rejects.toThrow("Private");
    vi.stubEnv("BLOB_ACCESS", "private");
    await saveChatFileForUser({ ...owner, file, data });
    const keys = async () =>
      (
        await db().query(
          "SELECT storage_key FROM storage_deletions WHERE storage_key LIKE 'chat-workspace/%'",
        )
      ).rows.map((r) => r.storage_key);
    const before = new Set(await keys());
    await expect(
      saveChatFileForUser({ ...owner, file, data }),
    ).rejects.toMatchObject({ code: "23505" });
    const pending = (await keys()).filter((k) => !before.has(k));
    expect(pending).toHaveLength(1);
    expect((await readFile(join(dir, pending[0]))).equals(data)).toBe(true);
    expect(
      (
        await getChatFileForUser(owner.userId, owner.threadId, file.id)
      )?.data.equals(data),
    ).toBe(true);
  });
  it("rejects a claimed edit to an unrelated scratch draft", async () => {
    const t = await task(
      "Change section three of the selected file. Offline only.",
      async (i, run) => {
        if (i === 0)
          return call("create_file", {
            name: "different",
            format: "txt",
            content: "Unrelated.",
          });
        if (i === 1)
          return call("edit_file", {
            ...target((await latestDrafts(run))[0]!),
            find: "Unrelated.",
            replace: "Claimed edit.",
          });
        return "I edited section three.";
      },
      { document: initial },
    );
    await t.drain();
    expect((await t.snapshot())?.status).toBe("blocked");
    expect(t.prompts[3]).toContain("no current edited download");
    expect(t.reviews).toHaveLength(0);
  });

  it("omits obsolete contract-derived files at selection and admission while keeping the owner's archive", async () => {
    const owner = await taskOwner();
    const file = await generateChatFile({
      name: "receipt",
      format: "txt",
      content: "Former terms.",
    });
    const ref = {
      id: file.id,
      name: file.name,
      size: file.size,
      mediaType: file.mediaType,
    };
    await appendChatMessagesToThread({
      ...owner,
      generatedFiles: [file],
      messages: [
        { role: "user", content: "Summarize the agreement." },
        {
          role: "assistant",
          content: "Former terms.",
          metadata: { files: [ref], contractEvidenceInvalid: true },
        },
      ],
    });
    expect(await savedVersions(owner.userId, owner.threadId)).toEqual([]);
    await expect(
      acceptRun(owner, randomUUID(), {
        text: "Read the file.",
        files: [ref],
        budgetMinutes: 30,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(
      (
        await getChatFileForUser(owner.userId, owner.threadId, file.id)
      )?.data.toString(),
    ).toBe(file.text);
  });

  it("keeps file mutations unavailable to a worker after the switch is cleared", async () => {
    const t = await task(
      "Offline only. Change section three.",
      () => "I changed section three.",
      { document: initial },
    );
    vi.stubEnv("CHAT_TASK_FILES", "0");
    await t.drain();
    expect(t.tools.flat()).not.toContain("edit_file");
    expect((await t.snapshot())?.status).toBe("blocked");
    expect(t.reviews).toHaveLength(0);
  });
});
