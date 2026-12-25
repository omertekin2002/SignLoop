// What the compiled unified-turn suites share: `next start` processes that sign one made-up person in,
// the scripted stub model of the signed-in suite, and the reads their assertions need. The identity has
// its own key pair, served on loopback: there is no WorkOS account and no secret.
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startNeonLocalProxy } from "../../e2e/neon-local-proxy";
import { E2E_SERVER_ENV } from "../../e2e/placeholder-env";
import { STUB_MODEL, startStubModelServer } from "../../e2e/stub-model-server";
import type { StubTurnRegistration } from "../../e2e/stub-turn-mode";
import type { TurnStreamLine } from "../../lib/chat-turn-events";
import { db, taskOwner } from "../../lib/chat-runs/test-database";
import { admissionLimits } from "../../lib/inference-policy";
import { resolveTestDatabaseUrl } from "../../lib/test-database-url";
import { freePort, startCompiledApp, stopAll, type CompiledApp } from "./compiled-app";

/** The part of `jose` used here. It is AuthKit's dependency, not the app's. */
type Jose = {
  generateKeyPair: (algorithm: string) => Promise<{ publicKey: unknown; privateKey: unknown }>;
  exportJWK: (key: unknown) => Promise<Record<string, unknown>>;
  SignJWT: new (claims: Record<string, unknown>) => {
    setProtectedHeader: (header: Record<string, string>) => InstanceType<Jose["SignJWT"]>;
    setSubject: (subject: string) => InstanceType<Jose["SignJWT"]>;
    setIssuedAt: () => InstanceType<Jose["SignJWT"]>;
    setExpirationTime: (time: string) => InstanceType<Jose["SignJWT"]>;
    sign: (key: unknown) => Promise<string>;
  };
};

/** AuthKit exports no file that require() could resolve, and Bun installs it in the app's or, hoisted
 * as in CI, in the repository's node_modules. */
function authKitManifest(): string {
  for (const root of ["../../", "../../../../"]) {
    const file = fileURLToPath(
      new URL(root + "node_modules/@workos-inc/authkit-nextjs/package.json", import.meta.url),
    );
    if (existsSync(file)) return realpathSync(file);
  }
  throw Error("AuthKit is not installed.");
}

