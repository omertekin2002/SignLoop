import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  TASK_PORT,
  createTaskServerSecrets,
  signedInEnv,
  taskServerEnv,
  type SignedInEnv,
  type TaskServerSecrets,
} from "./env";

// The saved-task specs' second production server (port 3103), enrolled in the task pilot for the
// suite's owner. It outlives the Playwright worker that starts it: the task-server setup project
// starts it, and the task-server-teardown project, the global teardown and the local runner's trap
// stop it, each through the state file below. Its log stays in a private temporary directory, never
// in test-results/, which CI uploads publicly on failure.

const STATE_FILE = path.join(os.tmpdir(), "signloop-e2e-task-server.json");
const START_TIMEOUT_MS = 60_000;
const STOP_GRACE_MS = 5_000;
const LOG_TAIL_CHARACTERS = 2_000;

// `started` is the process's start time, so a stop never signals a process id recycled since.
type ServerState = { pid: number; started: string | null; dir: string };

/** Whether a task server recorded by an earlier start may still be running. */
export function taskServerRecorded(): boolean {
  return existsSync(STATE_FILE);
}

/**
 * Starts `next start` on 127.0.0.1:3103 with taskServerEnv for `ownerId`. A server an earlier
 * attempt recorded (a retried setup project, a crashed run) is stopped first; a port that still
 * accepts connections is refused.
 */
export async function startTaskServer(
  ownerId: string,
  options: { turns?: boolean } = {},
): Promise<void> {
  await stopTaskServer();
  if (await acceptsConnection(TASK_PORT)) {
    throw new Error(`Port ${TASK_PORT} is in use; stop the earlier task server`);
  }
  const env = signedInEnv();
  const secrets = createTaskServerSecrets();
  // mkdtemp creates the directory with mode 700.
  const dir = mkdtempSync(path.join(os.tmpdir(), "signloop-e2e-task-server-"));
  const worldDir = path.join(dir, "workflow");
  mkdirSync(worldDir, { mode: 0o700 });
  const logPath = path.join(dir, "server.log");
  const log = openSync(logPath, "a", 0o600);
  const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
  let exited = false;
  const child = (() => {
    try {
      return spawn(
        process.execPath,
        [next, "start", "--hostname", "127.0.0.1", "--port", String(TASK_PORT)],
        {
          // The runner's environment survives (PATH, HOME, TMPDIR, and the local runner's empty
          // exports of apps/web/.env.local's keys); the suite's own E2E_* credentials do not.
          // taskServerEnv also sets NODE_ENV; the type needs it named here.
          env: {
            ...processEnvWithoutE2E(),
            ...taskServerEnv(env, ownerId, worldDir, secrets, options),
            NODE_ENV: "production",
          },
          // Its own process group, so a stop reaches every process it starts.
          detached: true,
          stdio: ["ignore", log, log],
        },
      );
    } finally {
      closeSync(log);
    }
  })();
  child.once("exit", () => {
    exited = true;
  });
  // Spawn failures (a missing binary) arrive as an event; the readiness wait reports them.
  child.once("error", () => {
    exited = true;
  });
  if (!child.pid) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error("The task server could not be started");
  }
  const state: ServerState = { pid: child.pid, started: processStartTime(child.pid), dir };
  writeFileSync(STATE_FILE, JSON.stringify(state), { mode: 0o600 });
  // The setup worker may exit while the server keeps running.
  child.unref();

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline && !exited) {
    const ready = await fetch(`http://127.0.0.1:${TASK_PORT}/privacy`, {
      signal: AbortSignal.timeout(5_000),
    })
      .then((response) => response.ok)
      .catch(() => false);
    if (ready) return;
    await delay(500);
  }
  const tail = readLogTail(logPath, env, secrets);
  await stopTaskServer();
  throw new Error(
    `${exited ? "The task server exited before it was ready" : `The task server was not ready within ${START_TIMEOUT_MS / 1000} seconds`}. The end of its log:\n${tail}`,
  );
}

/**
 * Stops the recorded task server, if any: SIGTERM to its process group, SIGKILL after 5 seconds,
 * then removes its directory (log and Workflow data) and the state file.
 */
