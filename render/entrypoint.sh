#!/bin/bash
set -euo pipefail

export PORT="${PORT:-10000}"
export KAFKA_BOOTSTRAP="${KAFKA_BOOTSTRAP:-127.0.0.1:9092}"
export KAFKA_TOPIC="${KAFKA_TOPIC:-eventos-live}"
export KAFKA_GROUP="${KAFKA_GROUP:-observatorio-consumidor}"
export PAISES_GEOJSON="${PAISES_GEOJSON:-/datos/paises.geojson}"
# 128m OOMs on Free; 192m matches the last stable boot.
export KAFKA_HEAP_OPTS="${KAFKA_HEAP_OPTS:--Xmx192m -Xms96m}"
export CLUSTER_ID="${CLUSTER_ID:-4L6g3nShT-eMCtK--X86sw}"

PROP=/app/render/server.properties
LOG_DIR=/tmp/kafka-logs
mkdir -p "$LOG_DIR"

if [ ! -f "$LOG_DIR/meta.properties" ]; then
  echo "Formatting Kafka KRaft storage..."
  /opt/kafka/bin/kafka-storage.sh format -t "$CLUSTER_ID" -c "$PROP" --ignore-formatted
fi

# Start Kafka first so the JVM can claim heap before the API grows.
echo "Starting Kafka..."
/opt/kafka/bin/kafka-server-start.sh "$PROP" &

# Bind PORT immediately (do not wait for Kafka readiness) so Render/clients
# can read Supabase while the broker finishes booting.
echo "Starting API on 0.0.0.0:$PORT without waiting for Kafka..."
(
  while true; do
    python -m uvicorn api:app --host 0.0.0.0 --port "$PORT" || true
    echo "API exited. Postgres ${POSTGRES_USER:-?}@${POSTGRES_HOST:-?}:${POSTGRES_PORT:-5432}."
    echo "Si el log dice ECIRCUITBREAKER, Supabase ha cortado los logins. Cada reintento alarga el corte. Espera y revisa usuario (postgres.<ref> en el pooler) y contraseña (un solo \$)."
    echo "Reintento en 60s..."
    sleep 60
  done
) &
API_PID=$!

cleanup() {
  kill "$API_PID" 2>/dev/null || true
}
trap cleanup EXIT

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
trap - EXIT
exec /usr/bin/supervisord -c /app/render/supervisord.conf
