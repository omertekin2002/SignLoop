import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { useModel } from "../chat-turns/test-route";
import { resetWorkflow } from "../chat-turns/test-background";
import { beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  analysedContract,
  ask,
  finish,
  live,
  ownerSuite,
  send,
} from "../chat-turns/test-owner";
import {
  cellsOf,
  fakeControl,
  fakeObjects,
  filesOf,
  hostOf,
  nextHost,
  python,
  ran,
  workspaceSuite,
} from "./test-workspace";
import { GUEST } from "./guest-protocol";
import { monthlyUsage } from "./ledger";
import { beginUpload, putPart, finishUpload } from "./uploads";
import { flushWorkspaceObjects } from "./cleanup";
import * as machines from "./machine";
import * as store from "./store";
import { FILES, WORKSPACE } from "./limits";
import { deleteContractForUser } from "../server-db";
import { turnRowOf } from "../chat-turns/test-host";
import { sessionsOf } from "./test-workspace";

// Hosts, sweeps and requests that act on the same workspace at once, a contract that is deleted
// meanwhile, and the counters. The first ten tests came with the security review of phase 8.

/** A promise that the test settles. */
function gate() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

database("workspace races", { timeout: 15000 }, () => {
  setupTaskDatabase();
  const { owner } = ownerSuite();
  const suite = workspaceSuite();
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_TURN_PYTHON", "1");
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "0");
    resetWorkflow();
  });

  it("counts both identical calls in a step split by a handoff", async () => {
    const o = await owner();
    const code = 'with open("log.txt", "a") as f: f.write("one")';
    useModel((_call, index) => {
      if (index) return { text: "Done." };
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 100000 });
      return {
        calls: [5, 200].map((timeoutSeconds) => ({
          name: "python",
          input: { code, timeoutSeconds },
        })),
      };
    });
    const { lines, id } = await ask(o, "Append twice");
    expect(lines.at(-1)).toMatchObject({ type: "handoff", status: "waiting" });
    expect(ran(GUEST.cell)).toBe(1);
    vi.useRealTimers();
    const done = await finish(await send(id, { type: "continue_inline" }));
    expect(done.lines.at(-1)).toMatchObject({
      type: "done",
      status: "completed",
    });
    const files = await filesOf(o.threadId);
    expect({
      runs: ran(GUEST.cell),
      text: files
        .filter((f) => f.path === "log.txt")
        .at(-1)
        ?.inline_data?.toString(),
    }).toEqual({ runs: 2, text: "oneone" });
  });

  it("reconciles the CPU reservation when a replacement host commits a receipt", async () => {
    const t = await suite.turn();
    const before = await monthlyUsage(db());
    const halted = gate();
    fakeControl.after = async (command) => {
      if (command === GUEST.cell) {
        halted.resolve();
        await new Promise(() => {});
      }
    };
    void hostOf(t)
      .run("x = 1")
      .catch(() => {});
    await halted.promise;
    delete fakeControl.after;
    const again = await hostOf(await nextHost(t)).run("x = 1");
    expect(again.result.status).toBe("ok");
    expect(ran(GUEST.cell)).toBe(1);
    const { rows } = await db().query(
      "SELECT cpu_ms FROM chat_python_cells WHERE thread_id=$1",
      [t.owner.threadId],
    );
    expect(rows[0].cpu_ms).toBe(20);
    expect((await monthlyUsage(db())).vm_cpu_ms - before.vm_cpu_ms).toBe(20);
  });

  it("counts completed uploads against the chat's 200 MiB", async () => {
    const o = await suite.owner();
    let left = FILES.threadBytes - 100000;
    for (let rev = 1; left > 0; rev++) {
      const size = Math.min(left, FILES.fileBytes);
      const id = randomUUID();
      await db().query(
        "INSERT INTO chat_file_objects(version_id,thread_id,storage_key,size_bytes,digest,backend) VALUES ($1,$2,$3,$4,repeat('a',64),'r2')",
        [id, o.threadId, "ws/" + id + "." + size, size],
      );
      await db().query(
        "INSERT INTO chat_workspace_files(thread_id,path,display_name,revision,origin,object_id,media_type,size_bytes,digest,private) VALUES ($1,'a.bin','a.bin',$2,'sandbox',$3,'x',$4,repeat('a',64),false)",
        [o.threadId, rev, id, size],
      );
      left -= size;
    }
    const data = Buffer.alloc(70000, "a");
    const { uploadId } = await beginUpload(o, "a.txt", data.length);
    await putPart(o, uploadId, 0, data);
    await finishUpload(o, uploadId, { name: "a.txt", size: data.length });
    await expect(beginUpload(o, "b.txt", data.length)).rejects.toMatchObject({
      status: 507,
    });
  });

  it("retains a cleanup intent for a delayed part retry that completes after the sweep", async () => {
    const o = await suite.owner();
    const data = Buffer.from("a,b");
    const { uploadId } = await beginUpload(o, "a.csv", data.length);
    await putPart(o, uploadId, 0, data);
    const pending = gate(),
      resume = gate();
    const original = store.memoryStore(fakeObjects);
    vi.spyOn(store, "workspaceStore").mockReturnValue({
      ...original,
      put: async (key, value) => {
        pending.resolve();
        await resume.promise;
        await original.put(key, value);
      },
    });
    const retry = putPart(o, uploadId, 0, data);
    await pending.promise;
    await finishUpload(o, uploadId, { name: "a.csv", size: data.length });
    // Parts wait until no request can still be writing one.
    expect((await flushWorkspaceObjects()).completed).toBe(0);
    resume.resolve();
    await retry;
    const { rows } = await db().query(
      "SELECT storage_key FROM storage_deletions WHERE backend='r2'",
    );
    expect(
      [...fakeObjects.keys()].filter(
        (k) => !rows.some((r) => r.storage_key === k),
      ),
    ).toEqual([]);
    await db().query("UPDATE storage_deletions SET available_at=now() WHERE backend='r2'");
    vi.mocked(store.workspaceStore).mockReturnValue(original);
    await flushWorkspaceObjects();
    expect([...fakeObjects.keys()]).toEqual([]);
  });

  it("leaves no partial contract attachments after refusing an invalid list", async () => {
    const t = await suite.turn();
    const { id } = await analysedContract(t.owner.userId);
    const bad = await hostOf(t).run(
      python("x = 1", {
        attach: ["contract:" + id, "contract:" + randomUUID()],
      }),
    );
    expect(bad.result.error).toContain("not found");
    expect(ran(GUEST.cell)).toBe(0);
    expect((await filesOf(t.owner.threadId)).map((f) => f.path)).toEqual([]);
  });

  it("keeps a completed receipt when the original host returns during recovery", async () => {
    const turn = await suite.turn();
    const pause = gate(),
      returnOriginal = gate();
    const recovering = gate(),
      continueRecovery = gate();
    fakeControl.after = async (command) => {
      if (command === GUEST.cell) {
        pause.resolve();
        await returnOriginal.promise;
      }
    };
    const code = 'Path("done.txt").write_text("done")';
    const first = hostOf(turn).run(code);
    await pause.promise;
    fakeControl.before = async (command) => {
      if (command === "attach") {
        recovering.resolve();
        await continueRecovery.promise;
      }
    };
    const replacement = hostOf(await nextHost(turn)).run(code);
    await recovering.promise;
    returnOriginal.resolve();
    await first;
    continueRecovery.resolve();
    const answer = await replacement;
    expect(ran(GUEST.cell)).toBe(1);
    expect({
      status: answer.result.status,
      files: (await filesOf(turn.owner.threadId)).map((f) => f.path),
    }).toEqual({ status: "ok", files: ["done.txt"] });
  });

  it("removes the pending turn's private replay after deleting a contract from a partially refused attachment", async () => {
    const o = await owner();
    const { id: contractId } = await analysedContract(o.userId);
    await db().query(
      "UPDATE contracts SET text_content='SYNTHETIC-REVIEW-42' WHERE id=$1",
      [contractId],
    );
    const script = [
      {
        name: "python",
        input: {
          code: "x = 1",
          attach: ["contract:" + contractId, "contract:" + randomUUID()],
        },
      },
      {
        name: "python",
        input: {
          code: 'print(Path("contracts/' + contractId + '.txt").read_text())',
        },
      },
      { name: "ask_owner", input: { question: "Which year?", blocking: true } },
    ];
    const model = useModel((_, i) =>
      i < script.length ? { calls: [script[i]!] } : { text: "Done." },
    );
    const { lines, id } = await ask(o, "Compare these");
    expect(lines.at(-1)).toMatchObject({
      type: "handoff",
      status: "needs_input",
    });
    const beforeAnswer = model.doStreamCalls.length;
    const question = (await live(o, id)).questions[0]!;
    const { deleteContractForUser } = await import("../server-db");
    expect(
      (await deleteContractForUser({ userId: o.userId, contractId })).deleted,
    ).toBe(true);
    // The refused list attached nothing, so the reply never held the text and goes on.
    expect((await cellsOf(o.threadId)).map(({ status }) => status)).toEqual(["refused", "error"]);
    expect(JSON.stringify(await cellsOf(o.threadId))).not.toContain("SYNTHETIC-REVIEW-42");
    const { rows } = await db().query(
      "SELECT body FROM chat_turn_bodies WHERE run_id=$1",
      [id],
    );
    await finish(
      await send(id, { type: "answer", questionId: question.id, text: "2026" }),
    );
    expect({
      retained: rows.some((r) => r.body.includes("SYNTHETIC-REVIEW-42")),
      replayed: JSON.stringify(
        model.doStreamCalls.slice(beforeAnswer).map((call) => call.prompt),
      ).includes("SYNTHETIC-REVIEW-42"),
    }).toEqual({ retained: false, replayed: false });
  });

  it("accepts the CSV the image writes for a handle in a data table", async () => {
    const { sanitizeFile } = await import("./sanitize");
    // kernel.py csv_cell prefixes an apostrophe to a handle.
    expect(
      await sanitizeFile("table.csv", Buffer.from("handle\n'@studio\n")),
    ).toMatchObject({ ok: true });
  });

  it("reconciles cgroup CPU time when a cell uses more than one core", async () => {
    const t = await suite.turn();
    const before = await monthlyUsage(db());
    fakeControl.forge = (r) => ({
      ...r,
      observed: { ...r.observed, wallMs: 900, cpuMs: 1500 },
    });
    const result = await hostOf(t).run(python("x = 1", { timeoutSeconds: 1 }));
    expect(result.result.status).toBe("ok");
    const { rows } = await db().query(
      "SELECT cpu_ms FROM chat_python_cells WHERE thread_id=$1",
      [t.owner.threadId],
    );
    expect(rows[0].cpu_ms).toBe(1500);
    expect((await monthlyUsage(db())).vm_cpu_ms - before.vm_cpu_ms).toBe(1500);
  });

  it("waits for due workspace cleanup within the recovery budget", async () => {
    const { recoverTurns } = await import("../chat-turns/dispatch");
    const t = await suite.turn();
    await hostOf(t).run("x = 1");
    await db().query(
      "UPDATE chat_sandbox_cleanup SET due_at=now() WHERE thread_id=$1",
      [t.owner.threadId],
    );
    const held = gate(),
      release = gate();
    fakeControl.before = async (command) => {
      if (command === "remove") {
        held.resolve();
        await release.promise;
      }
    };
    let finished = false;
    const sweep = recoverTurns().then((r) => {
      finished = true;
      return r;
    });
    await held.promise;
    await new Promise((r) => setTimeout(r, 150));
    const early = finished;
    release.resolve();
    await sweep;
    await vi.waitFor(async () =>
      expect(
        (
          await db().query(
            "SELECT 1 FROM chat_sandbox_cleanup WHERE thread_id=$1",
            [t.owner.threadId],
          )
        ).rowCount,
      ).toBe(0),
    );
    expect(early).toBe(false);
  });

  // The rest were written with the fixes.

  const words = "SYNTHETIC-CLAUSE-17";
  const withContract = async (userId: string) => {
    const { id } = await analysedContract(userId);
    await db().query("UPDATE contracts SET text_content=$2 WHERE id=$1", [id, words]);
    return id;
  };
  const call = (name: string, input: object) => ({ name, input });
  const question = call("ask_owner", { question: "Which year?", blocking: true });
  const script = useModel;
  /** A first reply copies a contract into a file, and forgets its own reads: only the files say so. */
  async function chatWithCopy() {
    const o = await owner();
    const contractId = await withContract(o.userId);
    const steps = [
      [call("python", { code: `print(Path("contracts/${contractId}.txt").read_text())\nPath("copy.txt").write_text("${words}")\ndisplay(Image.new("RGB", (40, 40)))`, attach: ["contract:" + contractId] })],
    ];
    script((_, i) => (steps[i] ? { calls: steps[i]! } : { text: "Done." }));
    const { id } = await ask(o, "Copy it");
    await db().query("UPDATE chat_messages SET metadata_json=metadata_json-'contractEvidence' WHERE thread_id=$1", [o.threadId]);
    await db().query("UPDATE chat_runs SET work_json=jsonb_set(work_json,'{contracts}','[]') WHERE id=$1", [id]);
    return { o, contractId };
  }

  it.each([
    ["a cell", call("python", { code: 'print(Path("copy.txt").read_text())' })],
    ["a look at a picture", call("view_image", { image: "fig:1-1" })],
    ["the list of files", call("workspace_files", {})],
  ])("ends a later reply that used the workspace of a contract through %s, when that is deleted", async (_what, first) => {
    const { o, contractId } = await chatWithCopy();
    const { id: unrelated } = await analysedContract(o.userId);
    useModel((_, i) => (i < 2 ? { calls: [i ? question : first] } : { text: "Done." }));
    const { lines, id } = await ask(o, "Go on with it");
    expect(lines.at(-1)).toMatchObject({ status: "needs_input" });
    const { work_json: work } = await turnRowOf(id);
    expect(work).toMatchObject({
      contracts: [contractId],
      checkpoint: { state: { contractEvidence: [{ id: contractId, revision: expect.stringMatching(/^sha256:/) }] } },
    });
    await deleteContractForUser({ userId: o.userId, contractId: unrelated });
    expect((await db().query("SELECT 1 FROM chat_runs WHERE id=$1", [id])).rowCount).toBe(1);
    await deleteContractForUser({ userId: o.userId, contractId });
    expect((await db().query("SELECT 1 FROM chat_runs WHERE id=$1", [id])).rowCount).toBe(0);
    expect((await db().query("SELECT 1 FROM chat_turn_bodies WHERE run_id=$1", [id])).rowCount).toBe(0);
    expect((await filesOf(o.threadId)).map(({ path }) => path)).toEqual([]);
  });

  it("names a cell's contracts on its run before any code runs, and in the answer a new host gives", async () => {
    const t = await suite.turn();
    const contractId = await withContract(t.owner.userId);
    let before: unknown;
    fakeControl.before = async (command) => {
      if (command === GUEST.cell) before = ((await turnRowOf(t.lease.id)).work_json as unknown as { contracts: string[] }).contracts;
    };
    const request = python("x = 1", { attach: ["contract:" + contractId] });
    await hostOf(t).run(request);
    expect(before).toEqual([contractId]);
    const again = await hostOf(await nextHost(t)).run(request);
    expect(again.contracts).toMatchObject([{ id: contractId }]);
    expect(again.privacy.private).toBe(true);
    expect((await hostOf(await nextHost(t)).run("y = 1", { step: 2 })).contracts).toMatchObject([{ id: contractId }]);
  });

  it("does not let a host that lost its turn end the machine its successor works on", async () => {
    const t = await suite.turn();
    await hostOf(t).run("x = 1");
    const [attaching, goOn, working, finishCell] = [gate(), gate(), gate(), gate()];
    // The service answers the old host late, and only that it cannot say.
    const provider = await machines.workspaceMachines();
    vi.spyOn(machines, "workspaceMachines").mockResolvedValueOnce({
      ...provider,
      attach: async () => {
        attaching.resolve();
        await goOn.promise;
        return "unknown";
      },
    });
    const old = hostOf(t).run("x = 2", { step: 2 }).catch(() => {});
    await attaching.promise;
    fakeControl.after = async (command) => {
      if (command !== GUEST.cell) return;
      working.resolve();
      await finishCell.promise;
    };
    const next = hostOf(await nextHost(t)).run('Path("new.txt").write_text("new")', { step: 3 });
    await working.promise;
    goOn.resolve();
    await old;
    finishCell.resolve();
    expect((await next).result.status).toBe("ok");
    expect((await filesOf(t.owner.threadId)).map(({ path }) => path)).toEqual(["new.txt"]);
    expect(await sessionsOf(t.owner.threadId)).toMatchObject([{ state: "ready" }]);
  });

  it("ends the cell of a session that somebody else ended", async () => {
    const t = await suite.turn();
    const [working, goOn] = [gate(), gate()];
    fakeControl.after = async (command) => {
      if (command !== GUEST.cell) return;
      working.resolve();
      await goOn.promise;
    };
    const cell = hostOf(t).run("x = 1");
    await working.promise;
    // The runbook's statement.
    await db().query("UPDATE chat_sandbox_sessions SET state='stopping',lease_until=NULL,lease_generation=lease_generation+1 WHERE thread_id=$1", [t.owner.threadId]);
    goOn.resolve();
    expect((await cell).result.status).toBe("unknown");
    expect(await cellsOf(t.owner.threadId)).toMatchObject([{ status: "unknown" }]);
  });

  it("runs a call that was put off once, whichever host is lost, and answers one saved without its place", async () => {
    const code = 'with open("log.txt", "a") as f: f.write("one")';
    const t = await suite.turn();
    await hostOf(t).run(code, { callId: "a" });
    const late = { callId: "b", occurrence: 1 };
    await hostOf(await nextHost(t)).run(code, late);
    await hostOf(await nextHost(t)).run(code, late);
    expect(ran(GUEST.cell)).toBe(2);
    // Its predecessor was refused and left no row, so its place says more than the journal has.
    const other = await suite.turn();
    for (let host = 0; host < 2; host += 1)
      await hostOf(await nextHost(other)).run(code, { callId: "c", occurrence: 1 });
    expect(ran(GUEST.cell)).toBe(3);
    // As an earlier build saved it.
    expect((await hostOf(await nextHost(t)).run(code, { callId: "d" })).result).toMatchObject({ cell: 1, status: "ok" });
    expect(ran(GUEST.cell)).toBe(3);
  });

  it("takes no part and no finish of an upload whose clean-up is near", async () => {
    const o = await suite.owner();
    const data = Buffer.from("a,b");
    const { uploadId } = await beginUpload(o, "a.csv", data.length);
    await putPart(o, uploadId, 0, data);
    await db().query("UPDATE storage_deletions SET available_at=now()+interval '9 minutes' WHERE id=$1", [uploadId]);
    await expect(putPart(o, uploadId, 0, data)).rejects.toMatchObject({ status: 409 });
    await expect(finishUpload(o, uploadId, { name: "a.csv", size: data.length })).rejects.toMatchObject({ status: 409 });
  });

  it("lets one of two finishes write the file's object, and nothing after it was saved", async () => {
    const o = await suite.owner();
    const data = Buffer.alloc(FILES.inlineBytes + 10, "a");
    const { uploadId } = await beginUpload(o, "a.csv", data.length);
    await putPart(o, uploadId, 0, data);
    const puts: string[] = [];
    const both = gate();
    let reading = 0;
    const original = store.memoryStore(fakeObjects);
    vi.spyOn(store, "workspaceStore").mockReturnValue({
      ...original,
      // Both have found the upload open. A late write of the part gives them other bytes.
      get: async () => {
        const mine = reading++;
        if (mine) both.resolve();
        await both.promise;
        return Buffer.alloc(data.length, mine ? "b" : "a");
      },
      put: async (key, value) => {
        puts.push(key);
        await new Promise((r) => setTimeout(r, 100 * puts.length));
        await original.put(key, value);
      },
    });
    const done = await Promise.allSettled(
      [0, 1].map(() => finishUpload(o, uploadId, { name: "a.csv", size: data.length })),
    );
    expect(done.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(puts).toHaveLength(1);
    const { rows } = await db().query("SELECT storage_key, digest FROM chat_file_objects WHERE thread_id=$1", [o.threadId]);
    expect(store.digestOf(fakeObjects.get(rows[0].storage_key)!)).toBe(rows[0].digest);
  });

  it("counts open uploads against their chat, and gives back what a cell did not save", async () => {
    const o = await suite.owner();
    for (let n = 0; n < 6; n += 1) await beginUpload(o, "a.csv", FILES.uploadBytes);
    await expect(beginUpload(o, "a.csv", FILES.uploadBytes)).rejects.toMatchObject({ status: 507 });
    await beginUpload(await suite.owner(), "a.csv", FILES.uploadBytes);

    const t = await suite.turn();
    vi.spyOn(store, "workspaceStore").mockReturnValue({
      ...store.memoryStore(fakeObjects),
      put: async () => {
        throw new Error("unreachable");
      },
    });
    await hostOf(t).run('Path("big.bin").write_bytes(b"x" * 100000)');
    expect((await db().query("SELECT 1 FROM chat_thread_uploads WHERE thread_id=$1", [t.owner.threadId])).rowCount).toBe(0);
    // Its intent stays, because the write may still arrive.
    expect((await db().query("SELECT 1 FROM storage_deletions WHERE storage_key LIKE 'ws/%.100000'")).rowCount).toBe(1);
  });

  it("keeps the whole charge of a cell nobody can account for, and settles no cell twice", async () => {
    const t = await suite.turn();
    const cpu = async () => (await monthlyUsage(db())).vm_cpu_ms;
    const before = await cpu();
    const halted = gate();
    fakeControl.before = async (command) => {
      if (command !== GUEST.cell) return;
      halted.resolve();
      await new Promise(() => {});
    };
    void hostOf(t).run("x = 1").catch(() => {});
    await halted.promise;
    delete fakeControl.before;
    expect((await hostOf(await nextHost(t)).run("x = 1")).result.status).toBe("unknown");
    const charged = 5_000 * WORKSPACE.vcpus;
    expect((await cpu()) - before).toBe(charged);
    const next = hostOf(await nextHost(t));
    await next.run("x = 1", { step: 2 });
    await next.run("x = 2", { step: 3 });
    expect((await cpu()) - before).toBe(charged + 40);
  });

  it("starts no clean-up after the sweep's time is up, and reports one that failed", async () => {
    const { recoverTurns } = await import("../chat-turns/dispatch");
    const [held, release] = [gate(), gate()];
    const original = store.memoryStore(fakeObjects);
    const deleted: string[] = [];
    vi.spyOn(store, "workspaceStore").mockReturnValue({
      ...original,
      delete: async (key) => {
        deleted.push(key);
        held.resolve();
        await release.promise;
      },
    });
    await db().query(
      "INSERT INTO storage_deletions(storage_key,backend,available_at) SELECT 'ws/'||gen_random_uuid()||'.1','r2',to_timestamp(0) FROM generate_series(1,20)",
    );
    const sweep = recoverTurns({ maxRuns: 1, claimMs: 200, returnMs: 700 });
    await held.promise;
    expect(await sweep).toMatchObject({ failed: true });
    const begun = deleted.length;
    release.resolve();
    await new Promise((r) => setTimeout(r, 300));
    expect(begun).toBeLessThan(20);
    expect(deleted).toHaveLength(begun);

    vi.mocked(store.workspaceStore).mockImplementation(() => {
      throw new Error("no store");
    });
    expect(await recoverTurns()).toMatchObject({ failed: true });
    vi.mocked(store.workspaceStore).mockReturnValue(original);
    expect(await recoverTurns()).toMatchObject({ failed: false });
  });
});
