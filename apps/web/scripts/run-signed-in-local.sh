#!/usr/bin/env bash
# Runs the signed-in end-to-end suite (playwright.signed-in.config.ts) on this machine against the
# dedicated WorkOS e2e staging environment CI uses, with a disposable local PostgreSQL.
#
#   E2E_ENV_FILE=<private file> bash scripts/run-signed-in-local.sh [playwright arguments]
#
# E2E_ENV_FILE must be a regular file (not a symlink) outside this repository, owned by you, that
# no group or other user can read or write (mode 600). It is sourced with `set -a` and must define:
#   E2E_WORKOS_API_KEY     the e2e staging environment's API key (sk_test_...; never production's)
#   E2E_WORKOS_CLIENT_ID   that environment's client id
# and may define E2E_USER_EMAIL and E2E_USER_PASSWORD (both or neither) and
# E2E_WORKOS_COOKIE_PASSWORD. Without a user, the script creates a temporary staging user and
# deletes it on exit. E2E_DATABASE_URL in the file is ignored: the suite always gets a new database.
#
# Other settings: SKIP_BUILD=1 reuses the existing build (it must have been built by this script,
# with the 3100 callback inlined); KEEP_REPORT=1 keeps test-results/signed-in and
# playwright-report/signed-in. Local runs keep Playwright traces of failed tests, and a trace holds
# the session cookie: never share a kept report.
#
# What it does: refuses unless ports 3100-3103 are free and 4 GiB of memory is available (the
# suite runs two production servers); creates the temporary user if needed; starts a postgres:16
# container published only on 127.0.0.1 (or, without Docker, a temporary local cluster); exports
# every key of the app's .env files as empty, because those hold production values and Next.js
# never overrides a variable that is set; builds with the 3100 callback inlined; runs
# `bun run test:e2e:signed-in`; then removes everything it made, the session files included.
# Credentials never reach argv, shell history or output: curl reads the WorkOS header and body
# from mode-600 files.
set -euo pipefail
set +x
umask 077

die() {
  echo "run-signed-in-local: $*" >&2
  exit 1
}

web="$(cd "$(dirname "$0")/.." && pwd -P)"
repo="$(cd "$web/../.." && pwd -P)"
# The directory Node's os.tmpdir() returns, where the suite keeps its uploads and task server.
tmp_root="${TMPDIR:-${TMP:-${TEMP:-/tmp}}}"
tmp_root="${tmp_root%/}"

