// Explicit opt-in only (SIGNLOOP_LIVE_SANDBOX_TRIAL=manifest). Real Vercel Sandboxes from the
// pushed Python image (sandbox-image/release.json), started and driven only through the guest
// protocol, as the server does it. Synthetic data; no model, database or owner file.
//
// Two machines, one after the other: one for the provider's policy, the attestation and the
// protocol through the SDK, and one that runs the whole image test (sandbox-image/tests) on the
// real kernel. SANDBOX_IMAGE_COLD_STARTS=<1-8> adds that many more, to measure cold starts. Every
// machine is deleted, and its absence confirmed by a lookup.
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { APIError, Sandbox, type Session } from "@vercel/sandbox";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  GUEST,
  initLineSchema,
  interruptLineSchema,
  RECEIPT_MAX_BYTES,
  receiptDigest,
  receiptSchema,
  stageLineSchema,
  type Receipt,
  type StageRequest,
} from "@/lib/python-workspace/guest-protocol";
import {
  attestationProblems,
  SANDBOX_IMAGE,
} from "@/lib/python-workspace/manifest";
import { WORKSPACE } from "@/lib/python-workspace/limits";
import {
  WORKSPACE_REGION,
  workspacePolicyHolds,
} from "@/lib/python-workspace/machine";

// eslint-disable-next-line turbo/no-undeclared-env-vars -- CLI opt-in only, never part of a Turbo task.
const COLD_STARTS = Number(process.env.SANDBOX_IMAGE_COLD_STARTS ?? 0);
const WARM_CELLS = 60;

const machines: {
  name: string;
  machine?: Sandbox;
  startedAt: number;
  removed: boolean;
}[] = [];
const report: Record<string, unknown> = {};
const sha256 = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");

beforeAll(() => {
  if (!Number.isInteger(COLD_STARTS) || COLD_STARTS < 0 || COLD_STARTS > 8)
    throw Error("SANDBOX_IMAGE_COLD_STARTS must be 0 to 8");
  for (const name of ["POSTGRES_URL", "BLOB_READ_WRITE_TOKEN"])
    if (process.env[name]) throw Error(`Run this without ${name}`);
});

async function create(name = `sl-w-${randomUUID()}`) {
  const entry: (typeof machines)[number] = {
    name,
    startedAt: Date.now(),
    removed: false,
  };
  machines.push(entry);
  entry.machine = await Sandbox.create({
    name,
    image: SANDBOX_IMAGE.ref,
    architecture: "amd64",
    persistent: false,
    timeout: WORKSPACE.idleMs,
    resources: { vcpus: WORKSPACE.vcpus },
    ports: [],
    env: {},
    networkPolicy: "deny-all",
    region: WORKSPACE_REGION,
    tags: { k: "w", v: "1" },
  });
  return entry.machine;
}

const lookup = (name: string) =>
  Sandbox.get({ name, resume: false }).then(
    () => 200,
    (error: unknown) => (error instanceof APIError ? error.response.status : 0),
  );

async function removeAll() {
  for (const entry of machines.filter(({ removed }) => !removed)) {
    const machine =
      entry.machine ??
      (await Sandbox.get({ name: entry.name, resume: false }).catch(
        () => undefined,
      ));
    await machine?.stop().catch(() => undefined);
    await machine
      ?.delete({ deleteOrphanSnapshots: true })
      .catch(() => undefined);
    let status = 200;
    for (let i = 0; i < 15 && status !== 404; i++) {
      status = await lookup(entry.name);
      if (status !== 404) await sleep(2_000);
    }
    entry.removed = status === 404;
    report.machineSeconds =
      Number(report.machineSeconds ?? 0) +
      Math.round((Date.now() - entry.startedAt) / 1000);
  }
}
afterEach(removeAll, 120_000);
afterAll(async () => {
  await removeAll();
  console.info(
    JSON.stringify({
      machines: machines.length,
      removed: machines.filter(({ removed }) => removed).length,
      ...report,
    }),
  );
  expect(machines.every(({ removed }) => removed)).toBe(true);
}, 120_000);

