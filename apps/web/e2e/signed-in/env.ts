import { createECDH, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { E2E_PORT } from "../placeholder-env";
import { STUB_MODEL } from "../stub-model-server";

// AuthKit's callback redirects to the host Next.js reports for the request, and `next start` reports
// a loopback request as localhost. The suite therefore browses localhost (the server still listens
// on 127.0.0.1 only), so the session cookie set by the callback reaches the dashboard.
export const SIGNED_IN_ORIGIN = `http://localhost:${E2E_PORT}`;
export const SIGNED_IN_REDIRECT_URI = `${SIGNED_IN_ORIGIN}/callback`;

// Configuration for the signed-in suite (playwright.signed-in.config.ts). The WorkOS values belong
// to a dedicated staging environment whose redirect URI is SIGNED_IN_REDIRECT_URI and whose
// sign-out URI is SIGNED_IN_ORIGIN/; the test user signs in with email and password and has no
// real data. CI reads them from repository secrets of the same names and points E2E_DATABASE_URL
// at an empty PostgreSQL service container.
const REQUIRED = [
  "E2E_WORKOS_API_KEY",
  "E2E_WORKOS_CLIENT_ID",
  "E2E_WORKOS_COOKIE_PASSWORD",
  "E2E_USER_EMAIL",
  "E2E_USER_PASSWORD",
  "E2E_DATABASE_URL",
] as const;

export type SignedInEnv = Record<(typeof REQUIRED)[number], string>;

export function signedInEnv(): SignedInEnv {
  const env = process.env;
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length) {
    throw new Error(`The signed-in end-to-end suite needs ${missing.join(", ")}`);
  }
  const values = Object.fromEntries(REQUIRED.map((name) => [name, env[name]!])) as SignedInEnv;
  // The suite migrates and writes to this database. @vercel/postgres accepts no non-Neon host but
  // localhost, and the Neon driver's HTTP queries require a password in the URL (with trust
  // authentication, any password works).
  const database = new URL(values.E2E_DATABASE_URL);
  if (database.hostname !== "localhost" || !database.password) {
    throw new Error(
      "E2E_DATABASE_URL must be a disposable PostgreSQL database on localhost, with a password",
    );
  }
  return values;
}

// The app reaches E2E_DATABASE_URL through e2e/neon-local-proxy.ts on this port.
export const E2E_DATABASE_PROXY_PORT = 3101;

// The app's model provider is e2e/stub-model-server.ts on this port: no real provider, key or
// network call. OpenRouter, web search and image generation stay unconfigured.
export const E2E_MODEL_STUB_PORT = 3102;
export const E2E_MODEL_STUB_URL = `http://127.0.0.1:${E2E_MODEL_STUB_PORT}`;

// Model, search, page-reading and tracing credentials the suite must never use, and the Blob and
// migration connections: a local run that forgot to blank apps/web/.env.local (which holds
// production values) still cannot write to the production Blob store or point a migration client
// at production. CI sets none of them.
const UNCONFIGURED = [
  "ANTHROPIC_API_KEY",
  "PRIMARY_LLM_API_KEY",
  "OPENROUTER_API_KEY",
  "WEB_SEARCH_PROVIDER",
  "BRAVE_SEARCH_API_KEY",
  "TAVILY_API_KEY",
  "FIRECRAWL_API_KEY",
  "GEMINI_API_KEY",
  "JINA_API_KEY",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
  "BLOB_READ_WRITE_TOKEN",
  "BLOB_STORE_ID",
  "POSTGRES_URL_NON_POOLING",
];

export const AUTH_STATE_PATH = "playwright/.auth/signed-in.json";
/** INLINE_HOST.detachedMs on these servers. Long enough that a page closed right before its reply ends
 * still leaves that reply to the request (turn-reload.spec.ts). */
export const E2E_CHAT_TURN_DETACHED_MS = 5_000;

