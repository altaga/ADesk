"""M5Stack Core2 firmware build & ArduinoOTA push service for ADesk Edge API."""

from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import HTTPException

ALLOWED_BUILD_ENVS = frozenset({"m5stack-core2", "ota", "caja-digital"})
ALLOWED_FLASH_ENVS = frozenset({"ota"})
MDNS_HOST_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}\.local$")
AUTH_FLAG_RE = re.compile(r"(--auth(?:=|\s+))(\S+)", re.IGNORECASE)

_BUILD_LOCK = threading.Lock()


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _state_file(workspace_root: Path) -> Path:
    state_dir = workspace_root / ".adesk"
    state_dir.mkdir(parents=True, exist_ok=True)
    return state_dir / "ota-m5core.json"


def _resolve_project_dir(workspace_root: Path) -> Path:
    override = os.environ.get("ADESK_M5CORE_PROJECT_DIR", "").strip()
    if override:
        return Path(override).resolve()
    return (workspace_root / "firmware" / "m5core").resolve()


def _find_pio_executable() -> str | None:
    exe_name = "pio.exe" if os.name == "nt" else "pio"
    # Do NOT resolve symlinks on sys.executable: venv python3 symlinks to /usr/bin/python3.
    venv_pio = Path(sys.executable).parent / exe_name
    if venv_pio.is_file():
        return str(venv_pio)
    found = shutil.which("pio") or shutil.which("platformio")
    return found


def _sanitize_output(text: str, max_lines: int = 40) -> str:
    redacted = AUTH_FLAG_RE.sub(r"\1***", text or "")
    lines = redacted.splitlines()
    if len(lines) > max_lines:
        lines = lines[-max_lines:]
    return "\n".join(lines).strip()


def _inspect_artifact(project_dir: Path, env: str) -> dict[str, Any]:
    bin_path = project_dir / ".pio" / "build" / env / "firmware.bin"
    if not bin_path.is_file():
        return {"exists": False, "env": env}
    raw = bin_path.read_bytes()
    stat = bin_path.stat()
    return {
        "exists": True,
        "env": env,
        "path": str(bin_path),
        "size_bytes": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "updated_at": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
    }


def _read_last_state(workspace_root: Path) -> dict[str, Any] | None:
    path = _state_file(workspace_root)
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def _write_last_state(workspace_root: Path, payload: dict[str, Any]) -> None:
    path = _state_file(workspace_root)
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")


def validate_ota_target_host(target_host: str) -> str:
    """Allow only private LAN IPv4 addresses or single-label .local mDNS names."""
    host = target_host.strip()
    if not host or len(host) > 128:
        raise HTTPException(
            status_code=400,
            detail={"code": "INVALID_OTA_HOST", "message": "Target host is required."},
        )

    if MDNS_HOST_RE.match(host):
        return host

    try:
        ip = ipaddress.IPv4Address(host)
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "INVALID_OTA_HOST",
                "message": "Target host must be a private LAN IPv4 address or a <name>.local mDNS host.",
            },
        ) from exc

    if ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast or not ip.is_private:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "OTA_HOST_NOT_ALLOWED",
                "message": "OTA target must be a private LAN IPv4 address (10/8, 172.16/12, 192.168/16).",
            },
        )

    return str(ip)


def get_ota_status(workspace_root: Path) -> dict[str, Any]:
    project_dir = _resolve_project_dir(workspace_root)
    pio_path = _find_pio_executable()
    secrets_path = project_dir / "include" / "secrets.h"
    artifacts = {
        env: _inspect_artifact(project_dir, env)
        for env in ("m5stack-core2", "ota", "caja-digital")
    }
    return {
        "pio_available": pio_path is not None,
        "pio_path": pio_path,
        "project_dir": str(project_dir),
        "project_exists": (project_dir / "platformio.ini").is_file(),
        "secrets_configured": secrets_path.is_file(),
        "allowed_build_envs": sorted(ALLOWED_BUILD_ENVS),
        "allowed_flash_envs": sorted(ALLOWED_FLASH_ENVS),
        "artifacts": artifacts,
        "last_operation": _read_last_state(workspace_root),
    }


def _ensure_ready(project_dir: Path) -> str:
    pio_path = _find_pio_executable()
    if not pio_path:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "PLATFORMIO_UNAVAILABLE",
                "message": "PlatformIO CLI ('pio') is not installed in the edge backend environment.",
            },
        )
    if not (project_dir / "platformio.ini").is_file():
        raise HTTPException(
            status_code=404,
            detail={
                "code": "FIRMWARE_PROJECT_MISSING",
                "message": f"M5Core firmware project not found at {project_dir}.",
            },
        )
    if not (project_dir / "include" / "secrets.h").is_file():
        raise HTTPException(
            status_code=400,
            detail={
                "code": "SECRETS_HEADER_MISSING",
                "message": "include/secrets.h is required on the edge node to compile and authenticate OTA.",
            },
        )
    return pio_path