/** One command, as the server runs it. Output is kept as it arrives, with the time of each part. */
async function run(
  session: Session,
  cmd: string,
  args: string[] = [],
  timeoutMs = 60_000,
) {
  const started = Date.now();
  const parts: { at: number; text: string }[] = [];
  let err = "";
  const sink = (keep: (text: string) => void) =>
    new Writable({
      write(chunk, _encoding, done) {
        keep(String(chunk));
        done();
      },
    });
  const { exitCode } = await session.runCommand({
    cmd,
    args,
    sudo: true,
    env: {},
    cwd: "/",
    timeoutMs,
    stdout: sink((text) => parts.push({ at: Date.now() - started, text })),
    stderr: sink((text) => (err += text)),
  });
  return {
    exitCode,
    out: parts.map(({ text }) => text).join(""),
    err,
    parts,
    ms: Date.now() - started,
  };
}

async function readBytes(session: Session, path: string, limit: number) {
  const stream = await session.readFile({ path });
  if (!stream) throw Error("The file is not there");
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    if (size > limit) throw Error("The file is too large");
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts);
}

async function init(session: Session) {
  const { out, err, ms } = await run(session, GUEST.init);
  const line = initLineSchema.parse(JSON.parse(out));
  if (!line.ok) throw Error(`${line.reason} ${err}`);
  return { attestation: line.attestation, ms };
}

let cells = 0;
async function cell(session: Session, code: string, wallMs = 60_000) {
  const cellId = `c${++cells}`;
  await session.writeFiles([
    { path: `${GUEST.inbox}/${cellId}.py`, content: Buffer.from(code) },
  ]);
  const result = await run(
    session,
    GUEST.cell,
    [cellId, String(wallMs)],
    wallMs + 30_000,
  );
  return {
    cellId,
    ...result,
    receipt: await receiptOf(session, cellId, result.out),
  };
}

async function receiptOf(
  session: Session,
  cellId: string,
  out: string,
): Promise<Receipt> {
  const digest = receiptDigest(out);
  const data = await readBytes(
    session,
    `${GUEST.receipts}/${cellId}.json`,
    RECEIPT_MAX_BYTES,
  );
  expect(sha256(data)).toBe(digest);
  const receipt = receiptSchema.parse(JSON.parse(data.toString()));
  expect(receipt.cellId).toBe(cellId);
  return receipt;
}

