// Explicit opt-in only (SIGNLOOP_LIVE_SANDBOX_TRIAL=workspace). The server's own path for a Python
// cell, on real Vercel Sandboxes: cell.ts and session.ts with a disposable PostgreSQL, the pushed
// image, and the private store. Synthetic data; no model and no owner's file.
//
// With the four R2_* variables set, files go to the real bucket under a random test-… prefix, which is
// emptied afterwards; otherwise they stay in memory. Tests can be run alone with -t. Every machine is
// deleted, and its absence confirmed by a lookup.
import { database, db, setupTaskDatabase } from "@/lib/chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { APIError, Sandbox } from "@vercel/sandbox";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { currentFiles, readWorkspaceFile } from "@/lib/python-workspace/files";
import { GUEST } from "@/lib/python-workspace/guest-protocol";
import { interruptCell } from "@/lib/python-workspace/interrupt";
import { WORKSPACE } from "@/lib/python-workspace/limits";
import type {
  MachineProvider,
  WorkspaceMachine,
} from "@/lib/python-workspace/machine";
import { digestOf } from "@/lib/python-workspace/store";
import {
  cellsOf,
  endTurn,
  filesOf,
  hostOf,
  nextHost,
  python,
  sessionsOf,
  workspaceSuite,
  type LiveTurn,
} from "@/lib/python-workspace/test-workspace";

const live = vi.hoisted(() => ({
  /** Awaited around root's programs, so that a test can lose the connection. */
  before: undefined as ((command: string) => Promise<void> | void) | undefined,
  after: undefined as ((command: string) => Promise<void> | void) | undefined,
  calls: [] as { command: string; ms: number }[],
  keys: new Set<string>(),
  prefix: "test-" + crypto.randomUUID() + "/",
}));

vi.mock("@/lib/python-workspace/machine", async (original) => {
  const actual =
    await original<typeof import("@/lib/python-workspace/machine")>();
  const timed = async <T>(command: string, act: () => Promise<T>) => {
    const started = Date.now();
    try {
      return await act();
    } finally {
      live.calls.push({ command, ms: Date.now() - started });
    }
  };
  const wrap = (machine: WorkspaceMachine): WorkspaceMachine => ({
    ...machine,
    extend: (...args) => timed("extend", () => machine.extend(...args)),
    writeFiles: (...args) => timed("write", () => machine.writeFiles(...args)),
    readFile: (...args) => timed("read", () => machine.readFile(...args)),
    async run(command, args, options) {
      await live.before?.(command);
      const result = await timed(command, () =>
        machine.run(command, args, options),
      );
      await live.after?.(command);
      return result;
    },
  });
  return {
    ...actual,
    async workspaceMachines(): Promise<MachineProvider> {
      const provider = await actual.workspaceMachines();
      return {
        ...provider,
        create: async (...args) =>
          wrap(await timed("create", () => provider.create(...args))),
        attach: async (...args) => {
          const found = await timed("attach", () => provider.attach(...args));
          return typeof found === "string" ? found : wrap(found);
        },
      };
    },
  };
});

vi.mock("@/lib/python-workspace/store", async (original) => {
  const actual =
    await original<typeof import("@/lib/python-workspace/store")>();
  const settings = actual.r2Settings();
  const store = settings
    ? actual.r2Store(settings, live.prefix)
    : actual.memoryStore();
  return {
    ...actual,
    workspaceStore: () => ({
      ...store,
      put: (key: string, ...rest: [Buffer, AbortSignal?]) => {
        live.keys.add(key);
        return store.put(key, ...rest);
      },
    }),
  };
});

const LIMIT = 18;
const names = new Set<string>();
const gone = new Set<string>();
const report: Record<string, unknown> = {};

const lookup = (name: string) =>
  Sandbox.get({ name, resume: false }).then(
    () => 200,
    (error: unknown) => (error instanceof APIError ? error.response.status : 0),
  );

