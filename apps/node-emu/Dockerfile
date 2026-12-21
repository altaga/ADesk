FROM python:3.12-slim

WORKDIR /opt/adesk

RUN apt-get update && apt-get install -y --no-install-recommends git procps && rm -rf /var/lib/apt/lists/*

COPY apps/edge-api/requirements.txt /tmp/edge-requirements.txt
COPY apps/node-agent/requirements.txt /tmp/agent-requirements.txt
RUN pip install --no-cache-dir -r /tmp/edge-requirements.txt -r /tmp/agent-requirements.txt platformio

COPY apps/edge-api /opt/adesk/apps/edge-api
COPY apps/node-agent /opt/adesk/apps/node-agent
COPY apps/node-emu/entrypoint.sh /opt/adesk/entrypoint.sh
COPY apps/node-emu/sample-workspace /workspace
COPY firmware/m5core /workspace/firmware/m5core

RUN chmod +x /opt/adesk/entrypoint.sh \
  && mkdir -p /data \
  && git -C /workspace init -b main \
  && git -C /workspace config user.email "operator@adesk.local" \
  && git -C /workspace config user.name "ADesk Node" \
  && git -C /workspace add -A \
  && git -C /workspace commit -m "Initialize edge node workspace"

WORKDIR /workspace

ENTRYPOINT ["/opt/adesk/entrypoint.sh"]