export function signedInServerEnv(env: SignedInEnv): Record<string, string> {
  return {
    WORKOS_API_KEY: env.E2E_WORKOS_API_KEY,
    WORKOS_CLIENT_ID: env.E2E_WORKOS_CLIENT_ID,
    WORKOS_COOKIE_PASSWORD: env.E2E_WORKOS_COOKIE_PASSWORD,
    NEXT_PUBLIC_WORKOS_REDIRECT_URI: SIGNED_IN_REDIRECT_URI,
    POSTGRES_URL: env.E2E_DATABASE_URL,
    POSTGRES_LOCAL_PROXY: `127.0.0.1:${E2E_DATABASE_PROXY_PORT}`,
    // No Blob token, so uploads take the multipart path and land in local storage, which a
    // production build accepts only from an explicit directory.
    LOCAL_STORAGE_PATH: path.join(os.tmpdir(), "signloop-e2e-uploads"),
    PRIMARY_LLM_BASE_URL: E2E_MODEL_STUB_URL,
    PRIMARY_LLM_MODEL: STUB_MODEL,
    // Empty values win over an apps/web/.env.local that `next start` would otherwise load, so a
    // local run reaches no real provider or search service either.
    ...Object.fromEntries(UNCONFIGURED.map((name) => [name, ""])),
    NEXT_TELEMETRY_DISABLED: "1",
    VERCEL_ENV: "",
    // Waits these servers may shorten (lib/local-timing.ts); ignored wherever VERCEL_ENV is set.
    CHAT_TURN_DETACHED_MS: String(E2E_CHAT_TURN_DETACHED_MS),
    CHAT_RUN_EVENTS_POLL_MS: "150",
    CHAT_TURN_FOLLOW_POLL_MS: "150",
    CHAT_TURN_FOLLOW_WAITING_POLL_MS: "500",
  };
}

// The saved-task specs browse a second production server of the same build, enrolled in the task
// pilot for the suite's owner (e2e/signed-in/task-server.ts). The owner's application id is minted
// at the first sign-in, after Playwright has started the 3100 server, so that server cannot be
// enrolled; it keeps the pilot off. The AuthKit session cookie is host-only for localhost and
// cookies ignore ports, so the session reaches both servers; only localStorage (the privacy notice)
// is per origin, which is why the task specs have their own storage state.
export const TASK_PORT = 3103;
export const TASK_ORIGIN = `http://localhost:${TASK_PORT}`;
export const TASK_AUTH_STATE_PATH = "playwright/.auth/signed-in-tasks.json";
// Settings' Google Calendar consent start needs a client id; the browser never reaches Google
// (the calendar spec intercepts the consent page) and the server makes no Google request.
export const E2E_CALENDAR_CLIENT_ID = "e2e-calendar-client.apps.googleusercontent.com";
export const E2E_CALENDAR_REDIRECT_URI = `${TASK_ORIGIN}/api/calendar/callback`;

/** Generated in the setup process for each run and never logged. */
export type TaskServerSecrets = {
  /** CHAT_TOOL_APPROVAL_SECRET: signs approval requests. */
  toolApprovalSecret: string;
  /** GOOGLE_CALENDAR_ENCRYPTION_KEY: standard base64 of 32 random bytes. */
  calendarEncryptionKey: string;
  /** Signs notifications (WEB_PUSH_VAPID_PRIVATE_KEY). */
  pushKey: string;
};

export function createTaskServerSecrets(): TaskServerSecrets {
  // lib/chat-runs/calendar/credential.ts refuses a key with fewer than 16 distinct byte values.
  let key = randomBytes(32);
  while (new Set(key).size < 16) key = randomBytes(32);
  const vapid = createECDH("prime256v1");
  vapid.generateKeys();
  return {
    toolApprovalSecret: randomBytes(32).toString("hex"),
    calendarEncryptionKey: key.toString("base64"),
    pushKey: vapid.getPrivateKey("base64url"),
  };
}

/**
 * The 3103 server's environment: the 3100 server's, plus the task pilot on for `ownerId` only, with
 * every switch named explicitly. Of Phase F's switches only escalation ("Continue in background",
 * task-runtime.spec.ts) is on; Partial delivery, long jobs and browser sessions stay off, and the
 * operator, dispatch and cron routes have no secret. No worker
 * identity is set: the task-controls migration fences no deployment by default, so the default
 * identity works on this disposable database. Workflow runs on the local world in `worldDir`,
 * served by this process (the settings tests/workflows/built-task.test.ts uses). Unified turns are on
 * only when the turn specs start the server again (turn-server.setup.ts).
 */
