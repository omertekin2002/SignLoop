import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

function resolveMaxWorkers(): number {
    const fromEnv = Number(process.env.VITEST_MAX_WORKERS);
    if (Number.isInteger(fromEnv) && fromEnv >= 1) return fromEnv;
    const cpuCap = Math.max(1, Math.min(4, os.availableParallelism()));
    const memCap = Math.max(1, Math.floor(os.totalmem() / (2 * 1024 ** 3)));
    return Math.min(cpuCap, memCap);
}

const includeDbIntegrationTests = Boolean(
    process.env.SIGNLOOP_TEST_DATABASE_URL ||
        // eslint-disable-next-line turbo/no-undeclared-env-vars
        process.env.REQUIRE_DB_TESTS,
);

const dbIntegrationExcludes = includeDbIntegrationTests
    ? []
    : [
          'lib/server-db.integration.test.ts',
          'lib/auth-identity.integration.test.ts',
          'lib/contract-notes.integration.test.ts',
          'lib/clarify-decisions.integration.test.ts',
          'lib/contract-revisions.integration.test.ts',
          'lib/chat-runs/*.integration.test.ts',
          'lib/chat-turns/*.integration.test.ts',
          'lib/python-workspace/*.integration.test.ts',
      ];

export default defineConfig({
    resolve: {
        alias: {
            '@': rootDir,
        },
    },
    // tsconfig's `jsx: preserve` leaves JSX to Next.js; component tests need it compiled here.
    oxc: { jsx: { runtime: 'automatic' } },
    test: {
        pool: 'threads',
        maxWorkers: resolveMaxWorkers(),
        // Transform AuthKit's Next.js imports through Vite instead of native Node ESM.
        server: { deps: { inline: ['@workos-inc/authkit-nextjs'] } },
        projects: [
            {
                extends: true,
                test: {
                    name: 'node',
                    environment: 'node',
                    // evals/ holds the deterministic contract-quality suite; it replays fixtures, so it runs in CI.
                    include: ['lib/**/*.test.ts', 'evals/**/*.test.ts'],
                    exclude: [...configDefaults.exclude, ...dbIntegrationExcludes],
                },
            },
            {
                extends: true,
                test: {
                    // React component tests with Testing Library; jsdom runs Radix Dialog's portal and focus handling.
                    name: 'components',
                    environment: 'jsdom',
                    include: ['components/**/*.test.tsx'],
                    setupFiles: ['./vitest.setup.ts'],
                    // Run after `node` so WASM/PDF tests and jsdom workers do not peak RAM simultaneously.
                    sequence: { groupOrder: 1 },
                },
            },
        ],
    },
});
