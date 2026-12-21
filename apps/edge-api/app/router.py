"""Hybrid router, local Ollama integration, and fenced-tool execution for ADesk edge nodes."""

from __future__ import annotations

import os
import re
import time
from pathlib import Path
from typing import Any

import httpx

from .actions import execute_action
from .guardrails import ActionBlockedError, ApprovalRequiredError, parse_and_validate_command
from .telemetry import collect_telemetry
from .workspace import list_workspace, read_workspace_file

DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"
DEFAULT_FAST_MODEL = "qwen2.5:1.5b"
DEFAULT_DEEP_MODEL = "qwen3.5:4b"

_FENCE_PATTERN = re.compile(r"```(run|read|list|patch|deploy)\s*\n(.*?)\n```", re.DOTALL | re.IGNORECASE)

_HEAVY_CLOUD_PATTERNS = re.compile(
    r"\b(architect|architecture|design|migrate|migration|security audit|incident postmortem|confluence|runbook|multi-step|refactor|code|código|codigo|firmware|m5core|ota|patch|parche|diff|generat[ei]|genera|write|escrib[ei]|update|actualiz[ae]|modif[iy]|modifica|cambia|edit|edita|fix|arregla|implement|implementa|compile|compila|flash|reflashea)\b",
    re.IGNORECASE,
)
_LOCAL_DEEP_PATTERNS = re.compile(
    r"\b(check|inspect|read|list|logs?|status|telemetry|disk|memory|cpu|gpu|git|files?|workspace|docker|service|diagnostic)\b",
    re.IGNORECASE,
)


def get_ollama_url() -> str:
    return (os.environ.get("ADESK_OLLAMA_URL", DEFAULT_OLLAMA_URL).strip() or DEFAULT_OLLAMA_URL).rstrip("/")


def list_ollama_models(ollama_url: str | None = None) -> list[dict[str, Any]]:
    base = (ollama_url or get_ollama_url()).rstrip("/")
    try:
        resp = httpx.get(f"{base}/api/tags", timeout=3.0)
        if resp.status_code != 200:
            return []
        data = resp.json()
        models = data.get("models")
        if not isinstance(models, list):
            return []
        out: list[dict[str, Any]] = []
        for item in models:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            details = item.get("details") if isinstance(item.get("details"), dict) else {}
            out.append(
                {
                    "name": str(item["name"]),
                    "size_mb": round(int(item.get("size", 0)) / (1024 * 1024), 1),
                    "parameter_size": details.get("parameter_size"),
                    "quantization": details.get("quantization_level"),
                }
            )
        return out
    except (httpx.HTTPError, ValueError):
        return []


def classify_route(message: str, requested_tier: str = "auto") -> dict[str, str]:
    tier = (requested_tier or "auto").strip().lower()
    if tier in {"local_fast", "local_deep", "cloud_fast", "cloud_heavy"}:
        return {"tier": tier, "reason": "manual"}

    cleaned = message.strip()
    if len(cleaned) <= 80 and not _LOCAL_DEEP_PATTERNS.search(cleaned) and not _HEAVY_CLOUD_PATTERNS.search(cleaned):
        return {"tier": "local_fast", "reason": "short_turn"}
    if _HEAVY_CLOUD_PATTERNS.search(cleaned) or len(cleaned) > 600:
        return {"tier": "cloud_heavy", "reason": "deep_synthesis"}
    if _LOCAL_DEEP_PATTERNS.search(cleaned):
        return {"tier": "local_deep", "reason": "board_inspection"}
    return {"tier": "cloud_fast", "reason": "general_reasoning"}


def parse_fenced_tools(text: str) -> list[dict[str, str]]:
    tools: list[dict[str, str]] = []
    for match in _FENCE_PATTERN.finditer(text):
        kind = match.group(1).strip().lower()
        body = match.group(2).strip()
        if body:
            tools.append({"kind": kind, "payload": body})
    return tools[:6]


