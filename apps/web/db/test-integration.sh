#!/usr/bin/env bash
set -euo pipefail
# Homebrew Postgres aborts at startup when no locale is set; the database encoding is pinned by initdb.
export LC_ALL=C
# A suite folder with no suite yet adds nothing.
shopt -s nullglob
cd "$(dirname "$0")/.."

# Keep this list on one line: the CI workflow's database shards read it from here.
suites=(lib/server-db.integration.test.ts lib/auth-identity.integration.test.ts lib/contract-notes.integration.test.ts lib/clarify-decisions.integration.test.ts lib/contract-revisions.integration.test.ts lib/chat-runs/*.integration.test.ts lib/chat-turns/*.integration.test.ts lib/python-workspace/*.integration.test.ts)

if [[ $# -gt 0 ]]; then
  targets=("$@")
  file_count=0
  has_dir=0
  for arg in "$@"; do
    if [[ "$arg" == -* ]]; then
      continue
    elif [[ -d "$arg" ]]; then
      has_dir=1
    elif [[ -f "$arg" || "$arg" == *.test.* ]]; then
      file_count=$((file_count + 1))
    fi
  done
  if [[ -n "${INTEGRATION_WORKERS:-}" ]]; then
    workers="$INTEGRATION_WORKERS"
  elif [[ "$has_dir" == 0 && "$file_count" -eq 1 ]]; then
    workers=1
  elif [[ "$has_dir" == 0 && "$file_count" -gt 1 && "$file_count" -lt 4 ]]; then
    workers="$file_count"
  else
    workers=4
  fi
else
  targets=("${suites[@]}")
  workers="${INTEGRATION_WORKERS:-4}"
fi

if ! [[ "$workers" =~ ^[1-9][0-9]*$ ]]; then
  echo "INTEGRATION_WORKERS must be a positive integer (got: $workers)" >&2
  exit 2
fi

run_suites() {
  local base_url="$1"
  SIGNLOOP_TEST_DATABASE_URL="$base_url" node ./db/test-worker-dbs.mjs setup "$workers"
  REQUIRE_DB_TESTS=1 \
    SIGNLOOP_TEST_DATABASE_URL="$base_url" \
    SIGNLOOP_TEST_DB_PER_WORKER=1 \
    SIGNLOOP_TEST_DB_PREMIGRATED=1 \
    bun run test -- --maxWorkers="$workers" "${targets[@]}"
}

# A caller-provided empty database (CI's PostgreSQL service container) replaces the temporary
# cluster. Worker databases are cloned from a migrated template and removed on exit so
# signloop_test itself remains untouched for downstream suites (such as test:task-browser).
if [[ -n "${SIGNLOOP_TEST_DATABASE_URL:-}" ]]; then
  external_url="$SIGNLOOP_TEST_DATABASE_URL"
  cleanup_external() {
    SIGNLOOP_TEST_DATABASE_URL="$external_url" node ./db/test-worker-dbs.mjs teardown "$workers" >/dev/null 2>&1 || true
  }
  trap cleanup_external EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  run_suites "$external_url"
  exit 0
fi

pg_fast_opts=(
  -c fsync=off
  -c synchronous_commit=off
  -c full_page_writes=off
  -c checkpoint_timeout=1h
  -c max_wal_size=2GB
  -c shared_buffers=256MB
  -c max_connections=200
)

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
  test_root="$(mktemp -d "${TMPDIR:-/tmp}/signloop-tests.XXXXXX")"
  cleanup_local() {
    "$pg_bin/pg_ctl" -D "$test_root/data" -m immediate stop >/dev/null 2>&1 || true
    rm -rf "$test_root"
  }
  trap cleanup_local EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  "$pg_bin/initdb" -D "$test_root/data" -A trust -U signloop_test -E UTF8 --no-locale >/dev/null
  "$pg_bin/pg_ctl" -D "$test_root/data" -l "$test_root/server.log" -w \
    -o "-k $test_root -p 55439 -c listen_addresses='' ${pg_fast_opts[*]}" start >/dev/null
  "$pg_bin/createdb" -h "$test_root" -p 55439 -U signloop_test signloop_test
  run_suites "postgresql://signloop_test@localhost:55439/signloop_test?host=$test_root"
  exit 0
fi

if command -v docker >/dev/null 2>&1; then
  if docker image inspect postgres:16-alpine >/dev/null 2>&1; then
    pg_image="postgres:16-alpine"
  elif docker image inspect postgres:16 >/dev/null 2>&1; then
    pg_image="postgres:16"
  else
    pg_image="postgres:16-alpine"
  fi
  container_name="signloop-test-pg-$$-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
  password="test-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
  cleanup_docker() {
    docker rm -fv "$container_name" >/dev/null 2>&1 || true
  }
  trap cleanup_docker EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  docker run -d --rm --name "$container_name" \
    --shm-size=512m \
    --tmpfs /var/lib/postgresql/data:rw,size=1g \
    -e POSTGRES_USER=signloop_test \
    -e POSTGRES_PASSWORD="$password" \
    -e POSTGRES_DB=signloop_test \
    -e POSTGRES_INITDB_ARGS="--encoding=UTF8 --no-locale" \
    -p "127.0.0.1::5432" \
    "$pg_image" \
    "${pg_fast_opts[@]}" >/dev/null

  port="$(docker port "$container_name" 5432/tcp | head -n1 | awk -F: '{print $NF}')"
  if [[ -z "$port" ]]; then
    echo "Failed to determine published PostgreSQL port for container $container_name." >&2
    exit 1
  fi

  # The image's first start runs a socket-only init server; TCP readiness means the real one is up.
  ready=0
  for _ in $(seq 300); do
    if docker exec "$container_name" pg_isready -h 127.0.0.1 -p 5432 -U signloop_test -d signloop_test >/dev/null 2>&1; then
      ready=1
      break
    fi
    if ! docker inspect -f '{{.State.Running}}' "$container_name" 2>/dev/null | grep -q true; then
      break
    fi
    sleep 0.1
  done
  if [[ "$ready" != 1 ]]; then
    echo "The disposable PostgreSQL container did not become ready." >&2
    docker logs "$container_name" >&2 || true
    exit 1
  fi

  run_suites "postgresql://signloop_test:$password@localhost:$port/signloop_test"
  exit 0
fi

echo "No PostgreSQL found. Set POSTGRES_BIN or SIGNLOOP_TEST_DATABASE_URL, or install Docker." >&2
exit 1
