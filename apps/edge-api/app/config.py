"""Configuration for ADesk Edge API."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class EdgeConfig:
    local_token: str
    workspace_root: Path
    node_name: str
    command_timeout_seconds: int = 30
    max_file_bytes: int = 128 * 1024


def load_config() -> EdgeConfig:
    token = os.environ.get("ADESK_LOCAL_TOKEN", "").strip()
    workspace_raw = os.environ.get("ADESK_WORKSPACE_ROOT", "").strip() or os.getcwd()
    workspace_root = Path(workspace_raw).resolve()
    node_name = os.environ.get("ADESK_NODE_NAME", "").strip() or "adesk-edge"
    timeout_raw = os.environ.get("ADESK_COMMAND_TIMEOUT", "30").strip()
    try:
        timeout = max(5, min(120, int(timeout_raw)))
    except ValueError:
        timeout = 30

    return EdgeConfig(
        local_token=token,
        workspace_root=workspace_root,
        node_name=node_name,
        command_timeout_seconds=timeout,
    )
