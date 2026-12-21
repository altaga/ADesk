"""FastAPI edge node service for ADesk."""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from fastapi import Depends, FastAPI, HTTPException, Query
from pydantic import BaseModel, Field

from .actions import execute_action
from .agent import analyze_and_decide, execute_approved_decision, fetch_m5core_health
from .auth import require_operator_token
from .config import EdgeConfig, load_config
from .firmware_patch import (
    apply_firmware_patch,
    generate_firmware_code_on_demand,
    rollback_firmware_patch,
)
from .forensics import (
    capture_integrity_baseline,
    capture_integrity_baseline_if_missing,
    run_board_forensics,
)
from .kiosk import observe_kiosk, recover_kiosk, start_kiosk, stop_kiosk
from .ota import build_m5core_firmware, flash_m5core_ota, get_ota_status
from .router import (
    classify_route,
    execute_fenced_tools,
    list_ollama_models,
    parse_fenced_tools,
    run_local_chat_turn,
)
from .telemetry import collect_telemetry
from .usb_monitor import get_usb_monitor_status, reset_usb_baseline
from .watchdog import get_watchdog_status, run_watchdog_tick, start_watchdog, stop_watchdog
from .workspace import list_workspace, read_workspace_file


@asynccontextmanager
async def _lifespan(_app: FastAPI) -> AsyncIterator[None]:
    cfg = load_config()
    try:
        capture_integrity_baseline_if_missing(cfg.workspace_root)
    except Exception:
        pass
    start_watchdog(cfg.workspace_root, cfg.node_name)
    try:
        yield
    finally:
        stop_watchdog()


app = FastAPI(title="ADesk Edge API", version="0.2.0", lifespan=_lifespan)


class ExecuteActionRequest(BaseModel):
    action_type: str = Field(default="readonly", pattern="^(readonly|shell|patch|deploy)$")
    command: str = Field(min_length=1, max_length=2048)
    approved: bool = False
    approval_id: str | None = Field(default=None, max_length=64)


class ChatMessageInput(BaseModel):
    role: str = Field(pattern="^(user|assistant)$")
    content: str = Field(min_length=1, max_length=4000)


class LocalChatTurnRequest(BaseModel):
    message: str = Field(min_length=1, max_length=4000)
    history: list[ChatMessageInput] = Field(default_factory=list, max_length=20)
    system_context: str = Field(default="", max_length=4000)
    route_tier: str = Field(default="auto", pattern="^(auto|local_fast|local_deep)$")
    model: str | None = Field(default=None, max_length=128)


class FencedToolsRequest(BaseModel):
    text: str = Field(min_length=1, max_length=12000)


@app.get("/health")
def health(config: EdgeConfig = Depends(load_config)) -> dict[str, Any]:
    return {
        "ok": True,
        "service": "adesk-edge-api",
        "node_name": config.node_name,
    }


