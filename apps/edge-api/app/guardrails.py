"""Command safety guardrails and approval enforcement for ADesk edge nodes."""

from __future__ import annotations

import re
import shlex
from pathlib import PurePosixPath
from typing import NamedTuple

from .workspace import is_sensitive_path

_CATASTROPHIC_PATTERNS = (
    re.compile(r"(^|\s)rm\s+-[a-zA-Z]*r[a-zA-Z]*f?\s+/(\s|$|\*)"),
    re.compile(r"(^|\s)sudo(\s|$)"),
    re.compile(r"(^|\s)mkfs(\.[a-z0-9]+)?(\s|$)"),
    re.compile(r"(^|\s)dd\s+if="),
    re.compile(r"\|\s*(sh|bash|zsh|pwsh|powershell)(\s|$)"),
    re.compile(r":\(\)\s*\{\s*:\|:&\s*\};:"),
    re.compile(r"(^|\s)(shutdown|reboot|poweroff|halt)(\s|$)"),
)
_ROOT_TARGET = re.compile(r"/+[.*]?")

_SHELL_META_PATTERN = re.compile(r"[;&|`$><\r\n]")

# ── Read-only allowlist ───────────────────────────────────────────────────────
# A command skips approval only when its whole argv has one of the shapes below. The
# executable name alone is never enough: `python -c ... --version`, `git branch -D main`
# and `git diff --output=f` all need an approval. Executables match by bare name, so
# `/usr/bin/git status` needs one too.

_EXACT_READONLY = frozenset(
    {
        ("pwd",),
        ("whoami",),
        ("python", "--version"),
        ("python", "-V"),
        ("python3", "--version"),
        ("python3", "-V"),
        ("node", "--version"),
        ("node", "-v"),
        ("git", "--version"),
        ("docker", "ps"),
        ("docker", "ps", "-a"),
        ("docker", "ps", "--all"),
        ("docker", "version"),
        ("docker", "info"),
    }
)

# Commands that take nothing but short flags made of these letters.
_FLAG_ONLY = {
    "uname": "asnrvmpio",
    "uptime": "ps",
    "df": "hHTiklP",
    "free": "bkmghltw",  # never -s or -c, which keep it running
}

# `ls` flags (no -R, no -L), followed by relative paths inside the workspace.
_LS_FLAGS = "1aAdFhlnrSt"

# `ps` may select every process and choose among these columns. Command lines and
# environments stay out (`ps aux`, `ps -ef`, `ps eww`): they can carry passwords.
_PS_COLUMNS = frozenset(
    {"pid", "ppid", "user", "comm", "stat", "%cpu", "%mem", "rss", "vsz", "etime", "time", "tty", "ni", "nlwp"}
)

_COUNT = re.compile(r"\d{1,4}")
_DATE = re.compile(r"[\w .:-]{1,32}")
_TEXT = re.compile(r"[\w .@+-]{1,64}")
_PRETTY = re.compile(r"oneline|short|medium|full|fuller|reference")


class _GitRule(NamedTuple):
    flags: frozenset[str]
    options: dict[str, re.Pattern[str]]  # written as --name=value
    operands: bool  # whether revisions and paths may follow


# Nothing here writes: no --output, no --no-index, no external diff, and `git branch`
# only lists, because any operand would create, rename or delete a branch.
_GIT_RULES: dict[str, _GitRule] = {
    "status": _GitRule(
        frozenset({"-s", "--short", "-b", "--branch", "-sb", "--long", "--porcelain", "-u", "-uno", "-unormal", "-uall"}),
        {"--porcelain": re.compile(r"v1|v2"), "--untracked-files": re.compile(r"no|normal|all")},
        True,
    ),
    "log": _GitRule(
        frozenset(
            {
                "--oneline", "--stat", "--shortstat", "--name-only", "--name-status", "--graph", "--decorate",
                "--all", "--no-merges", "--reverse", "--abbrev-commit", "-p", "--patch", "--no-color",
            }
        ),
        {
            "--max-count": _COUNT, "--since": _DATE, "--until": _DATE, "--after": _DATE, "--before": _DATE,
            "--author": _TEXT, "--grep": _TEXT, "--pretty": _PRETTY, "--format": _PRETTY,
        },
        True,
    ),
    "diff": _GitRule(
        frozenset(
            {
                "--stat", "--shortstat", "--numstat", "--name-only", "--name-status", "--cached", "--staged",
                "--no-color", "-w", "--ignore-all-space", "--ignore-space-change", "--word-diff",
            }
        ),
        {"--unified": re.compile(r"\d{1,2}")},
        True,
    ),
    "branch": _GitRule(
        frozenset({"-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--list", "--show-current", "--no-color"}),
        {},
        False,
    ),
}


class ActionBlockedError(Exception):
    """Raised when a command violates catastrophic safety guardrails."""


class ApprovalRequiredError(Exception):
    """Raised when a mutating command is submitted without explicit approval."""


