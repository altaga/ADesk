"""Process-backed kiosk service for start, stop and recovery drills.

The kiosk is a tiny long-running Python child that heartbeats a file under
``.adesk/``. Fault kills the process; recover respawns it; status inspects the
live PID + heartbeat (not just a JSON flag).
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import psutil

# Two approvals at the same moment must not start two processes.
_PROCESS_LOCK = threading.Lock()

_WORKER_SCRIPT = r"""
import json, time
from datetime import datetime, timezone
from pathlib import Path

state_path = Path(r"{state_path}")
hb_path = Path(r"{hb_path}")
pid_path = Path(r"{pid_path}")
mode = "{mode}"

pid_path.write_text(str(__import__("os").getpid()))
state = {{
    "state": "running",
    "mode": mode,
    "pid": __import__("os").getpid(),
    "updated_at": datetime.now(timezone.utc).isoformat(),
    "source": "process",
}}
state_path.write_text(json.dumps(state, indent=2))

while True:
    now = datetime.now(timezone.utc).isoformat()
    hb_path.write_text(now)
    state["heartbeat_at"] = now
    state["updated_at"] = now
    state_path.write_text(json.dumps(state, indent=2))
    time.sleep(2)
"""


def _adesk_dir(workspace_root: Path) -> Path:
    d = workspace_root / ".adesk"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _paths(workspace_root: Path) -> dict[str, Path]:
    root = _adesk_dir(workspace_root)
    return {
        "state": root / "demo-kiosk.json",
        "hb": root / "kiosk.heartbeat",
        "pid": root / "kiosk.pid",
    }


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _pid_alive(pid: int) -> bool:
    """True only for a live kiosk worker: after a reboot its PID may belong to another process."""
    if pid <= 0:
        return False
    try:
        proc = psutil.Process(pid)
        return proc.status() != psutil.STATUS_ZOMBIE and any("kiosk.heartbeat" in arg for arg in proc.cmdline())
    except (psutil.Error, OSError):
        return False


def _read_pid(pid_path: Path) -> int | None:
    if not pid_path.exists():
        return None
    try:
        return int(pid_path.read_text().strip())
    except (OSError, ValueError):
        return None


def _heartbeat_age_seconds(hb_path: Path) -> float | None:
    if not hb_path.exists():
        return None
    try:
        return max(0.0, time.time() - hb_path.stat().st_mtime)
    except OSError:
        return None


def _write_state(state_path: Path, payload: dict[str, Any]) -> None:
    state_path.write_text(json.dumps(payload, indent=2))


def observe_kiosk(workspace_root: Path) -> dict[str, Any]:
    paths = _paths(workspace_root)
    pid = _read_pid(paths["pid"])
    alive = _pid_alive(pid) if pid is not None else False
    hb_age = _heartbeat_age_seconds(paths["hb"])
    healthy = alive and (hb_age is None or hb_age < 8.0)

    if healthy:
        return {
            "state": "running",
            "mode": "nominal",
            "pid": pid,
            "heartbeat_age_seconds": hb_age,
            "source": "process",
            "updated_at": _now(),
        }

    # Prefer last recorded fault mode if present.
    mode = "service_stopped"
    if paths["state"].exists():
        try:
            prev = json.loads(paths["state"].read_text())
            if isinstance(prev, dict) and isinstance(prev.get("mode"), str):
                if prev.get("state") != "running":
                    mode = prev["mode"]
        except (json.JSONDecodeError, OSError):
            pass

    return {
        "state": "stopped",
        "mode": mode,
        "pid": pid if alive else None,
        "heartbeat_age_seconds": hb_age,
        "source": "process",
        "updated_at": _now(),
    }


def start_kiosk(workspace_root: Path, mode: str = "nominal") -> dict[str, Any]:
    with _PROCESS_LOCK:
        return _start(workspace_root, mode)


def _start(workspace_root: Path, mode: str) -> dict[str, Any]:
    paths = _paths(workspace_root)
    current = observe_kiosk(workspace_root)
    if current["state"] == "running":
        return current
    # A worker that stopped writing its heartbeat is replaced, and old files must not count as health.
    _terminate(paths)

    script = _WORKER_SCRIPT.format(
        state_path=str(paths["state"]),
        hb_path=str(paths["hb"]),
        pid_path=str(paths["pid"]),
        mode=mode,
    )
    # Detach so edge-api request thread is not blocked.
    creationflags = 0
    if sys.platform == "win32":
        creationflags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    proc = subprocess.Popen(  # noqa: S603 — fixed interpreter + inline worker
        [sys.executable, "-c", script],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        stdin=subprocess.DEVNULL,
        start_new_session=(sys.platform != "win32"),
        creationflags=creationflags,
    )
    # Wait briefly for heartbeat/pid.
    deadline = time.time() + 3.0
    while time.time() < deadline:
        obs = observe_kiosk(workspace_root)
        if obs["state"] == "running":
            obs["spawned_pid"] = proc.pid
            return obs
        time.sleep(0.1)

    return {
        "state": "stopped",
        "mode": "service_stopped",
        "error": "kiosk process did not report a heartbeat",
        "spawned_pid": proc.pid,
        "source": "process",
        "updated_at": _now(),
    }


def stop_kiosk(workspace_root: Path, mode: str = "service_stopped") -> dict[str, Any]:
    with _PROCESS_LOCK:
        return _stop(workspace_root, mode)


def _terminate(paths: dict[str, Path]) -> None:
    pid = _read_pid(paths["pid"])
    if pid and _pid_alive(pid):
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
        deadline = time.time() + 2.0
        while time.time() < deadline and _pid_alive(pid):
            time.sleep(0.05)
        if _pid_alive(pid):
            try:
                psutil.Process(pid).kill()
            except (psutil.Error, OSError):
                pass

    for p in (paths["pid"], paths["hb"]):
        try:
            p.unlink(missing_ok=True)
        except OSError:
            pass


def _stop(workspace_root: Path, mode: str) -> dict[str, Any]:
    paths = _paths(workspace_root)
    _terminate(paths)
    state = {
        "state": "stopped",
        "mode": mode,
        "pid": None,
        "source": "process",
        "updated_at": _now(),
    }
    _write_state(paths["state"], state)
    return state


def recover_kiosk(workspace_root: Path) -> dict[str, Any]:
    current = observe_kiosk(workspace_root)
    if current["state"] == "running":
        return current
    recovered_from = current.get("mode", "unknown")
    started = start_kiosk(workspace_root, mode="nominal")
    started["recovered_from"] = recovered_from
    return started
