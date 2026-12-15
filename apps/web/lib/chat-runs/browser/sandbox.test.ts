import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";
import { RUNTIME_IMAGE } from "../compute/sandbox";
import { visitPage, validateObservation } from "./sandbox";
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
