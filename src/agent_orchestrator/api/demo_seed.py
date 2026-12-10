"""Pre-seed realistic completed demo runs when the database is empty."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from agent_orchestrator.core.runner import RunRecord, TraceEvent
from agent_orchestrator.core.state import RunStatus, State


def _build_seed_record(
    *,
    run_id: str,
    minutes_ago: int,
    duration_ms: int,
    demo_ticket: str,
    demo_label: str,
    subject: str,
    message: str,
    customer_name: str,
    customer_plan: str,
    intent: str,
    complexity: str,
    frustrated: bool,
    urgency: str,
    plan_recommendation: str,
    recommended_agent: str,
    sentiment_label: str,
    sentiment_reason: str,
    reply: str,
    quality_score: int,
    quality_feedback: str,
    max_tokens: int,
    token_steps: list[tuple[str, int, float]],
) -> RunRecord:
    now = datetime.now(timezone.utc)
    ended_dt = now - timedelta(minutes=minutes_ago)
    started_dt = ended_dt - timedelta(milliseconds=duration_ms)
    started_ms = int(started_dt.timestamp() * 1000)

    total_tokens = sum(tok for _, tok, _ in token_steps)
    trace: list[TraceEvent] = []
    running_tok = 0
    cursor_dt = started_dt

    for node_name, tok, node_ms in token_steps:
        node_start = cursor_dt
        node_end = node_start + timedelta(milliseconds=node_ms)
        cursor_dt = node_end
        before_tok = running_tok
        running_tok += tok
        diff: dict[str, Any] = {}
        if tok > 0:
            diff["budget"] = {
                "before": {"tokens_used": before_tok},
                "after": {"tokens_used": running_tok},
            }
        trace.append(
            TraceEvent(
                node_name=node_name,
                attempt=1,
                started_at=node_start.isoformat(),
                ended_at=node_end.isoformat(),
                outcome="success",
                duration_ms=node_ms,
                input_snapshot={"budget": {"tokens_used": before_tok}},
                output_snapshot={"budget": {"tokens_used": running_tok}},
                state_diff=diff,
            )
        )

    state_data: dict[str, Any] = {
        "orchestrator_run_id": run_id,
        "subject": subject,
        "message": message,
        "customer_name": customer_name,
        "customer_plan": customer_plan,
        "source": "demo_seed",
        "demo_ticket": demo_ticket,
        "demo_label": demo_label,
        "knowledge_context": (
            "(Using built-in support policy — duplicate charges refunded in 1-2 business days "
            "with verified Order ID; annual Pro refunds within 14 days; API/webhook issues collect request id & repro.)"
        ),
        "frontline_output": {
            "intent": intent,
            "summary": subject,
            "urgency": urgency,
            "escalate": False,
        },
        "sentiment_output": {
            "sentiment_label": sentiment_label,
            "urgency": urgency,
            "complexity": complexity,
            "frustrated": frustrated,
            "escalate": False,
            "recommended_agent": recommended_agent,
            "plan_recommendation": plan_recommendation,
            "reason": sentiment_reason,
        },
        "intent": intent,
        "complexity": complexity,
        "frustrated": frustrated,
        "urgency": urgency,
        "plan_recommendation": plan_recommendation,
        "recommended_agent": recommended_agent,
        "route_taken": recommended_agent,
        "specialist_reply": reply,
        "draft_reply": reply,
        "final_reply": reply,
        "final_report": reply,
        "quality_score": quality_score,
        "quality_feedback": quality_feedback,
        "delivered": True,
        "execution_mode": "agentic",
        "circuit_breaker_triggered": False,
        "budget": {
            "max_tokens_total": max_tokens,
            "max_latency_ms": 90_000,
            "max_agent_steps": 5,
            "tokens_used": total_tokens,
            "steps_taken": sum(1 for _, t, _ in token_steps if t > 0),
            "started_at_ms": started_ms,
        },
    }

    return RunRecord(
        run_id=run_id,
        graph_name="support_resolution",
        status=RunStatus.COMPLETED,
        current_node="deliver",
        state=State(data=state_data),
        trace=trace,
        error=None,
        created_at=started_dt.isoformat(),
        updated_at=ended_dt.isoformat(),
        step=len(trace),
    )


async def seed_demo_runs_if_empty(store: Any) -> int:
    """Insert sample completed runs when ``store`` has no runs yet."""
    if not hasattr(store, "list_runs") or not hasattr(store, "save_run"):
        return 0
    existing = await store.list_runs(limit=1)
    if existing:
        return 0

    seeds = [
        _build_seed_record(
            run_id="demo-simple-faq",
            minutes_ago=18,
            duration_ms=1840,
            demo_ticket="simple_faq",
            demo_label="Simple FAQ",
            subject="What's your refund policy for annual Pro plans?",
            message=(
                "Hi — what's your refund policy for annual Pro plans? "
                "I'm comparing options before I buy."
            ),
            customer_name="Maya Lin",
            customer_plan="Pro (evaluating)",
            intent="faq",
            complexity="low",
            frustrated=False,
            urgency="low",
            plan_recommendation="fast_path",
            recommended_agent="fast_agent",
            sentiment_label="neutral",
            sentiment_reason="Pre-purchase policy question with low complexity — fast FAQ path saves tokens.",
            reply=(
                "Hi Maya,\n\n"
                "Thanks for considering an annual Pro plan! Annual Pro subscriptions include a "
                "**14-day full refund window** from the initial purchase date if the plan isn't the right fit. "
                "After 14 days, you can cancel renewal anytime and keep access through the end of your billing year.\n\n"
                "Let us know if you'd like help comparing plan limits before you decide!"
            ),
            quality_score=9,
            quality_feedback="Clear, concise policy answer matching fast-path guidelines.",
            max_tokens=4000,
            token_steps=[
                ("knowledge_lookup", 0, 12.0),
                ("frontline", 185, 420.0),
                ("sentiment", 175, 390.0),
                ("fast_agent", 210, 510.0),
                ("quality_critic", 150, 490.0),
                ("deliver", 0, 18.0),
            ],
        ),
        _build_seed_record(
            run_id="demo-angry-billing",
            minutes_ago=11,
            duration_ms=3420,
            demo_ticket="angry_billing",
            demo_label="Angry billing",
            subject="Charged TWICE for Pro this month — order #48291",
            message=(
                "I've been charged TWICE for Pro this month — order #48291. "
                "This is unacceptable. I want a refund NOW."
            ),
            customer_name="Jordan Patel",
            customer_plan="Pro",
            intent="billing",
            complexity="high",
            frustrated=True,
            urgency="high",
            plan_recommendation="agentic_path",
            recommended_agent="billing_agent",
            sentiment_label="frustrated",
            sentiment_reason="Duplicate charge on order #48291 with high urgency — routed to Billing specialist.",
            reply=(
                "Hi Jordan,\n\n"
                "I sincerely apologize for the duplicate Pro charge on **order #48291** — I understand why that's frustrating.\n\n"
                "I've flagged **order #48291** for an immediate duplicate-charge refund review. Per our billing policy, "
                "verified duplicate charges are refunded to your original payment method within **1–2 business days**, "
                "and you'll receive an email confirmation as soon as it processes.\n\n"
                "Your Pro subscription remains active with no interruption."
            ),
            quality_score=9,
            quality_feedback="Empathetic opening, cites order #48291 and exact 1-2 business day refund timeline.",
            max_tokens=8000,
            token_steps=[
                ("knowledge_lookup", 0, 14.0),
                ("frontline", 240, 610.0),
                ("sentiment", 230, 580.0),
                ("billing_agent", 1180, 1420.0),
                ("quality_critic", 490, 780.0),
                ("deliver", 0, 16.0),
            ],
        ),
        _build_seed_record(
            run_id="demo-technical-bug",
            minutes_ago=5,
            duration_ms=3890,
            demo_ticket="technical_bug",
            demo_label="Technical bug",
            subject="API returns 500 on POST /v1/webhooks (Error id: wh_9f2a)",
            message=(
                "Your API returns 500 on POST /v1/webhooks since yesterday. "
                "Our production integration is broken. Error id: wh_9f2a."
            ),
            customer_name="Devon Brooks",
            customer_plan="Enterprise",
            intent="integration",
            complexity="high",
            frustrated=True,
            urgency="high",
            plan_recommendation="agentic_path",
            recommended_agent="integration_agent",
            sentiment_label="urgent",
            sentiment_reason="Production webhook 500 error (wh_9f2a) requires deep Integration specialist diagnostics.",
            reply=(
                "Hi Devon,\n\n"
                "Sorry for the disruption to your production webhook integration. We've logged error ID **`wh_9f2a`** "
                "for `POST /v1/webhooks` with our engineering team.\n\n"
                "To help us isolate the 500 response immediately, could you confirm:\n"
                "1. Your **environment** (production vs. sandbox) and SDK/API version header\n"
                "2. Whether the payload schema or signing secret changed in the last 24 hours\n"
                "3. A sanitized sample request body and timestamp (UTC) for **`wh_9f2a`**\n\n"
                "In the meantime, check our status page for webhook delivery advisories and reply directly so we can prioritize escalation."
            ),
            quality_score=9,
            quality_feedback="Actionable integration triage referencing wh_9f2a and exact repro checklist.",
            max_tokens=8000,
            token_steps=[
                ("knowledge_lookup", 0, 15.0),
                ("frontline", 260, 650.0),
                ("sentiment", 250, 620.0),
                ("integration_agent", 1410, 1730.0),
                ("quality_critic", 560, 860.0),
                ("deliver", 0, 15.0),
            ],
        ),
    ]

    for record in seeds:
        await store.save_run(record)
    return len(seeds)
