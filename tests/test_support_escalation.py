"""Support escalation must not skip specialists for mere frustration."""

from agent_orchestrator.core.state import State
from agent_orchestrator.examples.support_resolution_pipeline import (
    _needs_escalation,
    resolve_support_specialist,
)


def test_frustrated_high_urgency_still_routes_to_billing():
    state = State(
        data={
            "frustrated": True,
            "urgency": "high",
            "recommended_agent": "billing_agent",
            "sentiment_output": {
                "frustrated": True,
                "urgency": "high",
                "escalate": False,
                "recommended_agent": "billing_agent",
            },
        }
    )
    assert _needs_escalation(state) is False
    assert resolve_support_specialist(state) == "billing_agent"


def test_explicit_escalate_skips_to_human():
    state = State(
        data={
            "recommended_agent": "billing_agent",
            "sentiment_output": {"escalate": True, "recommended_agent": "billing_agent"},
        }
    )
    assert _needs_escalation(state) is True
