import { z } from "zod";
import type { Sandbox, Session } from "@vercel/sandbox";
import { MAX_CHAT_GENERATED_FILE_BYTES } from "@/lib/chat-files-constants";
import { JOB_MARGIN_SECONDS, sandboxName, wallSeconds } from "./handle";
import { LAUNCH, RENDER, SUPERVISE } from "./runtime";
import type { renderSpec } from "./table";

export { sandboxName };
export const SANDBOX_SECONDS = 45;
export const LOG_BYTES = 16_384;
export const RUNTIME_IMAGE =
  "vercel/sandbox/universal@sha256:bb88c61f27c6f63dacaafe1443ecd793b004d410493a0d9317a54ef24b91b0c1";
export type Program = {
  language: "py" | "js";
  script: Buffer;
  inputs: { data: Buffer; extension: string; rows?: string[][] }[];
  report?: ReturnType<typeof renderSpec>;
};
const clean = (s: string) =>
  s.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, (ch) =>
    "\r\n\t".includes(ch) ? ch : "\ufffd",
  );
const log = z
  .string()
  .max(LOG_BYTES / 2)
  .transform(clean)
  .refine((value) => Buffer.byteLength(value, "utf8") <= LOG_BYTES / 2);
const receipt = z.strictObject({
  exitCode: z.number().int().min(-255).max(255),
  stdout: log,
  stderr: log,
  oversized: z.boolean(),
});
export type Execution = z.output<typeof receipt> & { file?: Buffer };
export type SandboxResult = {
  result: Execution | null;
  removed: boolean;
  seconds: number;
};

/** No paths, environment, shell arguments, ports or sources come from an
 * upload or model. The VM receives newly named copies of authorized bytes. */
export function bundle(program: Program) {
  const { inputs, script, report, language } = program;
  if (
    !["py", "js"].includes(language) ||
    !script.length ||
    script.length > MAX_CHAT_GENERATED_FILE_BYTES ||
    inputs.length > 4
  )
    throw Error("Invalid program");
  const manifest = inputs.map(({ data, extension, rows }, i) => {
    if (
      !/^(?:txt|md|pdf|docx|csv|xlsx|py|js)$/.test(extension) ||
      !data.length ||
      data.length > MAX_CHAT_GENERATED_FILE_BYTES
    )
      throw Error("Invalid input");
    return { path: "input-" + (i + 1) + "." + extension, rows };
  });
  const files = [
    { path: "main." + language, content: script },
    ...inputs.map(({ data }, i) => ({
      path: manifest[i]!.path,
      content: data,
    })),
    { path: "inputs.json", content: Buffer.from(JSON.stringify(manifest)) },
    { path: "report.json", content: Buffer.from(JSON.stringify(report ?? {})) },
    { path: "supervise.py", content: Buffer.from(SUPERVISE) },
    { path: "launch.sh", content: Buffer.from(LAUNCH) },
    { path: "render.py", content: Buffer.from(RENDER) },
  ];
  if (files.reduce((sum, f) => sum + f.content.length, 0) > 8 * 1024 * 1024)
    throw Error("Inputs too large");
  return files.map(({ path, content }) => ({
    path: "/vercel/" + path,
    content,
  }));
}

/** A stale retry must never create a replacement VM or resume an old one.
 * Only callers reconciling an aged cleanup intent may count a 404 as clean. */
export async function removeSandbox(
  name: string,
  existing?: Sandbox,
  acceptAbsent = false,
) {
  if (!sandboxName.test(name)) return false;
  try {
    const { Sandbox, APIError } = await import("@vercel/sandbox");
    let machine: Sandbox;
    try {
      machine =
        existing ??
        (await Sandbox.get({
          name,
          resume: false,
          signal: AbortSignal.timeout(5000),
        }));
    } catch (error) {
      return (
        acceptAbsent &&
        error instanceof APIError &&
        error.response.status === 404
      );
    }
    if (machine.name !== name) return false;
    try {
      await machine.stop({ signal: AbortSignal.timeout(5000) });
    } catch {
      // Expired and partially started sessions can still be deleted.
    }
    await machine.delete({
      deleteOrphanSnapshots: true,
      signal: AbortSignal.timeout(5000),
    });
    return true;
  } catch {
    return false;
  }
}

/** The allocation every computation machine must have: the pinned image, one vCPU, no network,
 * no ports, not persistent, and exactly the requested lifetime. */
