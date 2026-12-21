"""Minimal sensor ingestion worker for local ADesk node verification."""

from __future__ import annotations

import json
import os
import time


def collect_sample_heartbeat() -> dict[str, object]:
    return {
        "service": "edge-telemetry-worker",
        "node": os.environ.get("ADESK_NODE_NAME", "adesk-local-node"),
        "status": "ready",
        "timestamp": int(time.time()),
    }


if __name__ == "__main__":
    print(json.dumps(collect_sample_heartbeat()))
