"""Unit and integration tests for ADesk Edge API."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import app


@pytest.fixture()
def edge_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (tmp_path / "README.md").write_text("# Demo Node\n", encoding="utf-8")
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "service.py").write_text("print('ok')\n", encoding="utf-8")
    (tmp_path / ".env").write_text("SECRET=123\n", encoding="utf-8")
    (tmp_path / "secrets.env").write_text("TOKEN=abc\n", encoding="utf-8")
    (tmp_path / "private.key").write_text("KEY\n", encoding="utf-8")

    monkeypatch.setenv("ADESK_LOCAL_TOKEN", "test_local_operator_token_123456")
    monkeypatch.setenv("ADESK_WORKSPACE_ROOT", str(tmp_path))
    monkeypatch.setenv("ADESK_NODE_NAME", "test-node")
    return tmp_path


def test_health_public(edge_env: Path) -> None:
    client = TestClient(app)
    resp = client.get("/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["service"] == "adesk-edge-api"


def test_telemetry_requires_bearer_token(edge_env: Path) -> None:
    client = TestClient(app)
    resp = client.get("/api/telemetry")
    assert resp.status_code == 401

    bad = client.get("/api/telemetry", headers={"Authorization": "Bearer wrong"})
    assert bad.status_code == 401

    ok = client.get(
        "/api/telemetry",
        headers={"Authorization": "Bearer test_local_operator_token_123456"},
    )
    assert ok.status_code == 200
    data = ok.json()["data"]
    assert data["hostname"]
    assert data["memory_total_mb"] > 0
    assert data["disk_total_gb"] > 0


def test_workspace_path_safety(edge_env: Path) -> None:
    client = TestClient(app)
    headers = {"Authorization": "Bearer test_local_operator_token_123456"}

    listed = client.get("/api/workspace/list", headers=headers)
    assert listed.status_code == 200
    names = {entry["name"] for entry in listed.json()["data"]["entries"]}
    assert "README.md" in names
    assert ".env" not in names
    assert "secrets.env" not in names
    assert "private.key" not in names

    ok_file = client.get("/api/workspace/file?path=src/service.py", headers=headers)
    assert ok_file.status_code == 200
    assert "print('ok')" in ok_file.json()["data"]["content"]

    traversal = client.get("/api/workspace/file?path=../../etc/passwd", headers=headers)
    assert traversal.status_code == 403

    denied_env = client.get("/api/workspace/file?path=.env", headers=headers)
    assert denied_env.status_code == 403

    denied_key = client.get("/api/workspace/file?path=private.key", headers=headers)
    assert denied_key.status_code == 403


def test_action_guardrails_and_approval_gate(edge_env: Path) -> None:
    client = TestClient(app)
    headers = {"Authorization": "Bearer test_local_operator_token_123456"}

    catastrophic = client.post(
        "/api/actions/execute",
        headers=headers,
        json={"action_type": "shell", "command": "rm -rf /", "approved": True, "approval_id": "apr_1"},
    )
    assert catastrophic.status_code == 403
    assert catastrophic.json()["detail"]["code"] == "ACTION_BLOCKED"

    sudo_cmd = client.post(
        "/api/actions/execute",
        headers=headers,
        json={"action_type": "shell", "command": "sudo ls", "approved": True, "approval_id": "apr_1"},
    )
    assert sudo_cmd.status_code == 403
    assert sudo_cmd.json()["detail"]["code"] == "ACTION_BLOCKED"

    unapproved = client.post(
        "/api/actions/execute",
        headers=headers,
        json={"action_type": "shell", "command": "python --version", "approved": False},
    )
    assert unapproved.status_code == 403
    assert unapproved.json()["detail"]["code"] == "APPROVAL_REQUIRED"

    readonly = client.post(
        "/api/actions/execute",
        headers=headers,
        json={"action_type": "readonly", "command": "python --version", "approved": False},
    )
    assert readonly.status_code == 200
    assert readonly.json()["data"]["exit_code"] == 0


def test_workspace_never_lists_or_reads_device_secrets(edge_env: Path) -> None:
    from app.router import execute_fenced_tools

    include = edge_env / "firmware" / "m5core" / "include"
    include.mkdir(parents=True)
    (include / "config.h").write_text('#define FW_VERSION "0.2.18"\n', encoding="utf-8")
    (include / "secrets.h.example").write_text('#define WIFI_SSID "your-ssid"\n', encoding="utf-8")
    (edge_env / ".env.example").write_text("ADESK_LOCAL_TOKEN=change-me\n", encoding="utf-8")
    secret_files = [
        "firmware/m5core/include/secrets.h",
        "firmware/m5core/include/roots.h",
        ".dev.vars",
        ".env.local",
        ".envrc",
        "apps/node-emu/prod.env",
        "keys/id_ed25519",
        "keys/device-private.pem.key",
        "keys/device.pem",
    ]
    for rel in secret_files:
        target = edge_env / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("TOP-SECRET\n", encoding="utf-8")

    client = TestClient(app)
    headers = {"Authorization": "Bearer test_local_operator_token_123456"}

    def listed(rel_dir: str) -> set[str]:
        res = client.get("/api/workspace/list", params={"path": rel_dir}, headers=headers)
        assert res.status_code == 200
        return {entry["name"] for entry in res.json()["data"]["entries"]}

    assert listed("firmware/m5core/include") == {"config.h", "secrets.h.example"}
    root = listed(".")
    assert ".env.example" in root and not root & {".dev.vars", ".env.local", ".envrc"}
    assert listed("keys") == set()
    assert listed("apps/node-emu") == set()

    # Refused by name before any existence check, so a missing secret answers 403 too.
    for rel in [
        *secret_files,
        "firmware/m5core/include/SECRETS.H",
        "firmware/m5core/include/../include/secrets.h",
        "keys/missing.key",
    ]:
        res = client.get("/api/workspace/file", params={"path": rel}, headers=headers)
        assert res.status_code == 403, rel
        assert "TOP-SECRET" not in res.text

    assert client.get("/api/workspace/file", params={"path": ".env.example"}, headers=headers).status_code == 200
    assert client.get(
        "/api/workspace/file", params={"path": "firmware/m5core/include/config.h"}, headers=headers
    ).status_code == 200

    # The model's fenced `read` tool goes through the same reader.
    steps, _ = execute_fenced_tools(
        tools=[{"kind": "read", "payload": "firmware/m5core/include/secrets.h"}],
        workspace_root=edge_env,
        timeout_seconds=5,
    )
    assert steps[0]["status"] == "error" and "TOP-SECRET" not in steps[0]["output"]

    # A symlink with an innocent name is refused once resolved.
    try:
        (edge_env / "notes.txt").symlink_to(include / "secrets.h")
    except (OSError, NotImplementedError):
        pass  # Windows needs extra rights to create symlinks; the Jetson runs Linux.
    else:
        assert client.get("/api/workspace/file", params={"path": "notes.txt"}, headers=headers).status_code == 403


def test_readonly_allowlist_matches_exact_argument_shapes(edge_env: Path) -> None:
    import shlex

    from app.guardrails import ApprovalRequiredError, parse_and_validate_command

    readonly = [
        "uname -a",
        "uptime",
        "df -h",
        "free -m",
        "pwd",
        "whoami",
        "ls",
        "ls -la src",
        "ps -e",
        "ps -eo pid,comm,%cpu,%mem --sort=-%cpu",
        "python --version",
        "python3 -V",
        "node --version",
        "git status",
        "git status -sb",
        "git log --oneline -n 20",
        "git log --stat -5 -- src/service.py",
        "git diff",
        "git diff --stat HEAD~1",
        "git diff --cached -- src",
        "git branch",
        "git branch -a -vv",
        "docker ps -a",
        "docker version",
        "docker info",
    ]
    for command in readonly:
        assert parse_and_validate_command(command, "readonly", False, None) == shlex.split(command), command

    needs_approval = [
        'python -c "import os" --version',  # code behind a version flag
        "node -e process.exit -v",
        "python3 -m http.server",
        "git branch -D main",  # deletes a branch
        "git branch new-feature",  # creates one
        "git branch -m main old",
        "git diff --output=report.txt",  # writes a file
        "git log --output=report.txt",
        "git diff --no-index /etc/passwd /dev/null",  # reads outside the workspace
        "git diff ../../etc/passwd src/service.py",
        "git diff HEAD:firmware/m5core/include/secrets.h",
        "git log -p -- firmware/m5core/include/secrets.h",
        "git diff --ext-diff",
        "git -C /etc status",  # no global option may precede the subcommand
        "git -c core.pager=id log",
        "git -c core.fsmonitor=id status",
        "git -c alias.x=!id x",
        "git --exec-path=/tmp status",
        "git --git-dir=/tmp/evil/.git log",
        "git --no-pager log",
        "git pull",
        "git remote -v",
        "/usr/bin/git status",
        "ls /etc",
        "ls ../..",
        "ls -R",
        "ls .git",
        "ps aux",  # command lines can carry passwords
        "ps -ef",
        "ps eww",  # so can environments
        "ps -eo pid,args",
        "free -s 1",
        "uname -a extra",
        "docker run --rm alpine id",
        "docker exec web cat /etc/shadow",
        "cat README.md",
    ]
    for command in needs_approval:
        with pytest.raises(ApprovalRequiredError):
            parse_and_validate_command(command, "readonly", False, None)
        # An operator can still approve any of them.
        assert parse_and_validate_command(command, "readonly", True, "apr_1") == shlex.split(command)

    # A read-only shape still needs approval when the action is not declared read-only.
    with pytest.raises(ApprovalRequiredError):
        parse_and_validate_command("git status", "shell", False, None)

    # End to end: nothing runs without approval.
    client = TestClient(app)
    res = client.post(
        "/api/actions/execute",
        headers={"Authorization": "Bearer test_local_operator_token_123456"},
        json={"action_type": "readonly", "command": 'python -c "print(42)" --version', "approved": False},
    )
    assert res.status_code == 403
    assert res.json()["detail"]["code"] == "APPROVAL_REQUIRED"


def test_catastrophic_blocklist_sees_through_paths_and_split_flags() -> None:
    from app.guardrails import ActionBlockedError, parse_and_validate_command

    for command in (
        "/bin/rm -rf /",
        "rm -r -f /",
        "rm -rf --no-preserve-root /tmp",
        "/usr/bin/sudo ls",
        "/sbin/reboot",
        "/sbin/mkfs.ext4 /dev/sda1",
    ):
        with pytest.raises(ActionBlockedError):
            parse_and_validate_command(command, "shell", True, "apr_1")

    assert parse_and_validate_command("rm -rf build", "shell", True, "apr_1") == ["rm", "-rf", "build"]


def test_router_and_fenced_tool_execution(edge_env: Path) -> None:
    from app.router import classify_route, parse_fenced_tools

    assert classify_route("hola", "auto")["tier"] == "local_fast"
    assert classify_route("inspect workspace disk and git status", "auto")["tier"] == "local_deep"
    assert classify_route("design architecture for migration and security audit", "auto")["tier"] == "cloud_heavy"
    assert classify_route("actualiza el firmware del m5core y cambia FW_VERSION", "auto")["tier"] == "cloud_heavy"
    assert classify_route("write code to patch include/config.h", "auto")["tier"] == "cloud_heavy"
    assert classify_route("hola", "cloud_fast")["tier"] == "cloud_fast"

    tools = parse_fenced_tools("Check:\n```read\nsrc/service.py\n```\nAnd:\n```run\nrm -rf /\n```")
    assert len(tools) == 2
    assert tools[0]["kind"] == "read"

    client = TestClient(app)
    headers = {"Authorization": "Bearer test_local_operator_token_123456"}
    assert client.get("/api/ollama/models").status_code == 401

    parsed_res = client.post(
        "/api/tools/parse-and-run",
        headers=headers,
        json={"text": "```read\nsrc/service.py\n```\n```run\ngit pull\n```"},
    )
    assert parsed_res.status_code == 200
    data = parsed_res.json()["data"]
    assert data["tool_steps"][0]["status"] == "ok"
    assert "print('ok')" in data["tool_steps"][0]["output"]
    assert len(data["proposed_approvals"]) == 1
    assert data["proposed_approvals"][0]["command"] == "git pull"


def test_codegen_is_cloud_only_and_fails_closed_without_bridge_secret(
    edge_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app import firmware_patch

    monkeypatch.setenv("ADESK_RELAY_URL", "https://adesk-relay.example.workers.dev")
    monkeypatch.delenv("ADESK_BRIDGE_SECRET", raising=False)
    (edge_env / "firmware" / "m5core" / "include").mkdir(parents=True)
    (edge_env / "firmware" / "m5core" / "include" / "config.h").write_text('#define V "1"\n', encoding="utf-8")

    client = TestClient(app)
    headers = {"Authorization": "Bearer test_local_operator_token_123456"}
    res = client.post(
        "/api/ota/m5core/codegen",
        headers=headers,
        json={"rel_path": "include/config.h", "instruction": "bump version to 2", "apply": False},
    )
    assert res.status_code == 503
    assert res.json()["detail"]["code"] == "BRIDGE_SECRET_MISSING"
    assert "list_ollama_models" not in firmware_patch.__dict__
    assert "get_ollama_url" not in firmware_patch.__dict__


def test_codegen_output_guard_blocks_truncation_and_mass_deletion() -> None:
    from app.firmware_patch import _extract_code_block, _safety_report

    full = "#pragma once\n" + "".join(f"constexpr int X{i} = {i};\n" for i in range(40))
    fenced = f"```cpp\n{full}```"
    code, truncated = _extract_code_block(fenced)
    assert truncated is False
    assert _safety_report(full, code, truncated)["blocked"] is False

    cut_off = "```cpp\n#pragma once\nconstexpr int X0 = 0;\n"
    code, truncated = _extract_code_block(cut_off)
    assert truncated is True
    assert _safety_report(full, code, truncated)["blocked"] is True

    dropped = "#pragma once\n" + "".join(f"constexpr int X{i} = {i};\n" for i in range(5))
    report = _safety_report(full, dropped, False)
    assert report["blocked"] is True
    assert any("drops too much code" in r for r in report["reasons"])


def test_search_replace_edits_apply_only_when_unique() -> None:
    from app.firmware_patch import _apply_search_replace, _parse_search_replace

    original = 'void a() {\n  sub = "Esperando un pago";\n}\nvoid b() {\n  x = 1;\n}\n'
    raw = (
        "<<<<<<< SEARCH\n"
        '  sub = "Esperando un pago";\n'
        "=======\n"
        '  sub = "Awaiting confirmation";\n'
        ">>>>>>> REPLACE"
    )
    blocks = _parse_search_replace(raw)
    assert len(blocks) == 1
    new, errors = _apply_search_replace(original, blocks)
    assert errors == []
    assert 'sub = "Awaiting confirmation";' in new
    assert "Esperando un pago" not in new

    duplicated = "  x = 1;\n  y = 2;\n  x = 1;\n"
    dup_new, dup_errors = _apply_search_replace(duplicated, [("  x = 1;", "  x = 9;")])
    assert dup_new == duplicated
    assert "found 2 times" in dup_errors[0]

    missing_new, missing_errors = _apply_search_replace(original, [("does not exist", "x")])
    assert missing_new == original
    assert "found 0 times" in missing_errors[0]


def test_bridge_signature_matches_relay_canonical_format() -> None:
    import hashlib
    import hmac as hmac_lib

    from app.cloud_ai import sign_bridge_request

    body = b'{"tier":"cloud_heavy"}'
    sig = sign_bridge_request(
        method="post",
        path="/api/v1/ai/complete",
        timestamp="1700000000",
        nonce="abcdefghijkl",
        site_id="site-kratos-01",
        actor="edge-codegen",
        body=body,
        secret="0123456789abcdef0123",
    )
    canonical = (
        "POST\n/api/v1/ai/complete\n1700000000\nabcdefghijkl\nsite-kratos-01\nedge-codegen\n"
        + hashlib.sha256(body).hexdigest()
    )
    expected = hmac_lib.new(b"0123456789abcdef0123", canonical.encode(), hashlib.sha256).hexdigest()
    assert sig == expected
    assert len(sig) == 64


def test_m5core_ota_guards_and_status(edge_env: Path) -> None:
    client = TestClient(app)
    headers = {"Authorization": "Bearer test_local_operator_token_123456"}

    # Auth required
    assert client.get("/api/ota/m5core/status").status_code == 401
    assert client.post("/api/ota/m5core/build", json={"env": "ota"}).status_code == 401
    assert client.post("/api/ota/m5core/flash", json={"target_host": "caja-pasele.local"}).status_code == 401

    # Status reports missing project cleanly
    status_res = client.get("/api/ota/m5core/status", headers=headers)
    assert status_res.status_code == 200
    status_data = status_res.json()["data"]
    assert status_data["project_exists"] is False
    assert status_data["secrets_configured"] is False

    # Flash without approval fails closed (403)
    no_approval = client.post(
        "/api/ota/m5core/flash",
        headers=headers,
        json={"target_host": "192.168.1.50", "approved": False},
    )
    assert no_approval.status_code == 403
    assert no_approval.json()["detail"]["code"] == "APPROVAL_REQUIRED"

    # Flash to SSRF / loopback / metadata / public IP fails closed (400)
    for bad_host in ("127.0.0.1", "169.254.169.254", "8.8.8.8", "evil.com", "caja.local; rm -rf /"):
        bad_res = client.post(
            "/api/ota/m5core/flash",
            headers=headers,
            json={"target_host": bad_host, "approved": True, "approval_id": "apr_ota_1"},
        )
        assert bad_res.status_code == 400, f"Expected 400 for {bad_host}, got {bad_res.status_code}"


def test_forensics_integrity_and_endpoint(edge_env: Path) -> None:
    from app.forensics import capture_integrity_baseline, check_integrity

    fw_src = edge_env / "firmware" / "m5core" / "src"
    fw_src.mkdir(parents=True, exist_ok=True)
    target = fw_src / "main.cpp"
    target.write_text("void loop() {}\n", encoding="utf-8")

    capture_integrity_baseline(edge_env)
    intact = check_integrity(edge_env)
    assert intact["intact"] is True
    assert intact["modified"] == []

    # Simulate unauthorized modification
    target.write_text("void loop() { /* tampered */ }\n", encoding="utf-8")
    tampered = check_integrity(edge_env)
    assert tampered["intact"] is False
    assert "firmware/m5core/src/main.cpp" in tampered["modified"]

    client = TestClient(app)
    assert client.get("/api/security/forensics").status_code == 401
    res = client.get(
        "/api/security/forensics",
        headers={"Authorization": "Bearer test_local_operator_token_123456"},
    )
    assert res.status_code == 200
    data = res.json()["data"]
    assert data["verdict"] == "COMPROMISE_SUSPECTED"
    assert data["integrity"]["intact"] is False


def test_fault_fix_proposals_must_flash_the_device() -> None:
    from app.agent import _require_flash_for_fault_fix

    build_only = {"action_type": "firmware_codegen", "rel_path": "src/device_api.cpp"}
    faulty = {"active_faults": [{"code": "BACKEND_HTTP_ERROR"}]}

    proposed, decision = _require_flash_for_fault_fix(build_only, "no_action", faulty)
    assert proposed["action_type"] == "firmware_ota" and decision == "codegen_and_ota"
    assert build_only["action_type"] == "firmware_codegen"

    proposed, _ = _require_flash_for_fault_fix(build_only, "codegen_and_ota", None)
    assert proposed["action_type"] == "firmware_ota"

    proposed, decision = _require_flash_for_fault_fix(build_only, "no_action", {"active_faults": []})
    assert proposed["action_type"] == "firmware_codegen" and decision == "no_action"

    assert _require_flash_for_fault_fix(None, "no_action", faulty) == (None, "no_action")


def test_fault_after_a_healthy_build_restores_the_exact_source(edge_env: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from app import agent, last_healthy

    project = edge_env / "firmware" / "m5core"
    (project / "src").mkdir(parents=True)
    (project / ".pio" / "build" / "ota").mkdir(parents=True)
    source = project / "src" / "device_api.cpp"
    source.write_text('sign(id + "." + ts);\n', encoding="utf-8")
    binary = project / ".pio" / "build" / "ota" / "firmware.bin"
    binary.write_bytes(b"bin")
    built = binary.stat().st_mtime
    healthy = {"status": "healthy", "uptime_ms": 10_000, "network": {"last_http": 200}}

    # Booted before the binary was built: it is not running these sources yet.
    assert last_healthy.capture_if_healthy(edge_env, healthy, now=built + 5) is False
    assert last_healthy.capture_if_healthy(edge_env, healthy, now=built + 60) is True

    source.write_text('sign(id + ":" + ts);\n', encoding="utf-8")
    faulty = {"active_faults": [{"code": "BACKEND_HTTP_ERROR"}]}
    change = last_healthy.propose_restore(edge_env, faulty)
    assert change and change["rel_path"] == "src/device_api.cpp"
    assert last_healthy.propose_restore(edge_env, {"active_faults": []}) is None

    flashed: list[str] = []
    monkeypatch.setattr("app.firmware_patch.build_m5core_firmware", lambda *a, **k: {"ok": True})
    monkeypatch.setattr(agent, "check_m5core_reachable", lambda host: {"resolved_ip": "192.168.1.50"})
    monkeypatch.setattr(agent, "flash_m5core_ota", lambda root, **k: flashed.append(k["target_host"]) or {"ok": True})
    done = agent.execute_approved_decision(
        edge_env,
        action_type="firmware_ota",
        approved=True,
        approval_id="apr_test",
        rel_path=change["rel_path"],
        instruction=last_healthy.restore_instruction(change["content"]),
    )
    assert done["result"]["flashed"] is True and flashed == ["192.168.1.50"]
    assert source.read_text(encoding="utf-8") == 'sign(id + "." + ts);\n'


def test_watchdog_ignores_faults_while_the_device_boots(edge_env: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from app import watchdog

    health = {"status": "fault", "uptime_ms": 20_000, "active_faults": [{"code": "BACKEND_HTTP_ERROR"}]}
    monkeypatch.setattr(watchdog, "fetch_m5core_health", lambda *a, **k: {"reachable": True, "health": health})
    result = watchdog.run_watchdog_tick(edge_env, force_report=True)
    assert result["status"] == "booting_ignored" and result["reported"] == []


def test_kiosk_starts_with_the_service_and_recovers_once(edge_env: Path) -> None:
    from concurrent.futures import ThreadPoolExecutor

    from app.kiosk import observe_kiosk, recover_kiosk, stop_kiosk

    try:
        with TestClient(app):
            first = observe_kiosk(edge_env)
            assert first["state"] == "running"
            assert stop_kiosk(edge_env)["state"] == "stopped"
            with ThreadPoolExecutor(4) as pool:
                results = list(pool.map(lambda _: recover_kiosk(edge_env), range(4)))
            assert {r["state"] for r in results} == {"running"}
            assert len({r["pid"] for r in results}) == 1
    finally:
        stop_kiosk(edge_env)


def test_kiosk_never_trusts_or_kills_a_reused_pid(edge_env: Path) -> None:
    from app.kiosk import observe_kiosk, stop_kiosk

    state_dir = edge_env / ".adesk"
    state_dir.mkdir(exist_ok=True)
    (state_dir / "kiosk.pid").write_text(str(os.getpid()), encoding="utf-8")
    (state_dir / "kiosk.heartbeat").write_text("now", encoding="utf-8")
    assert observe_kiosk(edge_env)["state"] == "stopped"
    assert stop_kiosk(edge_env)["state"] == "stopped"


def test_recovery_that_does_not_start_is_not_reported_as_ok(
    edge_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app import agent

    monkeypatch.setattr(agent, "recover_kiosk", lambda _root: {"state": "stopped"})
    resp = TestClient(app).post(
        "/api/agent/execute-decision",
        headers={"Authorization": "Bearer test_local_operator_token_123456"},
        json={"action_type": "recover_kiosk", "approved": True, "approval_id": "apr_1"},
    )
    assert resp.status_code == 200
    assert resp.json()["data"]["ok"] is False
