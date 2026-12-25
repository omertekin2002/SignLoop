import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { GUEST, GUEST_LIMITS, stageRequestSchema, type Attestation, type Receipt, type StageLine } from "./guest-protocol";
import { FAKE_IMAGE } from "./image";
import { WORKSPACE } from "./limits";
import { MachineError, type MachineProvider, type RunOptions, type WorkspaceMachine } from "./machine";
import { originOfWritten } from "./paths";
import { encodePng } from "./png";

// A machine without a machine: it answers root's programs the way the image does and understands a
// few fixed lines of code. It starts no Python. A line it does not know fails its cell. Tests only
// (switches.ts); a suite reaches into it through `fakeControl`.

type Table = { columns: string[]; rows: string[][] };
type Value = string | number | Table;
type FakeMachine = {
  name: string;
  expiresAt: number;
  epoch: number;
  values: Map<string, Value>;
  work: Map<string, Buffer>;
  /** The digests of the files a receipt or the host has named. */
  known: Map<string, string>;
  /** Everything outside /work: the inbox, the receipts and the outbox. */
  root: Map<string, Buffer>;
  ready: boolean;
  running: { cellId: string; stop: AbortController } | null;
};

type FakeControl = {
  machines: Map<string, FakeMachine>;
  /** Every machine ever created and every program run, in order. */
  log: { name: string; command: string; args: string[] }[];
  /** Awaited before a program runs. Throw to fail it, as a lost connection does. */
  before?: (command: string, name: string, args: string[]) => Promise<void> | void;
  /** Awaited after a program has done its work and before its caller hears of it. */
  after?: (command: string, name: string, args: string[]) => Promise<void> | void;
  /** What a machine says instead, in these fields. */
  attestation?: Partial<Attestation>;
  /** Every staged file is refused for this. */
  refuseStaged?: Extract<StageLine, { ok: false }>["failed"][number]["reason"];
  failCreate?: "busy" | "policy" | "failed";
  /** Changes a receipt before it is written, as a hostile or broken guest might. */
  forge?: (receipt: Receipt) => unknown;
  now: () => number;
};

// Next.js can load this module once per route, and they must all see the same machines.
const shared = globalThis as typeof globalThis & { signloopFakeMachines?: FakeControl };
export const fakeControl: FakeControl = (shared.signloopFakeMachines ??= {
  machines: new Map(),
  log: [],
  now: () => Date.now(),
});
export function resetFake() {
  for (const { running } of fakeControl.machines.values()) running?.stop.abort();
  fakeControl.machines.clear();
  fakeControl.log.length = 0;
  for (const key of ["before", "after", "attestation", "refuseStaged", "failCreate", "forge"] as const)
    delete fakeControl[key];
  fakeControl.now = () => Date.now();
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const TEXT = `"((?:[^"\\\\]|\\\\.)*)"`;
const textOf = (raw: string) => JSON.parse(`"${raw}"`) as string;
const STATEMENTS = {
  skip: /^(?:import [\w., ]+|from [\w.]+ import [\w, ]+|#.*|)$/,
  print: new RegExp(`^print\\(${TEXT}\\)$`),
  printMany: new RegExp(`^for i in range\\((\\d+)\\): print\\(${TEXT}\\)$`),
  printFile: new RegExp(`^print\\(Path\\(${TEXT}\\)\\.read_text\\(\\)\\)$`),
  warn: new RegExp(`^print\\(${TEXT}, file=sys\\.stderr\\)$`),
  write: new RegExp(`^Path\\(${TEXT}\\)\\.write_text\\(${TEXT}(?:, encoding="utf-8")?\\)$`),
  append: new RegExp(`^with open\\(${TEXT}, "a"\\) as f: f\\.write\\(${TEXT}\\)$`),
  writeBytes: new RegExp(`^Path\\(${TEXT}\\)\\.write_bytes\\(b${TEXT} \\* (\\d+)\\)$`),
  /** A whole file, which a test brings along. */
  writeWhole: new RegExp(`^Path\\(${TEXT}\\)\\.write_bytes\\(base64\\.b64decode\\("([A-Za-z0-9+/=]+)"\\)\\)$`),
  writeMany: new RegExp(`^for i in range\\((\\d+)\\): Path\\(f"([^"{]*)\\{i\\}([^"{]*)"\\)\\.write_text\\(str\\(i\\)\\)$`),
  remove: new RegExp(`^Path\\(${TEXT}\\)\\.unlink\\(\\)$`),
  readCsv: new RegExp(`^(\\w+) = pd\\.read_csv\\(${TEXT}\\)$`),
  number: /^(\w+) = (-?\d+)$/,
  add: /^(\w+) \+= (-?\d+)$/,
  sleep: /^time\.sleep\((\d+(?:\.\d+)?)\)$/,
  loop: /^while True: pass$/,
  exhaust: /^bytearray\(10\*\*11\)$/,
  raise: new RegExp(`^raise (\\w+)\\(${TEXT}\\)$`),
  bar: /^plt\.bar\((\w+)\.iloc\[:, 0\]\.astype\(str\), \w+\.iloc\[:, 1\]\)$/,
  title: /^plt\.title\(str\(\w+\.columns\[1\]\)\)$/,
  chartWithData: /^display\(plt\.gcf\(\), data=(\w+)\)$/,
  picture: /^display\(Image\.new\("RGB", \((\d+), (\d+)\)\)\)$/,
  value: /^(\w+)$/,
} as const;

class Raised extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
  }
}
class Ended extends Error {
  constructor(readonly outcome: "timeout" | "oom" | "interrupted") {
    super(outcome);
  }
}

