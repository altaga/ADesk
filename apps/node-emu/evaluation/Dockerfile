# Shared ADesk edge node for evaluation: edge-api and the outbound node agent in one
# container, each under its own user. It holds no bridge secret, no incident secret and
# no device, so firmware analysis, OTA and incident intake stay with the team's nodes.
# Build from the repository root:
#   docker build -f apps/node-emu/evaluation/Dockerfile -t adesk-eval-node:local .
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
  && apt-get install -y --no-install-recommends git procps \
  && rm -rf /var/lib/apt/lists/*

COPY apps/edge-api/requirements.txt /tmp/edge-requirements.txt
COPY apps/node-agent/requirements.txt /tmp/agent-requirements.txt
RUN pip install --no-cache-dir -r /tmp/edge-requirements.txt -r /tmp/agent-requirements.txt \
  && rm /tmp/edge-requirements.txt /tmp/agent-requirements.txt

COPY apps/edge-api /opt/adesk/apps/edge-api
COPY apps/node-agent /opt/adesk/apps/node-agent
COPY apps/node-emu/evaluation/entrypoint.sh /opt/adesk/entrypoint.sh
COPY apps/node-emu/sample-workspace /workspace
COPY firmware/m5core /workspace/firmware/m5core

# adesk-api runs edge-api and every command it starts. adesk-agent runs the node agent
# and is the only user that can read the node credentials in /data.
# The build fails if a device secrets file reached the image.
RUN test ! -e /workspace/firmware/m5core/include/secrets.h \
  && groupadd --system --gid 10001 adesk-api \
  && useradd --system --uid 10001 --gid 10001 --create-home --home-dir /home/adesk-api --shell /usr/sbin/nologin adesk-api \
  && groupadd --system --gid 10002 adesk-agent \
  && useradd --system --uid 10002 --gid 10002 --create-home --home-dir /home/adesk-agent --shell /usr/sbin/nologin adesk-agent \
  && git -C /workspace init -q -b main \
  && git -C /workspace config user.email "operator@adesk.local" \
  && git -C /workspace config user.name "ADesk Node" \
  && git -C /workspace add -A \
  && git -C /workspace commit -q -m "Initialize edge node workspace" \
  && chown -R adesk-api:adesk-api /workspace \
  && mkdir -p /data \
  && chown adesk-agent:adesk-agent /data \
  && chmod 0700 /data \
  && chmod 0755 /opt/adesk/entrypoint.sh

WORKDIR /workspace
ENTRYPOINT ["/opt/adesk/entrypoint.sh"]
CMD ["serve"]
