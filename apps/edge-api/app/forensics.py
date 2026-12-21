"""Read-only Linux security & integrity forensic auditor for ADesk Edge API.

Inspects the edge node without modifying OS state or requiring root/sudo:
- SHA-256 baseline integrity of M5Core firmware sources and Edge API Python code
- Live unauthorized USB devices (via usb_monitor) + mounted removable filesystems + /sys/block/sd*
- Listening TCP sockets (ss -tuln) & unexpected non-loopback listeners
- Running processes checked for reverse-shell / cryptominer indicators
- Active interactive sessions (who) & recently modified files in /tmp / workspace
- Core ADesk systemd service health (adesk-edge-api, adesk-node-agent)

Verdicts:
- COMPROMISE_SUSPECTED: unauthorized file changes, suspicious process, or unexpected public TCP listener
- SUSPICIOUS_ACTIVITY: unauthorized USB attached, removable media mounted, USB block device, or HID/BadUSB class
- NO_COMPROMISE_DETECTED: baseline intact and no active security anomalies found
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .usb_monitor import get_usb_monitor_status

_INTEGRITY_LOCK = threading.Lock()
_RECENT_WINDOW_S = 15 * 60

_ALLOWED_PUBLIC_TCP_PORTS = frozenset({22, 53, 67, 5353, 8000})
_SUSPICIOUS_PROC_RE = re.compile(
    r"(\b(?:nc|ncat|netcat|socat|xmrig|cryptominer)\b|/dev/tcp/|bash\s+-i|sh\s+-i|"
    r"python[0-9.]*\s.*socket.*connect|(?:curl|wget)\s.*\|\s*(?:sh|bash))",
    re.IGNORECASE,
)
_EXCLUDED_FW_NAMES = frozenset({"secrets.h", "secrets.h.example"})
_ALLOWED_FW_EXTS = frozenset({".cpp", ".h", ".hpp"})


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _baseline_path(workspace_root: Path) -> Path:
    d = workspace_root / ".adesk"
    d.mkdir(parents=True, exist_ok=True)
    return d / "integrity_baseline.json"


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _collect_tracked_hashes(workspace_root: Path) -> dict[str, str]:
    """Hash M5Core firmware sources and Edge API Python modules."""
    hashes: dict[str, str] = {}

    fw_root = workspace_root / "firmware" / "m5core"
    if fw_root.is_dir():
        for folder in ("src", "include"):
            base = fw_root / folder
            if not base.is_dir():
                continue
            for f in sorted(base.rglob("*")):
                if not f.is_file():
                    continue
                if f.name.lower() in _EXCLUDED_FW_NAMES or f.suffix.lower() not in _ALLOWED_FW_EXTS:
                    continue
                rel = f"firmware/m5core/{f.relative_to(fw_root).as_posix()}"
                try:
                    hashes[rel] = _sha256_file(f)
                except OSError:
                    continue

    # Track Edge API Python source files relative to this module's directory.
    app_dir = Path(__file__).resolve().parent
    if app_dir.is_dir():
        for f in sorted(app_dir.glob("*.py")):
            if not f.is_file():
                continue
            rel = f"edge-api/app/{f.name}"
            try:
                hashes[rel] = _sha256_file(f)
            except OSError:
                continue

    return hashes


def capture_integrity_baseline(workspace_root: Path) -> dict[str, Any]:
    """Capture or reset the SHA-256 integrity baseline on disk."""
    hashes = _collect_tracked_hashes(workspace_root)
    data = {
        "captured_at": _utc_now(),
        "total_tracked": len(hashes),
        "files": hashes,
    }
    with _INTEGRITY_LOCK:
        _baseline_path(workspace_root).write_text(json.dumps(data, indent=2), encoding="utf-8")
    return data


def capture_integrity_baseline_if_missing(workspace_root: Path) -> dict[str, Any]:
    path = _baseline_path(workspace_root)
    if path.is_file():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("files"), dict):
                return raw
        except Exception:
            pass
    return capture_integrity_baseline(workspace_root)


def refresh_firmware_integrity_baseline(workspace_root: Path) -> None:
    """Update baseline entries for firmware files after a HITL-approved patch or rollback."""
    with _INTEGRITY_LOCK:
        path = _baseline_path(workspace_root)
        if not path.is_file():
            return
        try:
            baseline = json.loads(path.read_text(encoding="utf-8"))
            files = dict(baseline.get("files") or {})
        except Exception:
            return
        # Remove old firmware entries and replace with current approved firmware hashes.
        for key in list(files.keys()):
            if key.startswith("firmware/m5core/"):
                files.pop(key, None)
        current = _collect_tracked_hashes(workspace_root)
        for key, digest in current.items():
            if key.startswith("firmware/m5core/"):
                files[key] = digest
        baseline["files"] = files
        baseline["total_tracked"] = len(files)
        baseline["firmware_updated_at"] = _utc_now()
        path.write_text(json.dumps(baseline, indent=2), encoding="utf-8")


def check_integrity(workspace_root: Path) -> dict[str, Any]:
    """Compare live file SHA-256 hashes against the saved baseline."""
    with _INTEGRITY_LOCK:
        path = _baseline_path(workspace_root)
        if not path.is_file():
            hashes = _collect_tracked_hashes(workspace_root)
            baseline = {
                "captured_at": _utc_now(),
                "total_tracked": len(hashes),
                "files": hashes,
            }
            path.write_text(json.dumps(baseline, indent=2), encoding="utf-8")
            return {
                "baseline_captured_at": baseline["captured_at"],
                "initialized_now": True,
                "total_tracked": len(hashes),
                "modified": [],
                "added": [],
                "deleted": [],
                "intact": True,
            }
        try:
            baseline = json.loads(path.read_text(encoding="utf-8"))
            expected = dict(baseline.get("files") or {})
            captured_at = baseline.get("captured_at")
        except Exception:
            expected = {}
            captured_at = None

    current = _collect_tracked_hashes(workspace_root)
    modified = sorted(k for k, v in current.items() if k in expected and expected[k] != v)
    added = sorted(k for k in current.keys() if k not in expected)
    deleted = sorted(k for k in expected.keys() if k not in current)

    return {
        "baseline_captured_at": captured_at,
        "initialized_now": False,
        "total_tracked": len(current),
        "modified": modified,
        "added": added,
        "deleted": deleted,
        "intact": not (modified or added or deleted),
    }


def _run_cmd(argv: list[str], timeout: float = 5.0) -> str:
    try:
        proc = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return proc.stdout or ""
    except (OSError, subprocess.SubprocessError):
        return ""


def _inspect_mounts() -> list[dict[str, str]]:
    mounts_path = Path("/proc/mounts")
    if not mounts_path.is_file():
        return []
    hits: list[dict[str, str]] = []
    try:
        for line in mounts_path.read_text(encoding="utf-8", errors="replace").splitlines():
            parts = line.split()
            if len(parts) < 3:
                continue
            src, target, fstype = parts[0], parts[1], parts[2]
            if (
                src.startswith("/dev/sd")
                or src.startswith("/dev/mmcblk1")
                or target.startswith("/media/")
                or target.startswith("/mnt/")
            ):
                hits.append({"device": src, "mountpoint": target, "fstype": fstype})
    except OSError:
        pass
    return hits


def _inspect_block_devices() -> list[dict[str, str]]:
    block_root = Path("/sys/block")
    if not block_root.is_dir():
        return []
    devices: list[dict[str, str]] = []
    try:
        for entry in sorted(block_root.iterdir(), key=lambda p: p.name):
            if not entry.name.startswith("sd"):
                continue
            def _rd(rel: str) -> str:
                try:
                    return (entry / rel).read_text(encoding="utf-8", errors="replace").strip()
                except OSError:
                    return ""
            devices.append(
                {
                    "name": entry.name,
                    "removable": _rd("removable"),
                    "size_sectors": _rd("size"),
                    "vendor": _rd("device/vendor"),
                    "model": _rd("device/model"),
                }
            )
    except OSError:
        pass
    return devices


def _inspect_listeners() -> dict[str, Any]:
    raw = _run_cmd(["ss", "-tuln"], timeout=5.0)
    listeners: list[dict[str, Any]] = []
    unexpected_public_tcp: list[dict[str, Any]] = []

    for line in raw.splitlines()[1:]:
        parts = line.split()
        if len(parts) < 5:
            continue
        proto, state, local = parts[0].lower(), parts[1].upper(), parts[4]
        if ":" not in local:
            continue
        host, port_str = local.rsplit(":", 1)
        if not port_str.isdigit():
            continue
        port = int(port_str)
        is_loopback = host in {"127.0.0.1", "::1", "[::1]"} or host.startswith("127.0.0.")
        rec = {"proto": proto, "state": state, "address": local, "port": port, "loopback": is_loopback}
        listeners.append(rec)
        if proto.startswith("tcp") and state == "LISTEN" and not is_loopback and port not in _ALLOWED_PUBLIC_TCP_PORTS:
            unexpected_public_tcp.append(rec)

    return {
        "total": len(listeners),
        "unexpected_public_tcp": unexpected_public_tcp,
        "listening_tcp_ports": sorted({x["port"] for x in listeners if x["proto"].startswith("tcp")}),
    }


def _inspect_suspicious_processes() -> list[dict[str, str]]:
    if os.name == "nt":
        return []
    raw = _run_cmd(["ps", "-eo", "pid,ppid,user,comm,args"], timeout=5.0)
    hits: list[dict[str, str]] = []
    my_pid = str(os.getpid())
    for line in raw.splitlines()[1:]:
        parts = line.split(None, 4)
        if len(parts) < 5:
            continue
        pid, ppid, user, comm, args = parts
        if pid == my_pid:
            continue
        if _SUSPICIOUS_PROC_RE.search(args):
            hits.append({"pid": pid, "ppid": ppid, "user": user, "comm": comm, "args": args[:180]})
    return hits[:15]


def _inspect_active_sessions() -> list[str]:
    if os.name == "nt":
        return []
    raw = _run_cmd(["who"], timeout=3.0)
    return [line.strip() for line in raw.splitlines() if line.strip()][:10]


def _inspect_recent_files(workspace_root: Path) -> list[dict[str, str]]:
    cutoff = time.time() - _RECENT_WINDOW_S
    recent: list[dict[str, str]] = []
    targets: list[Path] = []
    if Path("/tmp").is_dir() and os.name != "nt":
        targets.append(Path("/tmp"))
    if workspace_root.is_dir():
        targets.append(workspace_root)

    for root in targets:
        try:
            for item in root.iterdir():
                if item.name in {".adesk", ".venv", "__pycache__"} or item.name.startswith("."):
                    continue
                try:
                    st = item.stat()
                except OSError:
                    continue
                if st.st_mtime >= cutoff:
                    recent.append(
                        {
                            "path": str(item),
                            "modified_at": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
                        }
                    )
        except OSError:
            continue
    return recent[:20]


def _inspect_services() -> dict[str, str]:
    if os.name == "nt":
        return {}
    out: dict[str, str] = {}
    for svc in ("adesk-edge-api.service", "adesk-node-agent.service"):
        status = _run_cmd(["systemctl", "is-active", svc], timeout=3.0).strip()
        out[svc] = status or "unknown"
    return out


def run_board_forensics(workspace_root: Path) -> dict[str, Any]:
    """Run a comprehensive read-only security & integrity audit of the Jetson."""
    usb_status = get_usb_monitor_status(workspace_root)
    baseline_allowed = set((usb_status.get("baseline") or {}).get("allowed_vid_pids") or [])
    unauthorized_usb = [
        d for d in (usb_status.get("connected") or []) if d.get("vid_pid") not in baseline_allowed
    ]
    has_hid_risk = any("03" in (d.get("interface_classes") or []) for d in unauthorized_usb)

    mounts = _inspect_mounts()
    block_devices = _inspect_block_devices()
    integrity = check_integrity(workspace_root)
    listeners = _inspect_listeners()
    suspicious_procs = _inspect_suspicious_processes()
    sessions = _inspect_active_sessions()
    recent_files = _inspect_recent_files(workspace_root)
    services = _inspect_services()

    findings: list[str] = []
    compromise = False
    suspicious = False

    if not integrity["intact"]:
        compromise = True
        findings.append(
            f"File integrity mismatch: modified={len(integrity['modified'])}, "
            f"added={len(integrity['added'])}, deleted={len(integrity['deleted'])}."
        )
    if suspicious_procs:
        compromise = True
        findings.append(f"Detected {len(suspicious_procs)} suspicious process(es) matching shell/miner signatures.")
    if listeners["unexpected_public_tcp"]:
        compromise = True
        ports = ", ".join(str(x["port"]) for x in listeners["unexpected_public_tcp"])
        findings.append(f"Unexpected non-loopback TCP listener(s) detected on port(s): {ports}.")

    if unauthorized_usb:
        suspicious = True
        names = ", ".join(
            f"{d.get('manufacturer', 'Unknown')} {d.get('product', 'USB')} ({d.get('vid_pid')})"
            for d in unauthorized_usb
        )
        findings.append(f"Unauthorized USB device(s) currently attached: {names}.")
    if has_hid_risk:
        suspicious = True
        findings.append("Attached unauthorized USB exposes HID class (0x03) — potential BadUSB keystroke-injection risk.")
    if mounts:
        suspicious = True
        targets = ", ".join(f"{m['device']}->{m['mountpoint']}" for m in mounts)
        findings.append(f"External/removable filesystem(s) currently mounted: {targets}.")
    if block_devices:
        suspicious = True
        bnames = ", ".join(f"/dev/{b['name']}" for b in block_devices)
        findings.append(f"USB/SCSI block device(s) present: {bnames}.")

    if not findings:
        findings.append(
            "SHA-256 baseline intact; no unauthorized USB devices, mounts, suspicious processes, or unexpected public TCP listeners detected."
        )

    verdict = (
        "COMPROMISE_SUSPECTED"
        if compromise
        else ("SUSPICIOUS_ACTIVITY" if suspicious else "NO_COMPROMISE_DETECTED")
    )

    return {
        "timestamp": _utc_now(),
        "verdict": verdict,
        "findings": findings,
        "usb": {
            "unauthorized_count": len(unauthorized_usb),
            "unauthorized_devices": unauthorized_usb,
            "hid_badusb_risk": has_hid_risk,
        },
        "mounts": mounts,
        "block_devices": block_devices,
        "integrity": integrity,
        "listeners": listeners,
        "suspicious_processes": suspicious_procs,
        "active_sessions": sessions,
        "recent_tmp_files": recent_files,
        "services": services,
    }
