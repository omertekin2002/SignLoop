// The parse-only function's own deadline (`app/api/internal/parse/route.ts`), below its 160 s
// `maxDuration`. Kept in a dependency-free module so the parse benchmark
// (`scripts/bench-parse.ts`) budgets against the same value the route aborts at.
export const PARSE_DEADLINE_MS = 150_000;
