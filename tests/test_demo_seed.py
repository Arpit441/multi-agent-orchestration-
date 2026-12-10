"""Verify demo seeding populates empty stores and skips non-empty ones."""

from __future__ import annotations

import asyncio

from agent_orchestrator.api.demo_seed import seed_demo_runs_if_empty
from agent_orchestrator.persistence import SQLiteStore


def test_seed_demo_runs_on_empty_store(tmp_path) -> None:
    store = SQLiteStore(tmp_path / "seed.db")

    async def _run() -> None:
        inserted = await seed_demo_runs_if_empty(store)
        assert inserted == 3

        runs = await store.list_runs(limit=10)
        assert len(runs) == 3
        demo_tickets = {r["demo_ticket"] for r in runs}
        assert demo_tickets == {"simple_faq", "angry_billing", "technical_bug"}

        # Calling again when non-empty must be a no-op.
        second = await seed_demo_runs_if_empty(store)
        assert second == 0
        assert len(await store.list_runs(limit=10)) == 3

    asyncio.run(_run())
