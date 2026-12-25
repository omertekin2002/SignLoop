import process from "node:process";
import pg from "pg";
import { runMigrations } from "./migrations.js";

const { Client } = pg;
const TEST_DATABASE_PATH = /^\/signloop_test(?:_w[1-9]\d*)?$/;
const TEMPLATE_DB = "signloop_test_tpl";

function parseBaseUrl() {
  const raw = process.env.SIGNLOOP_TEST_DATABASE_URL;
  if (!raw) {
    throw new Error("SIGNLOOP_TEST_DATABASE_URL is required.");
  }
  const url = new URL(raw);
  if (
    (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
    url.hostname !== "localhost" ||
    !TEST_DATABASE_PATH.test(url.pathname)
  ) {
    throw new Error(
      "test-worker-dbs requires a disposable localhost signloop_test URL.",
    );
  }
  return url;
}

function databaseUrl(baseUrl, dbName) {
  const url = new URL(baseUrl.toString());
  url.pathname = `/${dbName}`;
  return url.toString();
}

function parseWorkerCount(raw) {
  if (!raw || !/^[1-9]\d*$/.test(raw)) {
    throw new Error(`Invalid worker count: ${JSON.stringify(raw)}`);
  }
  const count = Number(raw);
  if (count > 64) {
    throw new Error(`Worker count too large: ${count}`);
  }
  return count;
}

async function createFromTemplate(admin, dbName) {
  for (let attempt = 0; ; attempt++) {
    try {
      await admin.query(`CREATE DATABASE ${dbName} TEMPLATE ${TEMPLATE_DB}`);
      return;
    } catch (error) {
      // 55006: source database is still disconnecting after template migration.
      if (error?.code === "55006" && attempt < 10) {
        await admin.query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
          [TEMPLATE_DB],
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      throw error;
    }
  }
}

async function dropWorkerDbs(admin, workerCount) {
  for (let i = 1; i <= workerCount; i++) {
    await admin.query(
      `DROP DATABASE IF EXISTS signloop_test_w${i} WITH (FORCE)`,
    );
  }
  await admin.query(`DROP DATABASE IF EXISTS ${TEMPLATE_DB} WITH (FORCE)`);
}

async function setup(baseUrl, workerCount) {
  const admin = new Client({
    connectionString: databaseUrl(baseUrl, "postgres"),
  });
  await admin.connect();
  try {
    await dropWorkerDbs(admin, workerCount);
    await admin.query(`CREATE DATABASE ${TEMPLATE_DB}`);

    const template = new Client({
      connectionString: databaseUrl(baseUrl, TEMPLATE_DB),
    });
    await template.connect();
    try {
      await runMigrations(template);
    } finally {
      await template.end();
    }

    await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [TEMPLATE_DB],
    );

    for (let i = 1; i <= workerCount; i++) {
      await createFromTemplate(admin, `signloop_test_w${i}`);
    }
  } finally {
    await admin.end();
  }
}

async function teardown(baseUrl, workerCount) {
  const admin = new Client({
    connectionString: databaseUrl(baseUrl, "postgres"),
  });
  await admin.connect();
  try {
    await dropWorkerDbs(admin, workerCount);
  } finally {
    await admin.end();
  }
}

const [command, rawWorkers] = process.argv.slice(2);
if (command !== "setup" && command !== "teardown") {
  console.error(
    "Usage: node ./db/test-worker-dbs.mjs <setup|teardown> <workerCount>",
  );
  process.exit(2);
}

try {
  const baseUrl = parseBaseUrl();
  const workerCount = parseWorkerCount(rawWorkers);
  if (command === "setup") {
    await setup(baseUrl, workerCount);
  } else {
    await teardown(baseUrl, workerCount);
  }
} catch (error) {
  console.error(`test-worker-dbs ${command} failed:`, error);
  process.exit(1);
}