it(
  "starts from the pushed digest, proves what it is, and speaks the protocol",
  { timeout: 240_000 },
  async () => {
    const machine = await create();
    const session = machine.currentSession();
    const holds = (known: readonly string[]) =>
      workspacePolicyHolds(machine, session, machine.name, known);
    // The service names the image with the registry's full path in front.
    expect(machine.image).toMatch(/^[^/]+\/[^/]+\/signloop-python@sha256:/);
    expect(holds(SANDBOX_IMAGE.known)).toBe(true);
    expect(holds([SANDBOX_IMAGE.ref.replace(/.$/, "x")])).toBe(false);

    // Beside an upload, because the server may send the first cell's code while the machine starts.
    const [{ attestation, ms }] = await Promise.all([
      init(session),
      session.writeFiles([
        { path: `${GUEST.inbox}/early`, content: Buffer.from("x") },
      ]),
    ]);
    expect(attestationProblems(SANDBOX_IMAGE.attestation, attestation)).toEqual(
      [],
    );
    expect(attestation.probes).toMatchObject({
      dns: "EAI",
      tcp: "ENETUNREACH",
    });
    report.first = {
      initMs: ms,
      memoryMaxMiB: Math.floor(
        attestation.machine.memoryMaxBytes / 1024 / 1024,
      ),
    };

    // Outside the jail the platform alone refuses the network, for root as well.
    const outside = await run(session, "/usr/bin/python3", [
      "-IBS",
      "-c",
      [
        "import socket",
        "socket.setdefaulttimeout(3)",
        "for act in (lambda: socket.create_connection(('1.1.1.1', 443)), lambda: socket.getaddrinfo('example.com', 443)):",
        "    try: act(); print('ALLOWED')",
        "    except OSError: print('refused')",
      ].join("\n"),
    ]);
    expect(outside.out).toBe("refused\nrefused\n");

    const upload = Buffer.from("madde,ücret\n1,1250.50\n2,99.50\n");
    const request: StageRequest = {
      files: [
        {
          path: "uploads/u1.csv",
          staged: `${GUEST.inbox}/f0`,
          sha256: sha256(upload),
          readOnly: true,
        },
      ],
      remove: [],
      resend: [],
    };
    await session.writeFiles([
      { path: `${GUEST.inbox}/f0`, content: upload },
      {
        path: `${GUEST.inbox}/stage.json`,
        content: Buffer.from(JSON.stringify(request)),
      },
    ]);
    const staged = await run(session, GUEST.stage);
    expect(stageLineSchema.parse(JSON.parse(staged.out))).toEqual({ ok: true });

    // State over three cells, a file and a chart out through the outbox.
    const first = await cell(
      session,
      "import pandas as pd\nframe = pd.read_csv('/work/uploads/u1.csv')\nlen(frame)",
    );
    expect(first.receipt.reported.value).toBe("2");
    const second = await cell(
      session,
      "total = frame['ücret'].sum()\nframe.to_excel('/work/outputs/ücretler.xlsx', index=False)",
    );
    expect(second.receipt.reported.status).toBe("ok");
    const third = await cell(
      session,
      "import matplotlib.pyplot as plt\nplt.bar(frame['madde'], frame['ücret'])\nfloat(total)",
    );
    expect(third.receipt.reported.value).toBe("1350.0");
    expect(third.receipt.reported.displays).toEqual([
      { kind: "image", path: `.display/${third.cellId}/1.png` },
    ]);
    const [workbook] = second.receipt.observed.files;
    expect(workbook).toMatchObject({
      path: "outputs/ücretler.xlsx",
      change: "added",
    });
    const copy = await readBytes(session, workbook!.outbox, workbook!.size);
    expect(sha256(copy)).toBe(workbook!.sha256);
    expect(copy.subarray(0, 2).toString()).toBe("PK");

    // Output reaches the server before the cell ends.
    const live = await cell(
      session,
      "import time\nprint('first')\ntime.sleep(3)\nprint('last')",
    );
    expect(live.receipt.reported.stdout).toBe("first\nlast\n");
    const early = live.parts.find(({ text }) => text.includes("first"))!;
    report.streaming = { firstPartMs: early.at, endMs: live.ms };
    expect(live.ms - early.at).toBeGreaterThan(2_000);

    // Interrupted from a second command, with the variables kept. Asked for again, nothing runs.
    const cellId = `c${++cells}`;
    await session.writeFiles([
      {
        path: `${GUEST.inbox}/${cellId}.py`,
        content: Buffer.from("while True: pass"),
      },
    ]);
    const running = run(session, GUEST.cell, [cellId, "60000"], 90_000);
    await sleep(2_500);
    const stopped = await run(session, GUEST.interrupt, [cellId, "1"]);
    const { out } = await running;
    expect(interruptLineSchema.parse(JSON.parse(stopped.out))).toEqual({
      ok: true,
      receipt: receiptDigest(out),
    });
    const interrupted = await receiptOf(session, cellId, out);
    expect(interrupted.observed).toMatchObject({
      outcome: "interrupted",
      kernelReplaced: false,
    });
    expect((await run(session, GUEST.cell, [cellId, "60000"])).out).toBe(
      `SL-RECEIPT ${receiptDigest(out)}\n`,
    );
    expect((await cell(session, "float(total)")).receipt.reported.value).toBe(
      "1350.0",
    );

    // A cell of nothing: what the machine and the round trips cost, without the upload of its code.
    const warm: number[] = [];
    for (let i = 0; i < WARM_CELLS; i++) {
      const id = `c${++cells}`;
      await session.writeFiles([
        { path: `${GUEST.inbox}/${id}.py`, content: Buffer.from("None") },
      ]);
      warm.push((await run(session, GUEST.cell, [id, "60000"])).ms);
    }
    report.warmCellMs = percentiles(warm);
    const inside = await run(session, "/usr/bin/python3", [
      "-IBS",
      "-c",
      [
        "import json, subprocess, time",
        "times = []",
        `for i in range(${WARM_CELLS}):`,
        `    open(f'${GUEST.inbox}/c{i + 1000}.py', 'w').write('None')`,
        "    t = time.monotonic()",
        "    subprocess.run(['/opt/sl/bin/sl-cell', f'c{i + 1000}', '60000'], stdout=subprocess.DEVNULL, check=True)",
        "    times.append(round((time.monotonic() - t) * 1000))",
        "print(json.dumps(times))",
      ].join("\n"),
    ]);
    report.warmCellMsInTheMachine = percentiles(
      JSON.parse(inside.out) as number[],
    );
  },
);

