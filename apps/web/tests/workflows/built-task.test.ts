import {
  database,
  db,
  setupTaskDatabase,
  taskOwner,
} from "../../lib/chat-runs/test-database";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { E2E_SERVER_ENV } from "../../e2e/placeholder-env";
import { startNeonLocalProxy } from "../../e2e/neon-local-proxy";
import { acceptRun, getRunSnapshot } from "../../lib/chat-runs/store";
import { submitCommand } from "../../lib/chat-runs/commands";
import { getChatTurnByTurnId, getChatFileForUser } from "../../lib/server-db";
import { resolveTestDatabaseUrl } from "../../lib/test-database-url";
import type { RunWork } from "../../lib/chat-runs/types";

async function freePort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  socket.close();
  await once(socket, "close");
  if (!address || typeof address === "string")
    throw Error("Cannot reserve a port.");
  return address.port;
}

// Runs only after a production build, with a disposable localhost database under
// SIGNLOOP_TEST_DATABASE_URL. The application uses the real driver via the local
// Neon stand-in. There are no WorkOS accounts, outside providers or browser.
database("compiled chat worker in Next", () => {
  setupTaskDatabase();
  it("claims the outbox, stops between processes, rebinds on a lost wake and delivers one checked file", async () => {
    const databaseUrl = resolveTestDatabaseUrl();
    const target = new URL(databaseUrl);
    if (target.searchParams.has("host") || !target.password)
      throw Error(
        "Use a disposable, password-protected localhost PostgreSQL over TCP.",
      );
    const owner = await taskOwner();
    const turnId = randomUUID();
    const marker = "private-fixture-" + randomUUID();
    const text = "Create a TXT file with the word " + marker + ".";
    const accepted = await acceptRun(owner, turnId, {
      text,
      budgetMinutes: 30,
      files: [],
    });
    if (!("id" in accepted)) throw Error("Expected an admission.");
    const { id } = accepted;
    const root = await mkdtemp(path.join(tmpdir(), "signloop-task-"));
    const port = await freePort(),
      proxyPort = await freePort();
    const base = "http://127.0.0.1:" + port;
    const proxy = await startNeonLocalProxy(proxyPort, databaseUrl);
    const key = randomBytes(32).toString("hex");
    const endpoint = base + "/api/internal/chat-run-dispatch";
    const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
    const stepNames: string[] = [];
    const provider = createServer(async (req, res) => {
      try {
        if (req.url !== "/responses" || req.method !== "POST")
          return res.writeHead(404).end();
        let body = "";
        for await (const chunk of req) body += chunk;
        const parsed = JSON.parse(body);
        if (!body.includes(marker) || parsed.stream === true)
          return res.writeHead(400).end();
        const row = await db().query<{ work: RunWork }>(
          "SELECT work_json AS work FROM chat_runs WHERE id=$1",
          [id],
        );
        const work = row.rows[0]!.work;
        const call = (name: string, input: unknown) => {
          stepNames.push(name);
          return {
            type: "function_call",
            id: "fc_" + randomUUID(),
            call_id: "call_" + randomUUID(),
            name,
            arguments: JSON.stringify(input),
            status: "completed",
          };
        };
        const review =
          parsed.tools?.length === 1 &&
          parsed.tools[0]?.name === "submit_review";
        let item;
        if (review) {
          item = call("submit_review", {
            items: work.requirements.map((r) => ({
              requirementId: r.id,
              status: "passed",
              sourceIds: [],
              feedback: "The reopened file contains the requested word.",
            })),
          });
        } else if (!work.amendments.length) {
          item = call("ask_owner", { question: "What filename should I use?" });
        } else if (!stepNames.includes("create_file")) {
          item = call("create_file", {
            name: "note",
            format: "txt",
            content: marker,
          });
        } else {
          stepNames.push("answer");
          item = {
            type: "message",
            role: "assistant",
            status: "completed",
            id: "msg_" + randomUUID(),
            content: [
              {
                type: "output_text",
                text: "The requested file is attached.",
                annotations: [],
              },
            ],
          };
        }
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            id: "resp_" + randomUUID(),
            object: "response",
            created_at: Math.floor(Date.now() / 1000),
            model: "synthetic-task",
            status: "completed",
            error: null,
            incomplete_details: null,
            output: [item],
            usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
          }),
        );
      } catch {
        res.writeHead(500).end();
      }
    });
    let child: ChildProcess | undefined;
    let diagnostics = "";
    async function shutdown() {
      if (child && child.exitCode === null && !child.signalCode) {
        const closed = once(child, "exit");
        child.kill("SIGKILL");
        await closed;
      }
    }
    async function until(check: () => Promise<boolean>) {
      const end = Date.now() + 40_000;
      while (Date.now() < end) {
        if (child?.exitCode !== null || child?.signalCode) break;
        if (await check()) return;
        await delay(200);
      }
      const summary = (await getRunSnapshot(owner.userId, id))?.status;
      throw Error(
        "Built task did not advance. State " +
          summary +
          ". Steps " +
          stepNames.join(", ") +
          ". " +
          diagnostics
            .replaceAll(marker, "[fixture]")
            .replaceAll(key, "[authorization]")
            .replaceAll(databaseUrl, "[database]")
            .slice(-800),
      );
    }
    async function launch() {
      const address = provider.address();
      if (!address || typeof address === "string")
        throw Error("Missing synthetic model.");
      child = spawn(
        process.execPath,
        [next, "start", "--hostname", "127.0.0.1", "--port", String(port)],
        {
          env: {
            ...E2E_SERVER_ENV,
            NODE_ENV: "production",
            PORT: String(port),
            POSTGRES_URL: databaseUrl,
            POSTGRES_URL_NON_POOLING: "",
            POSTGRES_LOCAL_PROXY: "127.0.0.1:" + proxyPort,
            SKIP_SCHEMA_BOOTSTRAP: "1",
            PRIMARY_LLM_BASE_URL: "http://127.0.0.1:" + address.port,
            ANTHROPIC_API_KEY: "",
            PRIMARY_LLM_API_KEY: "unused",
            PRIMARY_LLM_MODEL: "synthetic-task",
            OPENROUTER_API_KEY: "",
            LANGFUSE_PUBLIC_KEY: "",
            LANGFUSE_SECRET_KEY: "",
            WEB_SEARCH_PROVIDER: "",
            FIRECRAWL_API_KEY: "",
            BRAVE_SEARCH_API_KEY: "",
            GEMINI_API_KEY: "",
            JINA_API_KEY: "",
            VERCEL_ENV: "",
            WORKFLOW_TARGET_WORLD: "local",
            WORKFLOW_LOCAL_BASE_URL: base,
            WORKFLOW_LOCAL_DATA_DIR: root,
            CHAT_TASK_WORKERS: "1",
            CHAT_TASK_OWNER_IDS: owner.userId,
            CHAT_TASK_DISPATCH_SECRET: key,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      for (const log of [child.stdout, child.stderr])
        log?.on("data", (chunk) => {
          diagnostics = (diagnostics + chunk.toString()).slice(-8192);
        });
      await until(async () =>
        Boolean((await fetch(base + "/privacy").catch(() => null))?.ok),
      );
    }
    async function sweep() {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: "Bearer " + key },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ claimed: 1, started: 1 });
    }
    try {
      provider.listen(0, "127.0.0.1");
      await once(provider, "listening");
      await launch();
      expect((await fetch(endpoint, { method: "POST" })).status).toBe(404);
      await sweep();
      await until(
        async () =>
          (await getRunSnapshot(owner.userId, id))?.status === "needs_input",
      );
      await shutdown();
      const snapshot = await getRunSnapshot(owner.userId, id);
      await submitCommand(owner.userId, id, {
        commandId: randomUUID(),
        expectedVersion: snapshot!.version,
        action: { type: "steer", text: "Call the file note.txt." },
      });
      // There is no scheduler to receive a hook. Simulate the recovery window elapsing.
      await db().query("UPDATE chat_runs SET recover_at=now() WHERE id=$1", [
        id,
      ]);
      await launch();
      await sweep();
      await until(async () =>
        ["blocked", "failed", "partial", "completed", "cancelled"].includes(
          (await getRunSnapshot(owner.userId, id))?.status ?? "",
        ),
      );
      expect((await getRunSnapshot(owner.userId, id))?.status).toBe(
        "completed",
      );
      const turn = await getChatTurnByTurnId(
        owner.userId,
        owner.threadId,
        turnId,
      );
      expect(turn).toHaveLength(2);
      const file = turn![1]!.files![0]!;
      expect(file.name).toBe("note.txt");
      expect(
        (
          await getChatFileForUser(owner.userId, owner.threadId, file.id)
        )?.data.toString(),
      ).toBe(marker);
      expect(stepNames).toEqual([
        "ask_owner",
        "create_file",
        "answer",
        "submit_review",
      ]);
      expect(diagnostics).not.toContain(marker);
      // Look in the local scheduler's actual persisted metadata as well as stdout.
      for (const name of ["world.db", "world.db-wal"]) {
        const bytes = await readFile(path.join(root, name)).catch(() => null);
        if (name === "world.db") expect(bytes?.length).toBeGreaterThan(0);
        if (bytes) {
          expect(bytes.includes(marker)).toBe(false);
          expect(bytes.includes(owner.userId)).toBe(false);
          expect(bytes.includes(key)).toBe(false);
        }
      }
    } finally {
      await shutdown();
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
      await proxy.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 110_000);
});