def _command_name(executable: str) -> str:
    return PurePosixPath(executable.replace("\\", "/")).name


def _short_flags(token: str, letters: str) -> bool:
    return len(token) > 1 and token[0] == "-" and all(ch in letters for ch in token[1:])


def _workspace_operand(token: str) -> bool:
    """A relative path or git revision that stays inside the workspace and names no secret."""
    if not token or len(token) > 256 or token[0] in "-/~" or ":" in token or "\\" in token:
        return False
    path = PurePosixPath(token)
    return ".." not in path.parts and not is_sensitive_path(path)


def _ps_columns(spec: str, sortable: bool = False) -> bool:
    columns = spec.split(",")
    if sortable:
        columns = [c[1:] if c[:1] in ("+", "-") else c for c in columns]
    return all(c in _PS_COLUMNS for c in columns)


def _ps_is_readonly(args: list[str]) -> bool:
    i = 0
    while i < len(args):
        token = args[i]
        if token in ("-o", "-eo", "-Ao"):
            i += 1
            if i == len(args) or not _ps_columns(args[i]):
                return False
        elif token.startswith("--sort="):
            if not _ps_columns(token[len("--sort="):], sortable=True):
                return False
        elif token not in ("-e", "-A"):
            return False
        i += 1
    return True


def _git_is_readonly(args: list[str]) -> bool:
    rule = _GIT_RULES.get(args[0]) if args else None
    if rule is None:
        return False
    subcommand, rest = args[0], args[1:]
    paths_only = False
    i = 0
    while i < len(rest):
        token = rest[i]
        if paths_only or not token.startswith("-"):
            if not rule.operands or not _workspace_operand(token):
                return False
        elif token == "--":
            if not rule.operands:
                return False
            paths_only = True
        elif token in rule.flags:
            pass
        elif subcommand == "log" and token == "-n":
            i += 1
            if i == len(rest) or not _COUNT.fullmatch(rest[i]):
                return False
        elif subcommand == "log" and re.fullmatch(r"-n?\d{1,4}", token):
            pass
        elif subcommand == "diff" and re.fullmatch(r"-U\d{1,2}", token):
            pass
        else:
            name, sep, value = token.partition("=")
            pattern = rule.options.get(name) if sep else None
            if pattern is None or not pattern.fullmatch(value):
                return False
        i += 1
    return True


def is_readonly_command(argv: list[str]) -> bool:
    """True when argv has one of the exact read-only shapes. Anything else needs an approval."""
    if tuple(argv) in _EXACT_READONLY:
        return True
    name, args = argv[0], argv[1:]
    if name in _FLAG_ONLY:
        return all(_short_flags(arg, _FLAG_ONLY[name]) for arg in args)
    if name == "ls":
        return all(_short_flags(a, _LS_FLAGS) if a.startswith("-") else _workspace_operand(a) for a in args)
    if name == "ps":
        return _ps_is_readonly(args)
    if name == "git":
        return _git_is_readonly(args)
    return False


def _is_catastrophic(argv: list[str]) -> bool:
    """Blocklist check on the parsed argv, with the executable reduced to its bare name, so
    `/bin/rm -rf /`, `/usr/bin/sudo ls` and `rm -r -f /` are refused like their plain forms."""
    name = _command_name(argv[0])
    if any(p.search(" ".join([name, *argv[1:]])) for p in _CATASTROPHIC_PATTERNS):
        return True
    if name != "rm":
        return False
    args = argv[1:]
    recursive = any(
        a == "--recursive" or (a.startswith("-") and not a.startswith("--") and ("r" in a or "R" in a)) for a in args
    )
    return "--no-preserve-root" in args or (recursive and any(_ROOT_TARGET.fullmatch(a) for a in args))


def parse_and_validate_command(command: str, action_type: str, approved: bool, approval_id: str | None) -> list[str]:
    cleaned = command.strip()
    if not cleaned or len(cleaned) > 2048:
        raise ActionBlockedError("Command is empty or exceeds maximum length.")

    for pattern in _CATASTROPHIC_PATTERNS:
        if pattern.search(cleaned):
            raise ActionBlockedError("Command matches a catastrophic action blocklist.")

    if _SHELL_META_PATTERN.search(cleaned):
        raise ActionBlockedError("Shell metacharacters and chaining operators are forbidden.")

    try:
        argv = shlex.split(cleaned)
    except ValueError as exc:
        raise ActionBlockedError("Malformed command quoting.") from exc

    if not argv:
        raise ActionBlockedError("Command could not be parsed.")

    if _is_catastrophic(argv):
        raise ActionBlockedError("Command matches a catastrophic action blocklist.")

    if action_type == "readonly" and is_readonly_command(argv):
        return argv

    if not approved or not approval_id or not approval_id.strip():
        raise ApprovalRequiredError("Commands outside the read-only allowlist require an approved HITL approval_id.")

    return argv
