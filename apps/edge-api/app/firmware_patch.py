"""On-demand AI firmware code generation, safe patching, compile verification, and rollback."""

from __future__ import annotations

import difflib
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from .cloud_ai import cloud_complete
from .forensics import refresh_firmware_integrity_baseline
from .ota import build_m5core_firmware, flash_m5core_ota

ALLOWED_DIRS = frozenset({"src", "include"})
ALLOWED_EXTS = frozenset({".cpp", ".h", ".hpp"})
FORBIDDEN_NAMES = frozenset({"secrets.h", "secrets.h.example", "roots.h"})
MAX_SOURCE_BYTES = 128 * 1024

_CODE_FENCE_RE = re.compile(r"```(?:cpp|c\+\+|c|h|arduino)?\s*\n([\s\S]*?)\n```", re.IGNORECASE)


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _project_dir(workspace_root: Path) -> Path:
    return (workspace_root / "firmware" / "m5core").resolve()


def _backup_dir(workspace_root: Path) -> Path:
    d = workspace_root / ".adesk" / "firmware-backups"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _last_backup_meta(workspace_root: Path) -> Path:
    return _backup_dir(workspace_root) / "last-backup.json"


def list_firmware_sources(workspace_root: Path) -> list[str]:
    """Return sorted relative paths of editable M5Core source/header files."""
    project = _project_dir(workspace_root)
    if not project.is_dir():
        return []
    files: list[str] = []
    for folder in sorted(ALLOWED_DIRS):
        base = project / folder
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*")):
            if not path.is_file():
                continue
            if path.name.lower() in FORBIDDEN_NAMES:
                continue
            if path.suffix.lower() not in ALLOWED_EXTS:
                continue
            rel = path.relative_to(project).as_posix()
            files.append(rel)
    return files


def resolve_editable_firmware_file(workspace_root: Path, rel_path: str) -> tuple[Path, str]:
    """Resolve and strictly validate an editable M5Core source/header file."""
    cleaned = (rel_path or "").strip().replace("\\", "/").lstrip("/")
    if not cleaned or "\x00" in cleaned or ".." in cleaned.split("/"):
        raise HTTPException(
            status_code=400,
            detail={"code": "INVALID_FIRMWARE_PATH", "message": "Invalid firmware file path."},
        )

    parts = Path(cleaned).parts
    if len(parts) < 2 or parts[0] not in ALLOWED_DIRS:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "FIRMWARE_PATH_FORBIDDEN",
                "message": "Only files inside firmware/m5core/src/ or include/ may be edited.",
            },
        )

    filename = parts[-1]
    if filename.lower() in FORBIDDEN_NAMES or Path(filename).suffix.lower() not in ALLOWED_EXTS:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "FIRMWARE_FILE_FORBIDDEN",
                "message": f"Editing '{filename}' is not allowed (only .cpp/.h/.hpp; secrets/roots blocked).",
            },
        )

    project = _project_dir(workspace_root)
    candidate = (project / cleaned).resolve()
    try:
        candidate.relative_to(project)
    except ValueError as exc:
        raise HTTPException(
            status_code=403,
            detail={"code": "FIRMWARE_PATH_ESCAPE", "message": "Path escapes firmware/m5core."},
        ) from exc

    if not candidate.is_file():
        raise HTTPException(
            status_code=404,
            detail={"code": "FIRMWARE_FILE_NOT_FOUND", "message": f"File not found: {cleaned}"},
        )

    return candidate, cleaned


def _unified_diff(rel_path: str, old_text: str, new_text: str) -> str:
    diff_lines = list(
        difflib.unified_diff(
            old_text.splitlines(keepends=True),
            new_text.splitlines(keepends=True),
            fromfile=f"a/{rel_path}",
            tofile=f"b/{rel_path}",
            n=3,
        )
    )
    return "".join(diff_lines)


MAX_LINE_REDUCTION = 0.8  # proposed file must keep at least 80% of the original lines (files >= 20 lines)

_SEARCH_REPLACE_RE = re.compile(
    r"<{5,9}\s*SEARCH[ \t]*\r?\n(.*?)\r?\n={5,9}[ \t]*\r?\n(.*?)\r?\n>{5,9}\s*REPLACE",
    re.DOTALL,
)


