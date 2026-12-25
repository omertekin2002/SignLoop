import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { WORKSPACE_CONTRACT } from "../chat-runs/runtime-fence";
import { turnRowOf } from "../chat-turns/test-host";
import { deleteChatThreadForUser } from "../server-db";
import { reclaimWorkspaces } from "./cleanup";
import { GUEST } from "./guest-protocol";
import { interruptCell } from "./interrupt";
import { addUsage, monthlyLevel, monthlyUsage, nextMonth } from "./ledger";
import { CELLS, MONTHLY, WORKSPACES } from "./limits";
import {
  cellsOf,
  endTurn,
  fakeControl,
  filesOf,
  hostOf,
  nextHost,
  python,
  ran,
  sessionsOf,
  workspaceSuite,
  type LiveTurn,
} from "./test-workspace";

// One machine a chat, one run of each cell, against real SQL and a machine that answers as root's
// programs do (fake.ts).

const append = 'with open("log.txt", "a") as f: f.write("one")';
const read = 'print(Path("log.txt").read_text())';

database("workspace sessions and cells", () => {
  setupTaskDatabase();
  const suite = workspaceSuite();
  const cleanup = async (name: string) =>
    (await db().query("SELECT *, due_at<=clock_timestamp() AS due FROM chat_sandbox_cleanup WHERE name=$1", [name])).rows[0];
  const makeDue = (name: string) =>
    db().query("UPDATE chat_sandbox_cleanup SET due_at=clock_timestamp()-interval '1 second' WHERE name=$1", [name]);
  const lose = (turn: LiveTurn) => nextHost(turn);

  it("keeps variables between cells on one machine, and says what a cell did", async () => {
    const turn = await suite.turn();
    const host = hostOf(turn);
    await host.run("x = 1");
    await host.run("x += 4", { step: 2 });
    const { result } = await host.run('print("total")\nx', { step: 3 });
    expect(result).toMatchObject({ cell: 3, status: "ok" });
    expect(result.result).toContain("\n5\n");
    expect(result.stdout).toContain("UNTRUSTED CONTENT");
    expect(ran("create")).toBe(1);
    expect(await sessionsOf(turn.owner.threadId)).toMatchObject([{ state: "ready", kernel_epoch: 1 }]);
    expect((await turnRowOf(turn.lease.id)).required_contract).toBe(WORKSPACE_CONTRACT);
    expect(host.events.map((event) => (event.type === "cell" ? event.phase : event.state))).toEqual([
      "starting", "ready", "start", "end", "start", "end", "start", "output", "end",
    ]);
  });

  it("saves the clean-up intent and the session before it asks for a machine", async () => {
    const turn = await suite.turn();
    let seen: unknown;
    fakeControl.before = async (command, name) => {
      if (command === "create") seen = { session: (await sessionsOf(turn.owner.threadId))[0], intent: await cleanup(name) };
    };
    await hostOf(turn).run("x = 1");
    expect(seen).toMatchObject({
      session: { state: "creating", generation: 1 },
      intent: { thread_id: turn.owner.threadId, session_generation: "1", due: false },
    });
  });

  it("puts files in only after the machine has proved itself, and gives one up that cannot", async () => {
    const turn = await suite.turn();
    fakeControl.attestation = { manifestSha256: "b".repeat(64), seccomp: 0 };
    const { result } = await hostOf(turn).run("x = 1");
    expect(result.error).toContain("isn't available");
    expect(ran(GUEST.stage) + ran(GUEST.cell)).toBe(0);
    expect(fakeControl.machines.size).toBe(0);
    expect(await sessionsOf(turn.owner.threadId)).toMatchObject([{ state: "gone" }]);
    expect(await cellsOf(turn.owner.threadId)).toMatchObject([{ status: "unavailable", elapsed_ms: 0 }]);
    expect(console.error).toHaveBeenCalledWith("sandbox_attestation_failed", { image: expect.any(String), problems: ["seccomp", "manifestSha256"] });
  });

  it("keeps the intent when a creation fails, because the machine may still appear", async () => {
    const turn = await suite.turn();
    fakeControl.failCreate = "busy";
    const { result } = await hostOf(turn).run("x = 1");
    expect(result.error).toContain("in use");
    const [session] = await sessionsOf(turn.owner.threadId);
    expect(session!.state).toBe("lost");
    expect(await cleanup(session!.name)).toMatchObject({ due: true });
    await reclaimWorkspaces();
    expect(await cleanup(session!.name)).toBeDefined();
    await db().query("UPDATE chat_sandbox_cleanup SET created_at=now()-interval '4 minutes' WHERE name=$1", [session!.name]);
    await makeDue(session!.name);
    await reclaimWorkspaces();
    expect(await cleanup(session!.name)).toBeUndefined();
  });

  it("gives a host that took over the result of a cell that was saved, without running it again", async () => {
    const turn = await suite.turn();
    await hostOf(turn).run(append);
    const next = hostOf(await lose(turn));
    const again = await next.run(append);
    expect(again.result).toMatchObject({ cell: 1, status: "ok" });
    expect(await cellsOf(turn.owner.threadId)).toHaveLength(1);
    expect(ran(GUEST.cell)).toBe(1);
    expect((await next.run(read, { step: 2 })).result.stdout).toContain("\none\n");
  });

  it("finds the receipt of a cell whose host was lost before saving it", async () => {
    const turn = await suite.turn();
    // The cell has finished on its machine. Its host hears nothing more, and can save nothing.
    let next: LiveTurn | undefined;
    fakeControl.after = async (command) => {
      if (command !== GUEST.cell) return;
      next = await lose(turn);
      await new Promise(() => {});
    };
    void hostOf(turn).run(append).catch(() => {});
    await vi.waitFor(() => expect(next).toBeDefined(), { timeout: 5_000 });
    delete fakeControl.after;
    const host = hostOf(next!);
    expect((await host.run(append)).result).toMatchObject({ cell: 1, status: "ok" });
    expect((await host.run(read, { step: 2 })).result.stdout).toContain("\none\n");
    expect(ran("create")).toBe(1);
    expect(await cellsOf(turn.owner.threadId)).toHaveLength(2);
  });

  it("does not run an uncertain cell again, and restores the last saved files on a new machine", async () => {
    const turn = await suite.turn();
    await hostOf(turn).run(append);
    let next: LiveTurn | undefined;
    fakeControl.before = async (command) => {
      if (command !== GUEST.cell || next) return;
      next = await lose(turn);
      await new Promise(() => {});
    };
    void hostOf(turn).run(append, { step: 2 }).catch(() => {});
    await vi.waitFor(() => expect(next).toBeDefined(), { timeout: 5_000 });
    const host = hostOf(next!);
    const { result } = await host.run(append, { step: 2 });
    expect(result).toMatchObject({ cell: 2, status: "unknown", sessionRestarted: true });
    expect(result.note).toContain("not run again");
    const after = await host.run(read, { step: 3 });
    expect(after.result.stdout).toContain("\none\n");
    expect(after.result.sessionRestarted).toBe(true);
    expect((await sessionsOf(turn.owner.threadId)).map(({ state }) => state)).toEqual(["gone", "ready"]);
  });

  it("runs the same code twice in one step as two cells, and refuses it after three equal failures", async () => {
    const turn = await suite.turn();
    const host = hostOf(turn);
    await host.run(append);
    await host.run(append);
    expect((await host.run(read, { step: 2 })).result.stdout).toContain("oneone");
    const wrong = 'raise ValueError("no")';
    for (let step = 3; step < 3 + CELLS.sameFailure; step += 1)
      expect((await host.run(wrong, { step })).result).toMatchObject({ status: "error" });
    expect((await host.run(wrong, { step: 9 })).result.error).toContain("Change the approach");
    expect(ran(GUEST.cell)).toBe(6);
  });

  it("lets nobody else have the machine while a cell runs, and saves nothing for a host that lost it", async () => {
    const turn = await suite.turn();
    await hostOf(turn).run("x = 1");
    let resume = () => {};
    const held = new Promise<void>((resolve) => (resume = resolve));
    let started = false;
    fakeControl.after = async (command) => {
      if (command !== GUEST.cell) return;
      started = true;
      await held;
    };
    const slow = hostOf(turn).run('Path("late.txt").write_text("late")', { step: 2 });
    await vi.waitFor(() => expect(started).toBe(true), { timeout: 5_000 });
    const [session] = await sessionsOf(turn.owner.threadId);
    expect(session!.state).toBe("busy");
    // Due or not, a sweep leaves a machine that is at work alone.
    await makeDue(session!.name);
    await reclaimWorkspaces();
    expect(fakeControl.machines.has(session!.name)).toBe(true);
    // Another host takes the session over, as after a lost lease.
    await db().query("UPDATE chat_sandbox_sessions SET lease_generation=lease_generation+1 WHERE id=$1", [session!.id]);
    resume();
    expect((await slow).result).toMatchObject({ status: "unknown" });
    expect((await filesOf(turn.owner.threadId)).map(({ path }) => path)).not.toContain("late.txt");
  });

  it("interrupts the cell of a stopped reply, keeps what it had saved, and frees the machine", async () => {
    const turn = await suite.turn();
    const host = hostOf(turn);
    const stop = new AbortController();
    const cell = host.run('Path("a.txt").write_text("kept")\ntime.sleep(4)', { signal: stop.signal });
    await vi.waitFor(() => expect(ran(GUEST.cell)).toBe(1), { timeout: 5_000 });
    await endTurn(turn);
    stop.abort();
    await cell.catch(() => {});
    expect(await cellsOf(turn.owner.threadId)).toMatchObject([{ status: "interrupted" }]);
    expect((await filesOf(turn.owner.threadId)).map(({ path }) => path)).toContain("a.txt");
    const next = hostOf(await suite.turn(turn.owner));
    expect((await next.run('print(Path("a.txt").read_text())')).result.stdout).toContain("kept");
    expect(ran("create")).toBe(1);
  });

  it("stops a cell that runs in a new Python, and one that had not begun when it was asked to", async () => {
    const turn = await suite.turn();
    const host = hostOf(turn);
    await host.run("bytearray(10**11)");
    expect(await sessionsOf(turn.owner.threadId)).toMatchObject([{ kernel_epoch: 2 }]);
    const press = async (callId: string) =>
      interruptCell(turn.owner, (await db().query("SELECT run_id FROM chat_python_cells WHERE tool_call_id=$1", [callId])).rows[0].run_id, callId);
    const running = host.run("time.sleep(4)", { step: 2, callId: "call_two" });
    await vi.waitFor(() => expect(ran(GUEST.cell)).toBe(2), { timeout: 5_000 });
    expect(await press("call_two")).toBe(true);
    expect((await running).result).toMatchObject({ status: "interrupted" });

    // Its files are still being put in place when the owner presses Stop cell.
    let begin = () => {};
    const held = new Promise<void>((resolve) => (begin = resolve));
    fakeControl.before = async (command) => {
      if (command === GUEST.cell) await held;
    };
    const late = host.run("time.sleep(4)", { step: 3, callId: "call_three" });
    await vi.waitFor(async () => expect((await cellsOf(turn.owner.threadId)).at(-1)!.status).toBe("running"), { timeout: 5_000 });
    const pressed = press("call_three");
    await vi.waitFor(() => expect(ran(GUEST.interrupt)).toBeGreaterThan(1), { timeout: 5_000 });
    begin();
    expect(await pressed).toBe(true);
    expect((await late).result).toMatchObject({ status: "interrupted" });
    expect(await press("call_three")).toBe(false);
  });

  it("notices that Python had ended between two cells", async () => {
    const host = hostOf(await suite.turn());
    await host.run("x = 1");
    const [machine] = fakeControl.machines.values();
    machine!.epoch += 1;
    machine!.values.clear();
    const { result } = await host.run("y = 1", { step: 2 });
    expect(result).toMatchObject({ status: "ok", sessionRestarted: true, note: expect.stringContaining("variables") });
    expect((await host.run("y", { step: 3 })).result.sessionRestarted).toBeUndefined();
  });

  it("goes on after memory and time ran out, and says that variables are gone", async () => {
    const host = hostOf(await suite.turn());
    await host.run("x = 1");
    expect((await host.run("bytearray(10**11)", { step: 2 })).result).toMatchObject({ status: "restarted" });
    expect((await host.run("x", { step: 3 })).result.error).toContain("NameError");
    expect((await host.run(python("time.sleep(3)", { timeoutSeconds: 1 }), { step: 4 })).result).toMatchObject({ status: "timeout" });
    expect(ran("create")).toBe(1);
  });

  it("starts a new machine after an idle one ended, before one is too old, and when asked to", async () => {
    const turn = await suite.turn();
    const host = hostOf(turn);
    await host.run('x = 1\nPath("kept.txt").write_text("kept")');
    fakeControl.machines.clear();
    const { result } = await host.run('print(Path("kept.txt").read_text())', { step: 2 });
    expect(result).toMatchObject({ status: "ok", sessionRestarted: true });
    expect(result.note).toContain("cells 1");
    await db().query("UPDATE chat_sandbox_sessions SET created_at=now()-interval '39 minutes 20 seconds' WHERE thread_id=$1 AND state='ready'", [turn.owner.threadId]);
    expect((await host.run("x = 2", { step: 3 })).result.sessionRestarted).toBe(true);
    await host.run(python("x = 3", { restart: true }), { step: 4 });
    expect((await sessionsOf(turn.owner.threadId)).map(({ stop_reason }) => stop_reason)).toEqual(["idle", "recycled", "restart", null]);
  });

  it("removes an idle machine, and at once the one of a deleted chat, but no other kind", async () => {
    const [a, b] = [await suite.turn(), await suite.turn()];
    await hostOf(a).run("x = 1");
    await hostOf(b).run("x = 1");
    const [[idle], [other]] = [await sessionsOf(a.owner.threadId), await sessionsOf(b.owner.threadId)];
    const foreign = "sl-c-" + randomUUID();
    await db().query("INSERT INTO chat_sandbox_cleanup(name,due_at) VALUES ($1,to_timestamp(0))", [foreign]);
    await makeDue(idle!.name);
    await reclaimWorkspaces();
    expect(fakeControl.machines.has(idle!.name)).toBe(false);
    expect(await sessionsOf(a.owner.threadId)).toMatchObject([{ state: "gone", stop_reason: "idle" }]);
    expect(fakeControl.machines.has(other!.name)).toBe(true);
    await deleteChatThreadForUser(b.owner);
    expect(await cleanup(other!.name)).toMatchObject({ thread_id: null, due: true });
    await reclaimWorkspaces();
    expect(fakeControl.machines.has(other!.name)).toBe(false);
    expect(await cleanup(foreign)).toMatchObject({ attempts: 0 });
    await db().query("DELETE FROM chat_sandbox_cleanup WHERE name=$1", [foreign]);
  });

  it("ends every machine with the runbook's statements, and saves nothing of a cell at work", async () => {
    const [idle, working] = [await suite.turn(), await suite.turn()];
    await hostOf(idle).run("x = 1");
    const busy = hostOf(working).run('Path("late.txt").write_text("late")\ntime.sleep(2)');
    await vi.waitFor(() => expect(ran(GUEST.cell)).toBe(2), { timeout: 5_000 });
    const runbook = readFileSync(new URL("../../../../docs/agent-loop-runbook.md", import.meta.url), "utf8");
    const statements = /<!-- stop-workspaces -->\s*```sql\n([\s\S]*?)```/.exec(runbook)![1]!;
    await db().query(statements);
    await reclaimWorkspaces();
    expect(fakeControl.machines.size).toBe(0);
    await busy;
    expect((await filesOf(working.owner.threadId)).map(({ path }) => path)).not.toContain("late.txt");
    for (const { owner } of [idle, working]) expect(await sessionsOf(owner.threadId)).toMatchObject([{ state: "gone" }]);
    expect((await hostOf(idle).run("x = 1", { step: 2 })).result).toMatchObject({ status: "ok", sessionRestarted: true });
  });

  it("counts machines and their time before use, warns at 80 % and refuses new ones at 95 %", async () => {
    const usage = () => monthlyUsage(db());
    const turn = await suite.turn();
    const before = await usage();
    await hostOf(turn).run("x = 1");
    const after = await usage();
    expect(after.vm_creations - before.vm_creations).toBe(1);
    expect(after.vm_mb_seconds - before.vm_mb_seconds).toBeGreaterThan(300 * 4_096);
    // The receipt said how little of the reserved processor time was used.
    expect(after.vm_cpu_ms - before.vm_cpu_ms).toBe(20);

    const fill = async (share: number) =>
      addUsage(db(), { vm_creations: Math.ceil(MONTHLY.vm_creations * share) - (await usage()).vm_creations });
    await fill(0.8);
    expect(monthlyLevel(await usage())).toBe("low");
    const low = hostOf(await suite.turn());
    expect((await low.run("x = 1")).result.status).toBe("ok");
    expect(low.events).toContainEqual(expect.objectContaining({ state: "ready", reason: expect.stringContaining("almost") }));

    await fill(0.95);
    const refused = hostOf(await suite.turn());
    const month = nextMonth().toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
    expect((await refused.run("x = 1")).result.error).toContain(`Python is resting until 1 ${month}`);
    expect(refused.events).toEqual([{ type: "workspace", state: "unavailable", reason: `Python is resting until 1 ${month}.` }]);
    // The machine that is there goes on, and the reply itself is not affected.
    expect((await hostOf(turn).run("x = 2", { step: 2 })).result.status).toBe("ok");
  });

  it("refuses more live machines than one owner may have, and gives the reservation back", async () => {
    const owner = await suite.owner();
    const turn = await suite.turn(owner);
    for (let n = 0; n < WORKSPACES.livePerOwner; n += 1) {
      const { rows } = await db().query<{ id: string }>("INSERT INTO chat_threads(user_id,title) VALUES ($1,'x') RETURNING id", [owner.userId]);
      await db().query(
        `INSERT INTO chat_sandbox_sessions(thread_id,generation,name,image,manifest_sha256,state,last_used_at)
         VALUES ($1,1,'sl-w-'||gen_random_uuid(),'x@sha256:'||repeat('a',64),repeat('a',64),'ready',clock_timestamp())`,
        [rows[0]!.id],
      );
    }
    const before = await monthlyUsage(db());
    expect((await hostOf(turn).run("x = 1")).result.error).toContain("Other chats");
    expect(await monthlyUsage(db())).toEqual(before);
    expect(await sessionsOf(owner.threadId)).toEqual([]);
    // Machines that have been idle past their time no longer count.
    await db().query("UPDATE chat_sandbox_sessions SET last_used_at=now()-interval '6 minutes' WHERE thread_id IN (SELECT id FROM chat_threads WHERE user_id=$1)", [owner.userId]);
    expect((await hostOf(turn).run("x = 1", { step: 2 })).result.status).toBe("ok");
  });

  it("keeps a reply within its number of cells and its machine time", async () => {
    const turn = await suite.turn();
    const host = hostOf(turn);
    await host.run("x = 1");
    await db().query("UPDATE chat_python_cells SET elapsed_ms=$2 WHERE thread_id=$1", [turn.owner.threadId, (CELLS.turnSeconds - 3) * 1000]);
    expect((await host.run("x = 2", { step: 2 })).result.error).toContain("Python time");
    await db().query("UPDATE chat_python_cells SET elapsed_ms=0 WHERE thread_id=$1", [turn.owner.threadId]);
    await db().query(
      `INSERT INTO chat_python_cells(thread_id,run_id,turn_id,tool_call_id,logical_step,cell_index,input_digest,base_revision,seq,code,status)
       SELECT thread_id,run_id,turn_id,'x',n,0,repeat(md5(n::text),2),0,n,'x','ok' FROM chat_python_cells, generate_series(2,$2::integer) AS n WHERE thread_id=$1`,
      [turn.owner.threadId, CELLS.perTurn],
    );
    expect((await host.run("x = 2", { step: 99 })).result.error).toContain(String(CELLS.perTurn));
  });
});