/** A session cookie for `subject`, and the environment that makes a compiled app accept it. */
async function startIdentity(subject: string) {
  // AuthKit's own copies, so the cookie is what it would have sealed.
  const kit = createRequire(authKitManifest());
  const jose = (await import(kit.resolve("jose"))) as Jose;
  const { sealData } = (await import(kit.resolve("iron-session"))) as {
    sealData: (data: unknown, options: { password: string; ttl: number }) => Promise<string>;
  };
  const { publicKey, privateKey } = await jose.generateKeyPair("RS256");
  const key = { ...(await jose.exportJWK(publicKey)), kid: "k", alg: "RS256", use: "sig" };
  const server = createServer((_request, response) => {
    response
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ keys: [key] }));
  });
  const port = await freePort();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const at = "2026-01-01T00:00:00Z";
  const accessToken = await new jose.SignJWT({ sid: "session_local" })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
  const session = await sealData(
    {
      accessToken,
      refreshToken: "none",
      user: {
        object: "user", id: subject, email: "local@example.test", emailVerified: true,
        firstName: null, lastName: null, profilePictureUrl: null, lastSignInAt: null,
        externalId: null, metadata: {}, createdAt: at, updatedAt: at,
      },
    },
    { password: E2E_SERVER_ENV.WORKOS_COOKIE_PASSWORD, ttl: 0 },
  );
  return {
    cookie: `wos-session=${session}`,
    env: { WORKOS_API_HOSTNAME: "127.0.0.1", WORKOS_API_PORT: String(port), WORKOS_API_HTTPS: "false" },
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export const step = (text: string) => ({
  calls: [{ name: "update_plan", input: { items: [{ text, status: "in_progress" }] } }],
});

export type TurnApps = Awaited<ReturnType<typeof startTurnApps>>;

/** One owner with a chat, a stub model, and compiled apps on one database. Call close() at the end. */
export async function startTurnApps() {
  const databaseUrl = resolveTestDatabaseUrl();
  if (!new URL(databaseUrl).password)
    throw Error("Use a disposable, password-protected localhost PostgreSQL over TCP.");
  // Files that run in one worker share its database, and a sweep claims whatever is due.
  await db().query(
    "UPDATE chat_runs SET recover_at=greatest(recover_at, now()+interval '1 day') WHERE completed_at IS NULL",
  );
  const owner = await taskOwner();
  const subject = "user_" + randomUUID();
  await db().query(
    "INSERT INTO auth_identities(provider,subject,user_id) VALUES ('workos',$1,$2)",
    [subject, owner.userId],
  );
  const dispatchSecret = randomBytes(32).toString("hex");
  const alarmSecret = randomBytes(32).toString("hex");
  const operatorSecret = randomBytes(32).toString("hex");
  const identity = await startIdentity(subject);
  const proxyPort = await freePort();
  const proxy = await startNeonLocalProxy(proxyPort, databaseUrl);
  const model = await startStubModelServer(await freePort(), { holdLimitMs: 240_000 });
  const worlds: string[] = [];
  const control = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${model.url}/__e2e/turns${route}`, {
      method,
      ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw Error(`The stub answered ${response.status} to ${method} ${route}`);
    return response;
  };
  const request = (app: CompiledApp, route: string, body?: unknown, signal?: AbortSignal) =>
    fetch(app.base + route, {
      method: body ? "POST" : "GET",
      headers: { Cookie: identity.cookie, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });

  return {
    owner,
    secrets: { alarm: alarmSecret },
    async launch(deployment: string, env: Record<string, string> = {}): Promise<CompiledApp> {
      const worldDir = await mkdtemp(path.join(tmpdir(), "signloop-turn-"));
      worlds.push(worldDir);
      return startCompiledApp({
        port: await freePort(),
        worldDir,
        watch: { owner: owner.userId, dispatch: dispatchSecret, alarm: alarmSecret, operator: operatorSecret },
        env: {
          ...identity.env,
          POSTGRES_URL: databaseUrl,
          POSTGRES_LOCAL_PROXY: `127.0.0.1:${proxyPort}`,
          PRIMARY_LLM_BASE_URL: model.url,
          PRIMARY_LLM_MODEL: STUB_MODEL,
          CHAT_TASK_OWNER_IDS: owner.userId,
          CHAT_TASK_TURNS: "1",
          CHAT_TASK_TURN_HANDOFF: "1",
          CHAT_TASK_DISPATCH_SECRET: dispatchSecret,
          CHAT_TASK_ALARM_SECRET: alarmSecret,
          CHAT_TASK_OPERATOR_SECRET: operatorSecret,
          VERCEL_DEPLOYMENT_ID: deployment,
          ...env,
        },
      });
    },
    register: (registration: StubTurnRegistration) => control("POST", "", registration),
    release: (token: string) => control("POST", "/release", { token }),
    async heldStep(token: string) {
      await until(
        async () =>
          ((await (await control("GET", `/held?token=${token}`)).json()) as { held: number }).held > 0,
        "the stub to hold a step",
      );
    },
    /** The script steps the model was asked for, in order. */
    steps: (token: string) =>
      model.requests().flatMap((entry) => (entry.token === token ? [entry.step!] : [])),
    request,
    /** Sends a question and returns its run id once the turn is accepted, with the open stream. */
    async ask(app: CompiledApp, text: string) {
      const response = await request(app, "/api/chat", {
        protocol: 2,
        stream: true,
        threadId: owner.threadId,
        turnId: randomUUID(),
        messages: [{ role: "user", content: text }],
      });
      if (!response.ok) throw Error(`Chat answered ${response.status}: ${await response.text()}`);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      const { value = "" } = await reader.read();
      const opening = JSON.parse(value.split("\n")[0]!) as TurnStreamLine;
      if (opening.type !== "turn") throw Error("Not a turn: " + value);
      return { id: opening.run.id, reader };
    },
    async close() {
      await stopAll();
      await model.close();
      await identity.close();
      await proxy.close();
      await Promise.all(worlds.map((dir) => rm(dir, { recursive: true, force: true })));
      await db().query("DELETE FROM chat_threads WHERE user_id=$1", [owner.userId]);
      await db().query("DELETE FROM chat_admissions WHERE principal=$1", [
        admissionLimits(owner.userId).principal,
      ]);
    },
  };
}

export async function until(check: () => Promise<boolean>, what: string, ms = 40_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(200);
  }
  throw Error("Timed out waiting for " + what);
}

export async function turnState(id: string) {
  const { rows } = await db().query<{
    status: string;
    host: string;
    segment: number;
    step: number | null;
    leaseLive: boolean;
    workflowId: string | null;
    ended: boolean;
  }>(
    `SELECT status, host, segment, (work_json#>>'{checkpoint,step}')::integer AS step,
       coalesce(lease_until>clock_timestamp(),false) AS "leaseLive", workflow_id AS "workflowId",
       completed_at IS NOT NULL AS ended FROM chat_runs WHERE id=$1`,
    [id],
  );
  return rows[0]!;
}

/** What the chat holds: the messages' text, and the notes and calls of the reply. */
export async function savedReply(threadId: string) {
  const { rows } = await db().query<{ role: string; content: string; metadata: Record<string, never> }>(
    "SELECT role, content, metadata_json AS metadata FROM chat_messages WHERE thread_id=$1 ORDER BY position",
    [threadId],
  );
  return rows;
}

/** How often each tool call was started, from the turn's own log. */
export async function callsStarted(id: string): Promise<number[]> {
  const { rows } = await db().query<{ n: number }>(
    `SELECT count(DISTINCT body#>>'{activity,id}')::integer AS n FROM chat_turn_events
     WHERE run_id=$1 AND kind='tool' GROUP BY (body#>>'{activity,step}')::integer ORDER BY (body#>>'{activity,step}')::integer`,
    [id],
  );
  return rows.map(({ n }) => n);
}

/** The chat accounts were charged for this many requests. */
export async function charges(userId: string) {
  const { rows } = await db().query<{ n: number }>(
    "SELECT coalesce(sum(requests),0)::integer AS n FROM chat_request_budgets WHERE bucket=$1",
    [admissionLimits(userId).principal],
  );
  return rows[0]!.n;
}

/** The host is gone and recovery is due, without waiting two minutes for its lease to run out. */
export const expireLease = (id: string) =>
  db().query(
    "UPDATE chat_runs SET lease_until=clock_timestamp(),recover_at=clock_timestamp() WHERE id=$1",
    [id],
  );