def execute_fenced_tools(
    *,
    tools: list[dict[str, str]],
    workspace_root: Path,
    timeout_seconds: int,
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    tool_steps: list[dict[str, Any]] = []
    proposed_approvals: list[dict[str, str]] = []

    for tool in tools:
        kind = tool["kind"]
        payload = tool["payload"].splitlines()[0].strip()
        if kind == "list":
            try:
                res = list_workspace(workspace_root, payload or ".")
                names = [e["name"] for e in res.get("entries", [])[:25]]
                tool_steps.append({"tool": "list", "target": payload or ".", "status": "ok", "output": ", ".join(names)})
            except Exception as exc:
                tool_steps.append({"tool": "list", "target": payload, "status": "error", "output": str(exc)})
        elif kind == "read":
            try:
                res = read_workspace_file(workspace_root, payload, 16 * 1024)
                tool_steps.append({"tool": "read", "target": payload, "status": "ok", "output": res["content"][:1500]})
            except Exception as exc:
                tool_steps.append({"tool": "read", "target": payload, "status": "error", "output": str(exc)})
        elif kind in {"run", "patch", "deploy"}:
            action_type = "readonly" if kind == "run" else kind
            try:
                parse_and_validate_command(payload, action_type, False, None)
                out = execute_action(
                    workspace_root=workspace_root,
                    timeout_seconds=timeout_seconds,
                    action_type="readonly",
                    command=payload,
                    approved=False,
                    approval_id=None,
                )
                tool_steps.append(
                    {
                        "tool": kind,
                        "target": payload,
                        "status": "ok" if out["exit_code"] == 0 else "error",
                        "output": (out["stdout"] or out["stderr"])[:1500],
                    }
                )
            except ApprovalRequiredError:
                proposed_approvals.append(
                    {
                        "action_type": "shell" if kind == "run" else kind,
                        "command": payload,
                        "summary": f"Operator review required for {kind}: {payload[:120]}",
                    }
                )
                tool_steps.append(
                    {
                        "tool": kind,
                        "target": payload,
                        "status": "approval_required",
                        "output": "Queued for Human-in-the-Loop approval.",
                    }
                )
            except ActionBlockedError as exc:
                tool_steps.append({"tool": kind, "target": payload, "status": "blocked", "output": str(exc)})

    return tool_steps, proposed_approvals


def _pick_installed_model(tier: str, installed: list[dict[str, Any]], explicit_model: str | None) -> str:
    names = [m["name"] for m in installed]
    if explicit_model and explicit_model in names:
        return explicit_model
    preferred = DEFAULT_DEEP_MODEL if tier == "local_deep" else DEFAULT_FAST_MODEL
    if preferred in names:
        return preferred
    if names:
        return names[0]
    return preferred


def run_local_chat_turn(
    *,
    message: str,
    history: list[dict[str, str]],
    system_context: str,
    requested_tier: str,
    explicit_model: str | None,
    workspace_root: Path,
    timeout_seconds: int,
) -> dict[str, Any]:
    installed = list_ollama_models()
    model = _pick_installed_model(requested_tier, installed, explicit_model)
    ollama_url = get_ollama_url()
    live_tel = collect_telemetry(workspace_root)
    gpu_line = (
        f"GPU: {live_tel['gpu']['name']} ({live_tel['gpu']['vendor']})"
        if live_tel.get("gpu")
        else "GPU: none"
    )
    board_snapshot = (
        f"Observed Local Node Telemetry:\n"
        f"- Hostname: {live_tel['hostname']} ({live_tel['os']}, {live_tel['arch']})\n"
        f"- CPU: {live_tel['cpu_percent']}% | Uptime: {live_tel['uptime_seconds']}s\n"
        f"- Memory: {live_tel['memory_used_mb']} / {live_tel['memory_total_mb']} MB ({live_tel['memory_percent']}%)\n"
        f"- Disk: {live_tel['disk_used_gb']} / {live_tel['disk_total_gb']} GB ({live_tel['disk_percent']}%)\n"
        f"- {gpu_line}\n"
        f"- Workspace root: {live_tel['workspace_root']}"
    )

    sys_prompt = (
        "You are ADesk Edge Operator running on a paired hardware node. "
        "Always use the Observed Local Node Telemetry below; never emit placeholder brackets. "
        "Be concise and ground every statement in observed node state or tool results. "
        "If Access key status is missing, say clearly that the physical USB access key is absent "
        "and the board security posture is locked until it is reattached. "
        "Format replies in clean Markdown: short ## headings, bullet lists, **bold** metrics, "
        "and fenced code only for real command/log output. Avoid walls of prose. "
        "To inspect the node, emit fenced blocks ```list\n.\n```, ```read\npath\n```, or read-only ```run\ngit status\n```. "
        "For mutating commands, emit ```run\n<cmd>\n``` so the operator approval gate can review it.\n\n"
        f"{board_snapshot}\n\n"
        f"{system_context}".strip()
    )

    messages: list[dict[str, str]] = [{"role": "system", "content": sys_prompt}]
    for item in history[-10:]:
        role = item.get("role", "user")
        content = item.get("content", "")
        if role in {"user", "assistant"} and content:
            messages.append({"role": role, "content": content[:2000]})
    messages.append({"role": "user", "content": message})

    started = time.perf_counter()
    try:
        resp = httpx.post(
            f"{ollama_url}/api/chat",
            json={"model": model, "messages": messages, "stream": False},
            timeout=75.0,
        )
        resp.raise_for_status()
        first_reply = str(resp.json().get("message", {}).get("content", "")).strip()
    except (httpx.HTTPError, ValueError) as exc:
        raise RuntimeError(f"Local Ollama model '{model}' failed to respond: {exc}") from exc

    tools = parse_fenced_tools(first_reply)
    tool_steps, proposed_approvals = execute_fenced_tools(
        tools=tools,
        workspace_root=workspace_root,
        timeout_seconds=timeout_seconds,
    )

    final_reply = first_reply
    executed_obs = [s for s in tool_steps if s["status"] in {"ok", "error"}]
    if executed_obs:
        obs_summary = "\n".join(
            f"- [{s['tool']} {s['target']}] ({s['status']}): {s['output'][:800]}"
            for s in executed_obs
        )
        followup_messages = messages + [
            {"role": "assistant", "content": first_reply},
            {
                "role": "user",
                "content": f"Observed tool outputs from the edge node:\n{obs_summary}\nSummarize the real findings concisely.",
            },
        ]
        try:
            resp2 = httpx.post(
                f"{ollama_url}/api/chat",
                json={"model": model, "messages": followup_messages, "stream": False},
                timeout=75.0,
            )
            if resp2.status_code == 200:
                synthesized = str(resp2.json().get("message", {}).get("content", "")).strip()
                if synthesized:
                    final_reply = synthesized
        except (httpx.HTTPError, ValueError):
            pass

    latency_ms = int((time.perf_counter() - started) * 1000)
    return {
        "reply": final_reply,
        "route_tier": requested_tier if requested_tier in {"local_fast", "local_deep"} else "local_fast",
        "model": model,
        "latency_ms": latency_ms,
        "tool_steps": tool_steps,
        "proposed_approvals": proposed_approvals,
    }
