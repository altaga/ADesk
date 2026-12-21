#!/usr/bin/env bash
# Operator script for the shared ADesk evaluation node on one Linux Docker host.
# Run it from a copy of this repository on that host.
#
#   adesk-eval.sh build                    build the image
#   sudo adesk-eval.sh firewall            create the network, its egress rules and their boot unit
#   adesk-eval.sh pair ADK-XXXXXXXX        claim a code issued in ADesk Fleet & Approvals
#   adesk-eval.sh start | stop | status | logs
#   adesk-eval.sh reset-workspace          restore the node's workspace from the image
#
# The node runs as one hardened container on its own network. That network reaches
# Cloudflare over HTTPS, where the relay runs, and Cloudflare's DNS resolvers. It reaches
# nothing else: no other internet host, nothing of this host, its private network or
# other container networks.
set -euo pipefail

readonly IMAGE=adesk-eval-node:local
readonly NAME=adesk-eval-node
readonly NET=adesk-eval-net
readonly SUBNET=172.30.78.0/24
readonly DATA_VOL=adesk-eval-data
readonly WS_VOL=adesk-eval-workspace
readonly FIREWALL_UNIT=adesk-eval-firewall.service
readonly RELAY_URL="${ADESK_RELAY_URL:-https://adesk-relay.your-subdomain.workers.dev}"
readonly NODE_NAME="${ADESK_NODE_NAME:-adesk-shared-node}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
readonly REPO_ROOT

# The same limits apply to the pairing run and to the long-running node.
readonly HARDENING=(
  --read-only
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m
  --cap-drop ALL --cap-add SETUID --cap-add SETGID
  --security-opt no-new-privileges:true
  --pids-limit 256 --memory 512m --memory-swap 512m --cpus 0.75
  --network "$NET" --dns 1.1.1.1 --dns 1.0.0.1
  --log-opt max-size=10m --log-opt max-file=3
  -e "ADESK_RELAY_URL=$RELAY_URL" -e "ADESK_NODE_NAME=$NODE_NAME"
  -v "$DATA_VOL:/data" -v "$WS_VOL:/workspace"
)

require_isolation() {
  if ! docker network inspect "$NET" >/dev/null 2>&1 || ! systemctl is-active --quiet "$FIREWALL_UNIT"; then
    echo "The isolated network is not ready. Run: sudo $0 firewall" >&2
    exit 1
  fi
}

firewall() {
  if [[ $EUID -ne 0 ]]; then
    echo "Run as root: sudo $0 firewall" >&2
    exit 1
  fi
  if ! docker network inspect "$NET" >/dev/null 2>&1; then
    docker network create --driver bridge --subnet "$SUBNET" \
      -o com.docker.network.bridge.enable_icc=false "$NET" >/dev/null
  fi
  install -m 0755 /dev/stdin /usr/local/sbin/adesk-eval-firewall.sh <<EOF
#!/bin/sh
# ADesk evaluation network: HTTPS to Cloudflare, where the relay runs, and DNS to
# Cloudflare's resolvers. Everything else is dropped: other internet hosts, the cloud
# metadata service, private networks, other container networks and this host.
# Cloudflare ranges: https://www.cloudflare.com/ips-v4 (checked 2026-12-20).
S=$SUBNET
iptables -N ADESK-EVAL-EGRESS 2>/dev/null || iptables -F ADESK-EVAL-EGRESS
for dns in 1.1.1.1 1.0.0.1; do
  iptables -A ADESK-EVAL-EGRESS -d \$dns -p udp --dport 53 -j RETURN
  iptables -A ADESK-EVAL-EGRESS -d \$dns -p tcp --dport 53 -j RETURN
done
for net in 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 \\
  108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 \\
  162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22; do
  iptables -A ADESK-EVAL-EGRESS -d \$net -p tcp --dport 443 -j RETURN
done
iptables -A ADESK-EVAL-EGRESS -j DROP
iptables -C DOCKER-USER -s \$S -j ADESK-EVAL-EGRESS 2>/dev/null || iptables -I DOCKER-USER -s \$S -j ADESK-EVAL-EGRESS
iptables -C INPUT -s \$S -m conntrack --ctstate NEW -j DROP 2>/dev/null || iptables -I INPUT -s \$S -m conntrack --ctstate NEW -j DROP
EOF
  cat >"/etc/systemd/system/$FIREWALL_UNIT" <<'EOF'
[Unit]
Description=Egress rules for the ADesk evaluation network
After=docker.service
Requires=docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/adesk-eval-firewall.sh
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable "$FIREWALL_UNIT" >/dev/null
  systemctl restart "$FIREWALL_UNIT"
  echo "Network $NET ($SUBNET) is isolated; $FIREWALL_UNIT restores the rules at boot."
}

case "${1:-}" in
  build)
    docker build -f "$REPO_ROOT/apps/node-emu/evaluation/Dockerfile" -t "$IMAGE" "$REPO_ROOT"
    ;;
  firewall)
    firewall
    ;;
  pair)
    require_isolation
    docker run --rm "${HARDENING[@]}" "$IMAGE" pair "${2:-}"
    ;;
  start)
    require_isolation
    if docker container inspect "$NAME" >/dev/null 2>&1; then
      docker start "$NAME" >/dev/null
    else
      docker run -d --name "$NAME" --restart unless-stopped --stop-timeout 5 \
        "${HARDENING[@]}" "$IMAGE" serve >/dev/null
    fi
    echo "Started $NAME."
    ;;
  stop)
    docker stop "$NAME" >/dev/null && echo "Stopped $NAME."
    ;;
  status)
    docker ps -a --filter "name=^/${NAME}$" --format '{{.Names}}  {{.Status}}'
    ;;
  logs)
    docker logs --tail "${2:-50}" "$NAME"
    ;;
  reset-workspace)
    require_isolation
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    docker volume rm "$WS_VOL" >/dev/null 2>&1 || true
    docker run -d --name "$NAME" --restart unless-stopped --stop-timeout 5 \
      "${HARDENING[@]}" "$IMAGE" serve >/dev/null
    echo "Restored the workspace and restarted $NAME."
    ;;
  *)
    sed -n '2,12p' "$0"
    exit 64
    ;;
esac
