"""Path-safe workspace listing and file reader for ADesk edge nodes."""

from __future__ import annotations

from pathlib import Path, PurePath
from typing import Any

from fastapi import HTTPException

# Matched case-insensitively against every component of a path, so a sensitive file stays
# hidden at any depth and everything under a sensitive directory stays hidden too.
_DENIED_NAMES = frozenset(
    {
        ".git",
        ".venv",
        "venv",
        "__pycache__",
        "node_modules",
        # Device and service secrets: Wi-Fi, device secret, AWS IoT key, OTA password, relay secrets.
        "secrets.h",
        "roots.h",
        "secrets.env",
        ".dev.vars",
        # SSH private keys have no extension.
        "id_rsa",
        "id_dsa",
        "id_ecdsa",
        "id_ed25519",
    }
)
# Private keys and keystores, plus `*.env` files such as `secrets.env` or `prod.env`.
_DENIED_SUFFIXES = (".key", ".pem", ".pfx", ".p12", ".p8", ".ppk", ".jks", ".keystore", ".env")
# `.env`, `.env.*` and `.envrc` are denied; only the placeholder template stays readable.
_ENV_TEMPLATE = ".env.example"


def is_sensitive_name(name: str) -> bool:
    lower = name.lower()
    if lower in _DENIED_NAMES:
        return True
    if lower.startswith(".env"):
        return lower != _ENV_TEMPLATE
    return lower.endswith(_DENIED_SUFFIXES)


def is_sensitive_path(rel_path: PurePath) -> bool:
    """True when any component of a workspace-relative path names a secret or a hidden directory."""
    return any(is_sensitive_name(part) for part in rel_path.parts)


def resolve_safe_path(workspace_root: Path, requested: str) -> Path:
    cleaned = (requested or ".").strip()
    if "\x00" in cleaned:
        raise HTTPException(status_code=400, detail={"code": "INVALID_PATH", "message": "Invalid path."})

    candidate = (workspace_root / cleaned).resolve()
    try:
        rel = candidate.relative_to(workspace_root)
    except ValueError as exc:
        raise HTTPException(
            status_code=403,
            detail={"code": "FORBIDDEN_PATH", "message": "Path escapes workspace root."},
        ) from exc

    # Checked on the resolved path, before any existence check: a symlink to a secret is refused,
    # and a missing secret answers the same 403 as a present one.
    if is_sensitive_path(rel):
        raise HTTPException(
            status_code=403,
            detail={"code": "FORBIDDEN_PATH", "message": "Access to sensitive path is denied."},
        )
    return candidate


def list_workspace(workspace_root: Path, rel_dir: str = ".") -> dict[str, Any]:
    target = resolve_safe_path(workspace_root, rel_dir)
    if not target.exists() or not target.is_dir():
        raise HTTPException(status_code=404, detail={"code": "NOT_FOUND", "message": "Directory not found."})

    entries: list[dict[str, Any]] = []
    for child in sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))[:200]:
        rel = child.relative_to(workspace_root)
        if is_sensitive_path(rel):
            continue
        entries.append(
            {
                "name": child.name,
                "path": str(rel).replace("\\", "/"),
                "type": "dir" if child.is_dir() else "file",
                "size": child.stat().st_size if child.is_file() else None,
            }
        )
    return {"root": str(workspace_root), "path": rel_dir or ".", "entries": entries}


def read_workspace_file(workspace_root: Path, rel_file: str, max_bytes: int) -> dict[str, Any]:
    if not rel_file or rel_file.strip() in {".", ".."}:
        raise HTTPException(status_code=400, detail={"code": "INVALID_PATH", "message": "File path required."})

    target = resolve_safe_path(workspace_root, rel_file)
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail={"code": "NOT_FOUND", "message": "File not found."})

    raw = target.read_bytes()[: max_bytes + 1]
    truncated = len(raw) > max_bytes
    content = raw[:max_bytes].decode("utf-8", errors="replace")
    rel = str(target.relative_to(workspace_root)).replace("\\", "/")
    return {"path": rel, "truncated": truncated, "content": content}
