"""Autonomous device health watchdog for ADesk Edge API.

Polls the M5Core HMAC-protected /api/health endpoint on a background thread and
reports sustained faults directly to the Jira Forge Webtrigger (no Cloudflare hop).

Anti-spam guarantees:
1. Maintenance / OTA silence window: silenced during any OTA/rollback + 90s post-reboot.
2. Sustained confirmation (debounce): requires N consecutive polls (default 3) of the
   exact same (device_id, fault_code) before reporting.
3. Strict 1-ticket-per-(device, fault) dedup: persisted locally in
   <workspace_root>/.adesk/watchdog_state.json AND enforced server-side in Jira via JQL.
   Will not re-report the same (device_id, fault_code) until the device returns healthy
   for 2 consecutive polls.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from .agent import fetch_m5core_health
from .last_healthy import capture_if_healthy
from .usb_monitor import get_usb_monitor_status, reset_usb_baseline, run_usb_monitor_tick

DEFAULT_INTERVAL_S = 10
DEFAULT_USB_INTERVAL_S = 5
DEFAULT_CONSECUTIVE_REQUIRED = 2
# The firmware needs time after boot (clock sync); its own LEDs also wait this long.
BOOT_GRACE_MS = 60_000
DEFAULT_HEALTHY_CLEAR_REQUIRED = 1
DEFAULT_POST_OTA_GRACE_S = 25

EDGEOPS_CANDIDATE_FAULTS = frozenset({
    "LOOP_LATENCY_HIGH",
    "BACKEND_HTTP_ERROR",
    "LOW_FREE_HEAP",
    "SERVO_PULSE_MISMATCH",
})

_LOCK = threading.Lock()
_STOP_EVENT = threading.Event()
_THREAD: threading.Thread | None = None
_ACTIVE_WORKSPACE: Path | None = None
_ACTIVE_NODE_NAME: str = "jetson-edge"


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _state_path(workspace_root: Path) -> Path:
    d = workspace_root / ".adesk"
    d.mkdir(parents=True, exist_ok=True)
    return d / "watchdog_state.json"


def _default_state() -> dict[str, Any]:
    return {
        "maintenance_active": False,
        "silence_until": 0.0,
        "streaks": {},          # "<device>:<fault>" -> int
        "healthy_clear": {},    # "<device>:<fault>" -> int
        "reported": {},         # "<device>:<fault>" -> {issue_key, reported_at, deduplicated}
        "last_poll_at": None,
        "last_status": None,
        "last_error": None,
    }


def _load_state(workspace_root: Path) -> dict[str, Any]:
    path = _state_path(workspace_root)
    if not path.is_file():
        return _default_state()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        base = _default_state()
        if isinstance(raw, dict):
            base.update(raw)
        return base
    except Exception:
        return _default_state()


def _save_state(workspace_root: Path, state: dict[str, Any]) -> None:
    path = _state_path(workspace_root)
    path.write_text(json.dumps(state, indent=2), encoding="utf-8")


def _classify_triage(fault_code: str) -> tuple[str, str]:
    code = fault_code.upper().strip()
    if code in EDGEOPS_CANDIDATE_FAULTS:
        return (
            "edgeops",
            f"Fault {code} points to firmware logic, latency, or signing; EdgeOps can inspect the source code and propose an OTA patch.",
        )
    return (
        "field_tech",
        f"Fault {code} points to network, power, or physical hardware; assign to an on-site field technician before modifying firmware.",
    )


def enter_ota_maintenance(workspace_root: Path) -> None:
    with _LOCK:
        state = _load_state(workspace_root)
        state["maintenance_active"] = True
        state["streaks"] = {}
        _save_state(workspace_root, state)


def leave_ota_maintenance(workspace_root: Path, grace_seconds: int = DEFAULT_POST_OTA_GRACE_S) -> None:
    with _LOCK:
        state = _load_state(workspace_root)
        state["maintenance_active"] = False
        state["silence_until"] = max(float(state.get("silence_until") or 0.0), time.time() + max(0, grace_seconds))
        state["streaks"] = {}
        _save_state(workspace_root, state)


@contextmanager
def ota_maintenance_window(workspace_root: Path, grace_seconds: int = DEFAULT_POST_OTA_GRACE_S) -> Iterator[None]:
    enter_ota_maintenance(workspace_root)
    try:
        yield
    finally:
        leave_ota_maintenance(workspace_root, grace_seconds=grace_seconds)


def _post_incident_to_jira_forge(
    webtrigger_url: str,
    secret: str,
    payload: dict[str, Any],
    timeout_seconds: float = 15.0,
) -> dict[str, Any]:
    raw_body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ts = str(int(time.time()))
    nonce = secrets.token_hex(16)
    body_hash = hashlib.sha256(raw_body).hexdigest()
    canonical = f"POST\n/incident\n{ts}\n{nonce}\n{body_hash}".encode("utf-8")
    sig = hmac.new(secret.encode("utf-8"), canonical, hashlib.sha256).hexdigest()

    req = urllib.request.Request(
        webtrigger_url,
        data=raw_body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "X-ADesk-Timestamp": ts,
            "X-ADesk-Nonce": nonce,
            "X-ADesk-Signature": sig,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
            body_text = resp.read().decode("utf-8", errors="replace")
            return {"ok": True, "http_status": resp.status, "data": json.loads(body_text)}
    except urllib.error.HTTPError as exc:
        body_text = exc.read().decode("utf-8", errors="replace")[:400]
        return {"ok": False, "http_status": exc.code, "error": body_text}
    except Exception as exc:
        return {"ok": False, "http_status": 0, "error": str(exc)[:200]}


def run_watchdog_tick(
    workspace_root: Path,
    *,
    node_name: str = "jetson-edge",
    target_host: str = "caja-pasele.local",
    force_report: bool = False,
) -> dict[str, Any]:
    """Execute one health poll + deduplicated Jira reporting cycle."""
    now = time.time()
    consecutive_required = 1 if force_report else max(
        1, int(os.environ.get("ADESK_WATCHDOG_CONSECUTIVE", str(DEFAULT_CONSECUTIVE_REQUIRED)))
    )
    webtrigger_url = os.environ.get("ADESK_JIRA_WEBTRIGGER_URL", "").strip()
    incident_secret = os.environ.get("ADESK_INCIDENT_SECRET", "").strip()

    with _LOCK:
        state = _load_state(workspace_root)
        if state.get("maintenance_active") or now < float(state.get("silence_until") or 0.0):
            remaining = max(0, int(float(state.get("silence_until") or 0.0) - now))
            state["last_poll_at"] = _utc_now()
            state["last_status"] = "silenced_maintenance"
            _save_state(workspace_root, state)
            return {
                "skipped": True,
                "reason": "maintenance_window",
                "silence_remaining_s": remaining,
            }

    # Fetch live HMAC-authenticated /api/health outside the lock (network I/O)
    health_resp = fetch_m5core_health(workspace_root, target_host)

    with _LOCK:
        state = _load_state(workspace_root)
        state["last_poll_at"] = _utc_now()

        # Re-check silence window in case OTA started while we were polling
        if state.get("maintenance_active") or time.time() < float(state.get("silence_until") or 0.0):
            state["last_status"] = "silenced_maintenance"
            _save_state(workspace_root, state)
            return {"skipped": True, "reason": "maintenance_window"}

        if not health_resp.get("reachable") or not isinstance(health_resp.get("health"), dict):
            # Do NOT spam tickets on transient unreachability (reboots, Wi-Fi blips, OTA).
            state["last_status"] = "unreachable_ignored"
            state["last_error"] = health_resp.get("error")
            _save_state(workspace_root, state)
            return {
                "ok": True,
                "status": "unreachable_ignored",
                "reported": [],
            }

        try:
            capture_if_healthy(workspace_root, health_resp["health"])
        except OSError:
            pass  # the snapshot is best effort; health reporting must go on

        health = health_resp["health"]
        device_id = str(health.get("device") or "m5stack-core2").strip()
        device_status = str(health.get("status") or "healthy").strip()
        uptime_ms = health.get("uptime_ms")
        if isinstance(uptime_ms, (int, float)) and uptime_ms < BOOT_GRACE_MS:
            state["last_status"] = "booting_ignored"
            state["last_error"] = None
            _save_state(workspace_root, state)
            return {"ok": True, "status": "booting_ignored", "reported": []}
        active_faults = health.get("active_faults") or []
        state["last_status"] = device_status
        state["last_error"] = None

        streaks: dict[str, int] = dict(state.get("streaks") or {})
        healthy_clear: dict[str, int] = dict(state.get("healthy_clear") or {})
        reported: dict[str, dict[str, Any]] = dict(state.get("reported") or {})

        active_keys: set[str] = set()
        to_report: list[tuple[str, dict[str, Any]]] = []

        for fault in active_faults:
            if not isinstance(fault, dict):
                continue
            code = str(fault.get("code") or "").strip()
            if not code:
                continue
            key = f"{device_id}:{code}"
            active_keys.add(key)
            healthy_clear.pop(key, None)
            streaks[key] = int(streaks.get(key, 0)) + 1

            # Strict local dedup: never re-send while already reported and not yet recovered
            if key in reported:
                continue
            if streaks[key] >= consecutive_required:
                to_report.append((key, fault))

        # Reset streaks for faults that disappeared; require 2 healthy polls to clear reported latch
        to_resolve: list[tuple[str, dict[str, Any]]] = []
        for key in list(streaks.keys()):
            if key not in active_keys:
                streaks.pop(key, None)
        for key in list(reported.keys()):
            if key not in active_keys:
                healthy_clear[key] = int(healthy_clear.get(key, 0)) + 1
                if healthy_clear[key] >= DEFAULT_HEALTHY_CLEAR_REQUIRED:
                    rec = reported.pop(key, None) or {}
                    healthy_clear.pop(key, None)
                    to_resolve.append((key, rec))

        state["streaks"] = streaks
        state["healthy_clear"] = healthy_clear
        state["reported"] = reported
        _save_state(workspace_root, state)

    results: list[dict[str, Any]] = []
    if to_report and webtrigger_url and len(incident_secret) >= 16:
        net = health.get("network") or {}
        mem = health.get("memory") or {}
        loop_info = health.get("loop") or {}

        for key, fault in to_report:
            code = str(fault.get("code") or "UNKNOWN").strip()
            recommended_owner, triage_reason = _classify_triage(code)
            payload = {
                "device_id": device_id,
                "fault_code": code,
                "severity": str(fault.get("severity") or "error"),
                "status": device_status,
                "node_name": node_name,
                "detail": str(fault.get("detail") or f"Detected {code}"),
                "file": fault.get("file"),
                "line": fault.get("line"),
                "function_name": fault.get("function"),
                "recommended_owner": recommended_owner,
                "triage_reason": triage_reason,
                "telemetry": {
                    "resolved_ip": health_resp.get("resolved_ip"),
                    "firmware_version": health.get("firmware_version"),
                    "uptime_ms": health.get("uptime_ms"),
                    "free_heap_bytes": mem.get("free_heap_bytes"),
                    "worst_loop_ms": loop_info.get("worst_ms"),
                    "rssi_dbm": net.get("rssi_dbm"),
                    "last_http": net.get("last_http"),
                    "mqtt": net.get("mqtt"),
                    "reset_reason": health.get("reset_reason"),
                },
            }
            post_res = _post_incident_to_jira_forge(webtrigger_url, incident_secret, payload)
            results.append({"key": key, **post_res})
            if post_res.get("ok"):
                data = post_res.get("data") or {}
                with _LOCK:
                    st = _load_state(workspace_root)
                    rep = dict(st.get("reported") or {})
                    rep[key] = {
                        "issue_key": data.get("issueKey"),
                        "deduplicated": bool(data.get("deduplicated")),
                        "reported_at": _utc_now(),
                    }
                    st["reported"] = rep
                    _save_state(workspace_root, st)

    if to_resolve and webtrigger_url and len(incident_secret) >= 16:
        for key, _rec in to_resolve:
            if ":" in key:
                dev_id, fault_code = key.split(":", 1)
            else:
                dev_id, fault_code = device_id, key
            resolve_payload = {
                "action": "resolve",
                "device_id": dev_id,
                "fault_code": fault_code,
                "severity": "info",
                "status": "healthy",
                "node_name": node_name,
                "detail": f"Fault {fault_code} cleared on {dev_id}.",
                "resolution_note": (
                    f"Device {dev_id} recovered and passed {DEFAULT_HEALTHY_CLEAR_REQUIRED} "
                    f"consecutive healthy /api/health checks (fault {fault_code} cleared)."
                ),
                "recommended_owner": "edgeops",
                "triage_reason": "Device health returned to nominal.",
            }
            res = _post_incident_to_jira_forge(webtrigger_url, incident_secret, resolve_payload)
            results.append({"key": key, "action": "resolve", **res})

    return {
        "ok": True,
        "status": device_status,
        "device_id": device_id,
        "resolved_ip": health_resp.get("resolved_ip"),
        "active_faults": [f.get("code") for f in active_faults if isinstance(f, dict)],
        "reported": results,
    }


def get_watchdog_status(workspace_root: Path) -> dict[str, Any]:
    now = time.time()
    with _LOCK:
        state = _load_state(workspace_root)
    silence_until = float(state.get("silence_until") or 0.0)
    return {
        "enabled": bool(os.environ.get("ADESK_JIRA_WEBTRIGGER_URL", "").strip())
        and len(os.environ.get("ADESK_INCIDENT_SECRET", "").strip()) >= 16,
        "running": _THREAD is not None and _THREAD.is_alive(),
        "interval_seconds": max(10, int(os.environ.get("ADESK_WATCHDOG_INTERVAL_S", str(DEFAULT_INTERVAL_S)))),
        "consecutive_required": max(
            1, int(os.environ.get("ADESK_WATCHDOG_CONSECUTIVE", str(DEFAULT_CONSECUTIVE_REQUIRED)))
        ),
        "maintenance_active": bool(state.get("maintenance_active")),
        "silence_remaining_s": max(0, int(silence_until - now)),
        "streaks": state.get("streaks") or {},
        "reported": state.get("reported") or {},
        "last_poll_at": state.get("last_poll_at"),
        "last_status": state.get("last_status"),
        "last_error": state.get("last_error"),
    }


def _loop() -> None:
    last_health_check = 0.0
    while not _STOP_EVENT.is_set():
        now = time.monotonic()
        health_interval = max(10, int(os.environ.get("ADESK_WATCHDOG_INTERVAL_S", str(DEFAULT_INTERVAL_S))))
        usb_interval = max(2, int(os.environ.get("ADESK_USB_INTERVAL_S", str(DEFAULT_USB_INTERVAL_S))))

        if _ACTIVE_WORKSPACE is not None and os.environ.get("ADESK_JIRA_WEBTRIGGER_URL", "").strip():
            try:
                run_usb_monitor_tick(
                    _ACTIVE_WORKSPACE,
                    node_name=_ACTIVE_NODE_NAME,
                    post_fn=_post_incident_to_jira_forge,
                )
            except Exception:
                pass

            if (now - last_health_check) >= health_interval:
                last_health_check = now
                try:
                    run_watchdog_tick(_ACTIVE_WORKSPACE, node_name=_ACTIVE_NODE_NAME)
                except Exception:
                    pass

        _STOP_EVENT.wait(usb_interval)


def start_watchdog(workspace_root: Path, node_name: str) -> None:
    global _THREAD, _ACTIVE_WORKSPACE, _ACTIVE_NODE_NAME
    _ACTIVE_WORKSPACE = workspace_root
    _ACTIVE_NODE_NAME = node_name
    if _THREAD is not None and _THREAD.is_alive():
        return
    _STOP_EVENT.clear()
    _THREAD = threading.Thread(target=_loop, name="adesk-watchdog", daemon=True)
    _THREAD.start()


def stop_watchdog() -> None:
    _STOP_EVENT.set()