export function taskServerEnv(
  env: SignedInEnv,
  ownerId: string,
  worldDir: string,
  secrets: TaskServerSecrets,
  options: { turns?: boolean } = {},
): Record<string, string> {
  return {
    ...signedInServerEnv(env),
    NODE_ENV: "production",
    PORT: String(TASK_PORT),
    CHAT_TASK_STARTS: "1",
    CHAT_TASK_WORKERS: "1",
    CHAT_TASK_OWNER_IDS: ownerId,
    CHAT_TASK_AUTO: "0",
    CHAT_TASK_FILES: "1",
    CHAT_TASK_COMPUTE: "0",
    CHAT_TASK_CONTRACTS: "1",
    CHAT_TASK_APPROVALS: "1",
    CHAT_TOOL_APPROVAL_SECRET: secrets.toolApprovalSecret,
    // Only for Settings' consent start; no task uses the calendar.
    CHAT_TASK_CALENDAR: "1",
    CHAT_TASK_CALENDAR_SEND: "1",
    GOOGLE_CALENDAR_CLIENT_ID: E2E_CALENDAR_CLIENT_ID,
    GOOGLE_CALENDAR_CLIENT_SECRET: "e2e-calendar-secret-not-real",
    // Plain HTTP is accepted on a loopback host (lib/chat-runs/calendar/credential.ts).
    GOOGLE_CALENDAR_REDIRECT_URI: E2E_CALENDAR_REDIRECT_URI,
    GOOGLE_CALENDAR_ENCRYPTION_KEY: secrets.calendarEncryptionKey,
    CHAT_TASK_BROWSER: "0",
    CHAT_TASK_BROWSER_SESSIONS: "0",
    CHAT_TASK_PARALLEL_READS: "0",
    CHAT_TASK_SPECIALISTS: "0",
    CHAT_TASK_PARTIAL_DELIVERY: "0",
    CHAT_TASK_LONG_JOBS: "0",
    CHAT_TASK_ESCALATION: "1",
    CHAT_TASK_TURNS: options.turns ? "1" : "0",
    CHAT_TASK_TURN_HANDOFF: options.turns ? "1" : "0",
    CHAT_TASK_TURN_PYTHON: options.turns ? "1" : "0",
    // The server would really go to the web for it.
    CHAT_TASK_TURN_DOWNLOADS: "0",
    CHAT_TASK_TURN_FILES: options.turns ? "1" : "0",
    CHAT_TASK_TURN_VISUALS: options.turns ? "1" : "0",
    // Its extra model call has no place in scripts that count steps.
    CHAT_TASK_TURN_REVIEW: "0",
    CHAT_TASK_TURN_PUSH: options.turns ? "1" : "0",
    // Made for this run. The specs let no subscription reach the server, so nothing is ever sent.
    WEB_PUSH_VAPID_PRIVATE_KEY: options.turns ? secrets.pushKey : "",
    WEB_PUSH_SUBJECT: options.turns ? "https://signloop.test" : "",
    // A machine that runs no code, and files in memory: nothing leaves this computer.
    SIGNLOOP_SANDBOX_FAKE: options.turns ? "local" : "",
    SIGNLOOP_SANDBOX_FAKE_STORE: "",
    R2_ACCOUNT_ID: "",
    R2_WORKSPACE_BUCKET: "",
    R2_ACCESS_KEY_ID: "",
    R2_SECRET_ACCESS_KEY: "",
    CHAT_TASK_ALARM_URL: "",
    CHAT_TASK_ALARM_SECRET: "",
    CHAT_TASK_DISPATCH_SECRET: "",
    CHAT_TASK_OPERATOR_SECRET: "",
    CRON_SECRET: "",
    WORKFLOW_TARGET_WORLD: "local",
    WORKFLOW_LOCAL_BASE_URL: `http://127.0.0.1:${TASK_PORT}`,
    WORKFLOW_LOCAL_DATA_DIR: worldDir,
    VERCEL_ENV: "",
  };
}