const parseCsv = (text: string): Table => {
  const [columns = [], ...rows] = text.trim().split(/\r?\n/).map((line) => line.split(","));
  return { columns, rows };
};
const csv = ({ columns, rows }: Table) =>
  [columns, ...rows].map((row) => row.join(",")).join("\n") + "\n";

/** Bars on a white ground, with axes, so a screenshot shows a chart. */
function chart({ rows }: Table): Buffer {
  const values = rows.map((row) => Math.max(0, Number(row[1]) || 0));
  const most = Math.max(1, ...values);
  const [width, height, left, bottom, top] = [720, 420, 60, 370, 40];
  const slot = (width - left - 30) / Math.max(1, values.length);
  return encodePng(width, height, (x, y) => {
    if ((x === left && y >= top && y <= bottom) || (y === bottom && x >= left && x < width - 30))
      return [60, 60, 60];
    const index = Math.floor((x - left) / slot);
    const within = (x - left) % slot;
    if (
      index >= 0 && index < values.length && within > slot * 0.2 && within < slot * 0.8 &&
      y < bottom && y >= bottom - ((bottom - top) * values[index]!) / most
    )
      return [31, 119, 180];
    return y > top && y < bottom && x > left && (bottom - y) % 66 === 0 ? [225, 225, 225] : [255, 255, 255];
  });
}

/** Pixels that do not compress, as in a photograph. */
function noise(width: number, height: number): Buffer {
  let seed = 7;
  const next = () => (seed = (seed * 48_271) % 2_147_483_647) & 255;
  return encodePng(width, height, () => [next(), next(), next()]);
}

/** As many pages as the PDF has, each with grey lines where its text might be. */
async function fakePages(data: Buffer): Promise<{ total: number; pages: Buffer[] }> {
  const { PDFDocument } = await import("pdf-lib");
  const total = (await PDFDocument.load(data)).getPageCount();
  const page = encodePng(600, 848, (x, y) =>
    x > 60 && x < 540 && y > 70 && y < 780 && y % 28 < 9 && (x < 420 || y % 84 > 28) ? [120, 120, 120] : [255, 255, 255],
  );
  return { total, pages: Array.from({ length: Math.min(total, 20) }, () => page) };
}