function percentiles(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (share: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)];
  return {
    samples: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    max: sorted.at(-1),
  };
}

it(
  "passes the whole image test on the real kernel",
  { timeout: 300_000 },
  async () => {
    const machine = await create();
    const session = machine.currentSession();
    const folder = fileURLToPath(
      new URL("../../sandbox-image/tests/", import.meta.url),
    );
    await session.writeFiles(
      await Promise.all(
        ["test_image.py", "jail_cells.py"].map(async (name) => ({
          path: `/tmp/${name}`,
          content: await readFile(folder + name),
        })),
      ),
    );
    const { out, err, exitCode } = await run(
      session,
      "/usr/bin/python3",
      ["-IB", "/tmp/test_image.py"],
      280_000,
    );
    const results = out
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            test?: string;
            ok?: boolean;
            error?: string;
            measured?: unknown;
          },
      );
    report.image = results.at(-1);
    expect(
      results.filter(({ ok }) => ok === false),
      err.slice(-1_000),
    ).toEqual([]);
    expect(results.filter(({ ok }) => ok).length).toBeGreaterThanOrEqual(37);
    expect(exitCode).toBe(0);
  },
);

it.runIf(COLD_STARTS > 0)(
  "measures cold starts",
  { timeout: 340_000 },
  async () => {
    const samples: {
      create: number;
      init: number;
      write: number;
      cell: number;
      total: number;
    }[] = [];
    for (let i = 0; i < COLD_STARTS; i++) {
      const started = Date.now();
      const machine = await create();
      const session = machine.currentSession();
      const created = Date.now();
      // The code can go up while the machine proves itself: it is not an owner's file.
      const cellId = `c${++cells}`;
      const writing = session
        .writeFiles([
          {
            path: `${GUEST.inbox}/${cellId}.py`,
            content: Buffer.from("1 + 1"),
          },
        ])
        .then(() => Date.now() - created);
      const { attestation, ms } = await init(session);
      expect(
        attestationProblems(SANDBOX_IMAGE.attestation, attestation),
      ).toEqual([]);
      const write = await writing;
      const { out, ms: cellMs } = await run(session, GUEST.cell, [
        cellId,
        "60000",
      ]);
      const total = Date.now() - started;
      expect((await receiptOf(session, cellId, out)).reported.value).toBe("2");
      samples.push({
        create: created - started,
        init: ms,
        write,
        cell: cellMs,
        total,
      });
      await removeAll();
    }
    report.coldSamples = samples;
    report.coldFirstCellMs = percentiles(samples.map(({ total }) => total));
  },
);
