import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

// Without a database these suites only skip, after loading everything they import. Suites with tests
// that need none always run: extraction, and chat-runs' admission and test-worker.
const databaseSuites = [
    'lib/{server-db,auth-identity,contract-notes,clarify-decisions,contract-revisions}.integration.test.ts',
    'lib/chat-runs/**/!(admission|test-worker).integration.test.ts',
    'lib/{chat-turns,python-workspace}/**/*.integration.test.ts',
];
// With REQUIRE_DB_TESTS and no database they load, and fail.
const withDatabase =
    // eslint-disable-next-line turbo/no-undeclared-env-vars -- Disposable database launcher, outside Turbo.
    process.env.SIGNLOOP_TEST_DATABASE_URL || process.env.REQUIRE_DB_TESTS === '1';

export default defineConfig({
    resolve: {
        alias: {
            '@': rootDir,
        },
    },
    // tsconfig's `jsx: preserve` leaves JSX to Next.js; component tests need it compiled here.
    oxc: { jsx: { runtime: 'automatic' } },
    test: {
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
                    exclude: withDatabase ? configDefaults.exclude : [...configDefaults.exclude, ...databaseSuites],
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
                },
            },
        ],
    },
});
