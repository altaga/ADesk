"""Cloud-only LLM client for on-demand code generation.

Calls the ADesk relay's HMAC-authenticated `POST /api/v1/ai/complete` route, which runs
Cloudflare Workers AI on the cloud_heavy tier. Signing mirrors apps/cloud/src/crypto.ts:
canonical = METHOD\\nPATH\\nTIMESTAMP\\nNONCE\\nSITE_ID\\nACTOR\\nSHA256(BODY), HMAC-SHA256 hex.
Fail-closed: any missing config or upstream error raises; there is no local-model fallback.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import time
from pathlib import Path
from typing import Any

import httpx
from fastapi import HTTPException

CLOUD_TIER = "cloud_heavy"
ROUTE_PATH = "/api/v1/ai/complete"
ACTOR = "edge-codegen"
_SITE_RE = re.compile(r"^[A-Za-z0-9._:-]{4,128}$")
_NONCE_RE = re.compile(r"^[A-Za-z0-9_-]{12,128}$")
_MAX_BODY_BYTES = 64 * 1024
# The relay applies the same cap to the cloud_heavy system prompt.
_MAX_SYSTEM_CHARS = 12000


def _unavailable(code: str, message: str) -> HTTPException:
    return HTTPException(status_code=503, detail={"code": code, "message": message})


def _relay_url() -> str:
    url = os.environ.get("ADESK_RELAY_URL", "").strip().rstrip("/")
    if not url.startswith("https://"):
        raise _unavailable("RELAY_NOT_CONFIGURED", "ADESK_RELAY_URL must be an https:// relay origin.")
    return url


def _bridge_secret() -> str:
    secret = os.environ.get("ADESK_BRIDGE_SECRET", "").strip()
    if len(secret) < 16:
        raise _unavailable("BRIDGE_SECRET_MISSING", "ADESK_BRIDGE_SECRET is not configured on this node.")
    return secret


def _site_id() -> str:
    creds_path = Path(
        os.environ.get("ADESK_CREDS_FILE", "").strip() or Path.home() / ".adesk" / "node.json"
    )
    try:
        site_id = str(json.loads(creds_path.read_text(encoding="utf-8")).get("site_id", "")).strip()
    except (OSError, ValueError) as exc:
        raise _unavailable("NODE_IDENTITY_MISSING", "Node credentials file is missing or unreadable.") from exc
    if not _SITE_RE.match(site_id):
        raise _unavailable("NODE_IDENTITY_MISSING", "Node site_id is missing or malformed.")
    return site_id


def sign_bridge_request(
    *,
    method: str,
    path: str,
    timestamp: str,
    nonce: str,
    site_id: str,
    actor: str,
    body: bytes,
    secret: str,
) -> str:
    body_hash = hashlib.sha256(body).hexdigest()
    canonical = f"{method.upper()}\n{path}\n{timestamp}\n{nonce}\n{site_id}\n{actor}\n{body_hash}"
    return hmac.new(secret.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest()


def cloud_complete(system: str, messages: list[dict[str, str]], timeout_seconds: float = 120.0) -> dict[str, Any]:
    """Run one cloud_heavy completion. Returns {content, model, route_tier, latency_ms}."""
    relay = _relay_url()
    secret = _bridge_secret()
    site_id = _site_id()

    payload = {"tier": CLOUD_TIER, "system": system[:_MAX_SYSTEM_CHARS], "messages": messages[-12:]}
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    if len(body) > _MAX_BODY_BYTES:
        raise HTTPException(status_code=413, detail={"code": "CODEGEN_PROMPT_TOO_LARGE", "message": "Prompt exceeds 64 KB."})

    timestamp = str(int(time.time()))
    nonce = secrets.token_urlsafe(18)
    signature = sign_bridge_request(
        method="POST",
        path=ROUTE_PATH,
        timestamp=timestamp,
        nonce=nonce,
        site_id=site_id,
        actor=ACTOR,
        body=body,
        secret=secret,
    )

    try:
        resp = httpx.post(
            f"{relay}{ROUTE_PATH}",
            content=body,
            headers={
                "Content-Type": "application/json",
                "x-adesk-timestamp": timestamp,
                "x-adesk-nonce": nonce,
                "x-adesk-signature": signature,
                "x-adesk-site-id": site_id,
                "x-adesk-actor": ACTOR,
            },
            timeout=timeout_seconds,
        )
    except httpx.HTTPError as exc:
        raise _unavailable("CLOUD_AI_UNREACHABLE", "Cloud relay is unreachable from this node.") from exc

    if resp.status_code != 200:
        raise HTTPException(
            status_code=502,
            detail={"code": "CLOUD_AI_ERROR", "message": f"Cloud AI returned HTTP {resp.status_code}."},
        )

    try:
        raw = resp.json()
    except ValueError as exc:
        raise HTTPException(status_code=502, detail={"code": "CLOUD_AI_BAD_RESPONSE", "message": "Invalid JSON from cloud AI."}) from exc

    data = raw.get("data", raw) if isinstance(raw, dict) else {}
    content = data.get("content") if isinstance(data, dict) else None
    if not isinstance(content, str) or not content.strip():
        raise HTTPException(status_code=502, detail={"code": "CLOUD_AI_EMPTY", "message": "Cloud AI returned no content."})

    return {
        "content": content,
        "model": str(data.get("model", "unknown")),
        "route_tier": str(data.get("route_tier", CLOUD_TIER)),
        "latency_ms": int(data.get("latency_ms", 0) or 0),
    }
