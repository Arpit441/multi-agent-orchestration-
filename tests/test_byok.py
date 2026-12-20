"""Verify required BYOK headers, per-run ContextVar isolation, and privacy guarantees."""

from __future__ import annotations

import asyncio
import json

from fastapi.testclient import TestClient

from agent_orchestrator.api.app import create_app
from agent_orchestrator.llm import (
    GeminiClient,
    GroqClient,
    build_user_llm_client,
    get_gemini_client,
    use_llm_client,
)


def test_build_user_llm_client_does_not_leak_env_keys(monkeypatch) -> None:
    monkeypatch.setenv("GROQ_API_KEY", "gsk_server_env_should_not_be_used")
    monkeypatch.setenv("GEMINI_API_KEY", "AIza_server_env_should_not_be_used")

    gemini = build_user_llm_client("AIzaUserTestKey123", provider="gemini")
    assert isinstance(gemini, GeminiClient)
    assert gemini.api_key == "AIzaUserTestKey123"

    groq = build_user_llm_client("gsk_UserTestKey123", provider="auto")
    assert isinstance(groq, GroqClient)
    assert groq.api_key == "gsk_UserTestKey123"


def test_use_llm_client_isolates_concurrent_tasks() -> None:
    c1 = build_user_llm_client("gsk_task_one_key", provider="groq")
    c2 = build_user_llm_client("AIzaTaskTwoKey", provider="gemini")

    async def _task(client, delay: float):
        with use_llm_client(client):
            await asyncio.sleep(delay)
            return get_gemini_client().api_key

    async def _run():
        r1, r2 = await asyncio.gather(_task(c1, 0.02), _task(c2, 0.01))
        assert r1 == "gsk_task_one_key"
        assert r2 == "AIzaTaskTwoKey"

    asyncio.run(_run())


def test_start_run_requires_user_api_key_and_never_persists_it(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("DATABASE_PATH", str(tmp_path / "byok.db"))
    monkeypatch.setenv("KNOWLEDGE_DB_PATH", str(tmp_path / "kb.db"))

    captured: list[str] = []

    async def _fake_bg(run_id: str, user_llm=None) -> None:
        _ = run_id
        if user_llm is not None:
            captured.append(user_llm.api_key)

    monkeypatch.setattr("agent_orchestrator.api.routes._run_in_background", _fake_bg)

    app = create_app()
    with TestClient(app) as client:
        page = client.get("/")
        assert page.status_code == 200
        assert "We will NOT store your API key" in page.text
        assert 'id="byok-modal-key"' in page.text

        # Missing header -> rejected with 400
        missing = client.post(
            "/api/runs",
            json={
                "graph": "support_resolution",
                "subject": "Refund question",
                "message": "What is your refund policy for annual plans?",
            },
        )
        assert missing.status_code == 400
        assert "never stored" in missing.json()["detail"].lower()

        # With header -> accepted, passed to background runner, and never written into state
        secret = "gsk_super_secret_visitor_key_999"
        ok = client.post(
            "/api/runs",
            headers={
                "X-LLM-API-Key": secret,
                "X-LLM-Provider": "groq",
            },
            json={
                "graph": "support_resolution",
                "subject": "Refund question",
                "message": "What is your refund policy for annual plans?",
            },
        )
        assert ok.status_code == 200
        assert captured == [secret]
        run_id = ok.json()["run_id"]
        fetched = client.get(f"/api/runs/{run_id}")
        assert fetched.status_code == 200
        assert secret not in json.dumps(fetched.json())
