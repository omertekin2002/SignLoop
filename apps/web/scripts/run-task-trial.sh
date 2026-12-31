#!/usr/bin/env bash
# Opt-in timed trials of the persistent task worker (lib/chat-runs/timed-trial.integration.test.ts).
#
#   bash scripts/run-task-trial.sh quick              # fast-forward the schedules
#   bash scripts/run-task-trial.sh full               # real 30- and 60-minute budgets (allow 70 minutes)
#   bash scripts/run-task-trial.sh quick 30,expiry    # a subset of the cases: 30, 60, expiry
#
# The database is disposable and local, in this order of preference:
#   1. SIGNLOOP_TEST_DATABASE_URL, if set: an empty localhost signloop_test database;
#   2. a temporary cluster from POSTGRES_BIN, initdb on PATH, Homebrew or /usr/lib/postgresql;
#   3. a postgres:16 container published only on 127.0.0.1 (Docker may pull the image once).
# The test process reaches nothing else: no provider, web tool or account is used.
# TASK_TRIAL_PG_PORT sets the port of the temporary cluster or container (default 55441).
set -euo pipefail
# Homebrew Postgres aborts at startup when no locale is set; the database encoding is pinned by initdb.
export LC_ALL=C
cd "$(dirname "$0")/.."

mode="${1:-quick}"
cases="${2:-30,60,expiry}"
case "$mode" in
  quick | full) ;;
  *)
    echo "usage: bash scripts/run-task-trial.sh quick|full [30,60,expiry]" >&2
    exit 2
    ;;
esac
suite=lib/chat-runs/timed-trial.integration.test.ts
port="${TASK_TRIAL_PG_PORT:-55441}"

run_trial() {
  SIGNLOOP_TASK_TRIAL="$mode" SIGNLOOP_TASK_TRIAL_CASES="$cases" REQUIRE_DB_TESTS=1 \
    SIGNLOOP_TEST_DATABASE_URL="$1" bun run test -- --maxWorkers=1 --reporter=verbose "$suite"
}

if [[ -n "${SIGNLOOP_TEST_DATABASE_URL:-}" ]]; then
  run_trial "$SIGNLOOP_TEST_DATABASE_URL"
  exit
fi

pg_bin="${POSTGRES_BIN:-}"
if [[ -z "$pg_bin" ]] && command -v initdb >/dev/null 2>&1; then
  pg_bin="$(dirname "$(command -v initdb)")"
fi
if [[ -z "$pg_bin" && -x /opt/homebrew/opt/postgresql@16/bin/initdb ]]; then
  pg_bin=/opt/homebrew/opt/postgresql@16/bin
fi
if [[ -z "$pg_bin" ]]; then
  for candidate in /usr/lib/postgresql/*/bin; do
    [[ -x "$candidate/initdb" ]] && pg_bin="$candidate"
  done
fi

if [[ -n "$pg_bin" ]]; then
  root="$(mktemp -d "${TMPDIR:-/tmp}/signloop-task-trial.XXXXXX")"
  trap '"$pg_bin/pg_ctl" -D "$root/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$root"' EXIT
  "$pg_bin/initdb" -D "$root/data" -A trust -U signloop_test -E UTF8 --no-locale >/dev/null
  "$pg_bin/pg_ctl" -D "$root/data" -l "$root/server.log" -w \
    -o "-k $root -p $port -c listen_addresses=''" start >/dev/null
  "$pg_bin/createdb" -h "$root" -p "$port" -U signloop_test signloop_test
  run_trial "postgresql://signloop_test@localhost:$port/signloop_test?host=$root"
  exit
fi

if command -v docker >/dev/null 2>&1; then
  name="signloop-task-trial-$$"
  password="trial-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
  trap 'docker rm -fv "$name" >/dev/null 2>&1 || true' EXIT
  docker run -d --rm --name "$name" \
    -e POSTGRES_USER=signloop_test -e POSTGRES_PASSWORD="$password" -e POSTGRES_DB=signloop_test \
    -p "127.0.0.1:$port:5432" postgres:16 >/dev/null
  # The image's first start runs a socket-only server; TCP readiness means the real one is up.
  ready=0
  for _ in $(seq 120); do
    if docker exec "$name" pg_isready -h 127.0.0.1 -p 5432 -U signloop_test -d signloop_test >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 1
  done
  if [[ "$ready" != 1 ]]; then
    echo "The disposable PostgreSQL container did not become ready." >&2
    exit 1
  fi
  run_trial "postgresql://signloop_test:$password@localhost:$port/signloop_test"
  exit
fi

echo "No PostgreSQL found. Set POSTGRES_BIN or SIGNLOOP_TEST_DATABASE_URL, or install Docker." >&2
exit 1
