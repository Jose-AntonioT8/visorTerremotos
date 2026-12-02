#!/bin/bash
set -euo pipefail

export PORT="${PORT:-10000}"
export KAFKA_BOOTSTRAP="${KAFKA_BOOTSTRAP:-127.0.0.1:9092}"
export KAFKA_TOPIC="${KAFKA_TOPIC:-eventos-live}"
export KAFKA_GROUP="${KAFKA_GROUP:-observatorio-consumidor}"
export PAISES_GEOJSON="${PAISES_GEOJSON:-/datos/paises.geojson}"
export KAFKA_HEAP_OPTS="${KAFKA_HEAP_OPTS:--Xmx128m -Xms64m}"
export CLUSTER_ID="${CLUSTER_ID:-4L6g3nShT-eMCtK--X86sw}"

PROP=/app/render/server.properties
LOG_DIR=/tmp/kafka-logs
mkdir -p "$LOG_DIR"

# Bind PORT immediately so Render health checks and clients get Supabase data
# while Kafka / productor / consumidor are still starting.
echo "Starting API on 0.0.0.0:$PORT before Kafka..."
(
  while true; do
    python -m uvicorn api:app --host 0.0.0.0 --port "$PORT" || true
    echo "API exited; restarting in 2s..."
    sleep 2
  done
) &
API_PID=$!

cleanup() {
  kill "$API_PID" 2>/dev/null || true
}
trap cleanup EXIT

if [ ! -f "$LOG_DIR/meta.properties" ]; then
  echo "Formatting Kafka KRaft storage..."
  /opt/kafka/bin/kafka-storage.sh format -t "$CLUSTER_ID" -c "$PROP" --ignore-formatted
fi

echo "Starting Kafka..."
/opt/kafka/bin/kafka-server-start.sh "$PROP" &

echo "Waiting for Kafka TCP on 127.0.0.1:9092..."
for _ in $(seq 1 60); do
  if python -c "import socket; s=socket.create_connection(('127.0.0.1',9092),2); s.close()" 2>/dev/null; then
    echo "Kafka TCP is accepting connections"
    break
  fi
  sleep 2
done

# Topic creation is best-effort; producers/consumers also auto-create if enabled.
/opt/kafka/bin/kafka-topics.sh --bootstrap-server 127.0.0.1:9092 \
  --create --if-not-exists \
  --topic "$KAFKA_TOPIC" \
  --partitions 1 \
  --replication-factor 1 >/dev/null 2>&1 || true

echo "Starting productor and consumidor (API pid=$API_PID)..."
# Replace this shell with supervisord; drop the EXIT trap so the API keeps running.
trap - EXIT
exec /usr/bin/supervisord -c /app/render/supervisord.conf
