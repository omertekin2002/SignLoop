import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNTIME_IMAGE } from "../compute/sandbox";
import { OBSERVE } from "./runtime";
import { visitPage, validateObservation } from "./sandbox";
import { SESSION, SESSION_LAUNCH } from "./session-runtime";
import {
  driveSession,
  passTime,
  runSession,
  validateSession,
} from "./session-sandbox";
import {
  sessionInput,
  type SessionHooks,
  type SessionInput,
  type SessionMachine,
  type SessionMiss,
  type SessionPass,
  type SessionResource,
  type SessionResult,
} from "./session-types";
import {
  PUBLIC_PAGE as url,
  screenshotPng,
  PUBLIC_HTML as html,
} from "./fixtures";

const service = vi.hoisted(() => ({
  Sandbox: { create: vi.fn(), get: vi.fn() },
  APIError: class extends Error {},
}));
vi.mock("@vercel/sandbox", () => service);
const name = "sl-c-" + randomUUID();
const input = { url, html, assets: [], view: "monthly" as const };
const observation = {
  url,
  view: "monthly",
  title: "Pricing",
  text: "USD 9 per month",
};
const png = screenshotPng();
function machine() {
  const vm = {
    name,
    image: RUNTIME_IMAGE,
    architecture: "amd64",
    networkPolicy: { allow: ["registry.npmjs.org"] } as unknown,
    persistent: false,
    timeout: 45000,
    routes: [],
    vcpus: 1,
    update: vi.fn(async () => {
      vm.networkPolicy = "deny-all";
    }),
    writeFiles: vi.fn().mockResolvedValue(undefined),
    runCommand: vi.fn().mockResolvedValue({ exitCode: 0 }),
    readFile: vi
      .fn()
      .mockImplementation(async ({ path }) =>
        Readable.from([
          path.endsWith(".json")
            ? Buffer.from(JSON.stringify(observation))
            : png,
        ]),
      ),
    stop: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  };
  return vm;
}
let vm: ReturnType<typeof machine>;
beforeEach(() => {
  vm = machine();
  service.Sandbox.create.mockReset().mockResolvedValue(vm);
  service.Sandbox.get.mockReset().mockResolvedValue(vm);
});
const run = (abort = new AbortController()) =>
  visitPage(name, input, abort.signal);
it("disables network before transferring the first byte of the page and deletes the machine", async () => {
  const seen = await run();
  expect(seen).toMatchObject({
    result: { ...observation, screenshot: png },
    removed: true,
  });
  expect(vm.writeFiles).toHaveBeenCalledTimes(2);
  expect(
    vm.writeFiles.mock.calls[0]![0].map((f: { path: string }) => f.path),
  ).toEqual(["/vercel/package.json", "/vercel/bun.lock"]);
  expect(vm.update).toHaveBeenCalledWith(
    { networkPolicy: "deny-all" },
    { signal: expect.any(AbortSignal) },
  );
  expect(vm.runCommand.mock.invocationCallOrder[0]).toBeLessThan(
    vm.update.mock.invocationCallOrder[0]!,
  );
  expect(vm.writeFiles.mock.invocationCallOrder[1]).toBeGreaterThan(
    vm.update.mock.invocationCallOrder[0]!,
  );
  expect(vm.runCommand.mock.calls[0]![0].args).toEqual([
    "install",
    "--frozen-lockfile",
    "--ignore-scripts",
  ]);
  expect(vm.runCommand.mock.calls[1]![0].args).toContain("--net");
  expect(vm.stop).toHaveBeenCalledOnce();
  expect(vm.delete).toHaveBeenCalledOnce();
});
it("never transfers a page when the VM fails to confirm the deny-all policy", async () => {
  vm.update.mockImplementation(async () => {});
  expect(await run()).toEqual({ result: null, removed: true, seconds: 45 });
  expect(vm.writeFiles).toHaveBeenCalledOnce();
  expect(vm.delete).toHaveBeenCalledOnce();
});
it("discards a failed, malformed or unconfirmed observation", async () => {
  for (const value of [
    { ...observation, url: "https://other.example/" },
    { ...observation, view: "annual" },
    { ...observation, untrusted: "bytes" },
  ]) {
    expect(() => validateObservation(value, input, png)).toThrow();
  }
  for (const image of [
    undefined,
    Buffer.alloc(1),
    Buffer.alloc(524289),
    png.subarray(1),
  ]) {
    expect(() => validateObservation(observation, input, image)).toThrow();
  }
  vm.delete.mockRejectedValue(Error("private provider diagnostic"));
  expect(await run()).toEqual({ result: null, removed: false, seconds: 45 });
});
it("does not restore cookies or return a lost or cancelled session as evidence", async () => {
  vm.readFile.mockRejectedValue(Error("session lost"));
  expect(await run()).toEqual({ result: null, removed: true, seconds: 45 });
  const abort = new AbortController();
  vm.runCommand.mockImplementationOnce(async () => {
    abort.abort();
    return { exitCode: 0 };
  });
  expect(await run(abort)).toEqual({
    result: null,
    removed: true,
    seconds: 45,
  });
  expect(service.Sandbox.get).not.toHaveBeenCalled();
  expect(vm.delete).toHaveBeenCalledTimes(2);
});
it.each([
  { persistent: true },
  { networkPolicy: "allow-all" },
  { image: "other" },
  { routes: [{}] },
  { vcpus: 2 },
])("rejects unexpected allocation %j", async (fields) => {
  Object.assign(vm, fields);
  expect(await run()).toMatchObject({ removed: true, result: null });
  expect(vm.writeFiles).not.toHaveBeenCalled();
  expect(vm.delete).toHaveBeenCalledOnce();
});

