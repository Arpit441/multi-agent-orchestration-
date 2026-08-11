"""Customer Support Resolution Network — cost-aware specialist routing.

Flow::
  knowledge_lookup → frontline → sentiment →
    escalate → human_escalate → deliver
    fast_path → fast_agent → quality_critic → …
    deep_path → one of {technical, billing, account, outage, integration}
                 → quality_critic → (revise | deliver | escalate)

Sentiment classifies tone **and** complexity, then picks ``recommended_agent``
from a fixed roster (economic routing: cheap FAQ path vs deep specialists).
"""

from __future__ import annotations

from agent_orchestrator.core.budget import default_budget_fields
from agent_orchestrator.core.graph import Graph, GraphBuilder
from agent_orchestrator.core.policies import BackoffStrategy, RetryPolicy
from agent_orchestrator.core.state import State

import agent_orchestrator.nodes  # noqa: F401
from agent_orchestrator.nodes.tool_node import register_tool

# Shared company policy snippets specialists can use (demo knowledge base).
SUPPORT_POLICY = """
Company support policy (demo):
- Duplicate charges: refund the extra charge within 1–2 business days if Order ID is verified.
- Password reset: guide customer to Settings → Security → Reset password; never ask for password in chat.
- Outages: acknowledge, share status page link, offer follow-up when resolved.
- API / integration issues: collect request id, environment, and repro steps before escalating engineering.
- Angry / VIP / legal threats: escalate to a human agent before promising compensation above $50.
- Always be empathetic, concise, and specific about next steps.
""".strip()

# Allowlist sentiment (or frontline fallbacks) may schedule — not inventable at runtime.
SUPPORT_SPECIALIST_ROSTER: frozenset[str] = frozenset(
    {
        "fast_agent",
        "technical_agent",
        "billing_agent",
        "account_agent",
        "outage_agent",
        "integration_agent",
    }
)

FAST_SPECIALISTS: frozenset[str] = frozenset({"fast_agent"})
DEEP_SPECIALISTS: frozenset[str] = SUPPORT_SPECIALIST_ROSTER - FAST_SPECIALISTS


async def deliver_ticket_tool(state: State, config: dict) -> dict:
    reply = (
        state.get("draft_reply")
        or state.get("specialist_reply")
        or state.get("preliminary_reply")
        or ""
    )
    result: dict = {
        "final_reply": reply,
        "final_report": reply,  # reuse report UI tab
        "delivered": True,
        "suggested_action": state.get("suggested_action") or "none",
        "resolution_route": state.get("route_taken") or state.get("intent") or "unknown",
        "delivery_note": config.get(
            "note", "Support reply finalized after specialist routing / human sign-off."
        ),
    }

    return result


# Unique tool name so it doesn't clash with research deliver.
register_tool("deliver_ticket", deliver_ticket_tool)


def _intent(state: State) -> str:
    intent = state.get("intent")
    if isinstance(intent, str) and intent.strip():
        return intent.lower().strip()
    frontline = state.get("frontline_output")
    if isinstance(frontline, dict) and frontline.get("intent"):
        return str(frontline["intent"]).lower().strip()
    return "faq"


def _revision_count(state: State) -> int:
    try:
        return int(state.get("revision_count") or 0)
    except (TypeError, ValueError):
        return 0


def _needs_escalation(state: State) -> bool:
    """Early human escalate — only on *explicit* escalate flags.

    Frustration / high urgency alone must NOT skip specialists: those tickets still
    need a Fast/Deep draft (and Verifier). Escalating on ``frustrated=True`` alone
    was stranding runs at human_escalate with Billing forever QUEUED.
    """
    if state.get("force_escalate"):
        return True
    sentiment = state.get("sentiment_output")
    if isinstance(sentiment, dict) and sentiment.get("escalate") is True:
        return True
    frontline = state.get("frontline_output")
    if isinstance(frontline, dict) and frontline.get("escalate") is True:
        return True
    return False


def _no_escalation(state: State) -> bool:
    return not _needs_escalation(state)


def _complexity(state: State) -> str:
    raw = state.get("complexity")
    if isinstance(raw, str) and raw.strip():
        return raw.lower().strip()
    sentiment = state.get("sentiment_output")
    if isinstance(sentiment, dict) and sentiment.get("complexity"):
        return str(sentiment["complexity"]).lower().strip()
    return ""


