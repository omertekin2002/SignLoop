#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")/.."

# Three workers run up to six `next start` processes at once: two for each suite that changes
# deployments. The default leaves one core for PostgreSQL and allows 1.5 GB of available memory for
# each worker, where Linux reports it. WORKFLOW_TEST_WORKERS=1 runs one file at a time.
cores="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)"
default_workers=$((cores > 3 ? 3 : cores > 2 ? 2 : 1))
if [[ -r /proc/meminfo ]]; then
  fits="$(awk '/^MemAvailable:/ { print int($2 / 1500000) }' /proc/meminfo)"
  if [[ -n "$fits" ]] && ((fits < default_workers)); then
    default_workers=$((fits > 0 ? fits : 1))
  fi
fi
workers="${WORKFLOW_TEST_WORKERS:-$default_workers}"
if ! [[ "$workers" =~ ^[1-9]$ ]]; then
  echo "WORKFLOW_TEST_WORKERS must be 1 to 9 (got: $workers)" >&2
  exit 2
fi

run_suites() {
  bunx vitest run --config vitest.workflow.config.ts --maxWorkers="$workers" "$@"
}

# Without a database only the suites that need none run.
if [[ -z "${SIGNLOOP_TEST_DATABASE_URL:-}" ]]; then
  run_suites "$@"
  exit 0
fi

# Each worker gets its own database, cloned from a migrated template, because a recovery sweep claims
# any due run in its database. The script refuses all but a localhost signloop_test URL.
cleanup() {
  node ./db/test-worker-dbs.mjs teardown "$workers" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
node ./db/test-worker-dbs.mjs setup "$workers"
SIGNLOOP_TEST_DB_PER_WORKER=1 SIGNLOOP_TEST_DB_PREMIGRATED=1 run_suites "$@"