// ---------------------------------------------------------------------------------------------
// Open-web sessions (WP4 §2.6): the same VM setup, then the pass schedule over `SESSION_LAUNCH`.

const pageUrl = "https://pricing.example/team";
const sessionPath = [
  { kind: "open" as const, url: pageUrl, requested: pageUrl, observation: 1 },
];
const sessionBundle = sessionInput.parse({
  v: 2,
  time: 1_764_590_400_000,
  seed: 1,
  documents: [{ url: pageUrl, html: "<p>Team plan</p>", resources: [] }],
  resources: [],
  path: sessionPath,
  replayed: 0,
});
const observed = {
  steps: [{ signature: "open:" + pageUrl, sends: 0 }],
  final: {
    url: pageUrl,
    location: pageUrl,
    title: "Team plan",
    text: "USD 7 per user, paid annually",
    billing: "annual",
    controls: [
      {
        role: "button",
        name: "Monthly",
        nth: 0,
        inView: true,
        selected: false,
      },
    ],
    links: [],
    headings: [],
  },
} satisfies SessionResult;
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const stream = (bytes: Buffer) => Readable.from([bytes]);
/** Serves VM files by path; anything else does not exist. */
function serve(files: Record<string, Buffer>) {
  vm.readFile.mockImplementation(async ({ path }: { path: string }) =>
    path in files ? stream(files[path]!) : null,
  );
}
const runSessionNow = (abort = new AbortController(), input = sessionBundle) =>
  runSession(name, input, { fill: vi.fn(async () => []) }, abort.signal);