def _recommended_agent(state: State) -> str:
    raw = state.get("recommended_agent")
    if isinstance(raw, str) and raw.strip():
        name = raw.strip()
        if name in SUPPORT_SPECIALIST_ROSTER:
            return name
        # Soft alias from older plans / models
        if name in {"faq_agent", "faq", "fast"}:
            return "fast_agent"
    sentiment = state.get("sentiment_output")
    if isinstance(sentiment, dict):
        name = str(sentiment.get("recommended_agent") or "").strip()
        if name in SUPPORT_SPECIALIST_ROSTER:
            return name
        if name in {"faq_agent", "faq", "fast"}:
            return "fast_agent"
    return ""


def resolve_support_specialist(state: State) -> str:
    """Pick the specialist node for this ticket (allowlisted).

    Preference: explicit sentiment recommendation → complexity → intent heuristics.
    """
    chosen = _recommended_agent(state)
    if chosen:
        return chosen

    complexity = _complexity(state)
    intent = _intent(state)

    if complexity in {"low", "simple"} or intent in {"faq", "general"}:
        return "fast_agent"
    if intent in {"billing", "payment", "refund", "invoice"}:
        return "billing_agent"
    if intent in {"outage", "status", "downtime"}:
        return "outage_agent"
    if intent in {"account", "password", "login", "access"}:
        return "account_agent"
    if intent in {"integration", "api", "webhook", "sdk"}:
        return "integration_agent"
    if intent in {"technical", "bug", "product"}:
        return "technical_agent"
    if complexity in {"high", "complex"}:
        return "technical_agent"
    return "fast_agent"


def _route_to(agent: str):
    def _cond(state: State) -> bool:
        return _no_escalation(state) and resolve_support_specialist(state) == agent

    return _cond


def _critic_ok(state: State) -> bool:
    if _revision_count(state) >= 2:
        return True
    approved = state.get("approved")
    if isinstance(approved, bool):
        return approved
    critic = state.get("quality_output")
    if isinstance(critic, dict) and "approved" in critic:
        return bool(critic["approved"])
    return False


def _debate_loop_enabled(state: State) -> bool:
    from agent_orchestrator.api.workflow_config import feature_enabled

    cfg = state.get("workflow_config")
    if not isinstance(cfg, dict):
        return True
    return feature_enabled(state, "debate_loop", False)


def _force_human_review(state: State) -> bool:
    from agent_orchestrator.api.workflow_config import feature_enabled

    return feature_enabled(state, "force_human_review", False)


def _critic_needs_revision(state: State) -> bool:
    return not _critic_ok(state)


def _approved_for_deliver(state: State) -> bool:
    return _critic_ok(state) and not _force_human_review(state)


def _force_human_pause(state: State) -> bool:
    """Pause for human when critic would otherwise deliver."""
    return _critic_ok(state) and _force_human_review(state)


def _active_specialist(state: State) -> str:
    route = str(state.get("route_taken") or "").strip()
    if route in SUPPORT_SPECIALIST_ROSTER:
        return route
    return resolve_support_specialist(state)


def _route_revision_to(agent: str):
    def _cond(state: State) -> bool:
        return (
            _debate_loop_enabled(state)
            and _critic_needs_revision(state)
            and _active_specialist(state) == agent
        )

    return _cond


