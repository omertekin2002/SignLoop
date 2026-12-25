import { describe, expect, it } from "vitest";
import {
  isTestDatabasePremigrated,
  resolveTestDatabaseUrl,
} from "./test-database-url";

describe("resolveTestDatabaseUrl", () => {
  it("accepts localhost signloop_test and signloop_test_wN URLs", () => {
    expect(
      resolveTestDatabaseUrl("postgresql://signloop_test@localhost:5432/signloop_test", {
        env: {},
      }),
    ).toBe("postgresql://signloop_test@localhost:5432/signloop_test");

    expect(
      resolveTestDatabaseUrl("postgres://user:pass@localhost/signloop_test_w3", {
        env: {},
      }),
    ).toBe("postgres://user:pass@localhost/signloop_test_w3");

    expect(
      resolveTestDatabaseUrl(
        "postgresql://signloop_test@localhost:55439/signloop_test?host=/tmp/signloop-tests.abc",
        { env: {} },
      ),
    ).toBe(
      "postgresql://signloop_test@localhost:55439/signloop_test?host=/tmp/signloop-tests.abc",
    );
  });

  it("rewrites the database name per Vitest worker while preserving query params and credentials", () => {
    expect(
      resolveTestDatabaseUrl(
        "postgresql://signloop_test:secret@localhost:55439/signloop_test?host=/tmp/pgsock&sslmode=disable",
        {
          env: {
            SIGNLOOP_TEST_DB_PER_WORKER: "1",
            VITEST_POOL_ID: "4",
          },
        },
      ),
    ).toBe(
      "postgresql://signloop_test:secret@localhost:55439/signloop_test_w4?host=/tmp/pgsock&sslmode=disable",
    );
  });

  it("does not rewrite when perWorker is false or env flags are inactive/invalid", () => {
    const base = "postgresql://signloop_test@localhost:5432/signloop_test";

    expect(
      resolveTestDatabaseUrl(base, {
        perWorker: false,
        env: { SIGNLOOP_TEST_DB_PER_WORKER: "1", VITEST_POOL_ID: "2" },
      }),
    ).toBe(base);

    for (const badPoolId of ["", "0", "-1", "01", "1.5", "abc"]) {
      expect(
        resolveTestDatabaseUrl(base, {
          env: { SIGNLOOP_TEST_DB_PER_WORKER: "1", VITEST_POOL_ID: badPoolId },
        }),
      ).toBe(base);
    }

    expect(
      resolveTestDatabaseUrl(base, {
        env: { SIGNLOOP_TEST_DB_PER_WORKER: "0", VITEST_POOL_ID: "2" },
      }),
    ).toBe(base);
  });

  it("rejects non-localhost hosts, wrong protocols, and any non-test database name", () => {
    const unsafe = [
      "",
      "not-a-url",
      "http://localhost:5432/signloop_test",
      "postgresql://user:pass@127.0.0.1:5432/signloop_test",
      "postgresql://user:pass@db.example.com:5432/signloop_test",
      "postgresql://user:pass@localhost.evil.com:5432/signloop_test",
      "postgresql://signloop_test@localhost:5432/postgres",
      "postgresql://signloop_test@localhost:5432/signloop_prod",
      "postgresql://signloop_test@localhost:5432/signloop_test_tpl",
      "postgresql://signloop_test@localhost:5432/signloop_test_w0",
      "postgresql://signloop_test@localhost:5432/signloop_test_w01",
      "postgresql://signloop_test@localhost:5432/signloop_test_extra",
      "postgresql://signloop_test@localhost:5432/signloop_test/extra",
    ];

    for (const url of unsafe) {
      expect(() => resolveTestDatabaseUrl(url, { env: {} }), url).toThrow();
    }
  });
});

describe("isTestDatabasePremigrated", () => {
  it("returns true only when SIGNLOOP_TEST_DB_PREMIGRATED is 1", () => {
    expect(isTestDatabasePremigrated({ SIGNLOOP_TEST_DB_PREMIGRATED: "1" })).toBe(true);
    expect(isTestDatabasePremigrated({ SIGNLOOP_TEST_DB_PREMIGRATED: "0" })).toBe(false);
    expect(isTestDatabasePremigrated({})).toBe(false);
  });
});
