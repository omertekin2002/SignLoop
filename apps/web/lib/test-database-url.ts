const TEST_DATABASE_PATH = /^\/signloop_test(?:_w[1-9]\d*)?$/;
const POSITIVE_INTEGER = /^[1-9]\d*$/;

export interface ResolveTestDatabaseUrlOptions {
  /**
   * Rewrite `/signloop_test` to `/signloop_test_w<VITEST_POOL_ID>` when
   * `SIGNLOOP_TEST_DB_PER_WORKER=1` is set. Defaults to `true`.
   */
  perWorker?: boolean;
  /** Environment variables to read (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Validates that a PostgreSQL connection string targets only a disposable local
 * `signloop_test` (or `signloop_test_wN`) database on `localhost`, and rewrites
 * its pathname to `/signloop_test_w<VITEST_POOL_ID>` when per-worker DB routing
 * is active, preserving credentials, port, and query parameters (such as `?host=...`).
 */
export function resolveTestDatabaseUrl(
  connectionString?: string,
  options: ResolveTestDatabaseUrlOptions = {},
): string {
  const env = options.env ?? process.env;
  const raw = connectionString ?? env.SIGNLOOP_TEST_DATABASE_URL;
  if (!raw) {
    throw new Error("Disposable local database required.");
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Disposable local database required.");
  }

  if (
    (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
    url.hostname !== "localhost" ||
    !TEST_DATABASE_PATH.test(url.pathname)
  ) {
    throw new Error(
      "Integration tests require the disposable local signloop_test database",
    );
  }

  const perWorkerEnabled =
    options.perWorker !== false && env.SIGNLOOP_TEST_DB_PER_WORKER === "1";

  if (perWorkerEnabled) {
    const poolId = env.VITEST_POOL_ID?.trim();
    if (poolId && POSITIVE_INTEGER.test(poolId)) {
      url.pathname = `/signloop_test_w${poolId}`;
    }
  }

  return url.toString();
}

/** Whether the integration test launcher already migrated the worker databases. */
export function isTestDatabasePremigrated(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env.SIGNLOOP_TEST_DB_PREMIGRATED === "1";
}
