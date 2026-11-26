#!/bin/bash
set -euo pipefail

export PORT="${PORT:-10000}"
export KAFKA_BOOTSTRAP="${KAFKA_BOOTSTRAP:-127.0.0.1:9092}"
export KAFKA_TOPIC="${KAFKA_TOPIC:-eventos-live}"
export KAFKA_GROUP="${KAFKA_GROUP:-observatorio-consumidor}"
export PAISES_GEOJSON="${PAISES_GEOJSON:-/datos/paises.geojson}"
export KAFKA_HEAP_OPTS="${KAFKA_HEAP_OPTS:--Xmx256m -Xms128m}"
export CLUSTER_ID="${CLUSTER_ID:-4L6g3nShT-eMCtK--X86sw}"

PROP=/app/render/server.properties
LOG_DIR=/tmp/kafka-logs
mkdir -p "$LOG_DIR"

if [ ! -f "$LOG_DIR/meta.properties" ]; then
  echo "Formatting Kafka KRaft storage..."
  /opt/kafka/bin/kafka-storage.sh format -t "$CLUSTER_ID" -c "$PROP" --ignore-formatted
fi

echo "Starting Kafka..."
/opt/kafka/bin/kafka-server-start.sh "$PROP" &
KAFKA_PID=$!

echo "Waiting for Kafka on 127.0.0.1:9092..."
ready=0
for _ in $(seq 1 90); do
  if python -c "import socket; s=socket.create_connection(('127.0.0.1',9092),2); s.close()" 2>/dev/null; then
    if /opt/kafka/bin/kafka-broker-api-versions.sh --bootstrap-server 127.0.0.1:9092 >/dev/null 2>&1; then
      ready=1
      break
    fi
  fi
  if ! kill -0 "$KAFKA_PID" 2>/dev/null; then
    echo "Kafka process exited early"
    wait "$KAFKA_PID" || true
    exit 1
  fi
  sleep 2
done

if [ "$ready" != "1" ]; then
  echo "Kafka did not become ready in time"
  exit 1
fi

echo "Ensuring topic $KAFKA_TOPIC exists..."
/opt/kafka/bin/kafka-topics.sh --bootstrap-server 127.0.0.1:9092 \
  --create --if-not-exists \
  --topic "$KAFKA_TOPIC" \
  --partitions 1 \
  --replication-factor 1 || true

echo "Starting productor, consumidor and API on PORT=$PORT..."
exec /usr/bin/supervisord -c /app/render/supervisord.conf
