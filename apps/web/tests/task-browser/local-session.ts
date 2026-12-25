// Only the launcher changes. Runs the same session program deployed to the isolated VM, through
// the real pass schedule (`driveSession`), with local Chromium over a temporary directory, as
// `observation.test.ts` does for `OBSERVE`. Every response still comes from the bundle and the
// fills: the program's route aborts anything else, so the synthetic addresses are never fetched.
import { execFile, spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type BrowserServer } from "@playwright/test";
import {
  SESSION_SEED,
  SESSION_SITE,
  SESSION_TIME,
} from "@/lib/chat-runs/browser/fixtures";
import { SESSION } from "@/lib/chat-runs/browser/session-runtime";
import {
  driveSession,
  passTime,
} from "@/lib/chat-runs/browser/session-sandbox";
import {
  MISS_KINDS,
  SESSION_LIMITS,
  SESSION_PASS,
  sessionInput,
  type CopyMediaType,
  type ResourceKind,
  type RunSession,
  type SessionDocument,
  type SessionHooks,
  type SessionInput,
  type SessionMachine,
  type SessionMiss,
  type SessionPass,
  type SessionResource,
  type SessionRun,
  type SessionStep,
} from "@/lib/chat-runs/browser/session-types";

const playwright = pathToFileURL(
  createRequire(import.meta.url).resolve("@playwright/test"),
).href;

/** The flags `SESSION` and `OBSERVE` launch with; `localProgram` refuses a program that differs. */
const BROWSER_ARGS = [
  "--disable-webgl",
  "--disable-gpu",
  "--disable-dev-shm-usage",
  "--no-pings",
];

let sharedBrowser: Promise<BrowserServer> | null = null;

/** The address of this worker's one Chromium, launched on first use. Each pass connects to it and
 * opens contexts of its own, which end with its connection. Playwright kills it if the worker exits
 * without `closeSharedBrowserServer`. */
export async function getSharedBrowserWsEndpoint(): Promise<string> {
  sharedBrowser ??= chromium.launchServer({
    headless: true,
    args: BROWSER_ARGS,
  });
  return (await sharedBrowser).wsEndpoint();
}

export async function closeSharedBrowserServer(): Promise<void> {
  const pending = sharedBrowser;
  sharedBrowser = null;
  await (await pending?.catch(() => null))?.close();
}

/** Runs at most `limit` pieces of work at once; the others wait their turn. */
export function createConcurrencyLimiter(limit: number) {
  let free = limit;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free > 0) free -= 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      // A waiting piece takes this place directly, so a newcomer cannot slip in between.
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
}

/** A VM program with local Chromium instead of the VM's packaged one: the shared browser when
 * `SIGNLOOP_TEST_BROWSER_WS` names it, otherwise a browser the program launches itself. */
export function localProgram(source: string): string {
  const args =
    "args: [" +
    BROWSER_ARGS.map((arg) => JSON.stringify(arg)).join(", ") +
    "],";
  const swaps: [string, string][] = [
    ['import chromium from "@sparticuz/chromium";', ""],
    [
      'import { chromium as playwright } from "playwright-core";',
      "import test from " +
        JSON.stringify(playwright) +
        "; const shared = process.env.SIGNLOOP_TEST_BROWSER_WS; const playwright = shared ? { launch: ({ timeout }) => test.chromium.connect(shared, { timeout }) } : test.chromium;",
    ],
    ["executablePath: await chromium.executablePath(),", ""],
    ["chromiumSandbox: true,", ""],
    [args, args],
  ];
  let program = source;
  for (const [from, to] of swaps) {
    if (!program.includes(from)) throw Error("The program changed: " + from);
    program = program.replace(from, to);
  }
  return program;
}

export const LOCAL_SESSION = localProgram(SESSION);

export type LocalMachineOptions = {
  /** Each pass launches its own Chromium, with its profile in the machine's directory so
   * `browserProcesses` can find it, instead of connecting to the shared one. */
  freshBrowser?: boolean;
};

export type LocalMachine = SessionMachine & {
  dir: string;
  /** Every pass run, in order, with its timeout. */
  runs: { pass: SessionPass; timeoutMs: number }[];
  /** Every file written after the program, in order. */
  writes: string[];
  close(): Promise<void>;
};

/** The ids of the running Chromium processes whose profile is under `dir`. */
export const browserProcesses = (dir: string): string[] =>
  spawnSync("pgrep", ["-f", "--", "--user-data-dir=" + dir], {
    encoding: "utf8",
  })
    .stdout.split("\n")
    .filter(Boolean);

