import type { Sandbox } from "@vercel/sandbox";
import {
  readSandboxFile,
  removeSandbox,
  SANDBOX_SECONDS,
  sandboxName,
} from "../compute/sandbox";
import { MAX_SCREENSHOT, validScreenshot } from "./png";
import { startBrowserMachine } from "./sandbox";
import { SESSION, SESSION_LAUNCH } from "./session-runtime";
import {
  probeResult,
  SESSION_LIMITS,
  SESSION_PASS,
  sessionInput,
  sessionResource,
  sessionResult,
  type ProbeResult,
  type SessionFile,
  type SessionHooks,
  type SessionInput,
  type SessionMachine,
  type SessionMiss,
  type SessionPass,
  type SessionResource,
  type SessionResult,
  type SessionRun,
} from "./session-types";

/** The VM's clock: `expires` is when its life ends (epoch milliseconds). */
export type SessionClock = { now(): number; readonly expires: number };
/** The final pass's parsed output and, for an observation, its screenshot. */
export type DrivenSession = {
  result: SessionResult;
  screenshot?: Buffer;
  pass: SessionPass;
};
type Failure = Extract<SessionResult, { error: string }>;
type Observation = Extract<SessionResult, { steps: unknown }>;
/** A checked observation with its screenshot, or the VM's own refusal. */
export type ValidSession = Failure | (Observation & { screenshot: Buffer });

/** Files the session writes into the VM: the bundle, the program, its launcher and the fills. */
const SESSION_FILE = /^(?:session\.(?:json|mjs|sh)|fill-[1-9]\d?\.json)$/;
/** A pass shorter than one page load cannot observe anything, so it is skipped. */
const MIN_PASS_MS = SESSION_LIMITS.loadMs;
/** A probe that reports one of these ends the call there (WP4 §2.6). */
const ENDS_CALL = new Set(["login", "challenge", "leftPage"]);

const isDocumentStep = (kind: string) => kind === "open" || kind === "follow";

/** The index into `input.documents` of the document each path step runs on. */
function documentIndices(input: Pick<SessionInput, "path">) {
  const indices: number[] = [];
  for (const step of input.path)
    indices.push((indices.at(-1) ?? -1) + (isDocumentStep(step.kind) ? 1 : 0));
  return indices;
}

function decode(bytes: Buffer): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

/**
 * The pass schedule of WP4 §2.6, over any `SessionMachine` (a real VM or a local directory):
 *
 * | Pass | When | Timeout |
 * |---|---|---|
 * | `probe-1` | the call opens a new document (`input.probe`) | 9 s |
 * | probe fill | `probe-1` reported misses | the hook's own bound (≤ 5 s) |
 * | `probe-2` | the fill added a script and ≥ 22 s of VM life remain | 9 s |
 * | `session-1` | always | min(22 s, life left − 2 s) |
 * | step fill and `session-2` | `session-1` observed, its new steps reported misses, ≥ 14 s of life remain, and after a full fill (5 s) and the 2 s margin at least `session-1`'s own duration would be left | life left − 2 s |
 *
 * A probe ending with `login`, `challenge` or `leftPage` ends the call with that result; any
 * other probe outcome (including a missing or unreadable one) only skips its fill, since the
 * session pass decides. A pass that cannot fit is skipped; a skipped session pass gives
 * `unavailable`. `session-2` repeats all of `session-1`'s work, so it is not started without
 * that much time. Once a step fill has attached files, `session-1`'s observation no longer
 * matches the documents' lists, so `session-2`'s result is final: it runs, or, when the fill
 * left too little time for it, the call gives `unavailable`. A step miss belongs to the
 * document of its step, or, when a new step stopped, of the last executed step (a stopped
 * `follow` never loaded its document). A session pass that exits non-zero or leaves no valid
 * output throws, as do the hooks' errors: the caller treats the VM's result as unknown. Fills
 * are written as new files (`fill-1.json`, ...); the network stays offline.
 */
