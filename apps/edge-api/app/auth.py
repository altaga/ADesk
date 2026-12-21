"""Fail-closed bearer authentication for loopback Edge API."""

from __future__ import annotations

import hmac
from fastapi import Depends, Header, HTTPException

from .config import EdgeConfig, load_config


def require_operator_token(
    authorization: str | None = Header(default=None),
    config: EdgeConfig = Depends(load_config),
) -> str:
    if not config.local_token or len(config.local_token) < 16:
        raise HTTPException(
            status_code=503,
            detail={"code": "TOKEN_UNCONFIGURED", "message": "Edge operator token is not configured."},
        )

    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(
            status_code=401,
            detail={"code": "UNAUTHORIZED", "message": "Missing bearer token."},
        )

    presented = authorization[7:].strip()
    if not hmac.compare_digest(presented.encode("utf-8"), config.local_token.encode("utf-8")):
        raise HTTPException(
            status_code=401,
            detail={"code": "UNAUTHORIZED", "message": "Invalid bearer token."},
        )
    return presented
