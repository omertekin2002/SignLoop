import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeSandbox,
  removeSandbox,
  RUNTIME_IMAGE,
  SANDBOX_SECONDS,
  type Program,
} from "./sandbox";
import { LAUNCH, RENDER, SUPERVISE } from "./runtime";
import { MAX_CHAT_GENERATED_FILE_BYTES } from "@/lib/chat-files-constants";

const service = vi.hoisted(() => ({
  Sandbox: { create: vi.fn(), get: vi.fn() },
  APIError: class extends Error {
    constructor(readonly response: { status: number }) {
      super("provider information");
    }
  },
}));
vi.mock("@vercel/sandbox", () => service);
const name = "sl-c-" + randomUUID();
const program: Program = {
  language: "py",
  script: Buffer.from("print('synthetic')"),
  inputs: [
    {
      data: Buffer.from("Heading\n7"),
      extension: "csv",
      rows: [["Heading"], ["7"]],
    },
  ],
};
const receipt = {
  exitCode: 0,
  stdout: "synthetic\n",
  stderr: "",
  oversized: false,
};
const bytes = (value: unknown) =>
  Readable.from([Buffer.from(JSON.stringify(value))]);
function machine() {
  return {
    name,
    architecture: "amd64",
    image: RUNTIME_IMAGE,
    persistent: false,
    networkPolicy: "deny-all",
    networkId: undefined,
    vcpus: 1,
    routes: [],
    timeout: 45_000,
    writeFiles: vi.fn().mockResolvedValue(undefined),
    runCommand: vi.fn().mockResolvedValue({ exitCode: 0 }),
    readFile: vi.fn().mockImplementation(async () => bytes(receipt)),
    stop: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  };
}
const run = (input = program, controller = new AbortController()) =>
  executeSandbox(name, input, controller.signal);