def _parse_search_replace(raw: str) -> list[tuple[str, str]]:
    text = (raw or "").strip()
    # 1) Try structured JSON {"edits": [{"search": "...", "replace": "..."}]}
    json_candidate = text
    fence_match = re.search(r"```(?:json)?\s*\n([\s\S]*?)\n```", text, re.IGNORECASE)
    if fence_match:
        json_candidate = fence_match.group(1).strip()
    if json_candidate.startswith("{"):
        try:
            parsed = json.loads(json_candidate)
            edits = parsed.get("edits") if isinstance(parsed, dict) else None
            if isinstance(edits, list):
                out: list[tuple[str, str]] = []
                for item in edits:
                    if isinstance(item, dict) and isinstance(item.get("search"), str) and isinstance(item.get("replace"), str):
                        out.append((item["search"], item["replace"]))
                if out:
                    return out
        except ValueError:
            pass
    # 2) Fallback to <<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE blocks
    return [(m.group(1), m.group(2)) for m in _SEARCH_REPLACE_RE.finditer(text)]


def _apply_search_replace(original: str, blocks: list[tuple[str, str]]) -> tuple[str, list[str]]:
    """Apply exact-match edits (with unique stripped-line fallback). Each SEARCH must occur once."""
    text = original.replace("\r\n", "\n")
    errors: list[str] = []
    for index, (raw_search, raw_replace) in enumerate(blocks, start=1):
        search = raw_search.replace("\r\n", "\n")
        replace = raw_replace.replace("\r\n", "\n")
        if not search.strip():
            errors.append(f"Edit {index}: empty SEARCH block.")
            continue
        count = text.count(search)
        if count == 1:
            text = text.replace(search, replace, 1)
            continue
        if count > 1:
            errors.append(f"Edit {index}: SEARCH text found {count} times (must be exactly 1).")
            continue

        # Whitespace-tolerant unique line-sequence fallback.
        orig_lines = text.splitlines()
        search_lines = [ln.strip() for ln in search.splitlines() if ln.strip() != "" or len(search.splitlines()) == 1]
        n = len(search_lines)
        matches = [
            i
            for i in range(len(orig_lines) - n + 1)
            if [orig_lines[i + j].strip() for j in range(n)] == search_lines
        ]
        if len(matches) == 1:
            pos = matches[0]
            orig_indent = orig_lines[pos][: len(orig_lines[pos]) - len(orig_lines[pos].lstrip())]
            rep_lines = replace.splitlines()
            if len(rep_lines) == 1 and rep_lines[0] == rep_lines[0].lstrip():
                rep_lines = [orig_indent + rep_lines[0]]
            orig_lines[pos : pos + n] = rep_lines
            text = "\n".join(orig_lines) + ("\n" if text.endswith("\n") else "")
            continue

        errors.append(f"Edit {index}: SEARCH text found 0 times (must be exactly 1).")
    return text, errors


def _extract_code_block(raw: str) -> tuple[str, bool]:
    """Return (code, truncated). Truncated means an opening fence never closed (model ran out of tokens)."""
    text = raw or ""
    matches = _CODE_FENCE_RE.findall(text)
    if matches:
        return max(matches, key=len).rstrip() + "\n", False
    truncated = bool(re.search(r"```", text))
    cleaned = re.sub(r"^```[a-zA-Z+]*\s*\n?", "", text.strip())
    cleaned = re.sub(r"\n?```\s*$", "", cleaned)
    return (cleaned + "\n" if cleaned.strip() else ""), truncated


def _safety_report(original: str, proposed: str, truncated: bool) -> dict[str, Any]:
    reasons: list[str] = []
    if truncated:
        reasons.append("Model output was cut off (unclosed code fence). The file would be incomplete.")
    if "```" in proposed:
        reasons.append("Proposed file still contains markdown fences.")
    orig_lines = len(original.splitlines())
    new_lines = len(proposed.splitlines())
    if orig_lines >= 20 and new_lines < orig_lines * MAX_LINE_REDUCTION:
        reasons.append(
            f"Proposed file drops too much code ({orig_lines} -> {new_lines} lines, limit {int(MAX_LINE_REDUCTION * 100)}%)."
        )
    if "#pragma once" in original and "#pragma once" not in proposed:
        reasons.append("Header guard (#pragma once) was removed.")
    return {"blocked": bool(reasons), "reasons": reasons, "original_lines": orig_lines, "proposed_lines": new_lines}