@app.get("/api/telemetry")
def telemetry(
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {"ok": True, "data": collect_telemetry(config.workspace_root)}


@app.get("/api/ollama/models")
def ollama_models(_token: str = Depends(require_operator_token)) -> dict[str, Any]:
    return {"ok": True, "data": {"models": list_ollama_models()}}


@app.post("/api/router/decide")
def router_decide(
    body: LocalChatTurnRequest,
    _token: str = Depends(require_operator_token),
) -> dict[str, Any]:
    return {"ok": True, "data": classify_route(body.message, body.route_tier)}


@app.post("/api/chat/turn")
def chat_turn(
    body: LocalChatTurnRequest,
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    decision = classify_route(body.message, body.route_tier)
    tier = decision["tier"]
    if not tier.startswith("local"):
        tier = "local_fast"
    try:
        result = run_local_chat_turn(
            message=body.message,
            history=[{"role": h.role, "content": h.content} for h in body.history],
            system_context=body.system_context,
            requested_tier=tier,
            explicit_model=body.model,
            workspace_root=config.workspace_root,
            timeout_seconds=config.command_timeout_seconds,
        )
        return {"ok": True, "data": result}
    except RuntimeError as exc:
        raise HTTPException(
            status_code=503,
            detail={"code": "LOCAL_MODEL_UNAVAILABLE", "message": str(exc)},
        ) from exc


@app.post("/api/tools/parse-and-run")
def tools_parse_and_run(
    body: FencedToolsRequest,
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    tools = parse_fenced_tools(body.text)
    tool_steps, proposed_approvals = execute_fenced_tools(
        tools=tools,
        workspace_root=config.workspace_root,
        timeout_seconds=config.command_timeout_seconds,
    )
    return {"ok": True, "data": {"tool_steps": tool_steps, "proposed_approvals": proposed_approvals}}


@app.get("/api/workspace/list")
def workspace_list(
    path: str = Query(default="."),
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {"ok": True, "data": list_workspace(config.workspace_root, path)}


@app.get("/api/workspace/file")
def workspace_file(
    path: str = Query(..., min_length=1),
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {
        "ok": True,
        "data": read_workspace_file(config.workspace_root, path, config.max_file_bytes),
    }


@app.post("/api/actions/execute")
def actions_execute(
    body: ExecuteActionRequest,
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    result = execute_action(
        workspace_root=config.workspace_root,
        timeout_seconds=config.command_timeout_seconds,
        action_type=body.action_type,
        command=body.command,
        approved=body.approved,
        approval_id=body.approval_id,
    )
    return {"ok": True, "data": result}


# ─── Demo kiosk fault injection & recovery ───────────────────────────────────
# Process-backed kiosk: fault kills a real child process; recover respawns it;
# status inspects live PID + heartbeat under <workspace>/.adesk/.


class KioskFaultRequest(BaseModel):
    mode: str = Field(pattern="^(service_stopped|bad_config|connectivity)$")


@app.on_event("startup")
def _ensure_kiosk_running() -> None:
    try:
        config = load_config()
        start_kiosk(config.workspace_root, mode="nominal")
    except Exception:
        # Edge API must still boot even if kiosk spawn fails.
        pass


@app.get("/api/demo/kiosk/status")
def demo_kiosk_status(
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    """Return live process-backed kiosk status (PID + heartbeat)."""
    return {"ok": True, "data": observe_kiosk(config.workspace_root)}


@app.post("/api/demo/kiosk/fault")
def demo_kiosk_fault(
    body: KioskFaultRequest,
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    """Kill the real kiosk process and record the fault mode."""
    state = stop_kiosk(config.workspace_root, mode=body.mode)
    return {"ok": True, "data": state}


@app.post("/api/demo/kiosk/recover")
def demo_kiosk_recover(
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    """Respawn the kiosk process after an authorized recovery."""
    return {"ok": True, "data": recover_kiosk(config.workspace_root)}


# ─── M5Stack Core2 firmware build & ArduinoOTA push ──────────────────────────
# Compiles firmware/m5core on the edge node with PlatformIO and pushes over LAN
# via espota (port 3232, auth from include/secrets.h). Flash is HITL-gated.


class M5CoreBuildRequest(BaseModel):
    env: str = Field(default="m5stack-core2", pattern="^(m5stack-core2|ota|caja-digital)$")


class M5CoreFlashRequest(BaseModel):
    target_host: str = Field(default="caja-pasele.local", min_length=3, max_length=128)
    env: str = Field(default="ota", pattern="^(ota)$")
    approved: bool = False
    approval_id: str | None = Field(default=None, max_length=64)


@app.get("/api/ota/m5core/status")
def ota_m5core_status(
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {"ok": True, "data": get_ota_status(config.workspace_root)}


@app.get("/api/ota/m5core/health")
def ota_m5core_health(
    host: str = Query(default="caja-pasele.local", min_length=3, max_length=128),
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {"ok": True, "data": fetch_m5core_health(config.workspace_root, host=host)}


@app.post("/api/ota/m5core/build")
def ota_m5core_build(
    body: M5CoreBuildRequest,
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {"ok": True, "data": build_m5core_firmware(config.workspace_root, env=body.env)}


@app.post("/api/ota/m5core/flash")
def ota_m5core_flash(
    body: M5CoreFlashRequest,
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {
        "ok": True,
        "data": flash_m5core_ota(
            config.workspace_root,
            target_host=body.target_host,
            env=body.env,
            approved=body.approved,
            approval_id=body.approval_id,
        ),
    }


class M5CoreCodegenRequest(BaseModel):
    rel_path: str = Field(min_length=3, max_length=128)
    instruction: str = Field(min_length=3, max_length=2000)
    mode: str = Field(default="edit", pattern="^(edit|full)$")
    apply: bool = False
    approved: bool = False
    approval_id: str | None = Field(default=None, max_length=64)
    verify_build: bool = True
    flash: bool = False
    target_host: str | None = Field(default=None, max_length=128)


class M5CorePatchRequest(BaseModel):
    rel_path: str = Field(min_length=3, max_length=128)
    content: str = Field(min_length=1, max_length=131072)
    approved: bool = False
    approval_id: str | None = Field(default=None, max_length=64)
    verify_build: bool = True
    build_env: str = Field(default="ota", pattern="^(m5stack-core2|ota|caja-digital)$")


class M5CoreRollbackRequest(BaseModel):
    approved: bool = False
    approval_id: str | None = Field(default=None, max_length=64)


@app.post("/api/ota/m5core/codegen")
def ota_m5core_codegen(
    body: M5CoreCodegenRequest,
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {
        "ok": True,
        "data": generate_firmware_code_on_demand(
            config.workspace_root,
            rel_path=body.rel_path,
            instruction=body.instruction,
            mode=body.mode,
            apply=body.apply,
            approved=body.approved,
            approval_id=body.approval_id,
            verify_build=body.verify_build,
            flash=body.flash,
            target_host=body.target_host,
        ),
    }


@app.post("/api/ota/m5core/patch")
def ota_m5core_patch(
    body: M5CorePatchRequest,
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {
        "ok": True,
        "data": apply_firmware_patch(
            config.workspace_root,
            rel_path=body.rel_path,
            new_content=body.content,
            approved=body.approved,
            approval_id=body.approval_id,
            verify_build=body.verify_build,
            build_env=body.build_env,
        ),
    }


@app.post("/api/ota/m5core/rollback")
def ota_m5core_rollback(
    body: M5CoreRollbackRequest,
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {
        "ok": True,
        "data": rollback_firmware_patch(
            config.workspace_root,
            approved=body.approved,
            approval_id=body.approval_id,
        ),
    }


# ─── Autonomous Jetson code analysis & decision engine ───────────────────────


class AgentAnalyzeRequest(BaseModel):
    issue_key: str | None = Field(default=None, max_length=64)
    summary: str = Field(default="", max_length=1000)
    description: str = Field(default="", max_length=8000)
    user_prompt: str = Field(default="", max_length=4000)
    runbooks: list[dict[str, Any]] = Field(default_factory=list, max_length=6)
    target_host: str | None = Field(default=None, max_length=128)
    preview_codegen: bool = True


class AgentExecuteDecisionRequest(BaseModel):
    action_type: str = Field(
        pattern="^(firmware_ota|firmware_codegen|firmware_rollback|recover_kiosk)$"
    )
    approved: bool = False
    approval_id: str | None = Field(default=None, max_length=64)
    rel_path: str | None = Field(default=None, max_length=128)
    instruction: str | None = Field(default=None, max_length=2000)
    target_host: str | None = Field(default=None, max_length=128)


@app.post("/api/agent/analyze")
def agent_analyze(
    body: AgentAnalyzeRequest,
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {
        "ok": True,
        "data": analyze_and_decide(
            config.workspace_root,
            issue_key=body.issue_key,
            summary=body.summary,
            description=body.description,
            user_prompt=body.user_prompt,
            runbooks=body.runbooks,
            target_host=body.target_host,
            preview_codegen=body.preview_codegen,
        ),
    }


@app.post("/api/agent/execute-decision")
def agent_execute_decision(
    body: AgentExecuteDecisionRequest,
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {
        "ok": True,
        "data": execute_approved_decision(
            config.workspace_root,
            action_type=body.action_type,
            approved=body.approved,
            approval_id=body.approval_id,
            rel_path=body.rel_path,
            instruction=body.instruction,
            target_host=body.target_host,
        ),
    }


@app.get("/api/watchdog/status")
def watchdog_status(
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {"ok": True, "data": get_watchdog_status(config.workspace_root)}


@app.post("/api/watchdog/check-now")
def watchdog_check_now(
    force_report: bool = Query(default=False),
    target_host: str = Query(default="caja-pasele.local", max_length=128),
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {
        "ok": True,
        "data": run_watchdog_tick(
            config.workspace_root,
            node_name=config.node_name,
            target_host=target_host,
            force_report=force_report,
        ),
    }


@app.get("/api/watchdog/usb")
def watchdog_usb_status(
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {"ok": True, "data": get_usb_monitor_status(config.workspace_root)}


@app.post("/api/watchdog/usb/reset-baseline")
def watchdog_usb_reset_baseline(
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {"ok": True, "data": reset_usb_baseline(config.workspace_root)}


@app.get("/api/security/forensics")
def security_forensics(
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {"ok": True, "data": run_board_forensics(config.workspace_root)}


@app.post("/api/security/baseline/reset")
def security_baseline_reset(
    _token: str = Depends(require_operator_token),
    config: EdgeConfig = Depends(load_config),
) -> dict[str, Any]:
    return {"ok": True, "data": capture_integrity_baseline(config.workspace_root)}