export function sandboxPolicyHolds(
  machine: Sandbox,
  name: string,
  timeoutMs: number,
) {
  return !(
    machine.name !== name ||
    machine.image !== RUNTIME_IMAGE ||
    machine.architecture !== "amd64" ||
    machine.persistent !== false ||
    machine.networkPolicy !== "deny-all" ||
    machine.networkId ||
    machine.vcpus !== 1 ||
    machine.routes.length ||
    machine.timeout !== timeoutMs
  );
}

function createMachine(name: string, timeoutMs: number, signal: AbortSignal) {
  return import("@vercel/sandbox").then(({ Sandbox }) => {
    signal.throwIfAborted();
    return Sandbox.create({
      name,
      image: RUNTIME_IMAGE,
      architecture: "amd64",
      persistent: false,
      timeout: timeoutMs,
      resources: { vcpus: 1 },
      ports: [],
      env: {},
      networkPolicy: "deny-all",
      signal,
    });
  });
}

const reportFormat = (program: Program) =>
  program.report
    ? program.report.name.endsWith(".xlsx")
      ? "xlsx"
      : "csv"
    : "none";

class ResultTooLarge extends Error {}

export async function readSandboxFile(
  machine: Pick<Sandbox, "readFile"> | Pick<Session, "readFile">,
  path: string,
  limit: number,
  signal: AbortSignal,
) {
  const stream = await machine.readFile(
    { path: "/vercel/" + path },
    { signal },
  );
  if (!stream) return undefined;
  let size = 0;
  const parts: Buffer[] = [];
  for await (const part of stream) {
    signal.throwIfAborted();
    const bytes = Buffer.from(part);
    size += bytes.length;
    if (size > limit) throw new ResultTooLarge("Result too large");
    parts.push(bytes);
  }
  return Buffer.concat(parts);
}

type RecordedReceipt = z.output<typeof receipt>;

/** An absent or incomplete receipt is not proof of completion. Keep a transport
 * failure distinct so an unavailable file service cannot cause an overdue kill. */
