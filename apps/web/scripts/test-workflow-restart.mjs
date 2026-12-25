// Run through Bun after the production build. Start two different copies of
// Next over the same temporary local World. Never read project SQL or a model.
import { Database } from "bun:sqlite";
import { which } from "bun";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { randomBytes, createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { E2E_SERVER_ENV } from "../e2e/placeholder-env.ts";

// The deployed worker has to be able to connect to SQL and render files.
const tracePath =
  ".next/server/app/.well-known/workflow/v1/flow/route.js.nft.json";
const trace = JSON.parse(await readFile(tracePath, "utf8"));
const traced = new Set(
  trace.files.map((name) => path.resolve(path.dirname(tracePath), name)),
);
const migrations = (await readdir("db/migrations"))
  .filter((name) => name.endsWith(".sql"))
  .map((name) => "db/migrations/" + name);
assert.ok(migrations.length > 0);
for (const file of [...migrations, "lib/fonts/DejaVuSans.ttf"]) {
  assert.ok(
    traced.has(path.resolve(file)),
    "Missing workflow trace asset " + file,
  );
}

const root = await mkdtemp(path.join(tmpdir(), "signloop-workflow-"));
const key = randomBytes(32).toString("hex");
const reserved = createServer();
reserved.listen(0, "127.0.0.1");
await once(reserved, "listening");
const port = reserved.address().port;
reserved.close();
await once(reserved, "close");
const base = "http://127.0.0.1:" + port;
const endpoint = base + "/api/internal/chat-run-probe?mode=restart-local";
const headers = { Authorization: "Bearer " + key };
const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
const node = which("node");
assert.ok(node, "Node.js is required for the built app.");
const env = {
  ...E2E_SERVER_ENV,
  NODE_ENV: "production",
  PORT: String(port),
  POSTGRES_URL: "",
  POSTGRES_URL_NON_POOLING: "",
  ANTHROPIC_API_KEY: "",
  PRIMARY_LLM_BASE_URL: "",
  OPENROUTER_API_KEY: "",
  LANGFUSE_PUBLIC_KEY: "",
  LANGFUSE_SECRET_KEY: "",
  VERCEL_ENV: "",
  WORKFLOW_TARGET_WORLD: "local",
  WORKFLOW_LOCAL_BASE_URL: base,
  WORKFLOW_LOCAL_DATA_DIR: root,
  CHAT_WORKFLOW_PROBE_DIGEST: createHash("sha256").update(key).digest("hex"),
};

let server;
async function until(ok, timeoutMs = 45_000) {
  const stop = Date.now() + timeoutMs;
  while (Date.now() < stop) {
    if (server.exitCode !== null || server.signalCode)
      throw new Error("Next closed unexpectedly");
    if (await ok()) return;
    await delay(50);
  }
  throw new Error("Workflow checkpoint was not reached in time.");
}
async function launch() {
  server = spawn(
    node,
    [next, "start", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      env,
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  await until(
    async () => (await fetch(base + "/privacy").catch(() => null))?.ok,
  );
}
async function shutdown() {
  if (!server || server.exitCode !== null || server.signalCode) return;
  const closed = once(server, "exit");
  server.kill("SIGKILL");
  await closed;
}
async function call(method = "GET") {
  const response = await fetch(endpoint, { method, headers });
  assert.equal(response.ok, true, "Probe HTTP " + response.status);
  return response.json();
}
function eventCount(runId, kind) {
  const db = new Database(path.join(root, "world.db"), { readonly: true });
  try {
    const row = db
      .query(
        "SELECT count(*) AS n FROM events WHERE run_id = ? AND event_type = ?",
      )
      .get(runId, kind);
    return row.n;
  } finally {
    db.close();
  }
}

try {
  await launch();
  assert.equal((await fetch(endpoint)).status, 404);
  assert.equal((await fetch(base + "/api/chat/threads")).status, 401);
  const first = await call("POST");
  assert.equal(first.duplicate, false);
  await until(() => eventCount(first.runId, "wait_created") > 0);
  assert.equal(eventCount(first.runId, "step_completed"), 1);
  await shutdown();
  // The process died during the sleep: its wait is open and the second step has not begun.
  assert.equal(eventCount(first.runId, "wait_created"), 1);
  assert.equal(eventCount(first.runId, "wait_completed"), 0);
  assert.equal(eventCount(first.runId, "step_completed"), 1);
  await launch();
  // Read the result of automatic recovery. There is no second start or wake.
  let latest;
  await until(async () => {
    latest = await call();
    assert.equal(latest.runId, first.runId);
    assert.notEqual(latest.status, "failed");
    return latest.status === "completed";
  });
  assert.equal(latest.result.ok, true);
  assert.equal(latest.result.checks, 2);
  assert.equal(eventCount(first.runId, "wait_completed"), 1);
  assert.equal(eventCount(first.runId, "step_completed"), 2);
  assert.deepEqual(await call("POST"), { runId: first.runId, duplicate: true });
  console.log(
    "Two checked steps, one workflow across process loss, no duplicate start.",
  );
} finally {
  await shutdown();
  await rm(root, { force: true, recursive: true });
}
