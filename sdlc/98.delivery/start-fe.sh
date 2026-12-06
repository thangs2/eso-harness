#!/usr/bin/env bash
# FE demo — eso/ui (Angular build + structure + AC tests). Stable entrypoint; always uses the latest demo batch.
# Usage: start-fe.sh
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
for arg in "$@"; do
  case "$arg" in
    -h|--help) echo "usage: $0"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done
BATCH="$(ls -1 "$ROOT/sdlc/98.delivery/demo" 2>/dev/null | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}-' | sort | tail -1 || true)"
if [ -z "$BATCH" ] || [ ! -f "$ROOT/sdlc/98.delivery/demo/$BATCH/00.index.md" ]; then
  echo "no demo batch found under sdlc/98.delivery/demo (expected <date>-<batch>/00.index.md)" >&2
  exit 2
fi
echo "[start-fe] batch=$BATCH"
echo "[fe] build eso/ui"
(cd "$ROOT/eso/ui" && npm run build)
echo "[fe] real Angular build (AOT)"
(cd "$ROOT/eso/ui" && npm run build:ng)
echo "[fe] structure check"
node "$ROOT/eso/ui/scripts/check-structure.mjs"
echo "[fe] AC tests"
(cd "$ROOT" && bun test qc/eso-ui-*.test.mjs)
echo "[fe] PASS"
