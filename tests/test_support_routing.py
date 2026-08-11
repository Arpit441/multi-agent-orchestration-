"""Support cost-routing helpers (sentiment → fast vs deep specialists)."""

from __future__ import annotations

from agent_orchestrator.core.state import State
from agent_orchestrator.examples.support_resolution_pipeline import (
    SUPPORT_SPECIALIST_ROSTER,
    build_support_resolution_graph,
    resolve_support_specialist,
)


def test_support_roster_has_fast_and_deep():
    assert "fast_agent" in SUPPORT_SPECIALIST_ROSTER
    assert "technical_agent" in SUPPORT_SPECIALIST_ROSTER
    assert "integration_agent" in SUPPORT_SPECIALIST_ROSTER
    assert len(SUPPORT_SPECIALIST_ROSTER) >= 6


def test_resolve_prefers_recommended_agent():
    state = State(
        data={
            "recommended_agent": "billing_agent",
            "intent": "faq",
            "complexity": "low",
        }
    )
    assert resolve_support_specialist(state) == "billing_agent"


def test_resolve_alias_faq_to_fast():
    state = State(data={"recommended_agent": "faq_agent"})
    assert resolve_support_specialist(state) == "fast_agent"


def test_resolve_low_complexity_to_fast():
    state = State(data={"complexity": "low", "intent": "technical"})
    assert resolve_support_specialist(state) == "fast_agent"


def test_resolve_intent_integration():
    state = State(data={"intent": "integration", "complexity": "high"})
    assert resolve_support_specialist(state) == "integration_agent"


def test_support_graph_contains_roster():
    graph = build_support_resolution_graph()
    for name in SUPPORT_SPECIALIST_ROSTER:
        assert name in graph.nodes
    assert graph.entry_point == "knowledge_lookup"
    # Sentiment fans out to each specialist + escalate
    targets = {e.target for e in graph.edges if e.source == "sentiment"}
    assert "human_escalate" in targets
    assert "fast_agent" in targets
    assert "technical_agent" in targets
