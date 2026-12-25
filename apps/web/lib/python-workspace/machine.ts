import { Writable } from "node:stream";
import type { Sandbox, Session } from "@vercel/sandbox";
import { WORKSPACE } from "./limits";
import { workspaceImage, type WorkspaceImage } from "./image";
import { isImage } from "./manifest";
import { fakeEnabled } from "./switches";

// One workspace machine as the host sees it: files in and out, and root's four programs. The real one
// is a Vercel Sandbox that has no network from its first moment to its last. Nothing here ever
// changes a machine's settings after it was created: a live change of its network is not atomic.

export const machineName = /^sl-w-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
export const WORKSPACE_REGION = "fra1";
const TAGS = { k: "w", v: "1" } as const;

export type RunOptions = {
  timeoutMs: number;
  signal: AbortSignal;
  onStdout?: (text: string) => void;
  onStderr?: (text: string) => void;
  /** How much of the end of its output is returned. */
  tailCharacters?: number;
};

export type WorkspaceMachine = {
  name: string;
  /** When the platform ends it, in milliseconds since the epoch. */
  expiresAt: () => number;
  extend: (ms: number, signal: AbortSignal) => Promise<void>;
  writeFiles: (files: { path: string; content: Buffer }[], signal: AbortSignal) => Promise<void>;
  /** Null when there is no such file. Throws MachineError("too_large") past the limit. */
  readFile: (path: string, limit: number, signal: AbortSignal) => Promise<Buffer | null>;
  /** One of root's programs. Returns the last part of what it printed. */
  run: (command: string, args: string[], options: RunOptions) => Promise<{ exitCode: number; tail: string }>;
};

export type MachineProvider = {
  create: (name: string, signal: AbortSignal) => Promise<WorkspaceMachine>;
  /** The running machine. Never starts one again: "gone" when it has ended, "unknown" when the
   * service could not say. */
  attach: (name: string, signal: AbortSignal) => Promise<WorkspaceMachine | "gone" | "unknown">;
  /** True once it certainly no longer exists. `acceptAbsent` only when no creation can be in flight. */
  remove: (name: string, acceptAbsent: boolean) => Promise<boolean>;
};

export class MachineError extends Error {
  constructor(readonly kind: "busy" | "policy" | "too_large" | "failed") {
    super(`Workspace machine: ${kind}`);
    this.name = "MachineError";
  }
}

/** The machine is what was asked for, in every setting that keeps it apart from the outside. */
export function workspacePolicyHolds(
  machine: Sandbox,
  session: Session,
  name: string,
  known: readonly string[],
): boolean {
  const tags = machine.tags ?? {};
  return (
    machine.name === name &&
    known.some((image) => isImage(machine.image, image)) &&
    machine.architecture === "amd64" &&
    machine.persistent === false &&
    machine.networkPolicy === "deny-all" &&
    session.networkPolicy === "deny-all" &&
    !machine.networkId &&
    machine.credentials === undefined &&
    Object.keys(machine.mounts ?? {}).length === 0 &&
    machine.routes.length === 0 &&
    session.routes.length === 0 &&
    machine.vcpus === WORKSPACE.vcpus &&
    machine.region === WORKSPACE_REGION &&
    session.region === WORKSPACE_REGION &&
    Object.keys(tags).length === 2 &&
    tags.k === TAGS.k &&
    tags.v === TAGS.v
  );
}

const TAIL_CHARACTERS = 4_096;

/** The JSON of a program's last line, or null. */
export function lastLine(tail: string): unknown {
  try {
    return JSON.parse(tail.trimEnd().split("\n").at(-1) ?? "");
  } catch {
    return null;
  }
}

function sink(onText?: (text: string) => void, tailCharacters = TAIL_CHARACTERS) {
  const decoder = new TextDecoder();
  let tail = "";
  const take = (text: string) => {
    if (!text) return;
    tail = (tail + text).slice(-tailCharacters);
    onText?.(text);
  };
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      take(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }));
      done();
    },
    final(done) {
      take(decoder.decode());
      done();
    },
  });
  return { stream, tail: () => tail };
}

const failure = (error: unknown, status?: number) =>
  new MachineError(
    status === 429 ? "busy" : error instanceof MachineError ? error.kind : "failed",
  );

