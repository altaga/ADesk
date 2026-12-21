"""Autonomous Jetson code analysis & decision engine (cloud-LLM backed, HITL-gated).

Inspects the paired edge node's live telemetry, kiosk posture, M5Core firmware
sources (strictly blocking secrets), and LAN/mDNS reachability, then invokes
the cloud heavy LLM to produce a structured engineering analysis + decision
and optional dry-run unified diff preview.

All mutating actions (firmware patch, PlatformIO build + OTA flash, rollback,
kiosk recovery) remain strictly HITL-gated behind explicit human approval.
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import re
import socket
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from .cloud_ai import cloud_complete
from .firmware_patch import (
    list_firmware_sources,
    apply_firmware_patch,
    ALLOWED_DIRS,
    ALLOWED_EXTS,
    FORBIDDEN_NAMES,
    generate_firmware_code_on_demand,
    rollback_firmware_patch,
)
from .forensics import run_board_forensics
from .kiosk import observe_kiosk, recover_kiosk
from .last_healthy import RESTORE_PREFIX, changes_since_healthy, propose_restore, restore_instruction
from .ota import flash_m5core_ota, get_ota_status
from .telemetry import collect_telemetry

MAX_SNIPPET_CHARS = 20_000
MAX_FILES_TO_INSPECT = 3
DEFAULT_M5CORE_HOST = "caja-pasele.local"

_SECURITY_INCIDENT_RE = re.compile(
    r"\b(usb_unauthorized\w*|usb|tamper|hack|hacked|hackeo|compromise|intrusion|malware|badusb|forensic|security|breach|integrity|malicious|unauthorized)\b",
    re.IGNORECASE,
)

_STOPWORDS = frozenset(
    {
        "the", "and", "for", "that", "this", "with", "from", "have", "what",
        "when", "where", "your", "into", "para", "como", "esta", "este",
        "esto", "pero", "todo", "todos", "hace", "hacer", "desde", "sobre",
        "puede", "pueda", "unos", "unas", "porque", "donde", "entre", "cuando",
        "please", "should", "would", "could", "issue", "ticket", "jira",
    }
)

# Domain hints map natural-language EN/ES terms to likely firmware file stems.
_DOMAIN_HINTS: dict[str, tuple[str, ...]] = {
    "ui": ("screen", "pantalla", "display", "texto", "text", "mensaje", "label", "pago", "confirmacion", "confirmación", "color", "boton", "botón", "button", "qr", "logo", "titulo", "título", "subtitulo", "estado"),
    "servo": ("servo", "puerta", "door", "caja", "abrir", "cerrar", "open", "close", "angulo", "ángulo", "angle", "latch", "lock"),
    "net": ("wifi", "hotspot", "red", "network", "ota", "mdns", "http", "ip", "conexion", "conexión", "socket"),
    "main": ("boot", "setup", "loop", "inicio", "arranque", "reinicio", "reset", "version", "versión", "firmware"),
}


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _firmware_dir(workspace_root: Path) -> Path:
    return (workspace_root / "firmware" / "m5core").resolve()


def check_m5core_reachable(host: str = DEFAULT_M5CORE_HOST) -> dict[str, Any]:
    """Resolve M5Core mDNS or LAN host without blocking the analysis path."""
    cleaned = (host or DEFAULT_M5CORE_HOST).strip() or DEFAULT_M5CORE_HOST
    try:
        infos = socket.getaddrinfo(cleaned, 3232, family=socket.AF_INET, type=socket.SOCK_DGRAM)
        ip = infos[0][4][0] if infos else None
        return {"host": cleaned, "resolved_ip": ip, "reachable": bool(ip)}
    except OSError:
        return {"host": cleaned, "resolved_ip": None, "reachable": False}


def _read_ota_password(workspace_root: Path) -> str | None:
    """Read OTA_PASSWORD from firmware/m5core/include/secrets.h (never logged or returned)."""
    secrets = _firmware_dir(workspace_root) / "include" / "secrets.h"
    if not secrets.is_file():
        return None
    try:
        text = secrets.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    match = re.search(r'#\s*define\s+OTA_PASSWORD\s+"([^"]+)"', text)
    return match.group(1) if match else None


def _is_allowed_device_ip(ip_str: str) -> bool:
    """SSRF guard: only allow private LAN IPv4 addresses (block loopback, link-local/169.254, public)."""
    try:
        addr = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    return addr.version == 4 and addr.is_private and not addr.is_loopback and not addr.is_link_local


def _discover_m5core_via_arp_hmac(
    workspace_root: Path,
    timeout_seconds: float = 1.5,
) -> tuple[str | None, dict[str, Any] | None]:
    """Fallback when mDNS drops on mobile hotspots: probe private LAN ARP neighbors with HMAC /api/health.

    Zero hardcoding: only the genuine M5Core holding OTA_PASSWORD passes HMAC verification
    and returns device == 'm5stack-core2'.
    """
    secret = _read_ota_password(workspace_root)
    if not secret:
        return None, None

    candidates: list[str] = []
    arp_path = Path("/proc/net/arp")
    if arp_path.is_file():
        try:
            for line in arp_path.read_text(encoding="utf-8", errors="replace").splitlines()[1:]:
                parts = line.split()
                if parts and _is_allowed_device_ip(parts[0]) and parts[0] not in candidates:
                    candidates.append(parts[0])
        except OSError:
            pass

    for ip in candidates[:12]:
        resp = _fetch_health_from_ip(ip, secret, timeout_seconds=timeout_seconds)
        health = resp.get("health") if isinstance(resp, dict) else None
        if isinstance(health, dict) and health.get("device") == "m5stack-core2":
            return ip, resp
    return None, None


def _fetch_health_from_ip(
    ip: str,
    secret: str,
    timeout_seconds: float = 3.0,
) -> dict[str, Any]:
    ts = str(int(time.time()))
    canonical = f"GET\n/api/health\n{ts}".encode("utf-8")
    sig = hmac.new(secret.encode("utf-8"), canonical, hashlib.sha256).hexdigest()

    url = f"http://{ip}/api/health"
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "X-ADesk-Timestamp": ts,
            "X-ADesk-Signature": sig,
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
            body = json.loads(resp.read().decode("utf-8", errors="replace"))
            return {"reachable": True, "http_status": resp.status, "resolved_ip": ip, "health": body}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")[:1000]
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = {"raw": raw}
        if exc.code == 503 and isinstance(parsed, dict) and "active_faults" in parsed:
            return {"reachable": True, "http_status": 503, "resolved_ip": ip, "health": parsed}
        return {"reachable": True, "http_status": exc.code, "resolved_ip": ip, "error": parsed}
    except Exception as exc:
        return {"reachable": False, "resolved_ip": ip, "error": str(exc)}


def fetch_m5core_health(
    workspace_root: Path,
    host: str = DEFAULT_M5CORE_HOST,
    timeout_seconds: float = 3.0,
) -> dict[str, Any]:
    """Fetch HMAC-SHA256 authenticated GET /api/health from the M5Core on LAN."""
    secret = _read_ota_password(workspace_root)
    if not secret:
        return {
            "reachable": False,
            "host": host,
            "error": "OTA_PASSWORD not configured in firmware/m5core/include/secrets.h.",
        }

    net = check_m5core_reachable(host)
    ip = net.get("resolved_ip")
    if ip and _is_allowed_device_ip(str(ip)):
        return _fetch_health_from_ip(str(ip), secret, timeout_seconds=timeout_seconds)

    # mDNS fallback: discover authenticated M5Core among local ARP neighbors.
    discovered_ip, discovered_resp = _discover_m5core_via_arp_hmac(workspace_root)
    if discovered_ip and discovered_resp:
        return discovered_resp

    return {
        "reachable": False,
        "host": net.get("host"),
        "resolved_ip": ip,
        "error": "M5Core not reachable on private LAN (mDNS and ARP discovery found no authenticated device).",
    }


def _extract_keywords(text: str) -> list[str]:
    raw_tokens = re.findall(r"[A-Za-zÀ-ÿ0-9_.-]{3,}", text or "")
    seen: set[str] = set()
    keywords: list[str] = []
    for tok in raw_tokens:
        low = tok.lower().strip(".-_")
        if len(low) < 3 or low in _STOPWORDS or low in seen:
            continue
        seen.add(low)
        keywords.append(low)
    return keywords[:30]


def _extract_focused_snippet(content: str, keywords: list[str], budget: int) -> str:
    if len(content) <= budget:
        return content
    lines = content.splitlines()
    hits: set[int] = set()
    for idx, line in enumerate(lines):
        low = line.lower()
        if any(k in low for k in keywords):
            for n in range(max(0, idx - 8), min(len(lines), idx + 9)):
                hits.add(n)

    if not hits:
        head_lines = lines[:90]
        return "\n".join(f"{i + 1}: {ln}" for i, ln in enumerate(head_lines))[:budget]

    chunks: list[str] = []
    sorted_idx = sorted(hits)
    prev = -2
    for idx in sorted_idx:
        if idx > prev + 1 and prev >= 0:
            chunks.append("... [unchanged lines omitted] ...")
        chunks.append(f"{idx + 1}: {lines[idx]}")
        prev = idx
    return "\n".join(chunks)[:budget]


def select_relevant_firmware_files(
    workspace_root: Path,
    query_text: str,
    max_files: int = MAX_FILES_TO_INSPECT,
) -> list[dict[str, Any]]:
    """Rank firmware files against query_text and return bounded snippets."""
    project = _firmware_dir(workspace_root)
    rel_files = list_firmware_sources(workspace_root)
    if not rel_files:
        return []

    keywords = _extract_keywords(query_text)
    query_low = (query_text or "").lower()
    scored: list[tuple[int, str, str]] = []

    for rel in rel_files:
        path = project / rel
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue

        score = 0
        rel_low = rel.lower()
        stem = path.stem.lower()

        # Direct path / filename mention gets highest priority.
        if rel_low in query_low or path.name.lower() in query_low:
            score += 100
        elif stem in query_low and len(stem) >= 2:
            score += 35

        # Domain hint boost (e.g., pantalla -> ui.cpp, puerta -> servo).
        for hint_stem, hint_words in _DOMAIN_HINTS.items():
            if hint_stem in stem and any(w in query_low for w in hint_words):
                score += 40

        # Content keyword hits.
        text_low = text.lower()
        for kw in keywords:
            if kw in text_low:
                score += 6

        # Slight preference for src/ over include/ on ties.
        if rel.startswith("src/"):
            score += 2

        scored.append((score, rel, text))

    scored.sort(key=lambda item: (-item[0], item[1]))
    chosen = scored[:max_files]
    per_file_budget = max(2000, MAX_SNIPPET_CHARS // max(1, len(chosen)))

    results: list[dict[str, Any]] = []
    for score, rel, text in chosen:
        snippet = _extract_focused_snippet(text, keywords, per_file_budget)
        results.append(
            {
                "rel_path": rel,
                "score": score,
                "total_lines": len(text.splitlines()),
                "snippet": snippet,
            }
        )
    return results


def _parse_decision_json(raw: str) -> dict[str, Any]:
    text = (raw or "").strip()
    fence = re.search(r"```(?:json)?\s*\n([\s\S]*?)\n```", text, re.IGNORECASE)
    if fence:
        text = fence.group(1).strip()
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        text = text[start : end + 1]
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    return {
        "category": "diagnostics_only",
        "analysis": raw.strip()[:2000] if raw else "No structured analysis returned.",
        "inspected_files": [],
        "decision": "no_action",
        "needs_approval": False,
        "proposed_action": None,
    }


def _require_flash_for_fault_fix(
    proposed: dict[str, Any] | None,
    decision: str,
    device_health: Any,
) -> tuple[dict[str, Any] | None, str]:
    """A firmware fix for a faulty device must reach the device.

    `firmware_codegen` only patches and builds, so the model choosing it would leave
    the M5Core broken. Upgrade it before the human approves, so the approval card
    describes the full patch, build and OTA pipeline.
    """
    if not proposed or proposed.get("action_type") != "firmware_codegen":
        return proposed, decision
    faults = device_health.get("active_faults") if isinstance(device_health, dict) else None
    if decision != "codegen_and_ota" and not faults:
        return proposed, decision
    return {**proposed, "action_type": "firmware_ota"}, "codegen_and_ota"


def analyze_and_decide(
    workspace_root: Path,
    *,
    issue_key: str | None = None,
    summary: str = "",
    description: str = "",
    user_prompt: str = "",
    runbooks: list[dict[str, Any]] | None = None,
    target_host: str | None = None,
    preview_codegen: bool = True,
) -> dict[str, Any]:
    """Inspect real Jetson telemetry, kiosk, and M5Core code, then decide next action."""
    telemetry = collect_telemetry(workspace_root)
    kiosk = observe_kiosk(workspace_root)
    ota_status = get_ota_status(workspace_root)
    host_to_check = (target_host or DEFAULT_M5CORE_HOST).strip() or DEFAULT_M5CORE_HOST
    m5core_net = check_m5core_reachable(host_to_check)
    device_health_resp = fetch_m5core_health(workspace_root, m5core_net.get("resolved_ip") or host_to_check)
    discovered_ip = device_health_resp.get("resolved_ip") if isinstance(device_health_resp, dict) else None
    if discovered_ip and not m5core_net.get("resolved_ip"):
        m5core_net = {"host": host_to_check, "resolved_ip": discovered_ip, "reachable": True}
    effective_target_host = m5core_net.get("resolved_ip") or host_to_check
    device_health = device_health_resp.get("health") if isinstance(device_health_resp, dict) else None

    # Extract any fault file paths & error codes reported directly by the M5Core
    # so the Jetson automatically prioritizes the exact failing source files.
    fault_hints: list[str] = []
    if isinstance(device_health, dict):
        for bucket in ("active_faults", "recent_events"):
            for entry in device_health.get(bucket) or []:
                if isinstance(entry, dict):
                    for field in ("file", "code", "function", "detail"):
                        val = entry.get(field)
                        if isinstance(val, str) and val.strip():
                            fault_hints.append(val.strip())

    all_firmware_files = list_firmware_sources(workspace_root)
    combined_query = "\n".join(
        p for p in [summary, description, user_prompt, " ".join(fault_hints)] if p
    ).strip()
    is_security_incident = bool(_SECURITY_INCIDENT_RE.search(combined_query))
    forensics = run_board_forensics(workspace_root) if is_security_incident else None
    relevant_files = select_relevant_firmware_files(
        workspace_root,
        combined_query or "status firmware ui",
    )

    restore = None if is_security_incident else propose_restore(workspace_root, device_health)
    if restore:
        rel = restore["rel_path"]
        changed = sum(1 for line in restore["diff"].splitlines() if line.startswith("+") and not line.startswith("+++"))
        summary_text = f"Restore {rel} to the last version that ran healthy ({changed} changed line(s)) and flash over OTA"
        return {
            "ok": True,
            "timestamp": _utc_now(),
            "issue_key": issue_key,
            "category": "firmware_bug",
            "analysis": (
                f"The M5Core reports an active fault and {rel} differs from the last version that ran healthy "
                f"on this device. Restoring that version repairs it."
            ),
            "inspected_files": [rel],
            "decision": "codegen_and_ota",
            "needs_approval": True,
            "proposed_action": {
                "action_type": "firmware_ota",
                "rel_path": rel,
                "instruction": restore_instruction(restore["content"]),
                "target_host": effective_target_host,
                "summary": summary_text,
                "risk": "low",
            },
            "diff_preview": {"rel_path": rel, "diff": restore["diff"][:6000]},
            "forensics": None,
            "telemetry": {
                key: telemetry.get(key)
                for key in ("hostname", "os", "arch", "cpu_percent", "memory_percent", "disk_percent", "uptime_seconds")
            },
            "kiosk": {"state": kiosk.get("state"), "mode": kiosk.get("mode")},
            "m5core": {
                "pio_ready": ota_status.get("pio_available"),
                "network": m5core_net,
                "effective_target_host": effective_target_host,
                "device_health": device_health_resp,
            },
            "llm": {"model": "last-healthy-restore", "route_tier": None, "latency_ms": 0},
        }

    system_prompt = (
        "You are the autonomous Jetson EdgeOps engineering brain for ADesk.\n"
        "You inspect real edge board telemetry, kiosk process status, M5Stack Core2 C++ firmware files, "
        "and Atlassian Jira/Confluence context to diagnose issues and decide the exact next action.\n"
        "Return ONLY a single valid JSON object (no markdown prose outside JSON) matching this schema:\n"
        "{\n"
        '  "category": "security_forensics" | "firmware_change" | "firmware_bug" | "kiosk_fault" | "diagnostics_only" | "no_action",\n'
        '  "analysis": "Concise, grounded engineering analysis citing real file paths, symbols, and live metrics. Never invent numbers.",\n'
        '  "inspected_files": ["src/ui.cpp"],\n'
        '  "decision": "codegen_and_ota" | "ota_flash" | "recover_kiosk" | "readonly_diagnostic" | "no_action",\n'
        '  "needs_approval": true | false,\n'
        '  "proposed_action": null | {\n'
        '    "action_type": "firmware_ota" | "firmware_codegen" | "recover_kiosk" | "shell",\n'
        '    "rel_path": "src/ui.cpp",\n'
        '    "instruction": "Exact, surgical edit instruction for the C++ file (if firmware change)",\n'
        '    "target_host": "192.168.1.50 or caja-pasele.local",\n'
        '    "summary": "Short human-readable summary for the Jira HITL approval card",\n'
        '    "risk": "low" | "medium" | "high"\n'
        "  }\n"
        "}\n"
        "Rules:\n"
        "- If Live Board Security & Forensic Audit is present (USB intrusion, tamper, hack, or security ticket), "
        'ALWAYS set category="security_forensics", decision="no_action", needs_approval=false, proposed_action=null. '
        "Never propose M5Core firmware edits for a Jetson physical USB or security alert. "
        "Write a concise, structured technical English forensic report in analysis covering: "
        "1) Verdict (NO_COMPROMISE_DETECTED / SUSPICIOUS_ACTIVITY / COMPROMISE_SUSPECTED), "
        "2) Unauthorized USB device & class risk (HID/BadUSB vs Mass Storage), "
        "3) Mounted filesystems & block devices, "
        "4) SHA-256 file integrity baseline status (modified/added/deleted counts), "
        "5) Listening TCP ports, suspicious processes & active interactive sessions, "
        "6) Downstream M5Core health & ADesk service status, and "
        "7) Actionable guidance for the on-site Field Engineer while physically removing the USB.\n"
        "- If the Jira issue or prompt asks to modify, fix, translate, or update M5Core firmware/screen/behavior, "
        'choose decision="codegen_and_ota", needs_approval=true, action_type="firmware_ota", with exact rel_path from available_firmware_files and surgical instruction.\n'
        "- If the kiosk process is stopped and the ticket is about kiosk/checkout outage (not firmware), "
        'choose decision="recover_kiosk", needs_approval=true, action_type="recover_kiosk".\n'
        "- If the user only asks to inspect, explain, or audit code/telemetry without requesting changes, "
        'choose decision="no_action", needs_approval=false, proposed_action=null.\n'
        "- Any mutating decision MUST set needs_approval=true.\n"
        "- Never propose editing secrets.h or roots.h.\n"
        "- Always write analysis, summary, and instruction fields strictly in clear technical English."
    )

    context_blocks: list[str] = []
    if issue_key or summary or description:
        context_blocks.append(
            f"## Atlassian Jira Ticket\n"
            f"Key: {issue_key or '(none)'}\n"
            f"Summary: {summary or '(none)'}\n"
            f"Description: {description or '(none)'}"
        )
    if user_prompt:
        context_blocks.append(f"## Operator / Agent Request\n{user_prompt}")
    if runbooks:
        rb_lines = [
            f"- [{rb.get('spaceKey', 'KB')}] {rb.get('title', 'Runbook')}: {str(rb.get('excerpt', ''))[:300]}"
            for rb in runbooks[:4]
        ]
        context_blocks.append("## Confluence Runbooks\n" + "\n".join(rb_lines))

    context_blocks.append(
        "## Live Jetson Telemetry & Posture\n"
        + json.dumps(
            {
                "hostname": telemetry.get("hostname"),
                "cpu_percent": telemetry.get("cpu_percent"),
                "memory_percent": telemetry.get("memory_percent"),
                "disk_percent": telemetry.get("disk_percent"),
                "uptime_seconds": telemetry.get("uptime_seconds"),
                "kiosk": {"state": kiosk.get("state"), "mode": kiosk.get("mode")},
                "ota": {
                    "pio_ready": ota_status.get("pio_available"),
                    "m5core_reachable": m5core_net,
                    "effective_target_host": effective_target_host,
                },
                "m5core_device_health": device_health or device_health_resp,
                "available_firmware_files": all_firmware_files,
            },
            indent=2,
        )
    )

    if forensics is not None:
        context_blocks.append(
            "## Live Board Security & Forensic Audit\n" + json.dumps(forensics, indent=2)
        )

    if relevant_files and not is_security_incident:
        snippet_sections = []
        for item in relevant_files:
            snippet_sections.append(
                f"### {item['rel_path']} ({item['total_lines']} lines)\n```cpp\n{item['snippet']}\n```"
            )
        context_blocks.append("## Inspected Firmware Code\n" + "\n\n".join(snippet_sections))

    ai_resp = cloud_complete(
        system=system_prompt,
        messages=[{"role": "user", "content": "\n\n".join(context_blocks)}],
    )

    decision_obj = _parse_decision_json(ai_resp.get("content", ""))
    category = str(decision_obj.get("category") or ("security_forensics" if is_security_incident else "diagnostics_only"))
    decision = str(decision_obj.get("decision") or "no_action")
    proposed = decision_obj.get("proposed_action")
    if not isinstance(proposed, dict):
        proposed = None

    # Security/USB forensic audits are strictly read-only — never propose firmware edits
    # or prematurely close a ticket while the physical USB threat is still being removed.
    if is_security_incident or category == "security_forensics":
        category = "security_forensics"
        decision = "no_action"
        needs_approval = False
        proposed = None
    else:
        # Enforce HITL fail-closed for any mutating decision.
        is_mutating = decision in {"codegen_and_ota", "ota_flash", "recover_kiosk"}
        needs_approval = bool(decision_obj.get("needs_approval")) or is_mutating

    proposed, decision = _require_flash_for_fault_fix(proposed, decision, device_health)
    if decision == "codegen_and_ota" and proposed:
        needs_approval = True

    # Normalize target_host on firmware proposals so OTA uses live resolved IP when available.
    if proposed and proposed.get("action_type") in {"firmware_ota", "firmware_codegen"}:
        proposed["target_host"] = effective_target_host if _is_allowed_device_ip(effective_target_host) else (
            proposed.get("target_host") or effective_target_host
        )

    # Optional dry-run codegen preview so humans see the real diff before approving.
    diff_preview: dict[str, Any] | None = None
    if (
        preview_codegen
        and decision == "codegen_and_ota"
        and proposed
        and isinstance(proposed.get("rel_path"), str)
        and isinstance(proposed.get("instruction"), str)
        and proposed["rel_path"] in all_firmware_files
    ):
        try:
            preview = generate_firmware_code_on_demand(
                workspace_root,
                rel_path=proposed["rel_path"],
                instruction=proposed["instruction"],
                mode="edit",
                apply=False,
                approved=False,
                verify_build=False,
                flash=False,
            )
            diff_preview = {
                "rel_path": preview.get("rel_path"),
                "diff": preview.get("diff", ""),
                "safety": preview.get("safety"),
                "llm": preview.get("llm"),
            }
        except HTTPException as exc:
            diff_preview = {"error": exc.detail}
        except Exception as exc:
            diff_preview = {"error": str(exc)}

    inspected = decision_obj.get("inspected_files")
    if not isinstance(inspected, list) or not inspected:
        inspected = [f["rel_path"] for f in relevant_files]

    return {
        "ok": True,
        "timestamp": _utc_now(),
        "issue_key": issue_key,
        "category": category,
        "analysis": str(decision_obj.get("analysis") or "").strip(),
        "inspected_files": inspected,
        "decision": decision,
        "needs_approval": needs_approval,
        "proposed_action": proposed,
        "diff_preview": diff_preview,
        "forensics": forensics,
        "telemetry": {
            "hostname": telemetry.get("hostname"),
            "os": telemetry.get("os"),
            "arch": telemetry.get("arch"),
            "cpu_percent": telemetry.get("cpu_percent"),
            "memory_percent": telemetry.get("memory_percent"),
            "disk_percent": telemetry.get("disk_percent"),
            "uptime_seconds": telemetry.get("uptime_seconds"),
        },
        "kiosk": {"state": kiosk.get("state"), "mode": kiosk.get("mode")},
        "m5core": {
            "pio_ready": ota_status.get("pio_available"),
            "network": m5core_net,
            "effective_target_host": effective_target_host,
            "device_health": device_health_resp,
        },
        "llm": {
            "model": ai_resp.get("model"),
            "route_tier": ai_resp.get("route_tier"),
            "latency_ms": ai_resp.get("latency_ms"),
        },
    }


def execute_approved_decision(
    workspace_root: Path,
    *,
    action_type: str,
    approved: bool,
    approval_id: str | None,
    rel_path: str | None = None,
    instruction: str | None = None,
    target_host: str | None = None,
) -> dict[str, Any]:
    """Execute a HITL-approved autonomous Jetson decision."""
    if not approved or not (approval_id or "").strip():
        raise HTTPException(
            status_code=403,
            detail={
                "code": "APPROVAL_REQUIRED",
                "message": "Human approval (approved=true + approval_id) is required before executing a Jetson decision.",
            },
        )

    aid = str(approval_id).strip()
    kind = (action_type or "").strip().lower()

    if kind == "recover_kiosk":
        result = recover_kiosk(workspace_root)
        return {
            "ok": result.get("state") == "running",
            "action_type": kind,
            "approval_id": aid,
            "result": result,
        }

    if kind == "firmware_rollback":
        result = rollback_firmware_patch(workspace_root, approved=True, approval_id=aid)
        return {"ok": True, "action_type": kind, "approval_id": aid, "result": result}

    if kind in {"firmware_codegen", "firmware_ota"}:
        should_flash = kind == "firmware_ota"
        resolved_host = (target_host or DEFAULT_M5CORE_HOST).strip() or DEFAULT_M5CORE_HOST
        if should_flash:
            net = check_m5core_reachable(resolved_host)
            if net.get("resolved_ip"):
                resolved_host = str(net["resolved_ip"])
            else:
                discovered_ip, _ = _discover_m5core_via_arp_hmac(workspace_root)
                if discovered_ip:
                    resolved_host = discovered_ip

        if rel_path and instruction and instruction.startswith(RESTORE_PREFIX):
            changes = {c["rel_path"]: c for c in changes_since_healthy(workspace_root)}
            change = changes.get(rel_path)
            if not change or restore_instruction(change["content"]) != instruction:
                raise HTTPException(
                    status_code=409,
                    detail={"code": "RESTORE_STALE", "message": "The source changed after approval. Run the diagnosis again."},
                )
            patch_res = apply_firmware_patch(
                workspace_root,
                rel_path=rel_path,
                new_content=change["content"],
                approved=True,
                approval_id=aid,
                verify_build=True,
                build_env="ota",
            )
            flash_res = flash_m5core_ota(
                workspace_root, target_host=resolved_host, env="ota", approved=True, approval_id=aid
            )
            result = {**patch_res, "applied": True, "flashed": True, "patch": patch_res, "flash": flash_res}
            return {"ok": True, "action_type": kind, "approval_id": aid, "result": result}

        if rel_path and instruction:
            result = generate_firmware_code_on_demand(
                workspace_root,
                rel_path=rel_path,
                instruction=instruction,
                mode="edit",
                apply=True,
                approved=True,
                approval_id=aid,
                verify_build=True,
                flash=should_flash,
                target_host=resolved_host if should_flash else None,
            )
            return {"ok": True, "action_type": kind, "approval_id": aid, "result": result}

        if should_flash:
            result = flash_m5core_ota(
                workspace_root,
                target_host=resolved_host,
                env="ota",
                approved=True,
                approval_id=aid,
            )
            return {"ok": True, "action_type": kind, "approval_id": aid, "result": result}

        raise HTTPException(
            status_code=400,
            detail={
                "code": "INVALID_DECISION_PAYLOAD",
                "message": "firmware_codegen requires rel_path and instruction.",
            },
        )

    raise HTTPException(
        status_code=400,
        detail={
            "code": "UNSUPPORTED_ACTION_TYPE",
            "message": f"Unsupported decision action_type: {action_type}",
        },
    )
