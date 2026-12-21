#!/usr/bin/env bash
# Entry point of the shared evaluation node. It starts as root without capabilities,
# except SETUID and SETGID, only to start two processes under separate users:
#   adesk-api   (10001) runs edge-api on 127.0.0.1:8000 and every command edge-api starts;
#   adesk-agent (10002) runs the outbound node agent and alone can read /data/node.json.
# Each process gets a minimal environment. The local token lives only in memory.
#
#   entrypoint.sh pair ADK-XXXXXXXX   claim a one-time pairing code, then exit
#   entrypoint.sh serve               run edge-api and the node agent (default)
set -euo pipefail

readonly API_UID=10001
readonly AGENT_UID=10002
readonly CREDS_FILE=/data/node.json
readonly RELAY_URL="${ADESK_RELAY_URL:-}"
readonly NODE_NAME="${ADESK_NODE_NAME:-adesk-shared-node}"
readonly BASE_PATH=/usr/local/bin:/usr/bin:/bin

case "$RELAY_URL" in
  https://*) ;;
  *) echo "ADESK_RELAY_URL must be an https:// relay origin." >&2; exit 64 ;;
esac
if [[ ! "$NODE_NAME" =~ ^[A-Za-z0-9._-]{3,64}$ ]]; then
  echo "ADESK_NODE_NAME must be 3 to 64 letters, digits, dots, dashes or underscores." >&2
  exit 64
fi

# run_as <uid> <command...>: drop supplementary groups, then the group and user IDs, then exec.
run_as() {
  local uid="$1"
  shift
  python3 -c 'import os, sys
uid = int(sys.argv[1])
os.setgroups([])
os.setgid(uid)
os.setuid(uid)
os.execvp(sys.argv[2], sys.argv[2:])' "$uid" "$@"
}

agent_env() {
  run_as "$AGENT_UID" env -i PATH="$BASE_PATH" HOME=/home/adesk-agent LANG=C.UTF-8 \
    ADESK_RELAY_URL="$RELAY_URL" ADESK_CREDS_FILE="$CREDS_FILE" "$@"
}

case "${1:-serve}" in
  pair)
    code="${2:-}"
    if [[ ! "$code" =~ ^ADK-[A-Fa-f0-9]{8}$ ]]; then
      echo "Usage: entrypoint.sh pair ADK-XXXXXXXX" >&2
      exit 64
    fi
    if agent_env test -e "$CREDS_FILE"; then
      echo "This node is already paired. Remove the data volume to pair it again." >&2
      exit 65
    fi
    agent_env python3 /opt/adesk/apps/node-agent/adesk_agent.py \
      --pair "$code" --name "$NODE_NAME" --creds-file "$CREDS_FILE"
    ;;

  serve)
    if ! agent_env test -s "$CREDS_FILE"; then
      echo "This node is not paired yet. Run: entrypoint.sh pair ADK-XXXXXXXX" >&2
      exit 65
    fi
    local_token="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"

    run_as "$API_UID" env -i PATH="$BASE_PATH" HOME=/home/adesk-api LANG=C.UTF-8 \
      PYTHONDONTWRITEBYTECODE=1 ADESK_LOCAL_TOKEN="$local_token" \
      ADESK_WORKSPACE_ROOT=/workspace ADESK_NODE_NAME="$NODE_NAME" \
      uvicorn app.main:app --app-dir /opt/adesk/apps/edge-api --host 127.0.0.1 --port 8000 &
    api_pid=$!

    for _ in $(seq 1 40); do
      if python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=2)" >/dev/null 2>&1; then
        break
      fi
      sleep 0.5
    done

    agent_env ADESK_LOCAL_API_URL=http://127.0.0.1:8000 ADESK_LOCAL_TOKEN="$local_token" \
      python3 /opt/adesk/apps/node-agent/adesk_agent.py --creds-file "$CREDS_FILE" &
    agent_pid=$!
    unset local_token

    # When either process stops, stop the container so Docker restarts both.
    set +e
    wait -n "$api_pid" "$agent_pid"
    status=$?
    echo "An ADesk process exited (status $status); the container stops so Docker restarts it." >&2
    exit "$status"
    ;;

  *)
    echo "Usage: entrypoint.sh pair ADK-XXXXXXXX | serve" >&2
    exit 64
    ;;
esac