/** Every call goes through this one session, so no call can bring an ended machine back to life. */
function wrap(name: string, session: Session): WorkspaceMachine {
  return {
    name,
    expiresAt: () =>
      (session.startedAt ?? session.createdAt).getTime() + session.timeout,
    extend: (ms, signal) => session.extendTimeout(ms, { signal }),
    writeFiles: (files, signal) => session.writeFiles(files, { signal }),
    async readFile(path, limit, signal) {
      const stream = await session.readFile({ path }, { signal });
      if (!stream) return null;
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of stream) {
        signal.throwIfAborted();
        const bytes = Buffer.from(part);
        size += bytes.length;
        if (size > limit) throw new MachineError("too_large");
        parts.push(bytes);
      }
      return Buffer.concat(parts);
    },
    async run(command, args, { timeoutMs, signal, onStdout, onStderr, tailCharacters }) {
      const out = sink(onStdout, tailCharacters);
      const err = sink(onStderr);
      const { exitCode } = await session.runCommand({
        cmd: command,
        args,
        sudo: true,
        // sudo keeps the caller's environment, so there must be none.
        env: {},
        cwd: "/",
        stdout: out.stream,
        stderr: err.stream,
        timeoutMs,
        signal,
      });
      return { exitCode, tail: out.tail() };
    },
  };
}

function realProvider(image: WorkspaceImage): MachineProvider {
  const status = async (error: unknown) => {
    const { APIError } = await import("@vercel/sandbox");
    return error instanceof APIError ? error.response.status : undefined;
  };
  return {
    async create(name, signal) {
      if (!machineName.test(name)) throw new MachineError("failed");
      let machine: Sandbox;
      try {
        const { Sandbox } = await import("@vercel/sandbox");
        signal.throwIfAborted();
        machine = await Sandbox.create({
          name,
          image: image.ref,
          architecture: "amd64",
          persistent: false,
          timeout: WORKSPACE.idleMs,
          resources: { vcpus: WORKSPACE.vcpus },
          ports: [],
          env: {},
          networkPolicy: "deny-all",
          tags: { ...TAGS },
          region: WORKSPACE_REGION,
          signal,
        });
      } catch (error) {
        // The service's own words can name accounts and addresses, so they go no further.
        throw failure(error, await status(error));
      }
      const session = machine.currentSession();
      if (!workspacePolicyHolds(machine, session, name, [image.ref]))
        throw new MachineError("policy");
      return wrap(name, session);
    },
    async attach(name, signal) {
      if (!machineName.test(name)) return "unknown";
      try {
        const { Sandbox } = await import("@vercel/sandbox");
        const machine = await Sandbox.get({ name, resume: false, signal });
        let session: Session;
        try {
          session = machine.currentSession();
        } catch {
          return "gone";
        }
        if (session.status === "pending" || session.status === "snapshotting") return "unknown";
        if (session.status !== "running") return "gone";
        if (!workspacePolicyHolds(machine, session, name, image.known))
          throw new MachineError("policy");
        return wrap(name, session);
      } catch (error) {
        if (error instanceof MachineError) throw error;
        return (await status(error)) === 404 ? "gone" : "unknown";
      }
    },
    remove: removeMachine,
  };
}

/** Deletes a machine, which also stops it. Works without an image: a build that has none still cleans up. */
async function removeMachine(name: string, acceptAbsent: boolean): Promise<boolean> {
  if (!machineName.test(name)) return false;
  try {
    const { Sandbox, APIError } = await import("@vercel/sandbox");
    let machine: Sandbox;
    try {
      machine = await Sandbox.get({ name, resume: false, signal: AbortSignal.timeout(5_000) });
    } catch (error) {
      return acceptAbsent && error instanceof APIError && error.response.status === 404;
    }
    if (machine.name !== name) return false;
    // About two seconds. A failure leaves the clean-up intent, and the sweep tries again.
    await machine.delete({ deleteOrphanSnapshots: true, signal: AbortSignal.timeout(10_000) });
    return true;
  } catch {
    return false;
  }
}

export async function workspaceMachines(): Promise<MachineProvider> {
  if (fakeEnabled()) return (await import("./fake")).fakeProvider;
  return realProvider(workspaceImage());
}

export async function removeWorkspaceMachine(name: string, acceptAbsent: boolean) {
  if (fakeEnabled()) return (await import("./fake")).fakeProvider.remove(name, acceptAbsent);
  return removeMachine(name, acceptAbsent);
}

export const realMachines = realProvider;