# ---- The private env file ----------------------------------------------------------------------
env_file="${E2E_ENV_FILE:-}"
[[ -n "$env_file" ]] || die "set E2E_ENV_FILE to a private file outside the repository (see the header)"
[[ ! -L "$env_file" ]] || die "E2E_ENV_FILE must be a regular file, not a symlink"
[[ -f "$env_file" ]] || die "E2E_ENV_FILE is not a regular file"
env_dir="$(cd "$(dirname "$env_file")" && pwd -P)"
env_path="$env_dir/$(basename "$env_file")"
case "$env_path/" in
  "$repo"/*) die "E2E_ENV_FILE must be outside the repository" ;;
esac
if mode_owner="$(stat -c '%a %u' "$env_path" 2>/dev/null)"; then :; else
  mode_owner="$(stat -f '%Lp %u' "$env_path")"
fi
read -r env_mode env_owner <<<"$mode_owner"
[[ "$env_owner" == "$(id -u)" ]] || die "E2E_ENV_FILE must be owned by you"
(( (8#$env_mode & 8#077) == 0 )) ||
  die "E2E_ENV_FILE must not be readable or writable by a group or other users (chmod 600 it)"

unset E2E_WORKOS_API_KEY E2E_WORKOS_CLIENT_ID E2E_WORKOS_COOKIE_PASSWORD E2E_USER_EMAIL E2E_USER_PASSWORD
set -a
# shellcheck source=/dev/null
source "$env_path"
set +a
set +x
unset E2E_DATABASE_URL
[[ -n "${E2E_WORKOS_API_KEY:-}" && -n "${E2E_WORKOS_CLIENT_ID:-}" ]] ||
  die "E2E_ENV_FILE must define E2E_WORKOS_API_KEY and E2E_WORKOS_CLIENT_ID"
[[ "$E2E_WORKOS_API_KEY" == sk_test_* ]] ||
  die "E2E_WORKOS_API_KEY must be a staging key (sk_test_...)"
if [[ -n "${E2E_USER_EMAIL:-}" && -z "${E2E_USER_PASSWORD:-}" ]] ||
  [[ -z "${E2E_USER_EMAIL:-}" && -n "${E2E_USER_PASSWORD:-}" ]]; then
  die "E2E_ENV_FILE must define both E2E_USER_EMAIL and E2E_USER_PASSWORD, or neither"
fi

# ---- Refuse before creating anything -------------------------------------------------------------
for port in 3100 3101 3102 3103; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    die "port $port is in use; stop whatever listens there first"
  fi
done
if command -v free >/dev/null 2>&1; then
  available_mb="$(free -m | awk '/^Mem:/ { print $7 }')"
  (( available_mb >= 4096 )) ||
    die "only ${available_mb} MiB of memory is available; the suite needs 4096 (one heavy job at a time)"
else
  echo "run-signed-in-local: cannot measure available memory here; make sure 4 GiB is free" >&2
fi
command -v bun >/dev/null 2>&1 || die "bun is required"
command -v curl >/dev/null 2>&1 || die "curl is required"

# ---- Cleanup, registered before anything is created ----------------------------------------------
private="$(mktemp -d "$tmp_root/signloop-signed-in.XXXXXX")"
user_id=""
pg_container=""
pg_cluster=""
pg_bin=""
cleanup() {
  local status=$?
  set +e
  # The suite's own teardowns stop the task server; this covers an interrupted run.
  if [[ -f "$tmp_root/signloop-e2e-task-server.json" ]]; then
    (cd "$web" && bun -e 'const { stopTaskServer } = await import("./e2e/signed-in/task-server.ts"); await stopTaskServer();') \
      >/dev/null 2>&1 || echo "run-signed-in-local: could not stop the task server; check port 3103" >&2
  fi
  if [[ -n "$pg_container" ]]; then
    docker rm -fv "$pg_container" >/dev/null 2>&1
  fi
  if [[ -n "$pg_cluster" ]]; then
    "$pg_bin/pg_ctl" -D "$pg_cluster/data" -m immediate stop >/dev/null 2>&1
  fi
  if [[ -n "$user_id" ]]; then
    local code
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 -X DELETE \
      -H @"$private/auth.header" "https://api.workos.com/user_management/users/$user_id")"
    if [[ "$code" != 2* ]]; then
      echo "run-signed-in-local: deleting the temporary WorkOS user $user_id failed (HTTP $code); delete it in the staging dashboard" >&2
    fi
  fi
  rm -rf "$private"
  [[ -n "$pg_cluster" ]] && rm -rf "$pg_cluster"
  rm -f "$web/playwright/.auth/signed-in.json" "$web/playwright/.auth/signed-in-tasks.json"
  rm -rf "$tmp_root/signloop-e2e-uploads"
  rm -f "$tmp_root/signloop-e2e-task-server.json"
  rm -rf "$tmp_root"/signloop-e2e-task-server-*
  if [[ "${KEEP_REPORT:-}" == "1" ]]; then
    echo "run-signed-in-local: kept test-results/signed-in and playwright-report/signed-in; their traces hold the session cookie, so never share them" >&2
  else
    rm -rf "$web/test-results/signed-in" "$web/playwright-report/signed-in"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }

# The WorkOS header lives only in this mode-600 file (printf is a shell builtin, so the key never
# reaches a process's argv).
printf 'Authorization: Bearer %s\n' "$E2E_WORKOS_API_KEY" >"$private/auth.header"

if [[ -z "${E2E_WORKOS_COOKIE_PASSWORD:-}" ]]; then
  E2E_WORKOS_COOKIE_PASSWORD="$(hex 24)"
fi
export E2E_WORKOS_COOKIE_PASSWORD

# ---- A temporary staging user --------------------------------------------------------------------
if [[ -z "${E2E_USER_EMAIL:-}" ]]; then
  # example.org: example.com addresses route to an SSO test organisation in WorkOS staging.
  E2E_USER_EMAIL="signloop-e2e-local-$(hex 6)@example.org"
  E2E_USER_PASSWORD="$(bun -e 'process.stdout.write("Aa1-" + require("node:crypto").randomBytes(21).toString("base64url"))')"
  export E2E_USER_EMAIL E2E_USER_PASSWORD
  BODY_FILE="$private/user-request.json" bun -e '
    require("node:fs").writeFileSync(
      process.env.BODY_FILE,
      JSON.stringify({ email: process.env.E2E_USER_EMAIL, password: process.env.E2E_USER_PASSWORD, email_verified: true }),
      { mode: 0o600 },
    );'
  code="$(curl -sS -o "$private/user.json" -w '%{http_code}' --max-time 30 -X POST \
    -H @"$private/auth.header" -H 'Content-Type: application/json' \
    --data @"$private/user-request.json" "https://api.workos.com/user_management/users")"
  rm -f "$private/user-request.json"
  [[ "$code" == 2* ]] || die "creating a temporary WorkOS staging user failed (HTTP $code)"
  user_id="$(USER_FILE="$private/user.json" bun -e '
    const user = JSON.parse(require("node:fs").readFileSync(process.env.USER_FILE, "utf8"));
    if (typeof user.id !== "string" || !/^user_[A-Za-z0-9]+$/.test(user.id)) process.exit(1);
    process.stdout.write(user.id);')" || die "WorkOS returned no user id"
  echo "run-signed-in-local: created a temporary staging user; it is deleted on exit" >&2
fi

# ---- A disposable PostgreSQL ---------------------------------------------------------------------
pg_port="$(bun -e '
  const server = require("node:net").createServer();
  server.listen(0, "127.0.0.1", () => { process.stdout.write(String(server.address().port)); server.close(); });')"
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  pg_password="$(hex 16)"
  printf 'POSTGRES_USER=signloop_e2e\nPOSTGRES_PASSWORD=%s\nPOSTGRES_DB=signloop_e2e\n' "$pg_password" >"$private/pg.env"
  pg_container="signloop-e2e-pg-$$"
  docker run -d --rm --name "$pg_container" --env-file "$private/pg.env" \
    -p "127.0.0.1:$pg_port:5432" postgres:16 >/dev/null
  ready=0
  # The image's first start runs a socket-only server; TCP readiness means the real one is up.
  for _ in $(seq 120); do
    if docker exec "$pg_container" pg_isready -h 127.0.0.1 -p 5432 -U signloop_e2e -d signloop_e2e >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 1
  done
  (( ready )) || die "the PostgreSQL container did not become ready"
  E2E_DATABASE_URL="postgresql://signloop_e2e:$pg_password@localhost:$pg_port/signloop_e2e"
else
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
  [[ -n "$pg_bin" ]] || die "neither Docker nor PostgreSQL binaries (POSTGRES_BIN) are available"
  pg_cluster="$(mktemp -d "$tmp_root/signloop-signed-in-pg.XXXXXX")"
  # Homebrew PostgreSQL aborts at startup when no locale is set.
  LC_ALL=C "$pg_bin/initdb" -D "$pg_cluster/data" -A trust -U signloop_e2e -E UTF8 --no-locale >/dev/null
  LC_ALL=C "$pg_bin/pg_ctl" -D "$pg_cluster/data" -l "$pg_cluster/server.log" -w \
    -o "-k $pg_cluster -p $pg_port -c listen_addresses=127.0.0.1" start >/dev/null
  "$pg_bin/createdb" -h 127.0.0.1 -p "$pg_port" -U signloop_e2e signloop_e2e
  # Trust authentication accepts any password; the suite requires one in the URL.
  E2E_DATABASE_URL="postgresql://signloop_e2e:trust@localhost:$pg_port/signloop_e2e"
fi
export E2E_DATABASE_URL

# ---- The app's environment -----------------------------------------------------------------------
# `bun run`, `next build` and `next start` load these files, and they hold production values. A
# variable that is set, even to an empty value, wins over them. The suite's own E2E_* values stay.
for file in "$web/.env" "$web/.env.local" "$web/.env.production" "$web/.env.production.local" \
  "$repo/.env" "$repo/.env.local" "$repo/.env.production" "$repo/.env.production.local"; do
  [[ -f "$file" ]] || continue
  while IFS= read -r key; do
    [[ "$key" == E2E_* ]] && continue
    export "$key="
  done < <(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=.*/\2/p' "$file")
done
# Inlined at build time: AuthKit's callback for the suite's 3100 server. The public smoke suite
# needs http://127.0.0.1:3100/callback instead, so rebuild before running it.
export NEXT_PUBLIC_WORKOS_REDIRECT_URI="http://localhost:3100/callback"
export NEXT_TELEMETRY_DISABLED=1

cd "$web"
if [[ "${SKIP_BUILD:-}" != "1" ]]; then
  (cd "$repo" && bun install --frozen-lockfile)
  bun run build
fi

bun run test:e2e:signed-in "$@"
