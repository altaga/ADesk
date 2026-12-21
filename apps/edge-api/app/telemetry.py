"""Real host telemetry collection for ADesk edge nodes."""

from __future__ import annotations

import os
import platform
import shutil
import socket
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import psutil


def _probe_gpu() -> dict[str, Any] | None:
    nvidia_smi = shutil.which("nvidia-smi")
    if nvidia_smi:
        try:
            proc = subprocess.run(
                [
                    nvidia_smi,
                    "--query-gpu=name,utilization.gpu,temperature.gpu",
                    "--format=csv,noheader,nounits",
                ],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                parts = [p.strip() for p in proc.stdout.strip().splitlines()[0].split(",")]
                if len(parts) >= 3:
                    return {
                        "vendor": "nvidia",
                        "name": parts[0],
                        "utilization_percent": float(parts[1]) if parts[1].replace(".", "", 1).isdigit() else None,
                        "temperature_c": float(parts[2]) if parts[2].replace(".", "", 1).isdigit() else None,
                    }
        except (OSError, subprocess.SubprocessError):
            return None

    tegrastats_marker = Path("/etc/nv_tegra_release")
    if tegrastats_marker.exists():
        return {
            "vendor": "nvidia-jetson",
            "name": "Jetson Orin / Tegra",
            "utilization_percent": None,
            "temperature_c": None,
        }
    return None


def collect_telemetry(workspace_root: Path) -> dict[str, Any]:
    vm = psutil.virtual_memory()
    disk = psutil.disk_usage(str(workspace_root))
    boot_ts = psutil.boot_time()
    uptime = max(0, int(time.time() - boot_ts))

    return {
        "hostname": socket.gethostname(),
        "os": f"{platform.system()} {platform.release()}",
        "arch": platform.machine() or "unknown",
        "uptime_seconds": uptime,
        "cpu_percent": float(psutil.cpu_percent(interval=0.05)),
        "memory_total_mb": round(vm.total / (1024 * 1024), 1),
        "memory_used_mb": round(vm.used / (1024 * 1024), 1),
        "memory_percent": float(vm.percent),
        "disk_total_gb": round(disk.total / (1024 * 1024 * 1024), 2),
        "disk_used_gb": round(disk.used / (1024 * 1024 * 1024), 2),
        "disk_percent": float(disk.percent),
        "gpu": _probe_gpu(),
        "workspace_root": str(workspace_root),
        "collected_at": datetime.now(timezone.utc).isoformat(),
    }
