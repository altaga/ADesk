"""Action execution engine for ADesk edge nodes."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from .guardrails import ActionBlockedError, ApprovalRequiredError, parse_and_validate_command


def execute_action(
    *,
    workspace_root: Path,
    timeout_seconds: int,
    action_type: str,
    command: str,
    approved: bool,
    approval_id: str | None,
) -> dict[str, Any]:
    try:
        argv = parse_and_validate_command(command, action_type, approved, approval_id)
    except ActionBlockedError as exc:
        raise HTTPException(
            status_code=403,
            detail={"code": "ACTION_BLOCKED", "message": str(exc)},
        ) from exc
    except ApprovalRequiredError as exc:
        raise HTTPException(
            status_code=403,
            detail={"code": "APPROVAL_REQUIRED", "message": str(exc)},
        ) from exc

    try:
        proc = subprocess.run(
            argv,
            cwd=str(workspace_root),
            capture_output=True,
            text=True,
            timeout=timeout_seconds,
            shell=False,
            check=False,
        )
    except FileNotFoundError as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "COMMAND_NOT_FOUND", "message": f"Executable {argv[0]!r} not found on node."},
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(
            status_code=504,
            detail={"code": "COMMAND_TIMEOUT", "message": "Command timed out on edge node."},
        ) from exc

    return {
        "exit_code": proc.returncode,
        "stdout": proc.stdout[:12000],
        "stderr": proc.stderr[:4000],
        "approval_id": approval_id,
    }
