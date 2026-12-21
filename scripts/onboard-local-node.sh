#!/usr/bin/env sh
set -eu

PAIR_CODE="${1:-}"
NODE_NAME="${2:-adesk-local-node}"
RELAY_URL="${3:-https://adesk-relay.your-subdomain.workers.dev}"

if [ -z "$PAIR_CODE" ]; then
  echo "Usage: $0 <ADK-PAIR-CODE> [node-name] [relay-url]" >&2
  exit 1
fi

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
EMU_DIR="$REPO_ROOT/apps/node-emu"
ENV_FILE="$EMU_DIR/.env"

LOCAL_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"

cat <<EOF > "$ENV_FILE"
ADESK_NODE_NAME=$NODE_NAME
ADESK_LOCAL_TOKEN=$LOCAL_TOKEN
ADESK_RELAY_URL=${RELAY_URL%/}
ADESK_PAIR_CODE=$(printf '%s' "$PAIR_CODE" | tr '[:lower:]' '[:upper:]')
ADESK_CREDS_FILE=/data/node.json
EOF

cd "$EMU_DIR"
docker compose down -v --remove-orphans >/dev/null 2>&1 || true
docker compose up -d --build
sleep 3
docker compose logs --tail 20 adesk-node-emu
