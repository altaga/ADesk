"""Read-only USB hardware intrusion monitor for ADesk Edge API.

Inspects Linux sysfs (/sys/bus/usb/devices) against an authorized baseline
stored in <workspace_root>/.adesk/usb_baseline.json. Never modifies kernel/udev
USB authorization — purely detects unauthorized physical USB insertions, opens
one deduplicated Jira ticket via the native Forge Webtrigger, and auto-resolves
(transitions to Done) when the technician physically unplugs the device.
"""

from __future__ import annotations

import json
import os
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

USB_SYSFS_ROOT = Path("/sys/bus/usb/devices")
DEFAULT_USB_CONSECUTIVE_OPEN = 2    # 2 x 5s = ~10s to confirm plug-in
DEFAULT_USB_CONSECUTIVE_CLEAR = 2   # 2 x 5s = ~10s to confirm physical removal

USB_CLASS_NAMES = {
    "02": "Communications/CDC (Network/Modem)",
    "03": "HID (Keyboard/Mouse — BadUSB risk)",
    "07": "Printer",
    "08": "Mass Storage (USB flash drive / disk)",
    "09": "USB Hub",
    "0a": "CDC-Data",
    "0b": "Smart Card",
    "0e": "Video / Camera",
    "e0": "Wireless Controller",
    "ef": "Miscellaneous",
    "ff": "Vendor Specific",
}

_USB_LOCK = threading.Lock()


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _baseline_path(workspace_root: Path) -> Path:
    d = workspace_root / ".adesk"
    d.mkdir(parents=True, exist_ok=True)
    return d / "usb_baseline.json"


def _usb_state_path(workspace_root: Path) -> Path:
    d = workspace_root / ".adesk"
    d.mkdir(parents=True, exist_ok=True)
    return d / "usb_monitor_state.json"


def _read_sysfs_str(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except Exception:
        return ""


def _read_interface_classes(dev_dir: Path) -> list[str]:
    classes: list[str] = []
    dev_name = dev_dir.name
    try:
        for child in dev_dir.iterdir():
            if not child.name.startswith(f"{dev_name}:"):
                continue
            cls_file = child / "bInterfaceClass"
            if cls_file.is_file():
                code = _read_sysfs_str(cls_file).lower()
                if code and code not in classes:
                    classes.append(code)
    except Exception:
        pass
    return classes


def scan_usb_devices(sysfs_root: Path = USB_SYSFS_ROOT) -> list[dict[str, Any]]:
    """Return currently attached USB devices from Linux sysfs (read-only)."""
    if not sysfs_root.is_dir():
        return []

    devices: list[dict[str, Any]] = []
    for d in sorted(sysfs_root.iterdir(), key=lambda p: p.name):
        vid_file = d / "idVendor"
        pid_file = d / "idProduct"
        if not (vid_file.is_file() and pid_file.is_file()):
            continue
        vid = _read_sysfs_str(vid_file).lower()
        pid = _read_sysfs_str(pid_file).lower()
        if not vid or not pid:
            continue
        dev_class = _read_sysfs_str(d / "bDeviceClass").lower()
        if_classes = _read_interface_classes(d)
        effective_classes = [c for c in if_classes if c] or ([dev_class] if dev_class and dev_class != "00" else [])
        class_labels = [USB_CLASS_NAMES.get(c, f"USB Class 0x{c}") for c in effective_classes]

        devices.append({
            "bus_port": d.name,
            "vid": vid,
            "pid": pid,
            "vid_pid": f"{vid}:{pid}",
            "manufacturer": _read_sysfs_str(d / "manufacturer") or "Unknown",
            "product": _read_sysfs_str(d / "product") or "Unknown USB Device",
            "serial": _read_sysfs_str(d / "serial"),
            "device_class": dev_class,
            "interface_classes": effective_classes,
            "class_labels": class_labels or ["Unknown USB Class"],
        })
    return devices


def _load_or_init_baseline(workspace_root: Path, current_devices: list[dict[str, Any]]) -> dict[str, Any]:
    path = _baseline_path(workspace_root)
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("allowed_vid_pids"), list):
                return data
        except Exception:
            pass

    allowed = sorted({d["vid_pid"] for d in current_devices})
    baseline = {
        "captured_at": _utc_now(),
        "allowed_vid_pids": allowed,
        "devices": [
            {
                "vid_pid": d["vid_pid"],
                "manufacturer": d["manufacturer"],
                "product": d["product"],
                "serial": d["serial"],
            }
            for d in current_devices
        ],
    }
    path.write_text(json.dumps(baseline, indent=2), encoding="utf-8")
    return baseline


