"""Verify first-time visitors are never gated by a sign-in screen."""

from __future__ import annotations

from fastapi.testclient import TestClient

from agent_orchestrator.api.app import create_app


def test_public_access_without_sign_in(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("APP_PASSWORD", "should-be-ignored")
    monkeypatch.setenv("DATABASE_PATH", str(tmp_path / "orchestrator.db"))
    monkeypatch.setenv("KNOWLEDGE_DB_PATH", str(tmp_path / "knowledge.db"))

    app = create_app()
    with TestClient(app) as client:
        root = client.get("/", follow_redirects=False)
        assert root.status_code == 200
        assert "Agent Orchestrator" in root.text
        assert 'id="logout-btn"' not in root.text

        login_redirect = client.get("/login", follow_redirects=False)
        assert login_redirect.status_code == 302
        assert login_redirect.headers["location"] == "/"

        auth_status = client.get("/api/auth/status")
        assert auth_status.status_code == 200
        assert auth_status.json() == {"auth_required": False, "authenticated": True}

        runs = client.get("/api/runs")
        assert runs.status_code == 200
        assert "runs" in runs.json()