/** A `SessionMachine` over a fresh temporary directory holding the local program. */
export async function localMachine(
  options: LocalMachineOptions = {},
): Promise<LocalMachine> {
  const dir = await mkdtemp(join(tmpdir(), "signloop-test-session-"));
  await mkdir(join(dir, "result"));
  await writeFile(join(dir, "session.mjs"), LOCAL_SESSION);
  const runs: LocalMachine["runs"] = [];
  const writes: string[] = [];
  return {
    dir,
    runs,
    writes,
    async write(files) {
      for (const { path, content } of files) {
        if (!/^[a-z][a-z0-9-]*\.json$/.test(path)) throw Error("Invalid file");
        // `wx`: a machine only ever adds files.
        await writeFile(join(dir, path), content, { flag: "wx" });
        writes.push(path);
      }
    },
    async run(pass, timeoutMs) {
      if (!SESSION_PASS.test(pass)) throw Error("Invalid pass");
      // The same two arguments `SESSION_LAUNCH` hands the program on the VM.
      const time = passTime(timeoutMs);
      runs.push({ pass, timeoutMs });
      const wsEndpoint = options.freshBrowser
        ? undefined
        : await getSharedBrowserWsEndpoint();
      return new Promise((resolve) => {
        execFile(
          process.execPath,
          ["session.mjs", pass, time],
          {
            cwd: dir,
            timeout: Number(time),
            // On the VM a pass that outlives its command is killed outright (`unshare
            // --kill-child`), so it never gets to write anything; the same here.
            killSignal: "SIGKILL",
            env: {
              NODE_ENV: "test",
              HOME: homedir(),
              ...(wsEndpoint
                ? { SIGNLOOP_TEST_BROWSER_WS: wsEndpoint }
                : { TMPDIR: dir }),
            },
          },
          (error) =>
            resolve({
              exitCode: !error
                ? 0
                : typeof error.code === "number"
                  ? error.code
                  : 1,
            }),
        );
      });
    },
    async read(path, limit) {
      const file = join(dir, path);
      const size = await stat(file).then(
        (info) => info.size,
        () => -1,
      );
      if (size < 0) return undefined;
      if (size > limit) throw Error("Result too large");
      return readFile(file);
    },
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

/** `runSession` over a local machine: the same input check, 45-second clock and charging rule,
 * and a machine that is always removed. */
export const runLocalSession: RunSession = async (
  _name,
  input,
  hooks,
  abort,
): Promise<SessionRun> => {
  abort.throwIfAborted();
  const bundle = Buffer.from(JSON.stringify(sessionInput.parse(input)));
  if (bundle.length > SESSION_LIMITS.bundleBytes)
    return { result: null, removed: true, seconds: 0 };
  const start = Date.now();
  const machine = await localMachine();
  try {
    await machine.write([{ path: "session.json", content: bundle }]);
    const driven = await driveSession(
      machine,
      input,
      hooks,
      { now: Date.now, expires: start + SESSION_LIMITS.vmSeconds * 1000 },
      abort,
    );
    return {
      result: driven.result,
      ...(driven.screenshot ? { screenshot: driven.screenshot } : {}),
      removed: true,
      seconds: Math.min(
        SESSION_LIMITS.vmSeconds,
        Math.max(1, Math.ceil((Date.now() - start) / 1000)),
      ),
    };
  } catch {
    return { result: null, removed: true, seconds: SESSION_LIMITS.vmSeconds };
  } finally {
    await machine.close();
  }
};

// ---------------------------------------------------------------------------------------------
// Bundles built from the synthetic sites (`SESSION_SITE`).

const TEXT_TYPES = new Set([
  "text/javascript",
  "text/css",
  "application/json",
  "text/plain",
  "image/svg+xml",
]);

/** A frozen file as the VM gets it. */
export function siteResource(url: string): SessionResource {
  const file = SESSION_SITE[url];
  if (!file || file.kind === "document") throw Error("No fixture file " + url);
  const text = TEXT_TYPES.has(file.type);
  return {
    url,
    kind: file.kind as ResourceKind,
    type: file.type as CopyMediaType,
    encoding: text ? "utf8" : "base64",
    body:
      typeof file.body === "string"
        ? text
          ? file.body
          : Buffer.from(file.body).toString("base64")
        : file.body.toString(text ? "utf8" : "base64"),
  };
}

/** A path document with the given resource list. */
export function siteDocument(
  url: string,
  resources: string[] = [],
): SessionDocument {
  const file = SESSION_SITE[url];
  if (!file || file.kind !== "document") throw Error("No fixture page " + url);
  return { url, html: String(file.body), resources };
}

/** A bundle: the documents, every file their lists name, and the path. */
export function siteBundle(options: {
  documents: SessionDocument[];
  path: SessionStep[];
  replayed?: number;
  probe?: string;
  seed?: number;
  time?: number;
}): SessionInput {
  const urls = [
    ...new Set(options.documents.flatMap((document) => document.resources)),
  ];
  return sessionInput.parse({
    v: 2,
    time: options.time ?? SESSION_TIME,
    seed: options.seed ?? SESSION_SEED,
    documents: options.documents,
    resources: urls.map(siteResource),
    path: options.path,
    replayed: options.replayed ?? 0,
    ...(options.probe ? { probe: options.probe } : {}),
  });
}

/** A fill hook over the synthetic sites that records every call. `serve: false` serves nothing. */
export function siteFill(serve = true): SessionHooks & {
  calls: {
    document: string;
    misses: SessionMiss[];
    stage: "probe" | "step";
  }[];
} {
  const calls: {
    document: string;
    misses: SessionMiss[];
    stage: "probe" | "step";
  }[] = [];
  return {
    calls,
    async fill(document, misses, stage) {
      calls.push({ document, misses: [...misses], stage });
      if (!serve) return [];
      return misses.flatMap((miss) => {
        const file = SESSION_SITE[miss.url];
        return file && file.kind === MISS_KINDS[miss.type]
          ? [siteResource(miss.url)]
          : [];
      });
    },
  };
}