def reset_usb_baseline(workspace_root: Path) -> dict[str, Any]:
    """Re-capture the currently connected USB devices as the authorized baseline."""
    current = scan_usb_devices()
    with _USB_LOCK:
        path = _baseline_path(workspace_root)
        if path.is_file():
            path.unlink()
        baseline = _load_or_init_baseline(workspace_root, current)
    return baseline


def _load_usb_state(workspace_root: Path) -> dict[str, Any]:
    path = _usb_state_path(workspace_root)
    base = {
        "present_streaks": {},   # vid_pid -> int
        "absent_streaks": {},    # vid_pid -> int
        "open_incidents": {},    # vid_pid -> {fault_code, issue_key, device, opened_at}
        "last_scan_at": None,
        "unauthorized_count": 0,
    }
    if not path.is_file():
        return base
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            base.update(raw)
    except Exception:
        pass
    return base


def _save_usb_state(workspace_root: Path, state: dict[str, Any]) -> None:
    _usb_state_path(workspace_root).write_text(json.dumps(state, indent=2), encoding="utf-8")


def run_usb_monitor_tick(
    workspace_root: Path,
    *,
    node_name: str,
    post_fn: Any,
) -> dict[str, Any]:
    """Compare live sysfs USB devices against baseline; open/resolve Jira tickets."""
    webtrigger_url = os.environ.get("ADESK_JIRA_WEBTRIGGER_URL", "").strip()
    incident_secret = os.environ.get("ADESK_INCIDENT_SECRET", "").strip()
    can_post = bool(webtrigger_url) and len(incident_secret) >= 16

    current = scan_usb_devices()
    if not current and not USB_SYSFS_ROOT.is_dir():
        return {"ok": True, "skipped": True, "reason": "no_sysfs"}

    with _USB_LOCK:
        baseline = _load_or_init_baseline(workspace_root, current)
        allowed = set(baseline.get("allowed_vid_pids") or [])
        state = _load_usb_state(workspace_root)
        state["last_scan_at"] = _utc_now()

        unauthorized_by_id: dict[str, dict[str, Any]] = {}
        for dev in current:
            if dev["vid_pid"] not in allowed:
                unauthorized_by_id[dev["vid_pid"]] = dev

        state["unauthorized_count"] = len(unauthorized_by_id)
        present_streaks: dict[str, int] = dict(state.get("present_streaks") or {})
        absent_streaks: dict[str, int] = dict(state.get("absent_streaks") or {})
        open_incidents: dict[str, dict[str, Any]] = dict(state.get("open_incidents") or {})

        to_open: list[tuple[str, dict[str, Any]]] = []
        to_resolve: list[tuple[str, dict[str, Any]]] = []

        for vp, dev in unauthorized_by_id.items():
            absent_streaks.pop(vp, None)
            present_streaks[vp] = int(present_streaks.get(vp, 0)) + 1
            if vp not in open_incidents and present_streaks[vp] >= DEFAULT_USB_CONSECUTIVE_OPEN:
                to_open.append((vp, dev))

        for vp in list(present_streaks.keys()):
            if vp not in unauthorized_by_id:
                present_streaks.pop(vp, None)

        for vp, inc_rec in list(open_incidents.items()):
            if vp not in unauthorized_by_id:
                absent_streaks[vp] = int(absent_streaks.get(vp, 0)) + 1
                if absent_streaks[vp] >= DEFAULT_USB_CONSECUTIVE_CLEAR:
                    to_resolve.append((vp, inc_rec))

        state["present_streaks"] = present_streaks
        state["absent_streaks"] = absent_streaks
        _save_usb_state(workspace_root, state)

    events: list[dict[str, Any]] = []
    if can_post:
        for vp, dev in to_open:
            vid, pid = vp.split(":", 1)
            fault_code = f"USB_UNAUTHORIZED_{vid.upper()}_{pid.upper()}"
            classes_txt = ", ".join(dev.get("class_labels") or ["Unknown"])
            payload = {
                "action": "open",
                "device_id": node_name,
                "fault_code": fault_code,
                "severity": "error",
                "status": "hardware_tamper",
                "node_name": node_name,
                "detail": (
                    f"Unauthorized USB device connected on port {dev['bus_port']}: "
                    f"{dev['manufacturer']} {dev['product']} (VID:PID {vp}, serial={dev['serial'] or 'N/A'}, class={classes_txt})."
                ),
                "recommended_owner": "field_tech",
                "triage_reason": (
                    "Physical hardware change detected on Jetson USB ports (potential injection or BadUSB vector). "
                    "Assign to an on-site field technician to inspect and physically remove the device; this ticket auto-closes once unplugged."
                ),
                "telemetry": {
                    "reset_reason": f"USB_INSERT:{vp}",
                },
            }
            res = post_fn(webtrigger_url, incident_secret, payload)
            events.append({"action": "open", "vid_pid": vp, **res})
            if res.get("ok"):
                data = res.get("data") or {}
                with _USB_LOCK:
                    st = _load_usb_state(workspace_root)
                    oi = dict(st.get("open_incidents") or {})
                    oi[vp] = {
                        "fault_code": fault_code,
                        "issue_key": data.get("issueKey"),
                        "device": dev,
                        "opened_at": _utc_now(),
                    }
                    st["open_incidents"] = oi
                    _save_usb_state(workspace_root, st)

        for vp, inc_rec in to_resolve:
            dev = inc_rec.get("device") or {}
            fault_code = inc_rec.get("fault_code") or f"USB_UNAUTHORIZED_{vp.replace(':', '_').upper()}"
            payload = {
                "action": "resolve",
                "device_id": node_name,
                "fault_code": fault_code,
                "severity": "info",
                "status": "healthy",
                "node_name": node_name,
                "detail": f"USB {vp} physically removed.",
                "resolution_note": (
                    f"Unauthorized USB device {dev.get('manufacturer', 'Unknown')} {dev.get('product', 'USB')} "
                    f"(VID:PID {vp}) physically unplugged from {node_name}. Hardware restored to the authorized baseline."
                ),
                "recommended_owner": "field_tech",
                "triage_reason": "Hardware restored to the authorized baseline.",
            }
            res = post_fn(webtrigger_url, incident_secret, payload)
            events.append({"action": "resolve", "vid_pid": vp, **res})
            if res.get("ok"):
                with _USB_LOCK:
                    st = _load_usb_state(workspace_root)
                    oi = dict(st.get("open_incidents") or {})
                    ab = dict(st.get("absent_streaks") or {})
                    oi.pop(vp, None)
                    ab.pop(vp, None)
                    st["open_incidents"] = oi
                    st["absent_streaks"] = ab
                    _save_usb_state(workspace_root, st)

    return {
        "ok": True,
        "connected_count": len(current),
        "unauthorized": list(unauthorized_by_id.values()),
        "events": events,
    }


def get_usb_monitor_status(workspace_root: Path) -> dict[str, Any]:
    current = scan_usb_devices()
    with _USB_LOCK:
        baseline = _load_or_init_baseline(workspace_root, current)
        state = _load_usb_state(workspace_root)
    return {
        "baseline": baseline,
        "connected": current,
        "state": state,
    }
