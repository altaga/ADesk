"""Last firmware sources proven healthy on the device, and how to get back to them.

The watchdog snapshots the editable sources only when the running M5Core is healthy
and booted after the current firmware.bin was built from them. A later fault with a
changed source is then repaired by restoring that exact content, with no model
guessing involved.
"""

from __future__ import annotations

import difflib
import hashlib
import time
from pathlib import Path
from typing import Any

from .firmware_patch import list_firmware_sources

RESTORE_PREFIX = "restore-last-healthy:"
RESTORABLE_FAULTS = frozenset({"BACKEND_HTTP_ERROR", "LOOP_LATENCY_HIGH", "LOW_FREE_HEAP", "UNEXPECTED_RESET"})


def _project(workspace_root: Path) -> Path:
    return workspace_root / "firmware" / "m5core"


def _snapshot_dir(workspace_root: Path) -> Path:
    return workspace_root / ".adesk" / "last-healthy"


def capture_if_healthy(workspace_root: Path, health: dict[str, Any], now: float | None = None) -> bool:
    network = health.get("network") or {}
    uptime_ms = health.get("uptime_ms")
    if health.get("status") != "healthy" or network.get("last_http") != 200:
        return False
    if not isinstance(uptime_ms, (int, float)):
        return False
    project = _project(workspace_root)
    binary = project / ".pio" / "build" / "ota" / "firmware.bin"
    if not binary.is_file():
        return False
    built_at = binary.stat().st_mtime
    booted_at = (time.time() if now is None else now) - uptime_ms / 1000
    sources = list_firmware_sources(workspace_root)
    # The device must be running a binary built from exactly these sources.
    if booted_at <= built_at or any((project / rel).stat().st_mtime > built_at for rel in sources):
        return False
    for rel in sources:
        target = _snapshot_dir(workspace_root) / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes((project / rel).read_bytes())
    return True


def changes_since_healthy(workspace_root: Path) -> list[dict[str, str]]:
    changes: list[dict[str, str]] = []
    for rel in list_firmware_sources(workspace_root):
        saved = _snapshot_dir(workspace_root) / rel
        if not saved.is_file():
            continue
        healthy = saved.read_text(encoding="utf-8")
        current = (_project(workspace_root) / rel).read_text(encoding="utf-8")
        if healthy == current:
            continue
        diff = "".join(
            difflib.unified_diff(current.splitlines(True), healthy.splitlines(True), f"a/{rel}", f"b/{rel}")
        )
        changes.append({"rel_path": rel, "content": healthy, "diff": diff})
    return changes


def restore_instruction(content: str) -> str:
    """Binds the approval to the exact content that will be written."""
    return RESTORE_PREFIX + hashlib.sha256(content.encode("utf-8")).hexdigest()


def propose_restore(workspace_root: Path, health: Any) -> dict[str, str] | None:
    faults = health.get("active_faults") if isinstance(health, dict) else None
    codes = {f.get("code") for f in faults or [] if isinstance(f, dict)}
    if not codes & RESTORABLE_FAULTS:
        return None
    changes = changes_since_healthy(workspace_root)
    return changes[0] if len(changes) == 1 else None
