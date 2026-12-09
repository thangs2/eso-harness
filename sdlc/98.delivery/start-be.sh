#!/usr/bin/env bash
# Control plane entrypoint. Default: PlatformAppModule (NestJS/Fastify + PostgreSQL).
# Demo: --demo (legacy demo runner, latest demo batch).
# Usage: start-be.sh [--check|--serve] [--demo] [--no-build] [--port=N] [--consumer=<id>]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MODE="--check"
CONSUMER=""
DEMO=0
NO_BUILD=0
PORT=""
EXTRA=()

for arg in "$@"; do
  case "$arg" in
    --batch|--batch=*) echo "--batch is no longer supported: the script always uses the latest demo batch." >&2; exit 2 ;;
    --demo) DEMO=1 ;;
    --no-build) NO_BUILD=1 ;;
    --port=*) PORT="${arg#*=}" ;;
    --consumer=*) CONSUMER="${arg#*=}" ;;
    --check|--serve) MODE="$arg" ;;
    -h|--help) echo "usage: $0 [--check|--serve] [--demo] [--no-build] [--port=N] [--consumer=<id>]"; exit 0 ;;
    *) EXTRA+=("$arg") ;;
  esac
done

if [ "$DEMO" -eq 1 ]; then
  if [ -n "$CONSUMER" ]; then
    CHECK_PROVISION=$(node --input-type=module -e '
      import fs from "node:fs";
      import path from "node:path";
      const consumerId = process.argv[1];
      const stateDir = process.env.HARNESS_PRODUCT_STATE_DIR || path.join(process.env.HOME || "", ".harness");
      const wsFile = path.join(stateDir, "workspace.json");
      if (!fs.existsSync(wsFile)) process.exit(1);
      try {
        const ws = JSON.parse(fs.readFileSync(wsFile, "utf8"));
        const p = (ws.projects || []).find((x) => x.id === consumerId);
        if (!p || !p.root) process.exit(1);
        const cfgFile = path.join(p.root, "harness.config.json");
        if (!fs.existsSync(cfgFile)) process.exit(1);
        const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
        if (!cfg.storage || !cfg.storage.graph) process.exit(1);
        process.exit(0);
      } catch { process.exit(1); }
    ' "$CONSUMER" && echo "ok" || echo "fail")

    if [ "$CHECK_PROVISION" != "ok" ]; then
      echo "❌ Consumer '$CONSUMER' has not been provisioned with graph storage (storage.graph missing)." >&2
      echo "   → Run: ./provision.sh $CONSUMER" >&2
      exit 1
    fi
    EXTRA+=("--consumer=$CONSUMER")
  fi
  BATCH="$(ls -1 "$ROOT/sdlc/98.delivery/demo" 2>/dev/null | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}-' | sort | tail -1 || true)"
  if [ -z "$BATCH" ] || [ ! -f "$ROOT/sdlc/98.delivery/demo/$BATCH/00.index.md" ]; then
    echo "no demo batch found under sdlc/98.delivery/demo (expected <date>-<batch>/00.index.md)" >&2
    exit 2
  fi
  echo "[start-be] batch=$BATCH mode=$MODE demo"
  exec bun "$ROOT/scripts/demo-eso-v2.mjs" "$MODE" ${EXTRA[@]+"${EXTRA[@]}"}
fi

# Default mode: PlatformAppModule. Fail closed; never fall back to ESO_TEST_DB_URL.
if [ -z "${ESO_DB_URL:-}" ]; then
  echo "[start-be] PostgreSQL URL required: set ESO_DB_URL (or pass --demo for demo mode)" >&2
  exit 1
fi
if [ -z "${ESO_AUTH_USER:-}" ] || [ -z "${ESO_AUTH_PASSWORD:-}" ] || [ -z "${ESO_API_TOKEN:-}" ]; then
  echo "[start-be] Auth credentials required: set ESO_AUTH_USER, ESO_AUTH_PASSWORD, and ESO_API_TOKEN" >&2
  exit 1
fi

if [ "$NO_BUILD" -ne 1 ]; then
  (cd "$ROOT/eso/control-plane" && npm run build)
fi

if [ "$MODE" = "--serve" ]; then
  if [ -n "$PORT" ]; then export ESO_PORT="$PORT"; fi
  cd "$ROOT/eso/control-plane" && exec bun src/main.ts
fi

LOG_FILE="$(mktemp -t eso-start-be.XXXXXX)"
PID=""
cleanup() {
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fi
  rm -f "$LOG_FILE"
}
trap cleanup EXIT

(cd "$ROOT/eso/control-plane" && ESO_PORT="${PORT:-0}" exec bun src/main.ts) >"$LOG_FILE" 2>&1 &
PID=$!

ACTUAL_PORT=""
for _ in $(seq 1 60); do
  ACTUAL_PORT="$(sed -n 's/^LISTEN:\([0-9][0-9]*\).*/\1/p' "$LOG_FILE" | tail -1)"
  [ -n "$ACTUAL_PORT" ] && break
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  sleep 0.25
done
if [ -z "$ACTUAL_PORT" ]; then
  echo "[start-be] control plane did not report LISTEN:<port>" >&2
  cat "$LOG_FILE" >&2 || true
  exit 1
fi

BASE="http://127.0.0.1:$ACTUAL_PORT"
AUTH="$(printf '%s:%s' "$ESO_AUTH_USER" "$ESO_AUTH_PASSWORD" | base64 | tr -d '\n')"
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

HEALTH_BODY="$(curl -fsS "$BASE/health")" || { echo "[start-be] GET /health failed" >&2; exit 1; }
case "$HEALTH_BODY" in *'"status":"ok"'*) ;; *) echo "[start-be] GET /health status not ok: $HEALTH_BODY" >&2; exit 1 ;; esac
[ "$(code "$BASE/health/ready")" = "200" ] || { echo "[start-be] GET /health/ready failed" >&2; exit 1; }
[ "$(code "$BASE/api/v1/auth/me")" = "401" ] || { echo "[start-be] GET /auth/me without auth must be 401" >&2; exit 1; }
[ "$(code -H "Authorization: Basic $AUTH" "$BASE/api/v1/auth/me")" = "200" ] || { echo "[start-be] GET /auth/me with Basic failed" >&2; exit 1; }
[ "$(code -H "Authorization: Bearer $ESO_API_TOKEN" "$BASE/api/v1/auth/me")" = "200" ] || { echo "[start-be] GET /auth/me with Bearer failed" >&2; exit 1; }

echo "[start-be] default check PASS (port $ACTUAL_PORT)"