describe("runSession", () => {
  beforeEach(() =>
    serve({
      "/vercel/result/session-1.json": json(observed),
      "/vercel/result/session-1.png": png,
    }),
  );
  afterEach(() => {
    // A session VM is never looked up by name, so it can never be resumed.
    expect(service.Sandbox.get).not.toHaveBeenCalled();
  });

  it("denies the network before the first session byte, runs the session pass offline and removes the VM", async () => {
    const run = await runSessionNow();
    expect(run).toMatchObject({
      result: observed,
      screenshot: png,
      removed: true,
    });
    expect(run.seconds).toBeGreaterThanOrEqual(1);
    expect(run.seconds).toBeLessThanOrEqual(45);
    const [setup, session] = vm.writeFiles.mock.calls.map(
      (call) => call[0] as { path: string; content: Buffer }[],
    );
    expect(setup!.map((f) => f.path)).toEqual([
      "/vercel/package.json",
      "/vercel/bun.lock",
    ]);
    expect(session!.map((f) => f.path)).toEqual([
      "/vercel/session.json",
      "/vercel/session.mjs",
      "/vercel/session.sh",
    ]);
    expect(session![0]!.content.toString()).toBe(JSON.stringify(sessionBundle));
    expect(session![1]!.content.toString()).toBe(SESSION);
    expect(session![2]!.content.toString()).toBe(SESSION_LAUNCH);
    expect(vm.update).toHaveBeenCalledWith(
      { networkPolicy: "deny-all" },
      { signal: expect.any(AbortSignal) },
    );
    expect(vm.update.mock.invocationCallOrder[0]).toBeLessThan(
      vm.writeFiles.mock.invocationCallOrder[1]!,
    );
    expect(vm.runCommand).toHaveBeenCalledTimes(2);
    expect(vm.runCommand.mock.calls[1]![0]).toMatchObject({
      cmd: "/usr/bin/unshare",
      args: [
        "--mount",
        "--net",
        "--pid",
        "--fork",
        "--kill-child",
        "/bin/sh",
        "/vercel/session.sh",
        "session-1",
        "22000",
      ],
      cwd: "/vercel",
      sudo: true,
      timeoutMs: 22_000,
    });
    expect(vm.readFile.mock.calls.map((call) => call[0].path)).toEqual([
      "/vercel/result/session-1.json",
      "/vercel/result/session-1.png",
    ]);
    expect(vm.stop).toHaveBeenCalledOnce();
    expect(vm.delete).toHaveBeenCalledOnce();
  });

  it("reads at most 196,608 bytes of a session result", async () => {
    const text = JSON.stringify(observed);
    serve({
      "/vercel/result/session-1.json": Buffer.from(
        text + " ".repeat(196_608 - text.length),
      ),
      "/vercel/result/session-1.png": png,
    });
    expect((await runSessionNow()).result).toEqual(observed);
    serve({
      "/vercel/result/session-1.json": Buffer.from(
        text + " ".repeat(196_609 - text.length),
      ),
      "/vercel/result/session-1.png": png,
    });
    expect(await runSessionNow()).toEqual({
      result: null,
      removed: true,
      seconds: 45,
    });
  });

  it("discards the result of a VM it could not remove and charges the full 45 seconds", async () => {
    vm.delete.mockRejectedValue(Error("private provider diagnostic"));
    expect(await runSessionNow()).toEqual({
      result: null,
      removed: false,
      seconds: 45,
    });
  });

  it("never writes the session when the VM does not confirm deny-all, and charges a lost or cancelled call in full", async () => {
    vm.update.mockImplementation(async () => {});
    expect(await runSessionNow()).toEqual({
      result: null,
      removed: true,
      seconds: 45,
    });
    expect(vm.writeFiles).toHaveBeenCalledOnce();
    vm = machine();
    service.Sandbox.create.mockResolvedValue(vm);
    serve({ "/vercel/result/session-1.json": json(observed) });
    const abort = new AbortController();
    vm.runCommand
      .mockResolvedValueOnce({ exitCode: 0 })
      .mockImplementationOnce(async () => {
        abort.abort();
        return { exitCode: 0 };
      });
    expect(await runSessionNow(abort)).toEqual({
      result: null,
      removed: true,
      seconds: 45,
    });
    vm = machine();
    service.Sandbox.create.mockResolvedValue(vm);
    vm.readFile.mockRejectedValue(Error("session lost"));
    expect(await runSessionNow()).toEqual({
      result: null,
      removed: true,
      seconds: 45,
    });
    expect(vm.delete).toHaveBeenCalledOnce();
  });

  it.each([
    { persistent: true },
    { networkPolicy: "allow-all" },
    { image: "other" },
    { routes: [{}] },
    { vcpus: 2 },
  ])(
    "rejects unexpected allocation %j before writing anything",
    async (fields) => {
      Object.assign(vm, fields);
      expect(await runSessionNow()).toMatchObject({
        removed: true,
        result: null,
      });
      expect(vm.writeFiles).not.toHaveBeenCalled();
      expect(vm.delete).toHaveBeenCalledOnce();
    },
  );

  it("refuses a bad name, an invalid input or a bundle over 8 MiB before any VM exists", async () => {
    await expect(
      runSession(
        "other",
        sessionBundle,
        { fill: vi.fn() },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Invalid sandbox name");
    await expect(
      runSessionNow(new AbortController(), {
        ...sessionBundle,
        replayed: -1,
      }),
    ).rejects.toThrow();
    const body = "a".repeat(1_398_000);
    const large = sessionInput.parse({
      ...sessionBundle,
      resources: Array.from({ length: 7 }, (_, i) => ({
        url: `https://pricing.example/${i}.js`,
        kind: "script",
        type: "text/javascript",
        encoding: "utf8",
        body,
      })),
    });
    expect(await runSessionNow(new AbortController(), large)).toEqual({
      result: null,
      removed: true,
      seconds: 0,
    });
    expect(service.Sandbox.create).not.toHaveBeenCalled();
  });

  it("launches each pass offline in its own namespaces, with only its name and time", () => {
    const check = spawnSync("sh", ["-n"], { input: SESSION_LAUNCH });
    expect(check.status).toBe(0);
    for (const fragment of [
      'case "$1" in\n  probe-1|probe-2|session-1|session-2) ;;\n  *) exit 2 ;;',
      'case "$2" in\n  [1-9][0-9][0-9][0-9]|[1-9][0-9][0-9][0-9][0-9]) ;;\n  *) exit 2 ;;',
      "mount -t tmpfs -o size=640m,nr_inodes=4096,nodev,nosuid tmpfs /tmp",
      "/usr/bin/prlimit --cpu=20 --core=0",
      "/usr/bin/setpriv --reuid=65534 --regid=65534",
      '/usr/local/bin/node --max-old-space-size=256 /vercel/session.mjs "$1" "$2" >/dev/null 2>&1',
    ])
      expect(SESSION_LAUNCH).toContain(fragment);
    // The argument checks themselves, run before anything else in the script.
    const checks = SESSION_LAUNCH.slice(
      0,
      SESSION_LAUNCH.indexOf("cd /vercel"),
    );
    const status = (...args: string[]) =>
      spawnSync("sh", ["-c", checks, "session.sh", ...args]).status;
    for (const args of [
      ["probe-1", "9000"],
      ["probe-2", "1000"],
      ["session-1", "22000"],
      ["session-2", "99999"],
    ])
      expect(status(...args)).toBe(0);
    for (const args of [
      [],
      ["session-1"],
      ["session-3", "22000"],
      ["session-1 ", "22000"],
      ["session-1", "999"],
      ["session-1", "100000"],
      ["session-1", "022000"],
      ["session-1", "22000.5"],
      ["session-1", "1e4"],
      ["session-1", "9000; id"],
    ])
      expect(status(...args)).not.toBe(0);
    expect(passTime(22_000)).toBe("22000");
    expect(passTime(9_000.7)).toBe("9000");
    for (const bad of [999, 100_000, Number.NaN, Infinity])
      expect(() => passTime(bad)).toThrow();
    // The local harness swaps exactly these launcher lines (tests/task-browser/local-session.ts).
    for (const fragment of [
      'import { readFile, writeFile } from "node:fs/promises";\nimport chromium from "@sparticuz/chromium";\nimport { chromium as playwright } from "playwright-core";\n',
      "executablePath: await chromium.executablePath(),",
      "chromiumSandbox: true,",
    ])
      expect(SESSION).toContain(fragment);
    expect(SESSION.startsWith(OBSERVE.split("\n").slice(0, 3).join("\n"))).toBe(
      true,
    );
  });
});

it("looks a session VM up by name only when Sandbox.create rejects, never resuming it, and charges 45 s", async () => {
  serve({
    "/vercel/result/session-1.json": json(observed),
    "/vercel/result/session-1.png": png,
  });
  // A create that failed after allocating: the VM is found without being resumed and deleted.
  service.Sandbox.create.mockRejectedValue(
    Error("private provider diagnostic"),
  );
  expect(await runSessionNow()).toEqual({
    result: null,
    removed: true,
    seconds: 45,
  });
  expect(service.Sandbox.get).toHaveBeenCalledExactlyOnceWith({
    name,
    resume: false,
    signal: expect.any(AbortSignal),
  });
  expect(vm.delete).toHaveBeenCalledOnce();
  expect(vm.writeFiles).not.toHaveBeenCalled();
  expect(vm.runCommand).not.toHaveBeenCalled();
  // Nothing to find: the VM cannot be shown removed, so its cleanup intent stays.
  service.Sandbox.get.mockRejectedValue(new service.APIError("missing"));
  expect(await runSessionNow()).toEqual({
    result: null,
    removed: false,
    seconds: 45,
  });
  expect(
    service.Sandbox.get.mock.calls.every(([params]) => params.resume === false),
  ).toBe(true);
});

/** A machine whose passes take scripted time on a fake clock and leave scripted outputs. */
function fakeMachine(
  outputs: Partial<Record<SessionPass, unknown>>,
  costs: Partial<Record<SessionPass, number>> = {},
  start = 10_000,
) {
  const clock = { at: start, now: () => clock.at, expires: 45_000 };
  const runs: [SessionPass, number][] = [];
  const reads: [string, number][] = [];
  const writes: { path: string; content: unknown }[] = [];
  const exits: Partial<Record<SessionPass, number>> = {};
  const machine: SessionMachine = {
    async write(files) {
      writes.push(
        ...files.map(({ path, content }) => ({
          path,
          content: JSON.parse(content.toString()),
        })),
      );
    },
    async run(pass, timeoutMs) {
      runs.push([pass, timeoutMs]);
      clock.at += costs[pass] ?? 2_000;
      return { exitCode: exits[pass] ?? 0 };
    },
    async read(path, limit) {
      reads.push([path, limit]);
      const pass = /^result\/(.+)\.(json|png)$/.exec(path);
      if (!pass || !(pass[1]! in outputs)) return undefined;
      return pass[2] === "png" ? png : json(outputs[pass[1] as SessionPass]);
    },
  };
  return { machine, clock, runs, reads, writes, exits };
}
const script = (url: string): SessionResource => ({
  url,
  kind: "script",
  type: "text/javascript",
  encoding: "utf8",
  body: "void 0",
});
const image = (url: string): SessionResource => ({
  url,
  kind: "image",
  type: "image/png",
  encoding: "base64",
  body: png.toString("base64"),
});
const data = (url: string): SessionResource => ({
  url,
  kind: "data",
  type: "application/json",
  encoding: "utf8",
  body: "{}",
});
const chunk = "https://pricing.example/assets/chunk.js";
const prices = "https://pricing.example/api/prices.json";
const logo = "https://pricing.example/logo.png";
const probing = { ...sessionBundle, probe: pageUrl };
const hook = (
  serve: (misses: readonly SessionMiss[]) => SessionResource[] = () => [],
) =>
  vi.fn<SessionHooks["fill"]>(async (_document, misses) => [...serve(misses)]);
const drive = (
  fake: ReturnType<typeof fakeMachine>,
  input: SessionInput,
  fill = hook(),
) =>
  driveSession(
    fake.machine,
    input,
    { fill },
    fake.clock,
    new AbortController().signal,
  );

describe("driveSession", () => {
  it("runs only session-1 for a call with no new document, at min(22 s, life left − 2 s)", async () => {
    const fake = fakeMachine({ "session-1": observed });
    expect(await drive(fake, sessionBundle)).toEqual({
      result: observed,
      screenshot: png,
      pass: "session-1",
    });
    expect(fake.runs).toEqual([["session-1", 22_000]]);
    expect(fake.reads).toEqual([
      ["result/session-1.json", 196_608],
      ["result/session-1.png", 524_288],
    ]);
    const late = fakeMachine({ "session-1": observed }, {}, 30_000);
    await drive(late, sessionBundle);
    expect(late.runs).toEqual([["session-1", 13_000]]);
  });

  it("probes a new document, fills its misses, and probes again only when a script was added with 22 s left", async () => {
    const fake = fakeMachine({
      "probe-1": {
        misses: [
          { url: chunk, type: "script" },
          { url: prices, type: "fetch" },
        ],
      },
      "probe-2": { misses: [{ url: logo, type: "image" }] },
      "session-1": observed,
    });
    const fill = hook((misses) =>
      misses.flatMap((miss) =>
        miss.url === chunk
          ? [script(chunk)]
          : miss.url === logo
            ? [image(logo)]
            : [],
      ),
    );
    expect((await drive(fake, probing, fill)).pass).toBe("session-1");
    expect(fake.runs).toEqual([
      ["probe-1", 9_000],
      ["probe-2", 9_000],
      ["session-1", 22_000],
    ]);
    expect(fake.reads.slice(0, 2)).toEqual([
      ["result/probe-1.json", 204_800],
      ["result/probe-2.json", 204_800],
    ]);
    expect(fill.mock.calls).toEqual([
      [
        pageUrl,
        [
          { url: chunk, type: "script" },
          { url: prices, type: "fetch" },
        ],
        "probe",
      ],
      [pageUrl, [{ url: logo, type: "image" }], "probe"],
    ]);
    // Fills are new files; only what the hook served reaches the VM.
    expect(fake.writes).toEqual([
      {
        path: "fill-1.json",
        content: { document: pageUrl, resources: [script(chunk)] },
      },
      {
        path: "fill-2.json",
        content: { document: pageUrl, resources: [image(logo)] },
      },
    ]);
  });

  it("skips probe-2 when the fill added no script, or when less than 22 s of VM life remain", async () => {
    const outputs = {
      "probe-1": { misses: [{ url: chunk, type: "script" }] },
      "probe-2": { misses: [] },
      "session-1": observed,
    } as const;
    const images = fakeMachine(outputs);
    await drive(
      images,
      probing,
      hook(() => [image(chunk)]),
    );
    expect(images.runs.map(([pass]) => pass)).toEqual(["probe-1", "session-1"]);
    const late = fakeMachine(outputs, { "probe-1": 4_000 }, 20_000);
    await drive(
      late,
      probing,
      hook(() => [script(chunk)]),
    );
    expect(late.runs).toEqual([
      ["probe-1", 9_000],
      ["session-1", 19_000],
    ]);
    const none = fakeMachine(outputs);
    await drive(none, probing, hook());
    expect(none.runs.map(([pass]) => pass)).toEqual(["probe-1", "session-1"]);
    expect(none.writes).toEqual([]);
  });

  it.each(["login", "challenge", "leftPage"] as const)(
    "ends the call at a probe that reports %s",
    async (error) => {
      const fake = fakeMachine({
        "probe-1": { error, step: 0 },
        "session-1": observed,
      });
      const fill = hook();
      expect(await drive(fake, probing, fill)).toEqual({
        result: { error, step: 0 },
        pass: "probe-1",
      });
      expect(fake.runs.map(([pass]) => pass)).toEqual(["probe-1"]);
      expect(fill).not.toHaveBeenCalled();
    },
  );

  it("goes on to the session pass after any other probe outcome", async () => {
    for (const outcome of [
      { error: "sent" },
      { error: "unavailable" },
      { misses: [] },
      { extra: 1 },
      undefined,
    ]) {
      const fake = fakeMachine(
        outcome === undefined
          ? { "session-1": observed }
          : { "probe-1": outcome, "session-1": observed },
      );
      expect((await drive(fake, probing)).result).toEqual(observed);
      expect(fake.runs.map(([pass]) => pass)).toEqual(["probe-1", "session-1"]);
    }
  });

  it("fills a new step's misses per document and re-runs as session-2 when 14 s remain", async () => {
    const follow = "https://pricing.example/faq";
    const input = sessionInput.parse({
      ...sessionBundle,
      documents: [
        ...sessionBundle.documents,
        { url: follow, html: "<p>FAQ</p>", resources: [] },
      ],
      path: [
        ...sessionPath,
        {
          kind: "click",
          target: { role: "button", name: "Monthly", nth: 0 },
          observation: 2,
        },
        {
          kind: "follow",
          target: { url: follow, nth: null },
          url: follow,
          requested: follow,
          observation: 2,
        },
      ],
    });
    const first = {
      ...observed,
      misses: [
        { url: prices, type: "fetch", step: 1 },
        { url: logo, type: "image", step: 2 },
        { url: chunk, type: "script", step: 1 },
      ],
    };
    const second = {
      ...observed,
      final: { ...observed.final, text: "USD 9 per user" },
    };
    const fake = fakeMachine(
      { "session-1": first, "session-2": second },
      { "session-1": 5_000 },
    );
    const fill = hook((misses) =>
      misses
        .filter((m) => m.url === prices)
        .map(
          () =>
            ({
              ...script(prices),
              kind: "data",
              type: "application/json",
              body: "{}",
            }) as SessionResource,
        ),
    );
    expect(await drive(fake, input, fill)).toEqual({
      result: second,
      screenshot: png,
      pass: "session-2",
    });
    expect(fill.mock.calls).toEqual([
      [pageUrl, [first.misses[0], first.misses[2]], "step"],
      [follow, [first.misses[1]], "step"],
    ]);
    // 45 − 10 − 5 = 30 s of life left after session-1, less the 2 s margin.
    expect(fake.runs).toEqual([
      ["session-1", 22_000],
      ["session-2", 28_000],
    ]);
  });

  it("keeps session-1's observation when the step fill adds nothing or less than 14 s remain", async () => {
    const first = {
      ...observed,
      misses: [{ url: prices, type: "fetch", step: 0 }],
    };
    const empty = fakeMachine({ "session-1": first, "session-2": observed });
    expect((await drive(empty, sessionBundle)).pass).toBe("session-1");
    expect(empty.runs.map(([pass]) => pass)).toEqual(["session-1"]);
    const late = fakeMachine(
      { "session-1": first, "session-2": observed },
      { "session-1": 22_000 },
    );
    const fill = hook(() => [script(prices)]);
    expect((await drive(late, sessionBundle, fill)).pass).toBe("session-1");
    expect(fill).not.toHaveBeenCalled();
    // Files the hook was not asked for never reach the VM.
    const other = fakeMachine({ "session-1": first, "session-2": observed });
    expect(
      (
        await drive(
          other,
          sessionBundle,
          hook(() => [script(chunk)]),
        )
      ).pass,
    ).toBe("session-1");
    expect(other.writes).toEqual([]);
  });

  it("fills and re-runs only when session-2 could repeat session-1 after a full fill", async () => {
    const first = {
      ...observed,
      misses: [{ url: prices, type: "fetch", step: 0 }],
    };
    // 14 s remain after a 12-second session-1; after a 5 s fill and the 2 s margin, session-2
    // would get 7 s, too little to repeat it, so session-1's observation stands unfilled.
    const slow = fakeMachine(
      { "session-1": first, "session-2": observed },
      { "session-1": 12_000 },
      19_000,
    );
    const fill = hook(() => [data(prices)]);
    expect(await drive(slow, sessionBundle, fill)).toEqual({
      result: first,
      screenshot: png,
      pass: "session-1",
    });
    expect(fill).not.toHaveBeenCalled();
    expect(slow.runs).toEqual([["session-1", 22_000]]);
    expect(slow.writes).toEqual([]);
    // The same 14 s after a 5-second session-1 leave room for both.
    const quick = fakeMachine(
      { "session-1": first, "session-2": observed },
      { "session-1": 5_000 },
      26_000,
    );
    expect((await drive(quick, sessionBundle, fill)).pass).toBe("session-2");
    expect(quick.runs).toEqual([
      ["session-1", 17_000],
      ["session-2", 12_000],
    ]);
  });

  it("gives unavailable once a step fill attached files that session-2 no longer has time to use", async () => {
    const first = {
      ...observed,
      misses: [{ url: prices, type: "fetch", step: 0 }],
    };
    for (const [cost, fillMs] of [
      // Too little left for any pass.
      [2_000, 30_000],
      // Room for a pass (6 s), but not for repeating a 9-second session-1.
      [9_000, 18_000],
    ] as const) {
      const fake = fakeMachine(
        { "session-1": first, "session-2": observed },
        { "session-1": cost },
      );
      const slowFill = vi.fn<SessionHooks["fill"]>(async () => {
        fake.clock.at += fillMs;
        return [data(prices)];
      });
      // The lists now hold a file session-1 never had, so its observation is not returned.
      expect(await drive(fake, sessionBundle, slowFill)).toEqual({
        result: { error: "unavailable" },
        pass: "session-2",
      });
      expect(slowFill).toHaveBeenCalledOnce();
      expect(fake.runs.map(([pass]) => pass)).toEqual(["session-1"]);
      expect(fake.writes.map((write) => write.path)).toEqual(["fill-1.json"]);
    }
  });

  it("fills the misses of a stopped follow, and of the observation after it, for the page that was loaded", async () => {
    const follow = "https://pricing.example/faq";
    const late = "https://pricing.example/api/late.json";
    const input = sessionInput.parse({
      ...sessionBundle,
      documents: [
        ...sessionBundle.documents,
        { url: follow, html: "<p>FAQ</p>", resources: [] },
      ],
      path: [
        ...sessionPath,
        {
          kind: "click",
          target: { role: "button", name: "Load later", nth: 0 },
          observation: 2,
        },
        {
          kind: "follow",
          target: { url: follow, nth: null },
          url: follow,
          requested: follow,
          observation: 2,
        },
      ],
    });
    const first = {
      ...observed,
      steps: [
        observed.steps[0]!,
        {
          signature: "click:button:Load later:0:pressed",
          role: "button",
          name: "Load later",
          state: "pressed",
          sends: 0,
        },
      ],
      misses: [
        { url: prices, type: "fetch", step: 1 },
        // Requested by the first page while the follow looked for its link.
        { url: late, type: "fetch", step: 2 },
      ],
      stopped: { step: 2, reason: "missing" },
    } satisfies SessionResult;
    const fake = fakeMachine({ "session-1": first, "session-2": first });
    const fill = hook((misses) => misses.map((miss) => data(miss.url)));
    await drive(fake, input, fill);
    expect(fill.mock.calls).toEqual([[pageUrl, first.misses, "step"]]);
    expect(fake.writes).toEqual([
      {
        path: "fill-1.json",
        content: { document: pageUrl, resources: [data(prices), data(late)] },
      },
    ]);
  });

  it("gives unavailable when no session pass fits, and throws when a session pass fails", async () => {
    const short = fakeMachine({ "session-1": observed }, {}, 40_000);
    expect(await drive(short, sessionBundle)).toEqual({
      result: { error: "unavailable" },
      pass: "session-1",
    });
    expect(short.runs).toEqual([]);
    const crashed = fakeMachine({ "session-1": observed });
    crashed.exits["session-1"] = 1;
    await expect(drive(crashed, sessionBundle)).rejects.toThrow();
    const silent = fakeMachine({});
    await expect(drive(silent, sessionBundle)).rejects.toThrow();
    const malformed = fakeMachine({
      "session-1": { ...observed, extra: true },
    });
    await expect(drive(malformed, sessionBundle)).rejects.toThrow();
  });
});

describe("validateSession", () => {
  const replayInput = sessionInput.parse({
    ...sessionBundle,
    path: [
      {
        ...sessionPath[0],
        label: "Opened the page",
        signature: "open:" + pageUrl,
        resources: [0],
      },
      {
        kind: "click",
        target: { role: "button", name: "Monthly", nth: 0 },
        observation: 2,
      },
    ],
    replayed: 1,
  });
  const clicked = {
    ...observed,
    steps: [
      observed.steps[0],
      {
        signature: "click:button:Monthly:0:selected",
        role: "button",
        name: "Monthly",
        state: "selected",
        sends: 0,
      },
    ],
  };

  it("accepts a matching observation and returns a VM refusal as it is", () => {
    expect(validateSession(observed, sessionBundle, png)).toEqual({
      ...observed,
      screenshot: png,
    });
    expect(validateSession(clicked, replayInput, png)).toMatchObject({
      steps: clicked.steps,
    });
    expect(
      validateSession(
        {
          ...observed,
          final: {
            ...observed.final,
            location: pageUrl + "?billing=monthly#plans",
          },
        },
        sessionBundle,
        png,
      ),
    ).toBeTruthy();
    expect(
      validateSession(
        { error: "leftPage", step: 0, target: "https://other.example/" },
        sessionBundle,
      ),
    ).toEqual({
      error: "leftPage",
      step: 0,
      target: "https://other.example/",
    });
  });

  it.each([
    [
      "a wrong final URL",
      {
        ...observed,
        final: { ...observed.final, url: "https://other.example/team" },
      },
    ],
    [
      "a cross-origin location",
      {
        ...observed,
        final: { ...observed.final, location: "https://other.example/team" },
      },
    ],
    [
      "a location with credentials",
      {
        ...observed,
        final: {
          ...observed.final,
          location: "https://user:pw@pricing.example/team",
        },
      },
    ],
    ["extra keys", { ...observed, untrusted: "bytes" }],
    [
      "extra keys in final",
      { ...observed, final: { ...observed.final, script: "x" } },
    ],
    [
      "a step the path does not have",
      { ...observed, steps: [...observed.steps, observed.steps[0]] },
    ],
    [
      "another document's signature",
      {
        ...observed,
        steps: [{ signature: "open:https://pricing.example/other", sends: 0 }],
      },
    ],
    [
      "a stop at the open",
      { ...observed, steps: [], stopped: { step: 0, reason: "missing" } },
    ],
    [
      "more than four selects with options",
      {
        ...observed,
        final: {
          ...observed.final,
          controls: Array.from({ length: 5 }, (_, nth) => ({
            role: "combobox",
            name: "Currency",
            nth,
            inView: true,
            index: 0,
            options: [{ label: "USD", selected: true }],
          })),
        },
      },
    ],
  ])("rejects %s", (_, value) => {
    expect(() => validateSession(value, sessionBundle, png)).toThrow();
  });

  it("rejects replays that differ, stops and misses at replayed steps, and refusals beyond the path", () => {
    for (const value of [
      {
        ...clicked,
        steps: [
          { signature: "open:" + pageUrl + "?x", sends: 0 },
          clicked.steps[1],
        ],
      },
      {
        ...clicked,
        steps: [
          clicked.steps[0],
          { ...clicked.steps[1], signature: "scroll:down" },
        ],
      },
      { ...observed, steps: [], stopped: { step: 0, reason: "missing" } },
      { ...clicked, misses: [{ url: prices, type: "fetch", step: 0 }] },
    ])
      expect(() => validateSession(value, replayInput, png)).toThrow();
    expect(
      validateSession(
        { ...observed, stopped: { step: 1, reason: "missing" } },
        replayInput,
        png,
      ),
    ).toMatchObject({ stopped: { step: 1 } });
    expect(() =>
      validateSession({ error: "replay", step: 2 }, replayInput),
    ).toThrow();
    // Both steps replayed: the click must reproduce its recorded state exactly.
    const twice = sessionInput.parse({
      ...replayInput,
      path: [
        replayInput.path[0],
        {
          ...replayInput.path[1],
          label: "Selected “Monthly”",
          signature: "click:button:Monthly:0:selected",
          resources: [0],
        },
      ],
      replayed: 2,
    });
    expect(validateSession(clicked, twice, png)).toMatchObject({
      steps: clicked.steps,
    });
    expect(() =>
      validateSession(
        {
          ...clicked,
          steps: [
            clicked.steps[0],
            {
              ...clicked.steps[1],
              signature: "click:button:Monthly:0:cleared",
              state: "cleared",
            },
          ],
        },
        twice,
        png,
      ),
    ).toThrow();
  });

  it("rejects misses of steps that never ran", () => {
    const three = sessionInput.parse({
      ...replayInput,
      path: [
        ...replayInput.path,
        {
          kind: "click",
          target: { role: "button", name: "Annual", nth: 0 },
          observation: 2,
        },
      ],
    });
    const stopped = {
      ...observed,
      stopped: { step: 1, reason: "missing" },
    } as const;
    const miss = (step: number) => [{ url: prices, type: "fetch", step }];
    // A request made while the stopped step looked for its target belongs to that step.
    expect(
      validateSession({ ...stopped, misses: miss(1) }, three, png),
    ).toMatchObject({ stopped: { step: 1 }, misses: miss(1) });
    expect(() =>
      validateSession({ ...stopped, misses: miss(2) }, three, png),
    ).toThrow();
    expect(
      validateSession({ ...clicked, misses: miss(1) }, replayInput, png),
    ).toMatchObject({ misses: miss(1) });
    expect(() =>
      validateSession({ ...clicked, misses: miss(2) }, replayInput, png),
    ).toThrow();
  });

  it.each([
    undefined,
    Buffer.alloc(1),
    Buffer.alloc(524_289),
    png.subarray(1),
    screenshotPng(480, 640),
  ])("rejects an observation without a valid 960 × 640 screenshot", (image) => {
    expect(() => validateSession(observed, sessionBundle, image)).toThrow();
  });
});
