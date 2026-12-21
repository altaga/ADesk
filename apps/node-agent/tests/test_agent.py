"""Tests for ADesk outbound node agent."""

from __future__ import annotations

import pytest

from adesk_agent import validate_local_api_url, validate_proxy_path


def test_validate_local_api_url_loopback_only() -> None:
    assert validate_local_api_url("http://127.0.0.1:8000/") == "http://127.0.0.1:8000"
    assert validate_local_api_url("http://localhost:8000") == "http://localhost:8000"

    with pytest.raises(ValueError):
        validate_local_api_url("http://169.254.169.254/latest/meta-data")
    with pytest.raises(ValueError):
        validate_local_api_url("http://192.168.1.50:8000")
    with pytest.raises(ValueError):
        validate_local_api_url("ftp://127.0.0.1:8000")


def test_validate_proxy_path_allowlist() -> None:
    assert validate_proxy_path("/health") == "/health"
    assert validate_proxy_path("/api/telemetry") == "/api/telemetry"
    assert validate_proxy_path("/api/workspace/file?path=README.md") == "/api/workspace/file?path=README.md"

    for bad in ("/etc/passwd", "/../api/telemetry", "//evil.com/api/x", "http://127.0.0.1/api/x", "/api/..\n"):
        with pytest.raises(ValueError):
            validate_proxy_path(bad)
