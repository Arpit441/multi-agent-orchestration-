"""Rate limiting setup (SlowAPI)."""

from __future__ import annotations

from slowapi import Limiter
from slowapi.util import get_remote_address

from agent_orchestrator.api.settings import get_settings

limiter = Limiter(key_func=get_remote_address, default_limits=["120/minute"])


def runs_rate_limit() -> str:
    return get_settings().rate_limit_runs


def login_rate_limit() -> str:
    return get_settings().rate_limit_login


def mutate_rate_limit() -> str:
    return get_settings().rate_limit_mutate