async function readReceipt(
  machine: Pick<Sandbox, "readFile"> | Pick<Session, "readFile">,
  signal: AbortSignal,
): Promise<RecordedReceipt | null> {
  const bytes = await readSandboxFile(
    machine,
    "receipt.json",
    112_000,
    signal,
  ).catch((error: unknown) => {
    if (error instanceof ResultTooLarge) return undefined;
    throw error;
  });
  if (!bytes) return null;
  try {
    const parsed = receipt.safeParse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The supervisor's receipt, and the rendered report when the program succeeded within limits. */
async function readResults(
  machine: Pick<Sandbox, "readFile"> | Pick<Session, "readFile">,
  report: boolean,
  signal: AbortSignal,
  preloaded?: RecordedReceipt,
): Promise<Execution | null> {
  const recorded = preloaded ?? (await readReceipt(machine, signal));
  if (!recorded) return null;
  const file =
    report && recorded.exitCode === 0 && !recorded.oversized
      ? await readSandboxFile(
          machine,
          "report",
          MAX_CHAT_GENERATED_FILE_BYTES,
          signal,
        )
      : undefined;
  return { ...recorded, file };
}

/** Runs only after committing the operation reservation and cleanup intent.
 * Any ambiguous result is charged the full VM timeout. Independent cleanup
 * signals still work when the owner cancels or a lease is lost. */
export async function executeSandbox(
  name: string,
  program: Program,
  abort: AbortSignal,
): Promise<SandboxResult> {
  abort.throwIfAborted();
  if (!sandboxName.test(name)) throw Error("Invalid sandbox name");
  const files = bundle(program);
  const signal = AbortSignal.any([abort, AbortSignal.timeout(55_000)]);
  const start = Date.now();
  let machine: Sandbox | undefined;
  let removed = false;
  let result: Execution | null = null;
  try {
    machine = await createMachine(name, SANDBOX_SECONDS * 1000, signal);
    if (!sandboxPolicyHolds(machine, name, SANDBOX_SECONDS * 1000))
      throw Error("Unexpected sandbox policy");
    signal.throwIfAborted();
    await machine.writeFiles(files, { signal });
    signal.throwIfAborted();
    const command = await machine.runCommand({
      cmd: "/usr/bin/python3",
      args: [
        "-I",
        "-B",
        "/vercel/supervise.py",
        program.language,
        reportFormat(program),
      ],
      sudo: true,
      cwd: "/vercel",
      env: {},
      timeoutMs: 20_000,
      signal,
    });
    if (command.exitCode !== 0) throw Error("Sandbox launcher failed");
    result = await readResults(machine, !!program.report, signal);
  } catch {
    // Never forward provider exceptions, access tokens or URLs to a checkpoint.
    result = null;
  } finally {
    removed = await removeSandbox(name, machine);
  }
  // Let the caller acknowledge confirmed deletion even if the operation
  // lost its lease during execution. Never return data from an aborted job.
  if (signal.aborted)
    return { result: null, removed, seconds: SANDBOX_SECONDS };
  const elapsed = Math.max(1, Math.ceil((Date.now() - start) / 1000));
  return {
    result,
    removed,
    seconds:
      result && removed ? Math.min(SANDBOX_SECONDS, elapsed) : SANDBOX_SECONDS,
  };
}

/** A detached start: the supervisor's command ID, with the machine left running, or, after any
 * failure, no command and whether the machine was removed. */
export type DetachedStart =
  { command: string } | { command: null; removed: boolean };

/**
 * A long job's start: the same machine, files and policy as executeSandbox, with a lifetime of
 * the wall limit plus JOB_MARGIN_SECONDS, and the supervisor started detached with the wall limit
 * as its third argument. Runs only after the operation reservation and cleanup intent commit.
 */
export async function startSandbox(
  name: string,
  program: Program,
  seconds: number,
  abort: AbortSignal,
): Promise<DetachedStart> {
  abort.throwIfAborted();
  if (!sandboxName.test(name)) throw Error("Invalid sandbox name");
  const wall = wallSeconds.parse(seconds);
  const files = bundle(program);
  const lifetimeMs = (wall + JOB_MARGIN_SECONDS) * 1000;
  const signal = AbortSignal.any([abort, AbortSignal.timeout(55_000)]);
  let machine: Sandbox | undefined;
  try {
    machine = await createMachine(name, lifetimeMs, signal);
    if (!sandboxPolicyHolds(machine, name, lifetimeMs))
      throw Error("Unexpected sandbox policy");
    signal.throwIfAborted();
    await machine.writeFiles(files, { signal });
    signal.throwIfAborted();
    const command = await machine.runCommand({
      cmd: "/usr/bin/python3",
      args: [
        "-I",
        "-B",
        "/vercel/supervise.py",
        program.language,
        reportFormat(program),
        String(wall),
      ],
      sudo: true,
      cwd: "/vercel",
      env: {},
      detached: true,
      timeoutMs: (wall + 8) * 1000,
      signal,
    });
    signal.throwIfAborted();
    const id = command.cmdId;
    if (typeof id !== "string" || !id || id.length > 128)
      throw Error("Unexpected command");
    return { command: id };
  } catch {
    // Never forward provider exceptions, access tokens or URLs to a checkpoint.
    return { command: null, removed: await removeSandbox(name, machine) };
  }
}

type Attached = { machine: Sandbox; session: Session };

/** The machine's running session, never resumed or replaced: "gone" when the machine or its
 * session no longer exists or has stopped, "unknown" when the service could not say. */
async function attach(
  name: string,
  signal: AbortSignal,
): Promise<Attached | "gone" | "unknown"> {
  if (!sandboxName.test(name)) return "unknown";
  try {
    const { Sandbox, APIError } = await import("@vercel/sandbox");
    let machine: Sandbox;
    try {
      machine = await Sandbox.get({ name, resume: false, signal });
    } catch (error) {
      return error instanceof APIError && error.response.status === 404
        ? "gone"
        : "unknown";
    }
    if (machine.name !== name) return "unknown";
    let session: Session;
    try {
      session = machine.currentSession();
    } catch {
      return "gone";
    }
    if (session.status === "running") return { machine, session };
    return session.status === "pending" || session.status === "snapshotting"
      ? "unknown"
      : "gone";
  } catch {
    return "unknown";
  }
}

type CommandState =
  | "running"
  | "gone"
  | "unknown"
  | { exitCode: number; recorded?: RecordedReceipt };

/** The detached command's state, read through the session so a stopped machine is never resumed.
 * When `session.getCommand` leaves `exitCode` null (non-waiting query on Vercel Sandbox), falls
 * back to checking `/vercel/receipt.json`, which `supervise.py` writes atomically after any report
 * rendering completes. */
async function commandState(
  session: Session,
  command: string,
  signal: AbortSignal,
): Promise<CommandState> {
  let exitCode: number | null;
  try {
    ({ exitCode } = await session.getCommand(command, { signal }));
  } catch (error) {
    try {
      const { APIError } = await import("@vercel/sandbox");
      return error instanceof APIError &&
        [404, 410].includes(error.response.status)
        ? "gone"
        : "unknown";
    } catch {
      return "unknown";
    }
  }
  if (exitCode !== null)
    return Number.isSafeInteger(exitCode) ? { exitCode } : "unknown";
  try {
    const recorded = await readReceipt(session, signal);
    // The atomic rename is the supervisor's final success step. The program's
    // own exit code (possibly nonzero) stays in the receipt for settlement.
    return recorded ? { exitCode: 0, recorded } : "running";
  } catch {
    return "unknown";
  }
}

export type MachineProbe =
  | { state: "running" | "gone" | "unknown" }
  /** `timeoutMs`: the session's whole timeout after an extension this probe made. */
  | { state: "finished"; exitCode: number; timeoutMs?: number };

/**
 * Where a long job stands, without a claim. When the supervisor has finished, the idle machine's
 * timeout is extended by up to `extendMs`, never beyond `capMs` in all, so its result outlives a
 * wait for a slot. Each call to the service is bounded by `timeoutMs`.
 */
export async function probeSandbox(
  name: string,
  command: string,
  limits: { extendMs: number; capMs: number; timeoutMs: number },
  abort: AbortSignal,
): Promise<MachineProbe> {
  const bounded = () =>
    AbortSignal.any([abort, AbortSignal.timeout(limits.timeoutMs)]);
  const attached = await attach(name, bounded());
  if (typeof attached === "string") return { state: attached };
  const { session } = attached;
  const state = await commandState(session, command, bounded());
  if (typeof state === "string") return { state };
  const before = session.timeout;
  const by = Number.isSafeInteger(before)
    ? Math.min(limits.extendMs, limits.capMs - before)
    : 0;
  if (by <= 0) return { state: "finished", exitCode: state.exitCode };
  try {
    await session.extendTimeout(by, { signal: bounded() });
    return {
      state: "finished",
      exitCode: state.exitCode,
      timeoutMs: before + by,
    };
  } catch {
    return { state: "finished", exitCode: state.exitCode };
  }
}

export type MachineCollect =
  /** Still within its limit, or the service could not say: nothing was touched. */
  | { state: "running" }
  | { state: "unknown" }
  | { state: "overdue"; removed: boolean }
  | { state: "gone"; removed: boolean }
  | { state: "finished"; result: Execution | null; removed: boolean };

/**
 * Collect a long job under the caller's claim: read the receipt and report of a finished
 * supervisor, as executeSandbox does, then remove the machine. A supervisor still running at
 * `overdueAt` (epoch ms) is stopped with its machine and no output is accepted. A machine that is gone is
 * removed if it still exists. An aborted collect never returns data.
 */
export async function collectSandbox(
  name: string,
  command: string,
  report: boolean,
  overdueAt: number,
  abort: AbortSignal,
): Promise<MachineCollect> {
  abort.throwIfAborted();
  const signal = AbortSignal.any([abort, AbortSignal.timeout(55_000)]);
  const attached = await attach(name, signal);
  if (attached === "unknown") return { state: "unknown" };
  if (attached === "gone")
    return { state: "gone", removed: await removeSandbox(name) };
  const { machine, session } = attached;
  const state = await commandState(session, command, signal);
  if (state === "unknown") return { state: "unknown" };
  if (state === "gone")
    return { state: "gone", removed: await removeSandbox(name, machine) };
  if (state === "running") {
    if (Date.now() < overdueAt) return { state: "running" };
    return { state: "overdue", removed: await removeSandbox(name, machine) };
  }
  let result: Execution | null = null;
  if (state.exitCode === 0) {
    try {
      result = await readResults(session, report, signal, state.recorded);
    } catch (error) {
      // A completed job can still lose the connection while transferring its
      // report or receipt. Leave the same machine for the next collect.
      if (!abort.aborted && !(error instanceof ResultTooLarge))
        return { state: "unknown" };
    }
  }
  const removed = await removeSandbox(name, machine);
  return { state: "finished", result: signal.aborted ? null : result, removed };
}
