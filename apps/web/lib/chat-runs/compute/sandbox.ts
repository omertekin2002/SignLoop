import { z } from "zod";
import type { Sandbox } from "@vercel/sandbox";
import { MAX_CHAT_GENERATED_FILE_BYTES } from "@/lib/chat-files-constants";
import { LAUNCH, RENDER, SUPERVISE } from "./runtime";
import type { renderSpec } from "./table";

export const SANDBOX_SECONDS = 45;
export const LOG_BYTES = 16_384;
export const RUNTIME_IMAGE =
  "vercel/sandbox/universal@sha256:bb88c61f27c6f63dacaafe1443ecd793b004d410493a0d9317a54ef24b91b0c1";
export const sandboxName = /^sl-c-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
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
function bundle(program: Program) {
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

export async function readSandboxFile(
  machine: Sandbox,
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
    if (size > limit) throw Error("Result too large");
    parts.push(bytes);
  }
  return Buffer.concat(parts);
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
    const { Sandbox } = await import("@vercel/sandbox");
    signal.throwIfAborted();
    machine = await Sandbox.create({
      name,
      image: RUNTIME_IMAGE,
      architecture: "amd64",
      persistent: false,
      timeout: SANDBOX_SECONDS * 1000,
      resources: { vcpus: 1 },
      ports: [],
      env: {},
      networkPolicy: "deny-all",
      signal,
    });
    if (
      machine.name !== name ||
      machine.image !== RUNTIME_IMAGE ||
      machine.architecture !== "amd64" ||
      machine.persistent !== false ||
      machine.networkPolicy !== "deny-all" ||
      machine.networkId ||
      machine.vcpus !== 1 ||
      machine.routes.length ||
      machine.timeout !== SANDBOX_SECONDS * 1000
    )
      throw Error("Unexpected sandbox policy");
    signal.throwIfAborted();
    await machine.writeFiles(files, { signal });
    signal.throwIfAborted();
    const format = program.report
      ? program.report.name.endsWith(".xlsx")
        ? "xlsx"
        : "csv"
      : "none";
    const command = await machine.runCommand({
      cmd: "/usr/bin/python3",
      args: ["-I", "-B", "/vercel/supervise.py", program.language, format],
      sudo: true,
      cwd: "/vercel",
      env: {},
      timeoutMs: 20_000,
      signal,
    });
    if (command.exitCode !== 0) throw Error("Sandbox launcher failed");
    const bytes = await readSandboxFile(
      machine,
      "receipt.json",
      112_000,
      signal,
    );
    if (!bytes) throw Error("No sandbox receipt");
    const recorded = receipt.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
    const file =
      program.report && recorded.exitCode === 0 && !recorded.oversized
        ? await readSandboxFile(
            machine,
            "report",
            MAX_CHAT_GENERATED_FILE_BYTES,
            signal,
          )
        : undefined;
    result = { ...recorded, file };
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
