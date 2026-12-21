"""Outbound WebSocket daemon connecting an edge node to ADesk Cloud Relay."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import platform
import posixpath
import stat
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
import websockets

logger = logging.getLogger("adesk.node_agent")

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_ALLOWED_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"})
_FORWARDED_REQ_HEADERS = frozenset({"accept", "content-type", "x-request-id"})
_FORWARDED_RESP_HEADERS = frozenset({"content-type", "x-request-id", "cache-control"})
_STREAM_CHUNK_BYTES = 32 * 1024


def validate_local_api_url(url: str) -> str:
    """Ensure LOCAL_API_URL points strictly to a loopback interface."""
    cleaned = url.strip().rstrip("/")
    parsed = urlparse(cleaned)
    if parsed.scheme not in {"http", "https"}:
        raise ValueError(f"LOCAL_API_URL must use http or https, got {parsed.scheme!r}.")
    host = (parsed.hostname or "").lower()
    if host not in _LOOPBACK_HOSTS:
        raise ValueError(f"LOCAL_API_URL host {host!r} is forbidden; only loopback hosts allowed.")
    return cleaned


def validate_proxy_path(path: str) -> str:
    """Allow strictly /health or /api/* relative paths without traversal or schemes."""
    if not path or "\x00" in path or "\r" in path or "\n" in path:
        raise ValueError("Proxy path contains invalid control characters.")

    raw_path, sep, query = path.partition("?")
    if not raw_path.startswith("/") or raw_path.startswith("//") or "://" in raw_path:
        raise ValueError("Proxy path must be a relative single-origin path.")

    segments = raw_path.split("/")
    if ".." in segments or "." in segments:
        raise ValueError("Proxy path cannot contain traversal segments.")

    normalized = posixpath.normpath(raw_path)
    if normalized != "/health" and not normalized.startswith("/api/"):
        raise ValueError(f"Proxy path {normalized!r} is outside allowed /health and /api/ routes.")

    return f"{normalized}?{query}" if sep else normalized


def _error_frame(request_id: str, status: int, code: str, message: str) -> dict[str, Any]:
    return {
        "id": request_id,
        "status": status,
        "headers": {"content-type": "application/json"},
        "body": json.dumps(
            {
                "ok": False,
                "error": {"code": code, "message": message, "field": None, "retryable": status >= 500},
                "meta": {"request_id": request_id},
            }
        ),
    }


def _prepare_request(
    frame: dict[str, Any],
    local_api_url: str,
    operator_token: str | None,
) -> tuple[str, str, dict[str, str], bytes | None] | dict[str, Any]:
    request_id = str(frame.get("id") or "")
    method = str(frame.get("method") or "GET").upper()
    if method not in _ALLOWED_METHODS:
        return _error_frame(request_id, 405, "METHOD_NOT_ALLOWED", "HTTP method is not permitted.")

    raw_path = str(frame.get("path") or "")
    try:
        safe_path = validate_proxy_path(raw_path)
    except ValueError as exc:
        return _error_frame(request_id, 403, "FORBIDDEN_PROXY_PATH", str(exc))

    base_url = validate_local_api_url(local_api_url)
    incoming_headers = frame.get("headers")
    out_headers: dict[str, str] = {}
    if isinstance(incoming_headers, dict):
        for key, value in incoming_headers.items():
            lowered = str(key).lower()
            if lowered in _FORWARDED_REQ_HEADERS and isinstance(value, str):
                out_headers[lowered] = value

    if operator_token:
        out_headers["authorization"] = f"Bearer {operator_token}"

    body_val = frame.get("body")
    body_bytes = body_val.encode("utf-8") if isinstance(body_val, str) and body_val else None
    return method, f"{base_url}{safe_path}", out_headers, body_bytes


def wants_stream(frame: dict[str, Any]) -> bool:
    headers = frame.get("headers")
    if not isinstance(headers, dict):
        return False
    accept = next((str(v) for k, v in headers.items() if str(k).lower() == "accept"), "")
    return "text/event-stream" in accept.lower()


def _safe_response_headers(resp: httpx.Response) -> dict[str, str]:
    return {
        key.lower(): val
        for key, val in resp.headers.items()
        if key.lower() in _FORWARDED_RESP_HEADERS
    }


async def handle_proxy_frame(
    frame: dict[str, Any],
    client: httpx.AsyncClient,
    local_api_url: str,
    operator_token: str | None = None,
) -> dict[str, Any]:
    request_id = str(frame.get("id") or "")
    prepared = _prepare_request(frame, local_api_url, operator_token)
    if isinstance(prepared, dict):
        return prepared
    method, url, out_headers, body_bytes = prepared

    try:
        resp = await client.request(method, url, headers=out_headers, content=body_bytes)
    except httpx.HTTPError:
        return _error_frame(request_id, 502, "LOCAL_API_UNREACHABLE", "Local edge API failed to respond.")

    return {
        "id": request_id,
        "status": resp.status_code,
        "headers": _safe_response_headers(resp),
        "body": resp.text,
    }


async def stream_proxy_frame(
    frame: dict[str, Any],
    client: httpx.AsyncClient,
    local_api_url: str,
    operator_token: str | None,
    send: Any,
) -> None:
    request_id = str(frame.get("id") or "")
    prepared = _prepare_request(frame, local_api_url, operator_token)
    if isinstance(prepared, dict):
        await send(prepared)
        return
    method, url, out_headers, body_bytes = prepared

    try:
        async with client.stream(method, url, headers=out_headers, content=body_bytes) as resp:
            await send(
                {
                    "id": request_id,
                    "stream": True,
                    "status": resp.status_code,
                    "headers": _safe_response_headers(resp),
                }
            )
            async for chunk in resp.aiter_text(chunk_size=_STREAM_CHUNK_BYTES):
                if chunk:
                    await send({"id": request_id, "chunk": chunk})
            await send({"id": request_id, "end": True})
    except httpx.HTTPError:
        await send({"id": request_id, "end": True, "error": "Local edge API stream failed."})


def _to_ws_url(relay_url: str) -> str:
    cleaned = relay_url.strip().rstrip("/")
    parsed = urlparse(cleaned)
    if parsed.scheme == "https":
        scheme = "wss"
    elif parsed.scheme == "http":
        scheme = "ws"
    elif parsed.scheme in {"ws", "wss"}:
        scheme = parsed.scheme
    else:
        raise ValueError(f"Unsupported ADESK_RELAY_URL scheme: {parsed.scheme!r}")
    return f"{scheme}://{parsed.netloc}{parsed.path}/ws/node"


def save_credentials(creds_path: Path, node_id: str, node_token: str, site_id: str, name: str) -> None:
    creds_path.parent.mkdir(parents=True, exist_ok=True)
    creds_path.write_text(
        json.dumps(
            {
                "node_id": node_id,
                "node_token": node_token,
                "site_id": site_id,
                "name": name,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    try:
        os.chmod(creds_path, stat.S_IRUSR | stat.S_IWUSR)
    except OSError:
        pass


def claim_pairing_code(relay_url: str, code: str, creds_path: Path, name: str | None = None) -> dict[str, Any]:
    endpoint = f"{relay_url.strip().rstrip('/')}/api/v1/nodes/pair/claim"
    payload = {
        "code": code.strip().upper(),
        "name": name or platform.node() or "adesk-edge",
        "platform": f"{platform.system()} {platform.release()}",
        "arch": platform.machine() or "unknown",
    }
    resp = httpx.post(endpoint, json=payload, timeout=15.0)
    resp.raise_for_status()
    body = resp.json()
    if not body.get("ok"):
        raise RuntimeError(body.get("error", {}).get("message", "Pairing failed."))
    data = body["data"]
    save_credentials(creds_path, data["node_id"], data["node_token"], data["site_id"], data["name"])
    return data


async def answer_proxy_frame(
    frame: dict[str, Any],
    client: httpx.AsyncClient,
    local_api_url: str,
    operator_token: str | None,
    send: Any,
) -> None:
    """Run one proxied request to the end, so a slow one never holds back the others."""
    try:
        if wants_stream(frame):
            await stream_proxy_frame(frame, client, local_api_url, operator_token, send)
        else:
            await send(await handle_proxy_frame(frame, client, local_api_url, operator_token))
    except websockets.exceptions.ConnectionClosed:
        logger.warning("The relay connection closed before a reply was sent.")


async def run_agent(
    relay_url: str,
    node_id: str,
    node_token: str,
    local_api_url: str,
    operator_token: str | None,
) -> None:
    validate_local_api_url(local_api_url)
    ws_url = _to_ws_url(relay_url)
    backoff = 1.0
    # asyncio keeps only weak references to tasks, so running ones are held here.
    running: set[asyncio.Task[None]] = set()

    async with httpx.AsyncClient(timeout=175.0) as http_client:
        while True:
            try:
                async with websockets.connect(
                    ws_url,
                    additional_headers={
                        "X-Node-Id": node_id,
                        "X-Node-Token": node_token,
                    },
                    ping_interval=20,
                    ping_timeout=20,
                ) as ws:
                    logger.info("Connected to ADesk relay as %s", node_id)
                    backoff = 1.0

                    async def send_frame(frame: dict[str, Any]) -> None:
                        await ws.send(json.dumps(frame))

                    async for raw in ws:
                        if not isinstance(raw, str):
                            continue
                        try:
                            frame = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(frame, dict):
                            continue

                        task = asyncio.create_task(
                            answer_proxy_frame(frame, http_client, local_api_url, operator_token, send_frame)
                        )
                        running.add(task)
                        task.add_done_callback(running.discard)
            except Exception as exc:
                logger.warning("Relay connection dropped (%s); reconnecting in %.1fs", exc, backoff)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2.0, 30.0)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    parser = argparse.ArgumentParser(description="ADesk outbound edge node agent")
    parser.add_argument("--pair", help="Claim a one-time pairing code issued by ADesk Forge.")
    parser.add_argument("--name", help="Optional display name for this edge node.")
    parser.add_argument(
        "--creds-file",
        default=os.environ.get("ADESK_CREDS_FILE", str(Path.home() / ".adesk" / "node.json")),
        help="Path to store paired node credentials.",
    )
    args = parser.parse_args()

    relay_url = os.environ.get("ADESK_RELAY_URL", "").strip()
    if not relay_url:
        raise SystemExit("ADESK_RELAY_URL environment variable is required.")

    creds_path = Path(args.creds_file)
    if args.pair:
        data = claim_pairing_code(relay_url, args.pair, creds_path, name=args.name)
        print(f"Paired node {data['node_id']} ({data['name']}) for site {data['site_id']}.")
        return

    node_id = os.environ.get("ADESK_NODE_ID", "").strip()
    node_token = os.environ.get("ADESK_NODE_TOKEN", "").strip()
    if (not node_id or not node_token) and creds_path.exists():
        stored = json.loads(creds_path.read_text(encoding="utf-8"))
        node_id = stored.get("node_id", "")
        node_token = stored.get("node_token", "")

    if not node_id or not node_token:
        raise SystemExit("Node credentials missing. Run with --pair <CODE> or set ADESK_NODE_ID / ADESK_NODE_TOKEN.")

    local_api_url = os.environ.get("ADESK_LOCAL_API_URL", "http://127.0.0.1:8000")
    operator_token = os.environ.get("ADESK_LOCAL_TOKEN", "").strip() or None
    asyncio.run(run_agent(relay_url, node_id, node_token, local_api_url, operator_token))


if __name__ == "__main__":
    main()