async function runCell(
  machine: FakeMachine,
  cellId: string,
  code: string,
  wallMs: number,
  options: RunOptions,
  stop: AbortSignal,
): Promise<Receipt> {
  const startedAt = new Date();
  const { epoch, known } = machine;
  const displays: Receipt["reported"]["displays"] = [];
  let stdout = "";
  let stderr = "";
  let value: string | null = null;
  let error: Receipt["reported"]["error"] = null;
  let outcome: Receipt["observed"]["outcome"] = "exited";
  let replaced = false;
  let charted: Table | null = null;
  const show = (text: string) => {
    stdout += text;
    options.onStdout?.(text);
  };
  const at = (raw: string) => {
    const path = textOf(raw).replace(/^\/work\//, "");
    return path;
  };
  const read = (raw: string) => {
    const data = machine.work.get(at(raw));
    if (!data) throw new Raised("FileNotFoundError", `No such file or directory: '${textOf(raw)}'`);
    return data;
  };
  const save = (raw: string, data: Buffer) => {
    const path = at(raw);
    if (/^(?:uploads|contracts|sources)\//.test(path))
      throw new Raised("PermissionError", `Read-only: '${textOf(raw)}'`);
    machine.work.set(path, data);
  };
  const wait = async (ms: number) => {
    try {
      await delay(Math.min(ms, wallMs), undefined, { signal: stop });
    } catch {
      throw new Ended("interrupted");
    }
    if (ms > wallMs) throw new Ended("timeout");
  };
  const table = (name: string) => {
    const found = machine.values.get(name);
    if (typeof found !== "object") throw new Raised("NameError", `name '${name}' is not defined`);
    return found;
  };
  const drawing = (source: Table, data?: Table) => {
    const base = `.display/${cellId}/${displays.length + 1}`;
    machine.work.set(`${base}.png`, chart(source));
    if (data) machine.work.set(`${base}.csv`, Buffer.from(csv(data)));
    displays.push({ kind: "image", path: `${base}.png` });
  };
  try {
    // The server's own code (turn-files/render.ts), in place of which this draws blank pages.
    const drawn = code.startsWith("# SignLoop preview: pdf") ? await fakePages(machine.work.get("uploads/preview.pdf")!) : null;
    if (drawn) {
      drawn.pages.forEach((page, n) => machine.work.set(`pages/${n + 1}.png`, page));
      show(`${drawn.total}\n`);
    }
    const lines = drawn ? [] : code.split("\n").map((line) => line.trim());
    for (const [index, line] of lines.entries()) {
      const [kind, match] =
        Object.entries(STATEMENTS)
          .map(([name, pattern]) => [name as keyof typeof STATEMENTS, pattern.exec(line)] as const)
          .find(([, found]) => found) ?? [];
      const [, a = "", b = "", c = ""] = match ?? [];
      switch (kind) {
        case "skip":
        case "title":
          break;
        case "print":
          show(textOf(a) + "\n");
          break;
        case "printMany":
          for (let i = 0; i < Number(a); i += 1) show(textOf(b) + "\n");
          break;
        case "printFile":
          show(read(a).toString("utf8") + "\n");
          break;
        case "warn":
          stderr += textOf(a) + "\n";
          options.onStderr?.(textOf(a) + "\n");
          break;
        case "write":
          save(a, Buffer.from(textOf(b)));
          break;
        case "append":
          save(a, Buffer.concat([machine.work.get(at(a)) ?? Buffer.alloc(0), Buffer.from(textOf(b))]));
          break;
        case "writeBytes":
          save(a, Buffer.alloc(textOf(b).length * Number(c), textOf(b)));
          break;
        case "writeWhole":
          save(a, Buffer.from(b, "base64"));
          break;
        case "writeMany":
          for (let i = 0; i < Number(a); i += 1) machine.work.set(`${b}${i}${c}`, Buffer.from(String(i)));
          break;
        case "remove":
          read(a);
          machine.work.delete(at(a));
          break;
        case "readCsv":
          machine.values.set(a, parseCsv(read(b).toString("utf8")));
          break;
        case "number":
          machine.values.set(a, Number(b));
          break;
        case "add": {
          const now = machine.values.get(a);
          if (typeof now !== "number") throw new Raised("NameError", `name '${a}' is not defined`);
          machine.values.set(a, now + Number(b));
          break;
        }
        case "sleep":
          await wait(Number(a) * 1000);
          break;
        case "loop":
          await wait(Infinity);
          break;
        case "exhaust":
          throw new Ended("oom");
        case "raise":
          throw new Raised(a, textOf(b));
        case "bar":
          charted = table(a);
          break;
        case "chartWithData":
          drawing(charted ?? table(a), table(a));
          charted = null;
          break;
        case "picture": {
          const path = `.display/${cellId}/${displays.length + 1}.png`;
          machine.work.set(path, noise(Number(a), Number(b)));
          displays.push({ kind: "image", path });
          break;
        }
        case "value": {
          const found = machine.values.get(a);
          if (found === undefined) throw new Raised("NameError", `name '${a}' is not defined`);
          if (index !== lines.length - 1) break;
          if (typeof found !== "object") value = String(found);
          else {
            if (charted) drawing(charted);
            charted = null;
            const path = `.display/${cellId}/${displays.length + 1}.csv`;
            machine.work.set(path, Buffer.from(csv(found)));
            displays.push({
              kind: "table",
              path,
              columns: found.columns.slice(0, 30),
              rows: found.rows.slice(0, 50).map((row) => row.slice(0, 30)),
              totalRows: found.rows.length,
              truncated: found.rows.length > 50 || found.columns.length > 30,
            });
          }
          break;
        }
        default:
          throw new Raised("FakeMachineError", `The fake machine does not know this line: ${line}`);
      }
    }
    if (charted) drawing(charted);
  } catch (caught) {
    if (caught instanceof Ended) {
      ({ outcome } = caught);
      if (outcome === "oom" || (outcome === "timeout" && /while True/.test(code))) {
        // Nothing of the old process is left.
        replaced = true;
        machine.epoch += 1;
        machine.values.clear();
      }
      error = { name: outcome === "oom" ? "PythonStopped" : "KeyboardInterrupt", message: "", traceback: "KeyboardInterrupt" };
    } else if (caught instanceof Raised)
      error = {
        name: caught.kind,
        message: caught.message,
        traceback: `Traceback (most recent call last):\n  File "<cell>", line 1\n${caught.kind}: ${caught.message}`,
      };
    else throw caught;
  }
  if (stdout || stderr) machine.work.set(`.logs/${cellId}.txt`, Buffer.from(stdout + stderr));
  const files: Receipt["observed"]["files"] = [];
  const unsynced: Receipt["observed"]["unsynced"] = [];
  for (const [path, data] of machine.work) {
    if (!originOfWritten(path)) continue;
    const digest = sha256(data);
    if (known.get(path) === digest) continue;
    if (data.length > GUEST_LIMITS.fileBytes || files.length === GUEST_LIMITS.cellFiles) {
      unsynced.push({ path, size: data.length, reason: data.length > GUEST_LIMITS.fileBytes ? "too_large" : "too_many" });
      continue;
    }
    const outbox = `${GUEST.outbox}/${randomUUID().replaceAll("-", "")}`;
    machine.root.set(outbox, Buffer.from(data));
    files.push({ path, size: data.length, sha256: digest, outbox, change: known.has(path) ? "modified" : "added" });
    known.set(path, digest);
  }
  const removed = [...known.keys()].filter((path) => !machine.work.has(path)).slice(0, GUEST_LIMITS.removed);
  for (const path of removed) known.delete(path);
  const finishedAt = new Date();
  const cut = (text: string, bytes: number) => Buffer.from(text).subarray(0, bytes).toString("utf8").replace(/\ufffd$/, "");
  return {
    v: 1,
    cellId,
    epoch,
    observed: {
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      wallMs: finishedAt.getTime() - startedAt.getTime(),
      cpuMs: 20,
      peakMemoryBytes: 64 * 1024 * 1024,
      outcome,
      kernelReplaced: replaced,
      files,
      removed,
      unsynced: unsynced.slice(0, GUEST_LIMITS.unsynced),
      unsyncedCount: unsynced.length,
    },
    reported: { status: error ? "error" : "ok", stdout: cut(stdout, GUEST_LIMITS.stdoutBytes), stderr: cut(stderr, GUEST_LIMITS.stderrBytes), value, error, displays },
  };
}

async function program(machine: FakeMachine, command: string, args: string[], options: RunOptions) {
  const print = (value: unknown) => {
    const text = (typeof value === "string" ? value : JSON.stringify(value)) + "\n";
    options.onStdout?.(text);
    return { exitCode: 0, tail: text };
  };
  switch (command) {
    case GUEST.init:
      machine.ready = true;
      return print({ ok: true, attestation: { ...FAKE_IMAGE.attestation, machine: { memoryMaxBytes: 3 * 1024 ** 3 }, ...fakeControl.attestation } });
    case GUEST.stage: {
      const request = stageRequestSchema.parse(JSON.parse(machine.root.get(`${GUEST.inbox}/stage.json`)!.toString()));
      const failed: Extract<StageLine, { ok: false }>["failed"] = [];
      for (const path of request.resend) machine.known.delete(path);
      for (const path of request.remove) {
        machine.work.delete(path);
        machine.known.delete(path);
      }
      for (const file of request.files) {
        const data = machine.root.get(file.staged);
        if (fakeControl.refuseStaged) failed.push({ path: file.path, reason: fakeControl.refuseStaged });
        else if (!data || sha256(data) !== file.sha256) failed.push({ path: file.path, reason: "digest" });
        else {
          machine.work.set(file.path, Buffer.from(data));
          if (originOfWritten(file.path)) machine.known.set(file.path, file.sha256);
        }
        machine.root.delete(file.staged);
      }
      return print(failed.length ? { ok: false, failed } : { ok: true });
    }
    case GUEST.interrupt: {
      const [cellId, epoch] = args;
      const { running } = machine;
      const receipt = () => machine.root.get(`${GUEST.receipts}/${cellId}.json`);
      if (running?.cellId === cellId && machine.epoch >= Number(epoch)) {
        running!.stop.abort();
        for (let wait = 0; wait < 200 && !receipt(); wait += 1) await delay(5);
      }
      const data = receipt();
      return print(data ? { ok: true, receipt: sha256(data) } : { ok: false, reason: "not_running" });
    }
    case GUEST.cell: {
      const [cellId, wall] = args as [string, string];
      const path = `${GUEST.receipts}/${cellId}.json`;
      if (!machine.root.has(path)) {
        const code = machine.root.get(`${GUEST.inbox}/${cellId}.py`)!.toString("utf8");
        const stop = new AbortController();
        machine.running = { cellId, stop };
        const receipt = await runCell(machine, cellId, code, Number(wall), options, stop.signal);
        machine.running = null;
        machine.root.set(path, Buffer.from(JSON.stringify(fakeControl.forge?.(receipt) ?? receipt)));
      }
      return print(`SL-RECEIPT ${sha256(machine.root.get(path)!)}`);
    }
    default:
      return { exitCode: 127, tail: "" };
  }
}

const alive = (name: string) => {
  const machine = fakeControl.machines.get(name);
  return machine && machine.expiresAt > fakeControl.now() ? machine : null;
};

function open(name: string): WorkspaceMachine {
  const live = () => {
    const machine = alive(name);
    if (!machine) throw new MachineError("failed");
    return machine;
  };
  return {
    name,
    expiresAt: () => live().expiresAt,
    async extend(ms) {
      live().expiresAt += ms;
    },
    async writeFiles(files, signal) {
      signal.throwIfAborted();
      for (const { path, content } of files) live().root.set(path, Buffer.from(content));
    },
    async readFile(path, limit) {
      const data = live().root.get(path);
      if (data && data.length > limit) throw new MachineError("too_large");
      return data ? Buffer.from(data) : null;
    },
    async run(command, args, options) {
      options.signal.throwIfAborted();
      await fakeControl.before?.(command, name, args);
      const machine = live();
      fakeControl.log.push({ name, command, args });
      // As with the real service, giving up on the answer does not reach a cell that runs.
      const result = await Promise.race([
        program(machine, command, args, options),
        new Promise<never>((_resolve, reject) => {
          const abort = () => reject(options.signal.reason);
          if (options.signal.aborted) abort();
          else options.signal.addEventListener("abort", abort, { once: true });
        }),
      ]);
      live();
      await fakeControl.after?.(command, name, args);
      return result;
    },
  };
}

export const fakeProvider: MachineProvider = {
  async create(name, signal) {
    signal.throwIfAborted();
    fakeControl.log.push({ name, command: "create", args: [] });
    await fakeControl.before?.("create", name, []);
    if (fakeControl.failCreate) throw new MachineError(fakeControl.failCreate);
    fakeControl.machines.set(name, {
      name,
      expiresAt: fakeControl.now() + WORKSPACE.idleMs,
      epoch: 1,
      values: new Map(),
      work: new Map(),
      known: new Map(),
      root: new Map(),
      ready: false,
      running: null,
    });
    await fakeControl.after?.("create", name, []);
    return open(name);
  },
  async attach(name) {
    await fakeControl.before?.("attach", name, []);
    return alive(name) ? open(name) : "gone";
  },
  async remove(name, acceptAbsent) {
    fakeControl.log.push({ name, command: "remove", args: [] });
    await fakeControl.before?.("remove", name, []);
    const machine = fakeControl.machines.get(name);
    machine?.running?.stop.abort();
    return fakeControl.machines.delete(name) || acceptAbsent;
  },
};
