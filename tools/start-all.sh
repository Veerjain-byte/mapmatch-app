#!/usr/bin/env bash
# Start the scaled pipeline: Redis, ingest (:4173), matching workers, gateway (:4174).
#
#   tools/start-all.sh                 # 8 partitions, 4 workers
#   WORKERS=8 tools/start-all.sh       # one worker per partition
#   tools/start-all.sh stop            # stop everything this script started
#
# Env: NUM_PARTITIONS (8), WORKERS (4, must be <= NUM_PARTITIONS), REDIS_URL,
#      OSM_CACHE / OSM_PBF / OSM_BBOX (the workers need the road network cache;
#      it is built from OSM_PBF if missing), DATABASE_URL (optional, workers
#      persist to MySQL), NODE_OPTIONS (e.g. --max-old-space-size=6144 for a
#      whole-state network).
#
# Partitions are spread round-robin: with 8 partitions and 4 workers, worker 0
# consumes partitions 0 and 4, worker 1 consumes 1 and 5, and so on. Every
# partition must have exactly one worker, or its devices are never matched.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
LOGS="$ROOT/logs"
PIDS="$LOGS/pids"
mkdir -p "$LOGS"

if [ "${1:-}" = "stop" ]; then
  if [ -f "$PIDS" ]; then
    kill $(cat "$PIDS") 2>/dev/null || true
    rm -f "$PIDS"
    echo "stopped"
  else
    echo "nothing to stop ($PIDS not found)"
  fi
  exit 0
fi

if [ -f "$PIDS" ] && kill -0 $(head -1 "$PIDS") 2>/dev/null; then
  echo "already running (see $PIDS); run: tools/start-all.sh stop" >&2
  exit 1
fi

NUM_PARTITIONS="${NUM_PARTITIONS:-8}"
WORKERS="${WORKERS:-4}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
export NUM_PARTITIONS
if [ "$WORKERS" -gt "$NUM_PARTITIONS" ]; then
  echo "WORKERS ($WORKERS) must be <= NUM_PARTITIONS ($NUM_PARTITIONS): extra workers would have nothing to consume" >&2
  exit 1
fi

# ---- Redis ---------------------------------------------------------------------------
REDIS_PORT="$(echo "$REDIS_URL" | sed -E 's#.*:([0-9]+)/?.*#\1#')"
if redis-cli -u "$REDIS_URL" ping >/dev/null 2>&1; then
  echo "redis     already running at $REDIS_URL"
elif command -v redis-server >/dev/null 2>&1; then
  mkdir -p "$ROOT/data/redis"
  # AOF on, so fixes queued but not yet matched survive a Redis restart.
  redis-server --port "$REDIS_PORT" --daemonize yes --dir "$ROOT/data/redis" \
    --appendonly yes --save '' --logfile "$LOGS/redis.log"
  for _ in $(seq 1 20); do redis-cli -u "$REDIS_URL" ping >/dev/null 2>&1 && break; sleep 0.25; done
  echo "redis     started on port $REDIS_PORT (data in data/redis, stop with: redis-cli -u $REDIS_URL shutdown)"
else
  echo "Redis is not running and redis-server is not installed." >&2
  echo "  Linux: apt install redis-server   macOS: brew install redis" >&2
  echo "  Windows: use WSL (apt install redis-server) or Memurai, or Docker: docker run -p 6379:6379 redis:7" >&2
  exit 1
fi

# ---- keys: one set shared by every process, reused across restarts ------------------
KEYS_FILE="$LOGS/keys.env"
if [ -f "$KEYS_FILE" ]; then
  # shellcheck disable=SC1090
  . "$KEYS_FILE"
fi
genkey() { node -e "console.log('mm_$1_' + require('crypto').randomBytes(20).toString('hex'))"; }
export ADMIN_API_KEY="${ADMIN_API_KEY:-$(genkey admin)}"
export DEVICE_API_KEY="${DEVICE_API_KEY:-$(genkey device)}"
export FLEET_API_KEYS="${FLEET_API_KEYS:-}"
umask 077
printf 'ADMIN_API_KEY=%s\nDEVICE_API_KEY=%s\nFLEET_API_KEYS=%q\n' "$ADMIN_API_KEY" "$DEVICE_API_KEY" "$FLEET_API_KEYS" > "$KEYS_FILE"
umask 022

# ---- road network cache (workers need it) --------------------------------------------
CACHE="${OSM_CACHE:-$ROOT/network-cache.json}"
export OSM_CACHE="$CACHE"
if [ ! -f "$CACHE" ]; then
  if [ -n "${OSM_PBF:-}" ]; then
    echo "network   building $CACHE from $OSM_PBF (first run only)"
    node tools/build-network.js
  else
    echo "No road network cache at $CACHE. Set OSM_PBF (see tools/download-osm.sh) and re-run." >&2
    exit 1
  fi
fi

# ---- processes -----------------------------------------------------------------------
: > "$PIDS"
start() { # name, log, command...
  local name="$1" log="$2"
  shift 2
  nohup "$@" > "$log" 2>&1 &
  echo $! >> "$PIDS"
  printf '%-9s pid %-7s log %s\n' "$name" "$!" "${log#$ROOT/}"
}

start ingest "$LOGS/ingest.log" env PORT="${INGEST_PORT:-4173}" node server/ingest.js
for w in $(seq 0 $((WORKERS - 1))); do
  parts=""
  for p in $(seq 0 $((NUM_PARTITIONS - 1))); do
    if [ $((p % WORKERS)) -eq "$w" ]; then parts="${parts:+$parts,}$p"; fi
  done
  start "worker-$w" "$LOGS/worker-$w.log" env PARTITION="$parts" node server/worker.js
  echo "          partitions $parts"
done
start gateway "$LOGS/gateway.log" env PORT="${GATEWAY_PORT:-4174}" node server/gateway.js

# Wait for the HTTP servers (workers take longer: they load the road network).
for port in "${INGEST_PORT:-4173}" "${GATEWAY_PORT:-4174}"; do
  for _ in $(seq 1 40); do curl -sf "http://127.0.0.1:$port/api/health" >/dev/null && break; sleep 0.25; done
done

echo
echo "ingest    POST http://127.0.0.1:${INGEST_PORT:-4173}/api/ingest   (Authorization: Bearer \$DEVICE_API_KEY)"
echo "dashboard http://127.0.0.1:${GATEWAY_PORT:-4174}/dashboard?apiKey=$ADMIN_API_KEY"
echo "keys      $KEYS_FILE (admin + device key, reused on the next start)"
echo "load test set -a; . $KEYS_FILE; set +a; node tools/loadgen.js --vehicles 200"
echo "workers   ready when logs/worker-*.log say 'consuming' (loading the network takes a while)"
echo
echo "PIDs: $(tr '\n' ' ' < "$PIDS")"
echo "stop everything:  tools/start-all.sh stop     (or: kill $(tr '\n' ' ' < "$PIDS"))"
