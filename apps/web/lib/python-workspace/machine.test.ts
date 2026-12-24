import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Writable } from "node:stream";

const sdk = vi.hoisted(() => ({
  create: vi.fn(),
  get: vi.fn(),
  APIError: class extends Error {
    constructor(readonly response: { status: number }) {
      super("account acme, project secret");
    }
  },
}));
vi.mock("@vercel/sandbox", () => ({ Sandbox: { create: sdk.create, get: sdk.get }, APIError: sdk.APIError }));
import { FAKE_IMAGE, workspaceImage } from "./image";
import { fakeProvider } from "./fake";
import { realMachines, workspaceMachines } from "./machine";

const name = "sl-w-0b0a0908-0706-4504-8302-010000000000";
const signal = new AbortController().signal;
const machines = realMachines(FAKE_IMAGE);

function machine(change: Record<string, unknown> = {}, ofSession: Record<string, unknown> = {}) {
  const session = {
    status: "running", region: "fra1", networkPolicy: "deny-all", routes: [], timeout: 300_000,
    createdAt: new Date(0), startedAt: new Date(1_000),
    extendTimeout: vi.fn(), writeFiles: vi.fn(), readFile: vi.fn(), runCommand: vi.fn(), update: vi.fn(),
    ...ofSession,
  };
  return {
    session,
    sandbox: {
      name, image: FAKE_IMAGE.ref, architecture: "amd64", persistent: false, networkPolicy: "deny-all",
      networkId: undefined, credentials: undefined, mounts: undefined, routes: [], vcpus: 2, region: "fra1",
      tags: { k: "w", v: "1" }, currentSession: () => session, stop: vi.fn(), delete: vi.fn(), update: vi.fn(),
      runCommand: vi.fn(), readFile: vi.fn(),
      ...change,
    },
  };
}