export async function stopTaskServer(): Promise<void> {
  const state = readState();
  if (!state) {
    rmSync(STATE_FILE, { force: true });
    return;
  }
  if (isRecordedGroup(state)) {
    signalGroup(state.pid, "SIGTERM");
    const deadline = Date.now() + STOP_GRACE_MS;
    while (Date.now() < deadline && groupAlive(state.pid)) await delay(100);
    if (groupAlive(state.pid)) {
      signalGroup(state.pid, "SIGKILL");
      const killed = Date.now() + STOP_GRACE_MS;
      while (Date.now() < killed && groupAlive(state.pid)) await delay(100);
    }
  }
  if (isOwnDirectory(state.dir)) rmSync(state.dir, { recursive: true, force: true });
  rmSync(STATE_FILE, { force: true });
}

function processEnvWithoutE2E(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => !entry[0].startsWith("E2E_") && entry[1] !== undefined,
    ),
  );
}

function acceptsConnection(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    const done = (accepted: boolean) => {
      socket.destroy();
      resolve(accepted);
    };
    socket.setTimeout(1_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function readState(): ServerState | null {
  try {
    const value: unknown = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (
      typeof value === "object" &&
      value !== null &&
      "pid" in value &&
      "started" in value &&
      "dir" in value &&
      Number.isSafeInteger(value.pid) &&
      (value.pid as number) > 1 &&
      (typeof value.started === "string" || value.started === null) &&
      typeof value.dir === "string"
    ) {
      return { pid: value.pid as number, started: value.started, dir: value.dir };
    }
  } catch {
    // Missing or unreadable: nothing to stop.
  }
  return null;
}

// Only directories this module creates are removed.
function isOwnDirectory(dir: string): boolean {
  return (
    path.dirname(dir) === os.tmpdir() &&
    path.basename(dir).startsWith("signloop-e2e-task-server-")
  );
}

// Whether the recorded process group is still the one this module started. Next.js renames its
// process ("next-server"), so the start time identifies it: a live leader with another start time
// is a recycled process id and is never signalled. With the leader gone, a group that still exists
// holds only processes it started, because a process id stays reserved while it names a group.
function isRecordedGroup(state: ServerState): boolean {
  const started = processStartTime(state.pid);
  if (started !== null) return state.started !== null && started === state.started;
  return groupAlive(state.pid);
}

// Linux: field 22 of /proc/<pid>/stat (clock ticks since boot); elsewhere, ps's start time.
function processStartTime(pid: number): string | null {
  try {
    if (existsSync("/proc/self/stat")) {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
    }
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has already exited.
  }
}

// Only a group this process may signal counts; one owned by another user is never ours.
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The end of the server's log for a start failure, with every credential the server or the suite
// holds replaced, since the error reaches the test report.
function readLogTail(
  logPath: string,
  env: SignedInEnv,
  secrets: TaskServerSecrets,
): string {
  let log: string;
  try {
    log = readFileSync(logPath, "utf8");
  } catch {
    return "(no log)";
  }
  const database = new URL(env.E2E_DATABASE_URL);
  const values = [
    ...Object.entries(process.env).flatMap(([name, value]) =>
      name.startsWith("E2E_") && value ? [value] : [],
    ),
    ...Object.values(env),
    secrets.toolApprovalSecret,
    secrets.calendarEncryptionKey,
    secrets.pushKey,
    env.E2E_DATABASE_URL,
    database.password,
    safeDecode(database.password),
  ];
  return redactedLogTail(log, values) || "(empty log)";
}

/**
 * The last `limit` characters of `log` with every value in `secrets` replaced by "[redacted]". The
 * whole log is redacted before it is cut, so a value the cut would split is still replaced. Values
 * under 4 characters are left: none is a credential, and replacing them would garble the log.
 */
export function redactedLogTail(
  log: string,
  secrets: Iterable<string>,
  limit = LOG_TAIL_CHARACTERS,
): string {
  let text = log;
  const values = [...new Set(secrets)].filter((value) => value.length >= 4);
  // Longest first, so a value that contains another is replaced whole.
  for (const value of values.sort((a, b) => b.length - a.length)) {
    text = text.split(value).join("[redacted]");
  }
  return text.slice(-limit);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
