import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

// At most four workers, and one for every 2 GiB of memory: a worker per CPU thread made small hosts swap.
// Vitest itself lets `--maxWorkers`, and above that VITEST_MAX_WORKERS, replace this.
const maxWorkers = Math.max(1, Math.min(4, os.availableParallelism(), Math.floor(os.totalmem() / 2 ** 31)));

// The suites db/test-integration.sh runs. Without a database they could only skip, after loading most of
// the app, so an ordinary run leaves them out. Naming one still collects it, and it reports itself skipped.
// `admission` and `test-worker` stay in: some of their tests need no database.
const databaseSuites = [
    'lib/server-db.integration.test.ts',
    'lib/auth-identity.integration.test.ts',
    'lib/contract-notes.integration.test.ts',
    'lib/clarify-decisions.integration.test.ts',
    'lib/contract-revisions.integration.test.ts',
    'lib/chat-runs/!(admission|test-worker).integration.test.ts',
    'lib/chat-turns/*.integration.test.ts',
    'lib/python-workspace/*.integration.test.ts',
];
const collectDatabaseSuites =
    Boolean(process.env.SIGNLOOP_TEST_DATABASE_URL) ||
    // eslint-disable-next-line turbo/no-undeclared-env-vars -- set by db/test-integration.sh, never through Turbo
    Boolean(process.env.REQUIRE_DB_TESTS) ||
    process.argv.some((argument) => argument.includes('.integration'));

// Spread into each project instead of `extends: true`: a project that inherits `maxWorkers` from this
// file ignores `--maxWorkers`, and test:integration needs its `--maxWorkers=1` to keep one database.
const shared = {
    resolve: {
        alias: {
            '@': rootDir,
        },
    },
    // tsconfig's `jsx: preserve` leaves JSX to Next.js; component tests need it compiled here.
    oxc: { jsx: { runtime: 'automatic' as const } },
};
const sharedTest = {
    pool: 'threads' as const,
    // Transform AuthKit's Next.js imports through Vite instead of native Node ESM.
    server: { deps: { inline: ['@workos-inc/authkit-nextjs'] } },
};

export default defineConfig({
    test: {
        maxWorkers,
        projects: [
            {
                ...shared,
                test: {
                    ...sharedTest,
                    name: 'node',
                    environment: 'node',
                    // evals/ holds the deterministic contract-quality suite; it replays fixtures, so it runs in CI.
                    include: ['lib/**/*.test.ts', 'evals/**/*.test.ts'],
                    exclude: [...configDefaults.exclude, ...(collectDatabaseSuites ? [] : databaseSuites)],
                },
            },
            {
                ...shared,
                test: {
                    ...sharedTest,
                    // React component tests with Testing Library; jsdom runs Radix Dialog's portal and focus handling.
                    name: 'components',
                    environment: 'jsdom',
                    include: ['components/**/*.test.tsx'],
                    setupFiles: ['./vitest.setup.ts'],
                    // After `node`, so WASM/PDF tests and jsdom do not reach their memory peaks together.
                    sequence: { groupOrder: 1 },
                },
            },
        ],
    },
});
