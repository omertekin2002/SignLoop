import type { Sandbox } from "@vercel/sandbox";
import { z } from "zod";
import {
  BROWSER_LAUNCH,
  BROWSER_LOCK,
  BROWSER_MANIFEST,
  OBSERVE,
} from "./runtime";
import {
  RUNTIME_IMAGE,
  SANDBOX_SECONDS,
  readSandboxFile,
  removeSandbox,
  sandboxName,
} from "../compute/sandbox";
import type { PageBundle } from "./pages";

import { validScreenshot, MAX_SCREENSHOT } from "./png";
const resultSchema = z.union([
  z.strictObject({
    error: z.enum([
      "navigation",
      "login",
      "control",
      "unstable",
      "oversize",
      "unavailable",
    ]),
  }),
  z.strictObject({
    url: z.string().max(2048),
    title: z.string().max(240),
    text: z.string().min(1).max(12_000),
    view: z.enum(["monthly", "annual", "observe"]),
  }),
]);
type Observed = z.infer<typeof resultSchema>;
export type BrowserVisit =
  | Extract<Observed, { error: string }>
  | (Extract<Observed, { url: string }> & { screenshot: Buffer });
export type BrowserResult = {
  result: BrowserVisit | null;
  seconds: number;
  removed: boolean;
};

function file(path: string, data: string) {
  return { path: "/vercel/" + path, content: Buffer.from(data) };
}

const MAX_BUNDLE = 4 * 1024 * 1024;
export const fitsBundle = (input: PageBundle) =>
  Buffer.byteLength(JSON.stringify(input)) <= MAX_BUNDLE;

export function validateObservation(
  data: unknown,
  input: PageBundle,
  image?: Buffer,
): BrowserVisit {
  const result = resultSchema.parse(data);
  if ("error" in result) return result;
  if (
    input.url !== result.url ||
    (input.view !== "observe" && input.view !== result.view) ||
    !image ||
    !validScreenshot(image, true)
  )
    throw Error("Invalid browser evidence");
  return { ...result, screenshot: image };
}

/** The first stage can get only the frozen public packages and knows nothing
 * about the task. Both the VM's active and stored network policies must be
 * locked down before any page byte arrives. `created` receives the machine as
 * soon as it exists, so the caller removes it by reference whatever happens
 * next and never looks it up by name. Shared by `visitPage` and the session
 * runtime (`session-sandbox.ts`). */
export async function startBrowserMachine(
  name: string,
  signal: AbortSignal,
  created: (machine: Sandbox) => void,
): Promise<Sandbox> {
  const { Sandbox } = await import("@vercel/sandbox");
  signal.throwIfAborted();
  const bootstrap = { allow: ["registry.npmjs.org"] };
  const machine = await Sandbox.create({
    name,
    image: RUNTIME_IMAGE,
    architecture: "amd64",
    persistent: false,
    timeout: SANDBOX_SECONDS * 1000,
    resources: { vcpus: 1 },
    ports: [],
    env: {},
    networkPolicy: bootstrap,
    signal,
  });
  created(machine);
  if (
    machine.name !== name ||
    machine.image !== RUNTIME_IMAGE ||
    machine.architecture !== "amd64" ||
    machine.persistent !== false ||
    JSON.stringify(machine.networkPolicy) !== JSON.stringify(bootstrap) ||
    machine.networkId ||
    machine.vcpus !== 1 ||
    machine.routes.length ||
    machine.timeout !== SANDBOX_SECONDS * 1000
  )
    throw Error("Unexpected browser policy");
  await machine.writeFiles(
    [file("package.json", BROWSER_MANIFEST), file("bun.lock", BROWSER_LOCK)],
    { signal },
  );
  const install = await machine.runCommand({
    cmd: "/usr/local/bin/bun",
    args: ["install", "--frozen-lockfile", "--ignore-scripts"],
    cwd: "/vercel",
    timeoutMs: 12000,
    signal,
  });
  if (install.exitCode !== 0) throw Error("Browser unavailable");
  await machine.update({ networkPolicy: "deny-all" }, { signal });
  if (machine.networkPolicy !== "deny-all") throw Error("Browser not offline");
  signal.throwIfAborted();
  return machine;
}

/** Never resume a browser session. */
export async function visitPage(
  name: string,
  input: PageBundle,
  abort: AbortSignal,
): Promise<BrowserResult> {
  abort.throwIfAborted();
  if (!sandboxName.test(name)) throw Error("Invalid sandbox name");
  const page = file("page.json", JSON.stringify(input));
  if (page.content.length > MAX_BUNDLE)
    return { result: null, removed: true, seconds: 0 };
  const start = Date.now();
  const signal = AbortSignal.any([abort, AbortSignal.timeout(52_000)]);
  let machine: Sandbox | undefined;
  let result: BrowserVisit | null = null;
  let removed = false;
  try {
    machine = await startBrowserMachine(name, signal, (created) => {
      machine = created;
    });
    await machine.writeFiles(
      [page, file("observe.mjs", OBSERVE), file("browser.sh", BROWSER_LAUNCH)],
      { signal },
    );
    const command = await machine.runCommand({
      cmd: "/usr/bin/unshare",
      args: [
        "--mount",
        "--net",
        "--pid",
        "--fork",
        "--kill-child",
        "/bin/sh",
        "/vercel/browser.sh",
      ],
      cwd: "/vercel",
      sudo: true,
      timeoutMs: 20_000,
      signal,
    });
    if (command.exitCode !== 0) throw Error("No observation");
    const json = await readSandboxFile(
      machine,
      "result/observation.json",
      86_016,
      signal,
    );
    if (!json) throw Error("No observation");
    const value = resultSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json)),
    );
    const screenshot =
      "error" in value
        ? undefined
        : await readSandboxFile(
            machine,
            "result/screen.png",
            MAX_SCREENSHOT,
            signal,
          );
    result = validateObservation(value, input, screenshot);
  } catch {
    // Never put sandbox diagnostics, input data or an upstream URL in a workflow error.
    result = null;
  } finally {
    removed = await removeSandbox(name, machine);
  }
  if (signal.aborted || !removed || !result)
    return { result: null, removed, seconds: SANDBOX_SECONDS };
  return {
    result,
    removed,
    seconds: Math.min(
      SANDBOX_SECONDS,
      Math.max(1, Math.ceil((Date.now() - start) / 1000)),
    ),
  };
}