beforeEach(() => {
  sdk.create.mockReset();
  sdk.get.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

it("asks for exactly this machine: no network, ports, environment, storage or owner data", async () => {
  sdk.create.mockResolvedValue(machine().sandbox);
  await machines.create(name, signal);
  expect(sdk.create.mock.calls).toEqual([[{
    name, image: FAKE_IMAGE.ref, architecture: "amd64", persistent: false, timeout: 300_000,
    resources: { vcpus: 2 }, ports: [], env: {}, networkPolicy: "deny-all", tags: { k: "w", v: "1" }, region: "fra1", signal,
  }]]);
});

it("refuses a machine that differs in any setting, when it is made and whenever it is found again", async () => {
  const wrong: [string, Record<string, unknown>, Record<string, unknown>?][] = [
    ["name", { name: name.replace("0b", "0c") }], ["image", { image: "other@sha256:" + "1".repeat(64) }], ["no image", { image: undefined }],
    ["another repository of the same ending", { image: "acme/app/not-" + FAKE_IMAGE.ref.split("/").at(-1) }],
    ["architecture", { architecture: "arm64" }], ["persistent", { persistent: true }], ["network", { networkPolicy: "allow-all" }],
    ["session network", {}, { networkPolicy: { allow: ["a.test"] } }], ["private network", { networkId: "net" }], ["credentials", { credentials: {} }],
    ["mounts", { mounts: { "/a": {} } }], ["routes", { routes: [{ port: 80 }] }], ["session routes", {}, { routes: [{ port: 80 }] }], ["processors", { vcpus: 4 }],
    ["region", { region: "iad1" }], ["session region", {}, { region: "iad1" }], ["tags", { tags: { k: "w", v: "1", owner: "x" } }], ["no tags", { tags: undefined }],
  ];
  for (const [what, change, ofSession] of wrong) {
    const { sandbox } = machine(change, ofSession);
    sdk.create.mockResolvedValue(sandbox);
    sdk.get.mockResolvedValue(sandbox);
    await expect(machines.create(name, signal), what).rejects.toMatchObject({ kind: "policy" });
    await expect(machines.attach(name, signal), what).rejects.toMatchObject({ kind: "policy" });
  }
});

it("knows its image under the full path the service puts in front of it", async () => {
  const image = { ...FAKE_IMAGE, ref: "signloop-python@sha256:" + "f".repeat(64), known: ["signloop-python@sha256:" + "f".repeat(64)] };
  const real = realMachines(image);
  sdk.create.mockResolvedValue(machine({ image: `acme/app/${image.ref}` }).sandbox);
  await expect(real.create(name, signal)).resolves.toMatchObject({ name });
  for (const other of [`acme/app/not-${image.ref}`, `acme/app/${image.ref}0`, `acme/app/${image.ref.replace("ff", "fe")}`]) {
    sdk.create.mockResolvedValue(machine({ image: other }).sandbox);
    await expect(real.create(name, signal), other).rejects.toMatchObject({ kind: "policy" });
  }
});

it("finds a running machine without ever starting one again", async () => {
  const { sandbox, session } = machine();
  sdk.get.mockResolvedValue(sandbox);
  const found = await machines.attach(name, signal);
  expect(sdk.get).toHaveBeenCalledWith({ name, resume: false, signal });
  if (typeof found === "string") throw new Error(found);
  expect(found.expiresAt()).toBe(301_000);
  await found.extend(5_000, signal);
  expect(session.extendTimeout).toHaveBeenCalledWith(5_000, { signal });
  for (const status of ["stopped", "failed", "aborted"]) {
    sdk.get.mockResolvedValue(machine({}, { status }).sandbox);
    expect(await machines.attach(name, signal), status).toBe("gone");
  }
  sdk.get.mockResolvedValue(machine({}, { status: "pending" }).sandbox);
  expect(await machines.attach(name, signal)).toBe("unknown");
  sdk.get.mockRejectedValue(new sdk.APIError({ status: 404 }));
  expect(await machines.attach(name, signal)).toBe("gone");
  sdk.get.mockRejectedValue(new sdk.APIError({ status: 500 }));
  expect(await machines.attach(name, signal)).toBe("unknown");
  expect(await machines.attach("sl-c-" + name.slice(5), signal)).toBe("unknown");
});

it("runs root's programs through the pinned session, with an empty environment, and keeps only the last output", async () => {
  const { sandbox, session } = machine();
  sdk.create.mockResolvedValue(sandbox);
  session.runCommand.mockImplementation(async ({ stdout }: { stdout: Writable }) => {
    const letter = Buffer.from("ş");
    stdout.write(letter.subarray(0, 1));
    stdout.write(letter.subarray(1));
    stdout.write("x".repeat(10_000) + "\nSL-RECEIPT abc\n");
    return { exitCode: 0 };
  });
  const heard: string[] = [];
  const made = await machines.create(name, signal);
  const { tail, exitCode } = await made.run("/opt/sl/bin/sl-cell", ["c1", "1000"], { timeoutMs: 5, signal, onStdout: (text) => heard.push(text) });
  expect(session.runCommand.mock.calls[0]![0]).toMatchObject({ cmd: "/opt/sl/bin/sl-cell", args: ["c1", "1000"], sudo: true, env: {}, cwd: "/", timeoutMs: 5 });
  expect(exitCode).toBe(0);
  expect(tail).toHaveLength(4_096);
  expect(tail.endsWith("SL-RECEIPT abc\n")).toBe(true);
  expect(heard.join("")).toMatch(/^şx/);
  expect((await made.run("/opt/sl/bin/sl-stage", [], { timeoutMs: 5, signal, tailCharacters: 20_000 })).tail).toMatch(/^şx{10000}\nSL-RECEIPT abc\n$/);
  // Never the machine's own methods, which may start it again, nor a change of its settings.
  for (const method of [sandbox.runCommand, sandbox.readFile, sandbox.update, session.update]) expect(method).not.toHaveBeenCalled();
});

it("reads no more of a file than it was told to expect", async () => {
  const { sandbox, session } = machine();
  sdk.create.mockResolvedValue(sandbox);
  const made = await machines.create(name, signal);
  session.readFile.mockImplementation(async () => [Buffer.from("abc"), Buffer.from("def")]);
  expect(await made.readFile("/sl/outbox/a", 6, signal)).toEqual(Buffer.from("abcdef"));
  await expect(made.readFile("/sl/outbox/a", 5, signal)).rejects.toMatchObject({ kind: "too_large" });
  session.readFile.mockResolvedValue(null);
  expect(await made.readFile("/sl/outbox/a", 5, signal)).toBeNull();
});

it("tells a full service from other failures, in its own words", async () => {
  sdk.create.mockRejectedValue(new sdk.APIError({ status: 429 }));
  await expect(machines.create(name, signal)).rejects.toMatchObject({ kind: "busy", message: "Workspace machine: busy" });
  sdk.create.mockRejectedValue(new sdk.APIError({ status: 400 }));
  await expect(machines.create(name, signal)).rejects.toMatchObject({ kind: "failed", message: expect.not.stringContaining("acme") });
});

it("counts a missing machine as removed only when none can still appear", async () => {
  const { sandbox } = machine();
  sdk.get.mockResolvedValue(sandbox);
  expect(await machines.remove(name, false)).toBe(true);
  expect(sandbox.delete).toHaveBeenCalled();
  sdk.get.mockRejectedValue(new sdk.APIError({ status: 404 }));
  expect(await machines.remove(name, false)).toBe(false);
  expect(await machines.remove(name, true)).toBe(true);
  sdk.get.mockRejectedValue(new sdk.APIError({ status: 500 }));
  expect(await machines.remove(name, true)).toBe(false);
});

it("takes the stand-in only beside a local database, away from Vercel", async () => {
  vi.stubEnv("SIGNLOOP_SANDBOX_FAKE", "local");
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("POSTGRES_URL", "postgresql://localhost/db");
  expect(workspaceImage()).toBe(FAKE_IMAGE);
  for (const [key, value] of [["VERCEL_ENV", "production"], ["VERCEL_ENV", "preview"], ["VERCEL", "1"], ["POSTGRES_URL", "postgresql://db.example.test/db"], ["SIGNLOOP_SANDBOX_FAKE", "1"]] as const) {
    vi.stubEnv(key, value);
    expect(workspaceImage(), key).not.toBe(FAKE_IMAGE);
    expect(await workspaceMachines()).not.toBe(fakeProvider);
    vi.stubEnv(key, key === "POSTGRES_URL" ? "postgresql://localhost/db" : key === "SIGNLOOP_SANDBOX_FAKE" ? "local" : "");
  }
});