async function removeMachines() {
  const { removeWorkspaceMachine } =
    await import("@/lib/python-workspace/machine");
  for (const name of names) {
    if (gone.has(name)) continue;
    await removeWorkspaceMachine(name, false);
    for (let i = 0; i < 20 && !gone.has(name); i++) {
      if ((await lookup(name)) === 404) gone.add(name);
      else await sleep(1_500);
    }
  }
}

const percentiles = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (share: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)];
  return {
    samples: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    max: sorted.at(-1),
  };
};

database("the Python workspace on real machines", () => {
  setupTaskDatabase();
  const suite = workspaceSuite({ real: true });

  beforeEach(() => {
    for (const name of ["BLOB_READ_WRITE_TOKEN", "VERCEL_ENV"])
      if (process.env[name]) throw Error(`Run this without ${name}`);
    // The stand-in's guard is off, so nothing may look like a deployment's database either.
    vi.stubEnv("POSTGRES_URL", "");
    live.before = live.after = undefined;
    const create = Sandbox.create.bind(Sandbox);
    vi.spyOn(Sandbox, "create").mockImplementation((async (
      params: Parameters<typeof Sandbox.create>[0],
    ) => {
      if (names.size >= LIMIT) throw Error("The trial's machines are used up");
      names.add((params as { name: string }).name);
      return create(params);
    }) as never);
  });
  afterEach(removeMachines, 120_000);
  afterAll(async () => {
    await removeMachines();
    const { r2Settings, workspaceStore } =
      await import("@/lib/python-workspace/store");
    const store = workspaceStore()!;
    for (const key of live.keys) await store.delete(key);
    let left = 0;
    for (const key of live.keys) if (await store.get(key)) left += 1;
    console.info(
      JSON.stringify({
        machines: names.size,
        removed: gone.size,
        store: r2Settings() ? "r2" : "memory",
        objects: live.keys.size,
        objectsLeft: left,
        ...report,
      }),
    );
    expect([names.size, left]).toEqual([gone.size, 0]);
  }, 120_000);

  /** A turn that stays this host's for as long as the test takes. */
  const turnOf = async (of?: LiveTurn) => {
    const turn = await suite.turn(of?.owner);
    await db().query(
      "UPDATE chat_runs SET lease_until=clock_timestamp()+interval '1 hour' WHERE id=$1",
      [turn.lease.id],
    );
    return turn;
  };
  const next = async (turn: LiveTurn) => {
    const taken = await nextHost(turn);
    await db().query(
      "UPDATE chat_runs SET lease_until=clock_timestamp()+interval '1 hour' WHERE id=$1",
      [turn.lease.id],
    );
    return taken;
  };
  const pathOf = async (turn: LiveTurn, path: string) =>
    (await currentFiles(turn.owner.threadId)).find(
      (file) => file.path === path,
    )!;
  const bytesOf = async (turn: LiveTurn, path: string) =>
    (await readWorkspaceFile((await pathOf(turn, path)).id))!;

  it(
    "keeps variables, reads an upload, and brings a chart, its values and a table back byte for byte",
    { timeout: 180_000 },
    async () => {
      const turn = await turnOf();
      const host = hostOf(turn);
      const upload = randomUUID();
      const text =
        "ay,tutar\nOcak,1250.5\nŞubat,-99.25\n" +
        Array.from({ length: 70 }, (_, n) => `Ay ${n},${n}.5\n`).join("");
      await db().query(
        "INSERT INTO chat_files(id,thread_id,filename,media_type,file_data,text_content) VALUES ($1,$2,'Ödemeler.csv','text/csv',$3,$4)",
        [upload, turn.owner.threadId, Buffer.from(text), text],
      );
      await host.run("total = 40");
      await host.run("total += 1", { step: 2 });
      expect(
        (await host.run("total + 1", { step: 3 })).result.result,
      ).toContain("\n42\n");

      const { result } = await host.run(
        python(
          `import hashlib, pandas as pd, matplotlib.pyplot as plt
data = pd.read_csv('/work/uploads/${upload}.csv')
plt.bar(data.iloc[:2, 0], data.iloc[:2, 1])
display(plt.gcf(), data=data)
display(data)
for n in ('1.png', '1.csv', '2.csv'): print(n, hashlib.sha256(open(f'/work/.display/c4/{n}', 'rb').read()).hexdigest())`,
          { timeoutSeconds: 60 },
        ),
        { step: 4 },
      );
      expect(result.status, JSON.stringify(result)).toBe("ok");
      expect(result.displays).toEqual([
        expect.stringMatching(/^fig:4-1 chart \d+×\d+, shown/),
        "tbl:4-2 table 72×2, shown to the user",
      ]);
      for (const n of ["1.png", "1.csv", "2.csv"]) {
        const bytes = await bytesOf(turn, `.display/c4/${n}`);
        expect(result.stdout, n).toContain(`${n} ${digestOf(bytes)}`);
        if (n.endsWith("csv")) expect(bytes.toString()).toBe(text);
      }
      const chart = await pathOf(turn, ".display/c4/1.png");
      expect(
        (await filesOf(turn.owner.threadId)).find(({ id }) => id === chart.id),
      ).toMatchObject({ display_ok: true, media_type: "image/png" });
      expect(await sessionsOf(turn.owner.threadId)).toHaveLength(1);
    },
  );

  it(
    "keeps its variables over a time limit and Stop cell, and only then loses them to memory",
    { timeout: 240_000 },
    async () => {
      const turn = await turnOf();
      const host = hostOf(turn);
      await host.run("kept = 41\nopen('/work/before.txt', 'w').write('saved')");
      const late = await host.run(
        python("import time\nwhile True: time.sleep(0.01)", {
          timeoutSeconds: 2,
        }),
        { step: 2 },
      );
      expect(late.result).toMatchObject({ status: "timeout" });
      expect((await host.run("kept + 1", { step: 3 })).result.result).toContain(
        "\n42\n",
      );

      const press = async (step: number, code: string, waitMs: number) => {
        const callId = "call_" + randomUUID();
        const running = host.run(code, { step, callId });
        await vi.waitFor(
          async () =>
            expect((await cellsOf(turn.owner.threadId)).at(-1)).toMatchObject({
              seq: step,
              status: "running",
            }),
          { timeout: 20_000, interval: 20 },
        );
        await sleep(waitMs);
        const at = Date.now();
        const pressed = await interruptCell(turn.owner, turn.lease.id, callId);
        const { result } = await running;
        return { pressed, result, ms: Date.now() - at };
      };
      const loop = "import time\nwhile True: time.sleep(0.01)";
      const stopped = await press(4, loop, 3_000);
      expect(stopped).toMatchObject({
        pressed: true,
        result: { status: "interrupted" },
      });
      // Pressed at once, before the machine has even been given the code.
      const early = await press(5, loop, 0);
      expect(early).toMatchObject({
        pressed: true,
        result: { status: "interrupted" },
      });
      expect((await host.run("kept + 1", { step: 6 })).result.result).toContain(
        "\n42\n",
      );

      const child = await host.run(
        `import subprocess, sys
subprocess.run([sys.executable, '-c', 'b = []\\nwhile True: b.append(b"x" * 2**24)']).returncode`,
        { step: 7 },
      );
      expect(child.result).toMatchObject({ status: "error" });
      expect(child.result.error).toContain("still there");
      expect((await host.run("kept + 1", { step: 8 })).result.result).toContain(
        "\n42\n",
      );

      const memory = await host.run(
        "blocks = []\nwhile True: blocks.append(bytearray(b'x' * 2**24))",
        { step: 9 },
      );
      expect(memory.result).toMatchObject({ status: "restarted" });
      expect(memory.result.error).toContain("memory");
      const after = await host.run(
        "open('/work/before.txt').read() + str('kept' in globals())",
        { step: 10 },
      );
      expect(after.result).toMatchObject({
        status: "ok",
        sessionRestarted: true,
      });
      expect(after.result.result).toContain("savedFalse");
      // The new Python can be stopped as well, although its number has changed.
      expect((await press(11, loop, 2_000)).result).toMatchObject({
        status: "interrupted",
      });

      // Code that does not stop is ended, still in time to be saved.
      const stubborn = await press(
        12,
        "while True:\n  try:\n    while True: pass\n  except BaseException: pass",
        2_000,
      );
      expect(stubborn.result).toMatchObject({ status: "restarted" });
      report.stopMs = {
        running: stopped.ms,
        atOnce: early.ms,
        stubborn: stubborn.ms,
      };
      expect(await sessionsOf(turn.owner.threadId)).toMatchObject([
        { state: "ready", kernel_epoch: 3 },
      ]);
    },
  );

  it(
    "saves what a stopped reply's cell did, and converts Office files",
    { timeout: 240_000 },
    async () => {
      const turn = await turnOf();
      const host = hostOf(turn);
      const { result } = await host.run(
        python(
          `import docx, subprocess
from openpyxl import Workbook
from pptx import Presentation
line = 'Sözleşme ücreti 1.250,50 TL'
d = docx.Document(); d.add_paragraph(line); d.save('/work/outputs/a.docx')
w = Workbook(); w.active['A1'] = line; w.save('/work/outputs/b.xlsx')
p = Presentation(); s = p.slides.add_slide(p.slide_layouts[5]); s.shapes.title.text = line; p.save('/work/outputs/c.pptx')
subprocess.run(['soffice', '--convert-to', 'pdf', '--outdir', '/work/outputs', '/work/outputs/a.docx', '/work/outputs/b.xlsx', '/work/outputs/c.pptx'], check=True)
all(line in subprocess.run(['pdftotext', f'/work/outputs/{n}.pdf', '-'], capture_output=True, text=True).stdout for n in 'abc')`,
          { timeoutSeconds: 90 },
        ),
      );
      expect(result.status, JSON.stringify(result)).toBe("ok");
      expect(result.result).toContain("\nTrue\n");
      for (const name of ["a", "b", "c"])
        expect(
          (await bytesOf(turn, `outputs/${name}.pdf`))
            .subarray(0, 5)
            .toString(),
        ).toBe("%PDF-");

      const stop = new AbortController();
      const cell = host.run(
        "import os, time\nopen('/work/half.txt', 'w').write('kept')\nos.symlink('/etc/passwd', '/work/outputs/link')\ntime.sleep(60)",
        { step: 2, signal: stop.signal },
      );
      await vi.waitFor(
        async () =>
          expect((await cellsOf(turn.owner.threadId)).at(-1)).toMatchObject({
            seq: 2,
            status: "running",
          }),
        { timeout: 20_000 },
      );
      await sleep(3_000);
      await endTurn(turn);
      stop.abort();
      await cell.catch(() => {});
      expect((await cellsOf(turn.owner.threadId)).at(-1)).toMatchObject({
        status: "interrupted",
      });
      expect((await bytesOf(turn, "half.txt")).toString()).toBe("kept");
      // The chat's next reply goes on with the same machine.
      const following = hostOf(await turnOf(turn));
      expect((await following.run("line")).result.result).toContain("Sözleşme");
      const link = await following.run("open('/work/x', 'w').write('x')", {
        step: 2,
      });
      expect(link.result.note).toContain("outputs/link is a link");
      expect(await sessionsOf(turn.owner.threadId)).toHaveLength(1);
    },
  );

  it(
    "brings files back on a new machine after one was removed, and replaces one that is too old",
    { timeout: 240_000 },
    async () => {
      const turn = await turnOf();
      const host = hostOf(turn);
      await host.run(
        "x = 1\nopen('/work/outputs/Şirket özeti.txt', 'w').write('ğüşöçİ')\nopen('/work/big.bin', 'wb').write(bytes(range(256)) * 1000)\nopen('/work/scratch/no.txt', 'w').write('x')",
      );
      const [first] = await sessionsOf(turn.owner.threadId);
      const { removeWorkspaceMachine } =
        await import("@/lib/python-workspace/machine");
      expect(await removeWorkspaceMachine(first!.name, false)).toBe(true);
      const check =
        "import hashlib, os\n[open('/work/outputs/Şirket özeti.txt').read(), hashlib.sha256(open('/work/big.bin', 'rb').read()).hexdigest(), os.listdir('/work/scratch'), 'x' in globals()]";
      const big = digestOf(await bytesOf(turn, "big.bin"));
      const back = await host.run(check, { step: 2 });
      expect(back.result).toMatchObject({
        status: "ok",
        sessionRestarted: true,
      });
      expect(back.result.result).toContain(`['ğüşöçİ', '${big}', [], False]`);
      // Restored files are not changes of the cell.
      expect(back.result.files).toBeUndefined();

      await db().query(
        "UPDATE chat_sandbox_sessions SET created_at=clock_timestamp()-interval '39 minutes 30 seconds' WHERE thread_id=$1 AND state='ready'",
        [turn.owner.threadId],
      );
      expect((await host.run(check, { step: 3 })).result.result).toContain(big);
      expect(
        (await sessionsOf(turn.owner.threadId)).map(
          ({ state, stop_reason }) => [state, stop_reason],
        ),
      ).toEqual([
        ["gone", "idle"],
        ["gone", "recycled"],
        ["ready", null],
      ]);
    },
  );

  it(
    "takes a finished cell from its receipt after a lost host, and gives an uncertain machine up",
    { timeout: 240_000 },
    async () => {
      const turn = await turnOf();
      const append = "open('/work/log.txt', 'a').write('one')";
      let lost = false;
      live.after = async (command) => {
        if (command !== GUEST.cell || lost) return;
        lost = true;
        await new Promise(() => {});
      };
      void hostOf(turn)
        .run(append)
        .catch(() => {});
      await vi.waitFor(() => expect(lost).toBe(true), { timeout: 40_000 });
      live.after = undefined;
      const second = await next(turn);
      const host = hostOf(second);
      expect((await host.run(append)).result).toMatchObject({
        cell: 1,
        status: "ok",
      });
      expect(
        (await host.run("open('/work/log.txt').read()", { step: 2 })).result
          .result,
      ).toContain("'one'");
      expect(await sessionsOf(turn.owner.threadId)).toHaveLength(1);

      // This time the host is lost while the code runs.
      const slow =
        "import time\nopen('/work/log.txt', 'a').write('two')\ntime.sleep(45)";
      const outcome = host.run(slow, { step: 3 }).then(
        () => "answered",
        () => "failed",
      );
      await vi.waitFor(
        async () =>
          expect((await cellsOf(turn.owner.threadId)).at(-1)).toMatchObject({
            seq: 3,
            status: "running",
          }),
        { timeout: 20_000 },
      );
      await sleep(3_000);
      const third = hostOf(await next(second));
      const again = await third.run(slow, { step: 3 });
      expect(again.result).toMatchObject({
        cell: 3,
        status: "unknown",
        sessionRestarted: true,
      });
      const after = await third.run("open('/work/log.txt').read()", {
        step: 4,
      });
      // As it was saved before the uncertain cell, on another machine.
      expect(after.result.result).toContain("'one'");
      expect(
        (await sessionsOf(turn.owner.threadId)).map(
          ({ state, stop_reason }) => [state, stop_reason],
        ),
      ).toEqual([
        ["gone", "uncertain"],
        ["ready", null],
      ]);
      // The lost host comes back to a session that is no longer its own, and saves nothing.
      await outcome;
      expect((await bytesOf(turn, "log.txt")).toString()).toBe("one");
      expect(await cellsOf(turn.owner.threadId)).toHaveLength(4);
    },
  );

  it(
    "finishes a cell of 200 seconds within the limits around it",
    { timeout: 330_000 },
    async () => {
      const turn = await turnOf();
      const started = Date.now();
      const { result } = await hostOf(turn).run(
        python(
          "import time\nfor n in range(197):\n  time.sleep(1)\n  if n % 50 == 0: print(n)\nopen('/work/end.txt', 'w').write('done')",
          { timeoutSeconds: 200 },
        ),
        { deadlineAt: started + 290_000 },
      );
      expect(result).toMatchObject({ status: "ok" });
      expect((await bytesOf(turn, "end.txt")).toString()).toBe("done");
      const { rows } = await db().query<{ left: number }>(
        "SELECT extract(epoch FROM due_at-clock_timestamp())::float8 AS left FROM chat_sandbox_cleanup WHERE thread_id=$1",
        [turn.owner.threadId],
      );
      report.longCell = {
        ms: Date.now() - started,
        reportedMs: result.elapsedMs,
        cleanupDueInSeconds: Math.round(rows[0]!.left),
      };
    },
  );

  it(
    "ends an idle machine by itself, and starts the next cell on a new one",
    { timeout: 600_000 },
    async () => {
      const turn = await turnOf();
      const host = hostOf(turn);
      await host.run(
        python("x = 1\nopen('/work/kept.txt', 'w').write('kept')", {
          timeoutSeconds: 1,
        }),
      );
      const [session] = await sessionsOf(turn.owner.threadId);
      const idleFrom = Date.now();
      let status = "running";
      while (
        status === "running" &&
        Date.now() - idleFrom < WORKSPACE.idleMs + 90_000
      ) {
        await sleep(5_000);
        const found = await Sandbox.get({ name: session!.name, resume: false });
        try {
          status = found.currentSession().status;
        } catch {
          status = "none";
        }
        if (status === "stopping") status = "running";
      }
      report.idleEndMs = Date.now() - idleFrom;
      expect(status).not.toBe("running");
      const back = await host.run(
        "open('/work/kept.txt').read() + str('x' in globals())",
        { step: 2 },
      );
      expect(back.result).toMatchObject({
        status: "ok",
        sessionRestarted: true,
      });
      expect(back.result.result).toContain("keptFalse");
      expect(
        (await sessionsOf(turn.owner.threadId)).map(
          ({ stop_reason }) => stop_reason,
        ),
      ).toEqual(["idle", null]);
    },
  );

  it("measures first and later cells", { timeout: 340_000 }, async () => {
    const cold: number[] = [];
    let last: LiveTurn | undefined;
    for (let n = 0; n < 5; n++) {
      await removeMachines();
      last = await turnOf();
      const started = Date.now();
      const { result } = await hostOf(last).run("1 + 1");
      cold.push(Date.now() - started);
      expect(result.result).toContain("\n2\n");
    }
    const host = hostOf(last!);
    live.calls.length = 0;
    const warm: number[] = [];
    for (let step = 2; step < 42; step++) {
      const started = Date.now();
      await host.run("None", { step });
      warm.push(Date.now() - started);
    }
    const parts: Record<string, number[]> = {};
    for (const { command, ms } of live.calls)
      (parts[command.split("/").at(-1)!] ??= []).push(ms);
    report.coldFirstCellMs = { ...percentiles(cold), all: cold };
    report.warmCellMs = percentiles(warm);
    report.warmParts = Object.fromEntries(
      Object.entries(parts).map(([part, values]) => [
        part,
        percentiles(values).p50,
      ]),
    );
  });
});