describe("disposable computation adapter", () => {
  let vm: ReturnType<typeof machine>;
  beforeEach(() => {
    vm = machine();
    service.Sandbox.create.mockReset().mockResolvedValue(vm);
    service.Sandbox.get.mockReset().mockResolvedValue(vm);
  });

  it("passes fixed paths, the pinned image and only explicit input copies, with no inherited environment", async () => {
    const job = await run();
    expect(job).toMatchObject({ result: receipt, removed: true });
    expect(job.seconds).toBeGreaterThan(0);
    expect(job.seconds).toBeLessThanOrEqual(SANDBOX_SECONDS);
    expect(service.Sandbox.create).toHaveBeenCalledExactlyOnceWith({
      name,
      image: RUNTIME_IMAGE,
      architecture: "amd64",
      persistent: false,
      env: {},
      ports: [],
      timeout: 45_000,
      resources: { vcpus: 1 },
      networkPolicy: "deny-all",
      signal: expect.any(AbortSignal),
    });
    expect(RUNTIME_IMAGE).toMatch(/@sha256:[\da-f]{64}$/);
    const files = vm.writeFiles.mock.calls[0]![0] as {
      path: string;
      content: Buffer;
    }[];
    expect(files.map((f) => f.path)).toEqual([
      "/vercel/main.py",
      "/vercel/input-1.csv",
      "/vercel/inputs.json",
      "/vercel/report.json",
      "/vercel/supervise.py",
      "/vercel/launch.sh",
      "/vercel/render.py",
    ]);
    expect(files.map((f) => f.content.toString())).toEqual([
      program.script.toString(),
      program.inputs[0]!.data.toString(),
      JSON.stringify([{ path: "input-1.csv", rows: program.inputs[0]!.rows }]),
      "{}",
      SUPERVISE,
      LAUNCH,
      RENDER,
    ]);
    expect(vm.runCommand).toHaveBeenCalledExactlyOnceWith({
      cmd: "/usr/bin/python3",
      args: ["-I", "-B", "/vercel/supervise.py", "py", "none"],
      sudo: true,
      cwd: "/vercel",
      env: {},
      timeoutMs: 20_000,
      signal: expect.any(AbortSignal),
    });
    expect(vm.stop).toHaveBeenCalledOnce();
    expect(vm.delete).toHaveBeenCalledExactlyOnceWith({
      deleteOrphanSnapshots: true,
      signal: expect.any(AbortSignal),
    });
    expect(vm.stop.mock.invocationCallOrder[0]).toBeLessThan(
      vm.delete.mock.invocationCallOrder[0]!,
    );
    expect(service.Sandbox.get).not.toHaveBeenCalled();
  });
  it.each([
    { architecture: "arm64" },
    { persistent: true },
    { image: "unpinned" },
    { networkPolicy: "allow-all" },
    { networkId: "attached" },
    { vcpus: 2 },
    { routes: [{ port: 80 }] },
    { timeout: 90_000 },
  ])(
    "refuses a changed allocation %j before writing anything",
    async (fields) => {
      Object.assign(vm, fields);
      expect(await run()).toEqual({ result: null, removed: true, seconds: 45 });
      expect(vm.writeFiles).not.toHaveBeenCalled();
      expect(vm.runCommand).not.toHaveBeenCalled();
      expect(vm.delete).toHaveBeenCalledOnce();
    },
  );

  it("does not start unbounded or malformed jobs or touch unrelated machines", async () => {
    for (const data of [
      Buffer.alloc(0),
      Buffer.alloc(MAX_CHAT_GENERATED_FILE_BYTES + 1),
    ]) {
      await expect(run({ ...program, script: data })).rejects.toThrow();
      await expect(
        run({ ...program, inputs: [{ extension: "csv", data }] }),
      ).rejects.toThrow();
    }
    await expect(
      run({
        ...program,
        inputs: [{ extension: "other", data: Buffer.from("x") }],
      }),
    ).rejects.toThrow();
    await expect(
      run({ ...program, inputs: Array(5).fill(program.inputs[0]) }),
    ).rejects.toThrow();
    await expect(
      executeSandbox("other", program, new AbortController().signal),
    ).rejects.toThrow();
    expect(await removeSandbox("other")).toBe(false);
    expect(service.Sandbox.create).not.toHaveBeenCalled();
    expect(service.Sandbox.get).not.toHaveBeenCalled();
    vm.name = "unrelated";
    expect(await run()).toMatchObject({ result: null, removed: false });
    expect(vm.writeFiles).not.toHaveBeenCalled();
    expect(vm.stop).not.toHaveBeenCalled();
    expect(vm.delete).not.toHaveBeenCalled();
  });

  it.each(["writeFiles", "runCommand", "readFile"] as const)(
    "removes the machine when %s fails and omits internal details",
    async (method) => {
      vm[method].mockRejectedValue(Error("synthetic internal error"));
      expect(await run()).toEqual({ result: null, removed: true, seconds: 45 });
      expect(vm.stop).toHaveBeenCalledOnce();
      expect(vm.delete).toHaveBeenCalledOnce();
    },
  );
  it("stops and deletes after cancellation using fresh deadlines and discards the result", async () => {
    const abort = new AbortController();
    vm.runCommand.mockImplementationOnce(async () => {
      abort.abort();
      return { exitCode: 0 };
    });
    expect(await run(program, abort)).toEqual({
      result: null,
      removed: true,
      seconds: 45,
    });
    expect(vm.stop.mock.calls[0]![0].signal.aborted).toBe(false);
    expect(vm.delete.mock.calls[0]![0].signal.aborted).toBe(false);
    await expect(run(program, abort)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(service.Sandbox.create).toHaveBeenCalledOnce();
  });
  it("looks up an ambiguous create once without resuming or replacing it", async () => {
    service.Sandbox.create.mockRejectedValueOnce(
      Error("start outcome unknown"),
    );
    vm.stop.mockRejectedValueOnce(Error("already stopped"));
    expect(await run()).toEqual({ result: null, removed: true, seconds: 45 });
    expect(service.Sandbox.create).toHaveBeenCalledOnce();
    expect(service.Sandbox.get).toHaveBeenCalledExactlyOnceWith({
      name,
      resume: false,
      signal: expect.any(AbortSignal),
    });
    expect(vm.delete).toHaveBeenCalledOnce();
    expect(vm.runCommand).not.toHaveBeenCalled();
  });
  it("keeps uncertain cleanup claims and only accepts aged missing machines", async () => {
    vm.delete.mockRejectedValue(Error("transient"));
    expect(await run()).toMatchObject({ seconds: 45, removed: false });
    service.Sandbox.get.mockRejectedValue(
      new service.APIError({ status: 404 }),
    );
    expect(await removeSandbox(name)).toBe(false);
    expect(await removeSandbox(name, undefined, true)).toBe(true);
    service.Sandbox.get.mockRejectedValue(
      new service.APIError({ status: 503 }),
    );
    expect(await removeSandbox(name, undefined, true)).toBe(false);
  });
  it("bounds streamed results including multi-byte text and fails closed on bad receipts", async () => {
    for (const data of [
      null,
      Readable.from([Buffer.alloc(100_000), Buffer.alloc(12_001)]),
      bytes({ ...receipt, stdout: "😀".repeat(3000) }),
      bytes({ ...receipt, stderr: "x".repeat(8193) }),
      bytes({ ...receipt, other: true }),
      bytes({ ...receipt, exitCode: null }),
      Readable.from([Buffer.from([255])]),
    ]) {
      vm.readFile.mockResolvedValueOnce(data);
      expect(await run()).toEqual({ result: null, removed: true, seconds: 45 });
    }
  });
  it("never collects an unchecked report and caps the actual bytes", async () => {
    const report = {
      ...program,
      language: "js" as const,
      report: {
        name: "summary.xlsx",
        numericCells: ["A2"],
        sourceFormulas: {},
      },
    };
    vm.runCommand.mockResolvedValueOnce({ exitCode: 1 });
    expect((await run(report)).result).toBeNull();
    expect(vm.readFile).not.toHaveBeenCalled();
    vm.readFile.mockResolvedValueOnce(bytes({ ...receipt, exitCode: 1 }));
    expect((await run(report)).result?.exitCode).toBe(1);
    expect(vm.readFile).toHaveBeenCalledOnce();
    vm.readFile
      .mockResolvedValueOnce(bytes({ ...receipt, stdout: "" }))
      .mockResolvedValueOnce(
        Readable.from([
          Buffer.alloc(MAX_CHAT_GENERATED_FILE_BYTES),
          Buffer.from("x"),
        ]),
      );
    expect((await run(report)).result).toBeNull();
    vm.readFile
      .mockResolvedValueOnce(bytes({ ...receipt, stdout: "" }))
      .mockResolvedValueOnce(Readable.from([Buffer.from("expected bytes")]));
    const result = await run(report);
    expect(result.result?.file?.toString()).toBe("expected bytes");
    expect(vm.runCommand.mock.calls.at(-1)![0].args.slice(-2)).toEqual([
      "js",
      "xlsx",
    ]);
  });
});