def apply_firmware_patch(
    workspace_root: Path,
    *,
    rel_path: str,
    new_content: str,
    approved: bool,
    approval_id: str | None,
    verify_build: bool = True,
    build_env: str = "ota",
) -> dict[str, Any]:
    if not approved or not approval_id:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "APPROVAL_REQUIRED",
                "message": "Modifying firmware source requires explicit human approval (approved=true + approval_id).",
            },
        )

    encoded = new_content.encode("utf-8")
    if len(encoded) == 0 or len(encoded) > MAX_SOURCE_BYTES:
        raise HTTPException(
            status_code=400,
            detail={"code": "INVALID_PATCH_SIZE", "message": "New file content must be between 1 byte and 128 KB."},
        )

    target, normalized_rel = resolve_editable_firmware_file(workspace_root, rel_path)
    original_content = target.read_text(encoding="utf-8")
    diff_text = _unified_diff(normalized_rel, original_content, new_content)

    # Save backup before mutating.
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    safe_name = normalized_rel.replace("/", "__")
    backup_path = _backup_dir(workspace_root) / f"{stamp}_{safe_name}.bak"
    backup_path.write_text(original_content, encoding="utf-8")
    _last_backup_meta(workspace_root).write_text(
        json.dumps(
            {
                "rel_path": normalized_rel,
                "backup_path": str(backup_path),
                "approval_id": approval_id,
                "created_at": _utc_now(),
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    target.write_text(new_content, encoding="utf-8")

    build_result: dict[str, Any] | None = None
    if verify_build:
        try:
            build_result = build_m5core_firmware(workspace_root, env=build_env)
        except HTTPException as exc:
            # Atomic rollback: never leave broken firmware on disk.
            target.write_text(original_content, encoding="utf-8")
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "FIRMWARE_PATCH_BUILD_FAILED",
                    "message": "Generated firmware failed to compile; original file was automatically restored.",
                    "rolled_back": True,
                    "rel_path": normalized_rel,
                    "diff": diff_text[:6000],
                    "build_error": exc.detail,
                },
            ) from exc

    refresh_firmware_integrity_baseline(workspace_root)

    return {
        "ok": True,
        "rel_path": normalized_rel,
        "approval_id": approval_id,
        "changed": bool(diff_text),
        "diff": diff_text[:8000],
        "backup_path": str(backup_path),
        "verified_build": verify_build,
        "build": build_result,
    }


def rollback_firmware_patch(
    workspace_root: Path,
    *,
    approved: bool,
    approval_id: str | None,
) -> dict[str, Any]:
    if not approved or not approval_id:
        raise HTTPException(
            status_code=403,
            detail={"code": "APPROVAL_REQUIRED", "message": "Firmware rollback requires approved=true + approval_id."},
        )

    meta_path = _last_backup_meta(workspace_root)
    if not meta_path.is_file():
        raise HTTPException(
            status_code=404,
            detail={"code": "NO_BACKUP_AVAILABLE", "message": "No firmware backup found to roll back."},
        )

    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    target, normalized_rel = resolve_editable_firmware_file(workspace_root, meta["rel_path"])
    backup_path = Path(meta["backup_path"])
    if not backup_path.is_file():
        raise HTTPException(
            status_code=404,
            detail={"code": "BACKUP_FILE_MISSING", "message": "Backup file is missing on disk."},
        )

    current = target.read_text(encoding="utf-8")
    restored = backup_path.read_text(encoding="utf-8")
    target.write_text(restored, encoding="utf-8")
    refresh_firmware_integrity_baseline(workspace_root)
    return {
        "ok": True,
        "rel_path": normalized_rel,
        "approval_id": approval_id,
        "restored_from": str(backup_path),
        "diff": _unified_diff(normalized_rel, current, restored)[:8000],
    }


def _focused_excerpt(content: str, instruction: str, max_chars: int = 6000) -> str:
    """For large files in edit mode, send ±25 lines around lines matching keywords from the instruction."""
    if len(content) <= max_chars:
        return content
    lines = content.splitlines()
    quoted = re.findall(r'"([^"]{3,})"|\'([^\']{3,})\'', instruction)
    terms = [q[0] or q[1] for q in quoted]
    if not terms:
        terms = [w for w in re.findall(r"[A-Za-z0-9_áéíóúñÁÉÍÓÚÑ]{4,}", instruction) if len(w) >= 4]
    lower_terms = [t.lower() for t in terms]
    hit_indices = [
        i for i, ln in enumerate(lines) if any(t in ln.lower() for t in lower_terms)
    ]
    if not hit_indices:
        return content[:max_chars]
    ranges: list[tuple[int, int]] = []
    for idx in hit_indices[:6]:
        lo, hi = max(0, idx - 25), min(len(lines), idx + 26)
        if ranges and lo <= ranges[-1][1]:
            ranges[-1] = (ranges[-1][0], max(ranges[-1][1], hi))
        else:
            ranges.append((lo, hi))
    chunks = [f"// lines {lo + 1}..{hi}\n" + "\n".join(lines[lo:hi]) for lo, hi in ranges]
    return "\n\n...\n\n".join(chunks)[:max_chars]


def generate_firmware_code_on_demand(
    workspace_root: Path,
    *,
    rel_path: str,
    instruction: str,
    apply: bool = False,
    approved: bool = False,
    approval_id: str | None = None,
    verify_build: bool = True,
    flash: bool = False,
    target_host: str | None = None,
    mode: str = "edit",
) -> dict[str, Any]:
    target, normalized_rel = resolve_editable_firmware_file(workspace_root, rel_path)
    original_content = target.read_text(encoding="utf-8")

    if mode == "edit":
        system_prompt = (
            "You are an embedded C++ firmware engineer for M5Stack Core2 (ESP32 Arduino / PlatformIO). "
            "You will receive one firmware file and a change request. "
            'Reply ONLY with valid JSON in this exact schema: {"edits": [{"search": "<exact existing line(s) copied verbatim>", "replace": "<replacement line(s)>"}]}. '
            "Each search string must appear verbatim and uniquely in the file. "
            "Do NOT rewrite the whole file, do NOT add comments, and do NOT add any text outside the JSON."
        )
    else:
        system_prompt = (
            "You are an embedded C++ firmware engineer for M5Stack Core2 (ESP32 Arduino / PlatformIO). "
            "You will receive the current contents of a single firmware file and a change request. "
            "Return ONLY the complete, compilable updated file inside a single ```cpp ... ``` fenced code block. "
            "Do NOT omit existing code, do NOT add explanations outside the code block, and do NOT invent missing headers."
        )
    snippet = _focused_excerpt(original_content, instruction) if mode == "edit" else original_content
    user_prompt = (
        f"File: {normalized_rel}\n"
        f"Change request: {instruction.strip()}\n\n"
        f"Current file content:\n```cpp\n{snippet}\n```"
    )

    completion = cloud_complete(
        system=system_prompt,
        messages=[{"role": "user", "content": user_prompt}],
    )

    edit_errors: list[str] = []
    if mode == "edit":
        blocks = _parse_search_replace(completion["content"])
        if not blocks:
            raise HTTPException(
                status_code=502,
                detail={
                    "code": "CODEGEN_NO_EDITS",
                    "message": "Model returned no SEARCH/REPLACE edit blocks.",
                    "raw_preview": (completion["content"] or "")[:400],
                },
            )
        proposed_content, edit_errors = _apply_search_replace(original_content, blocks)
        truncated = False
    else:
        proposed_content, truncated = _extract_code_block(completion["content"])
    if not proposed_content.strip():
        raise HTTPException(
            status_code=502,
            detail={"code": "EMPTY_CODEGEN_OUTPUT", "message": "Model returned empty firmware code."},
        )

    safety = _safety_report(original_content, proposed_content, truncated)
    if edit_errors:
        safety["blocked"] = True
        safety["reasons"] = edit_errors + safety["reasons"]
    if apply and safety["blocked"]:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "CODEGEN_UNSAFE_OUTPUT",
                "message": "Generated code was rejected before touching disk. Refine the instruction or edit manually.",
                "reasons": safety["reasons"],
                "rel_path": normalized_rel,
            },
        )

    diff_text = _unified_diff(normalized_rel, original_content, proposed_content)
    result: dict[str, Any] = {
        "ok": True,
        "model": completion["model"],
        "route_tier": "cloud_heavy",
        "mode": mode,
        "latency_ms": completion["latency_ms"],
        "rel_path": normalized_rel,
        "instruction": instruction.strip(),
        "changed": bool(diff_text),
        "safety": safety,
        "diff": diff_text[:8000],
        "applied": False,
        "flashed": False,
    }

    if not apply:
        result["proposed_content"] = proposed_content
        return result

    patch_res = apply_firmware_patch(
        workspace_root,
        rel_path=normalized_rel,
        new_content=proposed_content,
        approved=approved,
        approval_id=approval_id,
        verify_build=verify_build,
        build_env="ota",
    )
    result["applied"] = True
    result["patch"] = patch_res

    if flash:
        if not target_host:
            raise HTTPException(
                status_code=400,
                detail={"code": "TARGET_HOST_REQUIRED", "message": "target_host is required when flash=true."},
            )
        flash_res = flash_m5core_ota(
            workspace_root,
            target_host=target_host,
            env="ota",
            approved=approved,
            approval_id=approval_id,
        )
        result["flashed"] = True
        result["flash"] = flash_res

    return result