def build_support_resolution_graph() -> Graph:
    """
    knowledge → frontline → sentiment →
      |-- escalate → human_escalate → deliver
      |-- fast_agent (cheap FAQ / simple)
      |-- technical | billing | account | outage | integration (deep)
            → quality_critic → revise | deliver | escalate
    """
    builder = GraphBuilder("support_resolution")
    llm_retry = RetryPolicy(
        max_attempts=3,
        backoff=BackoffStrategy.EXPONENTIAL,
        timeout_seconds=90,
    )
    # Cheap path: fewer retries / shorter timeout (cost + latency control).
    fast_retry = RetryPolicy(
        max_attempts=2,
        backoff=BackoffStrategy.EXPONENTIAL,
        timeout_seconds=45,
    )

    builder.add_node(
        "knowledge_lookup",
        "tool",
        config={"tool": "knowledge_lookup", "top_k": 5},
        retry_policy=RetryPolicy(max_attempts=1, timeout_seconds=15),
    )

    builder.add_node(
        "frontline",
        "llm_agent",
        config={
            "system_prompt": (
                "You are the frontline customer-support agent. Classify the ticket and "
                "draft a short preliminary reply grounded in the organisation knowledge "
                "context when provided. "
                "First write a short <<<THINKING>>>…<<<END_THINKING>>> block, then return JSON "
                "with keys: "
                "intent (one of: faq, technical, billing, account, outage, integration), "
                "summary (string), "
                "preliminary_reply (string), "
                "escalate (boolean — true if legal threat, VIP demand, or clearly needs human), "
                "confidence (0-1)."
            ),
            "user_template": (
                "Customer: {customer_name}\n"
                "Plan: {customer_plan}\n"
                "Subject: {subject}\n"
                "Message:\n{message}\n\n"
                "Organisation knowledge (uploaded docs — follow these for tone/policy):\n"
                "{knowledge_context}\n\n"
                "Built-in policy notes:\n" + SUPPORT_POLICY + "\n\n"
                "Think briefly, then return JSON only."
            ),
            "output_key": "frontline_output",
            "json_mode": True,
            "flatten_keys": ["intent", "summary", "preliminary_reply"],
            "temperature": 0.2,
            "emit_thinking": True,
            "stream_think_then_json": True,
        },
        retry_policy=llm_retry,
    )

    roster_csv = ", ".join(sorted(SUPPORT_SPECIALIST_ROSTER))
    builder.add_node(
        "sentiment",
        "llm_agent",
        config={
            "system_prompt": (
                "You are the sentiment + cost-routing agent for support tickets. "
                "Classify emotion AND complexity, then pick ONE specialist from the roster "
                "so simple questions stay on a cheap fast path and hard issues get a deep agent.\n"
                "First write a short <<<THINKING>>>…<<<END_THINKING>>> block explaining routing, "
                "then return JSON only with keys:\n"
                "- frustrated (boolean)\n"
                "- sentiment_label (calm|annoyed|frustrated|angry)\n"
                "- urgency (low|medium|high|critical)\n"
                "- complexity (low|medium|high) — low = FAQ/policy lookup; high = multi-step debug / refunds with risk\n"
                "- escalate (boolean — true ONLY for legal threats, VIP rage / cancel ultimatums, "
                "or repeated unresolved complaints that need a human *before* any auto-reply. "
                "Normal annoyance, damaged goods, or refund requests → escalate=false and pick a specialist)\n"
                "- recommended_agent (exactly one of: "
                + roster_csv
                + ")\n"
                "- plan_recommendation (\"fast_path\" if recommended_agent is fast_agent, else \"agentic_path\")\n"
                "- reason (short string explaining the routing choice and cost intent)\n"
                "Routing rules:\n"
                "1) FAQ, password how-to, simple policy → fast_agent + fast_path.\n"
                "2) Refunds / invoices / charges → billing_agent + agentic_path.\n"
                "3) Product bugs / troubleshooting → technical_agent + agentic_path.\n"
                "4) Login/account access → account_agent.\n"
                "5) Site-wide outage language → outage_agent.\n"
                "6) API keys, webhooks, SDK → integration_agent.\n"
                "Prefer fast_agent when confidence is high and complexity is low — every "
                "deep agent costs ~5–10× tokens."
            ),
            "user_template": (
                "Subject: {subject}\nMessage:\n{message}\n\n"
                "Frontline intent: {intent}\n"
                "Frontline summary:\n{summary}\n\n"
                "Think briefly, then return JSON only."
            ),
            "output_key": "sentiment_output",
            "json_mode": True,
            "flatten_keys": [
                "frustrated",
                "urgency",
                "complexity",
                "recommended_agent",
                "plan_recommendation",
                "sentiment_label",
            ],
            "temperature": 0.1,
            "emit_thinking": True,
            "stream_think_then_json": True,
        },
        retry_policy=fast_retry,
    )

    specialist_system = (
        "You are a specialist support agent. Prefer the organisation knowledge context "
        "and policy notes over inventing rules. Match the company's tone if described. "
        "Write a clear, empathetic customer-facing reply and a machine suggested_action. "
        "Return JSON with keys: draft_reply (string), suggested_action (string), "
        "internal_notes (string)."
    )

    specialist_user = (
        "Customer: {customer_name}\nPlan: {customer_plan}\n"
        "Subject: {subject}\nMessage:\n{message}\n\n"
        "Frontline summary: {summary}\n"
        "Preliminary reply: {preliminary_reply}\n"
        "Complexity: {complexity}\n"
        "Support path: {plan_recommendation}\n"
        "HUMAN REVISION REQUEST (highest priority):\n{human_feedback}\n"
        "Previous draft to revise:\n{previous_draft}\n"
        "Other revision feedback: {feedback}\n"
        "RECOVERY NOTES FROM FIXER (follow if present):\n{recovery_notes}\n\n"
        "Organisation knowledge (uploaded docs):\n{knowledge_context}\n\n"
        "Built-in policy:\n" + SUPPORT_POLICY + "\n\n"
        "Return JSON only. If a human revision request is present, revise the previous "
        "draft to satisfy it. Think in <<<THINKING>>> markers first."
    )

    # --- Fast / cheap path -------------------------------------------------
    builder.add_node(
        "fast_agent",
        "llm_agent",
        config={
            "system_prompt": (
                specialist_system
                + " You are the CHEAP fast-path agent: short FAQ / policy / how-to replies only. "
                "Do not deep-debug product bugs or invent refund amounts. Keep draft_reply concise. "
                "First write <<<THINKING>>>…<<<END_THINKING>>>, then JSON."
            ),
            "user_template": "Intent/route: fast_path\n" + specialist_user,
            "output_key": "specialist_output",
            "json_mode": True,
            "temperature": 0.2,
            "set_route": "fast_agent",
            "emit_thinking": True,
            "stream_think_then_json": True,
        },
        retry_policy=fast_retry,
    )

    # --- Deep / expensive specialists --------------------------------------
    deep_specs: list[tuple[str, str, str]] = [
        (
            "technical_agent",
            "technical",
            " You diagnose technical product issues; include structured troubleshooting steps.",
        ),
        (
            "billing_agent",
            "billing",
            " You handle billing, refunds, and invoices; never invent charge amounts.",
        ),
        (
            "account_agent",
            "account",
            " You handle account access, password reset guidance, and plan entitlements.",
        ),
        (
            "outage_agent",
            "outage",
            " You handle outage / status incidents; acknowledge impact and set clear next updates.",
        ),
        (
            "integration_agent",
            "integration",
            " You handle API, webhook, and SDK integration issues; ask for request ids & environment.",
        ),
    ]

    for node_name, label, specialty in deep_specs:
        builder.add_node(
            node_name,
            "llm_agent",
            config={
                "system_prompt": (
                    specialist_system
                    + specialty
                    + " First write <<<THINKING>>>…<<<END_THINKING>>>, then JSON."
                ),
                "user_template": f"Intent/route: {label}\n" + specialist_user,
                "output_key": "specialist_output",
                "json_mode": True,
                "temperature": 0.3,
                "set_route": node_name,
                "emit_thinking": True,
                "stream_think_then_json": True,
            },
            retry_policy=llm_retry,
        )

    builder.add_node(
        "quality_critic",
        "llm_agent",
        config={
            "system_prompt": (
                "You are a support quality critic (verifier). Check empathy, clarity, next steps, "
                "and alignment with the organisation knowledge / policy. "
                "Reject replies that invent policy or ignore uploaded guidelines. "
                "First write <<<THINKING>>>…<<<END_THINKING>>>, then return JSON: "
                "approved (boolean), score (0-10), feedback (string). "
                "Approve only if score >= 7."
            ),
            "user_template": (
                "Customer message:\n{message}\n\n"
                "Draft reply:\n{draft_reply}\n\n"
                "Suggested action: {suggested_action}\n"
                "Route taken: {route_taken}\n\n"
                "Organisation knowledge:\n{knowledge_context}\n\n"
                "Built-in policy:\n" + SUPPORT_POLICY + "\n\n"
                "Think briefly, then return JSON only."
            ),
            "output_key": "quality_output",
            "json_mode": True,
            "track_revisions": True,
            "temperature": 0.1,
            "emit_thinking": True,
            "stream_think_then_json": True,
        },
        retry_policy=llm_retry,
    )

    builder.add_node(
        "human_escalate",
        "checkpoint",
        config={
            "message": (
                "Escalation: review the draft before it goes to the customer "
                "(frustrated / high-risk ticket)."
            ),
            "preview_keys": [
                "subject",
                "message",
                "intent",
                "frustrated",
                "urgency",
                "complexity",
                "recommended_agent",
                "plan_recommendation",
                "draft_reply",
                "preliminary_reply",
                "suggested_action",
                "sentiment_output",
            ],
        },
        retry_policy=RetryPolicy(max_attempts=1, timeout_seconds=None),
    )

    builder.add_node(
        "fixer",
        "llm_agent",
        config={
            "system_prompt": (
                "You are a recovery specialist for support agents. Another agent failed. "
                "Diagnose the error and write concrete recovery notes so that agent can "
                "succeed on retry (valid JSON, safer claims, simpler reply). "
                "Return JSON with keys: recovery_notes (string), likely_cause (string)."
            ),
            "user_template": (
                "Failed agent: {failed_node}\n"
                "Error:\n{failure_error}\n\n"
                "Subject: {subject}\n"
                "Message:\n{message}\n"
                "Draft so far:\n{draft_reply}\n\n"
                "Return JSON only."
            ),
            "output_key": "fixer_output",
            "json_mode": True,
            "flatten_keys": ["recovery_notes", "likely_cause"],
            "temperature": 0.2,
        },
        retry_policy=RetryPolicy(max_attempts=2, timeout_seconds=60),
    )

    builder.add_node(
        "deliver",
        "tool",
        config={"tool": "deliver_ticket"},
        retry_policy=RetryPolicy(max_attempts=1, timeout_seconds=10),
    )

    builder.set_entry("knowledge_lookup")
    builder.add_edge("knowledge_lookup", "frontline")
    builder.add_edge("frontline", "sentiment")

    # After sentiment: escalate OR route to one specialist from the roster
    builder.add_edge(
        "sentiment",
        "human_escalate",
        condition=_needs_escalation,
        label="escalate",
    )
    for agent in sorted(SUPPORT_SPECIALIST_ROSTER):
        builder.add_edge(
            "sentiment",
            agent,
            condition=_route_to(agent),
            label=f"route_{agent}",
        )
    # Safety fallback if something went wrong with conditions
    builder.add_edge(
        "sentiment",
        "fast_agent",
        condition=_no_escalation,
        label="fallback_fast",
    )

    for specialist in sorted(SUPPORT_SPECIALIST_ROSTER):
        builder.add_edge(specialist, "quality_critic")

    builder.add_edge(
        "quality_critic",
        "human_escalate",
        condition=_force_human_pause,
        label="force_human_review",
    )
    builder.add_edge(
        "quality_critic",
        "deliver",
        condition=_approved_for_deliver,
        label="approved",
    )
    for specialist in sorted(SUPPORT_SPECIALIST_ROSTER):
        builder.add_edge(
            "quality_critic",
            specialist,
            condition=_route_revision_to(specialist),
            label=f"revise_{specialist}",
        )
    builder.add_edge(
        "quality_critic",
        "human_escalate",
        condition=lambda s: _critic_needs_revision(s)
        and not any(_route_revision_to(a)(s) for a in SUPPORT_SPECIALIST_ROSTER),
        label="escalate_unknown",
    )

    builder.add_edge("human_escalate", "deliver")
    builder.mark_terminal("deliver")

    return builder.compile()


def default_support_state(
    *,
    subject: str,
    message: str,
    customer_name: str = "Customer",
    customer_plan: str = "unknown",
    customer_email: str | None = None,
    source: str = "manual",
    external_ticket_id: str | None = None,
) -> dict:
    state = {
        "subject": subject,
        "message": message,
        "customer_name": customer_name,
        "customer_plan": customer_plan,
        "customer_email": customer_email or "",
        "source": source,
        "external_ticket_id": external_ticket_id,
        "topic": subject,  # for UI title reuse
        "intent": "",
        "summary": "",
        "preliminary_reply": "",
        "draft_reply": "",
        "suggested_action": "",
        "feedback": "",
        "human_feedback": "",
        "previous_draft": "",
        "pending_human_revision": False,
        "recovery_notes": "",
        "fixer_used_for": [],
        "frustrated": False,
        "urgency": "medium",
        "complexity": "",
        "recommended_agent": "",
        "plan_recommendation": "",
        "route_taken": "",
        "approved": False,
        "revision_count": 0,
        "report": "",
        "knowledge_context": "",
        **default_budget_fields(),
    }
    return state