def build_m5core_firmware(
    workspace_root: Path,
    env: str = "m5stack-core2",
    timeout_seconds: int = 420,
) -> dict[str, Any]:
    if env not in ALLOWED_BUILD_ENVS:
        raise HTTPException(
            status_code=400,
            detail={"code": "INVALID_BUILD_ENV", "message": f"Unsupported PlatformIO env: {env}"},
        )

    project_dir = _resolve_project_dir(workspace_root)
    pio_path = _ensure_ready(project_dir)

    if not _BUILD_LOCK.acquire(blocking=False):
        raise HTTPException(
            status_code=409,
            detail={"code": "OTA_OPERATION_IN_PROGRESS", "message": "Another build or OTA upload is already running."},
        )

    started_at = _utc_now()
    t0 = time.monotonic()
    try:
        proc = subprocess.run(
            [pio_path, "run", "-e", env],
            cwd=str(project_dir),
            capture_output=True,
            text=True,
            timeout=timeout_seconds,
            shell=False,
            check=False,
        )
        duration_ms = int((time.monotonic() - t0) * 1000)
        combined = "\n".join(part for part in (proc.stdout, proc.stderr) if part)
        artifact = _inspect_artifact(project_dir, env)
        result = {
            "operation": "build",
            "env": env,
            "ok": proc.returncode == 0 and artifact.get("exists") is True,
            "exit_code": proc.returncode,
            "started_at": started_at,
            "finished_at": _utc_now(),
            "duration_ms": duration_ms,
            "artifact": artifact,
            "output_tail": _sanitize_output(combined, max_lines=40),
        }
        _write_last_state(workspace_root, result)
        if not result["ok"]:
            raise HTTPException(
                status_code=500,
                detail={"code": "FIRMWARE_BUILD_FAILED", "message": "PlatformIO build failed.", "result": result},
            )
        return result
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(
            status_code=504,
            detail={"code": "FIRMWARE_BUILD_TIMEOUT", "message": f"PlatformIO build timed out after {timeout_seconds}s."},
        ) from exc
    finally:
        _BUILD_LOCK.release()


def flash_m5core_ota(
    workspace_root: Path,
    target_host: str,
    env: str = "ota",
    approved: bool = False,
    approval_id: str | None = None,
    timeout_seconds: int = 240,
) -> dict[str, Any]:
    if not approved or not approval_id:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "APPROVAL_REQUIRED",
                "message": "OTA firmware push requires explicit human approval (approved=true + approval_id).",
            },
        )

    if env not in ALLOWED_FLASH_ENVS:
        raise HTTPException(
            status_code=400,
            detail={"code": "INVALID_FLASH_ENV", "message": f"Unsupported OTA env: {env}"},
        )

    safe_host = validate_ota_target_host(target_host)
    project_dir = _resolve_project_dir(workspace_root)
    pio_path = _ensure_ready(project_dir)

    if not _BUILD_LOCK.acquire(blocking=False):
        raise HTTPException(
            status_code=409,
            detail={"code": "OTA_OPERATION_IN_PROGRESS", "message": "Another build or OTA upload is already running."},
        )

    started_at = _utc_now()
    t0 = time.monotonic()
    # Silence the health watchdog during OTA flash + 90s post-reboot grace window.
    from .watchdog import enter_ota_maintenance, leave_ota_maintenance

    enter_ota_maintenance(workspace_root)
    try:
        # Retry once on transient espota UDP handshake failure (common on mobile hotspots or lagged devices).
        proc = None
        for attempt in range(2):
            proc = subprocess.run(
                [pio_path, "run", "-e", env, "-t", "upload", "--upload-port", safe_host],
                cwd=str(project_dir),
                capture_output=True,
                text=True,
                timeout=timeout_seconds,
                shell=False,
                check=False,
            )
            if proc.returncode == 0:
                break
            if attempt == 0:
                time.sleep(2.0)
        assert proc is not None
        duration_ms = int((time.monotonic() - t0) * 1000)
        combined = "\n".join(part for part in (proc.stdout, proc.stderr) if part)
        artifact = _inspect_artifact(project_dir, env)
        result = {
            "operation": "flash_ota",
            "env": env,
            "target_host": safe_host,
            "approval_id": approval_id,
            "ok": proc.returncode == 0,
            "exit_code": proc.returncode,
            "started_at": started_at,
            "finished_at": _utc_now(),
            "duration_ms": duration_ms,
            "artifact": artifact,
            "output_tail": _sanitize_output(combined, max_lines=40),
        }
        _write_last_state(workspace_root, result)
        if not result["ok"]:
            raise HTTPException(
                status_code=502,
                detail={"code": "OTA_UPLOAD_FAILED", "message": f"OTA upload to {safe_host} failed.", "result": result},
            )
        return result
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(
            status_code=504,
            detail={"code": "OTA_UPLOAD_TIMEOUT", "message": f"OTA upload to {safe_host} timed out after {timeout_seconds}s."},
        ) from exc
    finally:
        leave_ota_maintenance(workspace_root, grace_seconds=25)
        _BUILD_LOCK.release()
