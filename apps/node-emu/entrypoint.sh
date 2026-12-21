#!/usr/bin/env sh
set -eu

export ADESK_LOCAL_API_URL="${ADESK_LOCAL_API_URL:-http://127.0.0.1:8000}"
export ADESK_WORKSPACE_ROOT="${ADESK_WORKSPACE_ROOT:-/workspace}"
export ADESK_CREDS_FILE="${ADESK_CREDS_FILE:-/data/node.json}"
export ADESK_NODE_NAME="${ADESK_NODE_NAME:-adesk-local-node}"

if [ -z "${ADESK_LOCAL_TOKEN:-}" ] || [ "${#ADESK_LOCAL_TOKEN}" -lt 16 ]; then
  ADESK_LOCAL_TOKEN="$(python -c "import secrets; print(secrets.token_hex(32))")"
  export ADESK_LOCAL_TOKEN
fi

uvicorn app.main:app --app-dir /opt/adesk/apps/edge-api --host 127.0.0.1 --port 8000 &
API_PID=$!

# Wait until loopback edge-api is healthy before starting outbound tunnel
for _ in $(seq 1 20); do
  if python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=2)" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

if [ -n "${ADESK_PAIR_CODE:-}" ] && [ ! -f "${ADESK_CREDS_FILE}" ]; then
  python /opt/adesk/apps/node-agent/adesk_agent.py --pair "${ADESK_PAIR_CODE}" --name "${ADESK_NODE_NAME}" --creds-file "${ADESK_CREDS_FILE}"
fi

if [ -n "${ADESK_RELAY_URL:-}" ] && { [ -n "${ADESK_NODE_ID:-}" ] || [ -f "${ADESK_CREDS_FILE}" ]; }; then
  python /opt/adesk/apps/node-agent/adesk_agent.py --creds-file "${ADESK_CREDS_FILE}" &
fi

wait "$API_PID"