export async function driveSession(
  machine: SessionMachine,
  input: SessionInput,
  hooks: SessionHooks,
  clock: SessionClock,
  signal: AbortSignal,
): Promise<DrivenSession> {
  const left = () => clock.expires - clock.now();
  const documents = documentIndices(input);
  let fills = 0;

  const fill = async (
    document: string,
    misses: readonly SessionMiss[],
    stage: "probe" | "step",
  ): Promise<SessionResource[]> => {
    const asked = new Set(misses.map((miss) => miss.url));
    // The hook may serve fewer files than asked, never others.
    const resources = sessionResource
      .array()
      .parse(await hooks.fill(document, misses, stage))
      .filter((resource) => asked.has(resource.url));
    signal.throwIfAborted();
    if (!resources.length) return [];
    await machine.write([
      {
        path: `fill-${++fills}.json`,
        content: Buffer.from(JSON.stringify({ document, resources })),
      },
    ]);
    return resources;
  };

  const probe = async (pass: "probe-1" | "probe-2") => {
    if (left() - SESSION_LIMITS.passMarginMs < SESSION_LIMITS.probeMs)
      return undefined;
    try {
      await machine.run(pass, SESSION_LIMITS.probeMs);
      const bytes = await machine.read(
        `result/${pass}.json`,
        SESSION_LIMITS.probeBytes,
      );
      if (!bytes) return undefined;
      const parsed = probeResult.safeParse(decode(bytes));
      return parsed.success ? parsed.data : undefined;
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
  };

  const observe = async (
    pass: "session-1" | "session-2",
    timeoutMs: number,
  ): Promise<DrivenSession> => {
    if (timeoutMs < MIN_PASS_MS)
      return { result: { error: "unavailable" }, pass };
    const { exitCode } = await machine.run(pass, timeoutMs);
    if (exitCode !== 0) throw Error("No observation");
    const bytes = await machine.read(
      `result/${pass}.json`,
      SESSION_LIMITS.resultBytes,
    );
    if (!bytes) throw Error("No observation");
    const result = sessionResult.parse(decode(bytes));
    if ("error" in result) return { result, pass };
    const screenshot = await machine.read(`result/${pass}.png`, MAX_SCREENSHOT);
    return { result, pass, ...(screenshot ? { screenshot } : {}) };
  };

  const ends = (result: ProbeResult | undefined, pass: SessionPass) =>
    result && "error" in result && ENDS_CALL.has(result.error)
      ? { result, pass }
      : undefined;

  if (input.probe) {
    const first = await probe("probe-1");
    const ended = ends(first, "probe-1");
    if (ended) return ended;
    if (first && "misses" in first && first.misses.length) {
      const added = await fill(input.probe, first.misses, "probe");
      if (
        added.some((resource) => resource.kind === "script") &&
        left() >= SESSION_LIMITS.probeTwoLifeMs
      ) {
        const second = await probe("probe-2");
        const stop = ends(second, "probe-2");
        if (stop) return stop;
        if (second && "misses" in second && second.misses.length)
          await fill(input.probe, second.misses, "probe");
      }
    }
  }
  signal.throwIfAborted();
  const began = clock.now();
  const first = await observe(
    "session-1",
    Math.min(SESSION_LIMITS.sessionMs, left() - SESSION_LIMITS.passMarginMs),
  );
  // `session-2` replays everything `session-1` did, so it needs at least as long.
  const needed = Math.max(clock.now() - began, MIN_PASS_MS);
  if (
    "error" in first.result ||
    !first.result.misses?.length ||
    left() < SESSION_LIMITS.stepFillLifeMs ||
    left() - SESSION_LIMITS.fillMs - SESSION_LIMITS.passMarginMs < needed
  )
    return first;
  // One step fill per document the misses were made on, in the order they were seen. Nothing
  // after the last executed step ran: a stopped follow never loaded its document.
  const last = (first.result.stopped?.step ?? input.path.length) - 1;
  const byDocument = new Map<string, SessionMiss[]>();
  for (const miss of first.result.misses) {
    const document =
      input.documents[documents[Math.min(miss.step, last)] ?? -1]?.url;
    if (document)
      byDocument.set(document, [...(byDocument.get(document) ?? []), miss]);
  }
  let added = 0;
  for (const [document, misses] of byDocument)
    added += (await fill(document, misses, "step")).length;
  if (!added) return first;
  // The lists now hold files `session-1` never had, so its observation cannot stand.
  const timeoutMs = left() - SESSION_LIMITS.passMarginMs;
  if (timeoutMs < needed)
    return { result: { error: "unavailable" }, pass: "session-2" };
  signal.throwIfAborted();
  return observe("session-2", timeoutMs);
}

/** A pass's command timeout as `SESSION_LAUNCH`'s second argument: whole milliseconds,
 * 1,000-99,999 (the launcher matches the same digits). The program ends itself a second before
 * it, so a slow page gives `unavailable` rather than a killed pass. */
export function passTime(timeoutMs: number): string {
  const ms = Math.floor(timeoutMs);
  if (!(ms >= 1_000 && ms <= 99_999)) throw Error("Invalid session pass time");
  return String(ms);
}

/** A `SessionMachine` over a real VM: files under `/vercel`, each written once; each pass in its
 * own namespaces through `SESSION_LAUNCH`, which gets the pass name and its time. */
export function sandboxMachine(
  machine: Sandbox,
  signal: AbortSignal,
): SessionMachine {
  const written = new Set<string>();
  return {
    async write(files: readonly SessionFile[]) {
      for (const { path } of files)
        if (!SESSION_FILE.test(path) || written.has(path))
          throw Error("Invalid session file");
      files.forEach(({ path }) => written.add(path));
      await machine.writeFiles(
        files.map(({ path, content }) => ({
          path: "/vercel/" + path,
          content,
        })),
        { signal },
      );
    },
    async run(pass, timeoutMs) {
      if (!SESSION_PASS.test(pass)) throw Error("Invalid session pass");
      const time = passTime(timeoutMs);
      const command = await machine.runCommand({
        cmd: "/usr/bin/unshare",
        args: [
          "--mount",
          "--net",
          "--pid",
          "--fork",
          "--kill-child",
          "/bin/sh",
          "/vercel/session.sh",
          pass,
          time,
        ],
        cwd: "/vercel",
        sudo: true,
        timeoutMs: Number(time),
        signal,
      });
      return { exitCode: command.exitCode };
    },
    read: (path, limit) => readSandboxFile(machine, path, limit, signal),
  };
}

/** The bundle, program and launcher every session VM starts with. */
export function sessionFiles(input: SessionInput): SessionFile[] {
  return [
    { path: "session.json", content: Buffer.from(JSON.stringify(input)) },
    { path: "session.mjs", content: Buffer.from(SESSION) },
    { path: "session.sh", content: Buffer.from(SESSION_LAUNCH) },
  ];
}

/**
 * One call's VM: created with `startBrowserMachine` (offline before the first session byte),
 * driven through the pass schedule, then removed by reference. It is never resumed: only when
 * `Sandbox.create` itself rejects (so no reference exists) is the name looked up, with
 * `resume: false`, to delete a VM the failed create may have allocated, as Phase D does.
 * The input is checked first; an invalid one throws before any VM exists, and a bundle over
 * 8 MiB returns at once with no VM and no seconds. Otherwise it never throws: an abort, a VM or
 * hook error, an unreadable result or a VM that was not removed gives `result: null` and the full
 * 45 seconds. A hook whose error must reach the caller (a lost lease) records it and the caller
 * rethrows it after this returns. `validateSession` decides whether a result is evidence.
 */
export async function runSession(
  name: string,
  input: SessionInput,
  hooks: SessionHooks,
  abort: AbortSignal,
): Promise<SessionRun> {
  abort.throwIfAborted();
  if (!sandboxName.test(name)) throw Error("Invalid sandbox name");
  const files = sessionFiles(sessionInput.parse(input));
  if (files[0]!.content.length > SESSION_LIMITS.bundleBytes)
    return { result: null, removed: true, seconds: 0 };
  const start = Date.now();
  const signal = AbortSignal.any([
    abort,
    AbortSignal.timeout(SESSION_LIMITS.abortMs),
  ]);
  let machine: Sandbox | undefined;
  let driven: DrivenSession | null = null;
  let removed = false;
  try {
    machine = await startBrowserMachine(name, signal, (created) => {
      machine = created;
    });
    const vm = sandboxMachine(machine, signal);
    await vm.write(files);
    driven = await driveSession(
      vm,
      input,
      hooks,
      { now: Date.now, expires: start + SANDBOX_SECONDS * 1000 },
      signal,
    );
  } catch {
    // Never put sandbox diagnostics, input data or a page address in a workflow error.
    driven = null;
  } finally {
    removed = await removeSandbox(name, machine);
  }
  if (signal.aborted || !removed || !driven)
    return { result: null, removed, seconds: SANDBOX_SECONDS };
  return {
    result: driven.result,
    ...(driven.screenshot ? { screenshot: driven.screenshot } : {}),
    removed,
    seconds: Math.min(
      SANDBOX_SECONDS,
      Math.max(1, Math.ceil((Date.now() - start) / 1000)),
    ),
  };
}

/**
 * Checks a VM result against the call's input (WP4 §2.6 "Server validation"). A refusal is
 * returned as it is. An observation is evidence only when it parses strictly; its steps cover
 * exactly the executed path (all of it, or up to a new step that stopped as `missing`); every
 * replayed signature equals the recorded one and every new one has its step's kind (`open:` and
 * `follow:` with the step's document URL); `final.url` is the last executed step's document;
 * `location` has that document's origin and no credentials; misses belong to new steps that ran
 * (at most the stopped one); and the screenshot is a valid 960 × 640 PNG. Anything else throws.
 */
export function validateSession(
  data: unknown,
  input: SessionInput,
  image?: Buffer,
): ValidSession {
  const result = sessionResult.parse(data);
  const invalid = () => Error("Invalid browser evidence");
  if ("error" in result) {
    if (result.step !== undefined && result.step >= input.path.length)
      throw invalid();
    return result;
  }
  const { path, replayed } = input;
  const stopped = result.stopped?.step;
  if (
    stopped !== undefined &&
    (stopped < replayed ||
      stopped >= path.length ||
      !path[stopped] ||
      path[stopped].kind === "open")
  )
    throw invalid();
  const executed = stopped ?? path.length;
  if (result.steps.length !== executed || executed < 1) throw invalid();
  result.steps.forEach(({ signature }, i) => {
    const step = path[i]!;
    if (i < replayed && signature !== step.signature) throw invalid();
    if (!signature.startsWith(step.kind + ":")) throw invalid();
    if (
      isDocumentStep(step.kind) &&
      (!step.url || signature !== `${step.kind}:${step.url}`)
    )
      throw invalid();
    if (
      step.kind === "choose" &&
      step.option?.index !== undefined &&
      signature !== `choose:${step.option.index}`
    )
      throw invalid();
  });
  const document = input.documents[documentIndices(input)[executed - 1]!];
  if (!document || result.final.url !== document.url) throw invalid();
  const location = new URL(result.final.location);
  if (
    location.origin !== new URL(document.url).origin ||
    location.username ||
    location.password
  )
    throw invalid();
  if (
    result.misses?.some(
      (miss) =>
        miss.step < replayed || miss.step > (stopped ?? path.length - 1),
    )
  )
    throw invalid();
  if (!image || !validScreenshot(image, true)) throw invalid();
  return { ...result, screenshot: image };
}
