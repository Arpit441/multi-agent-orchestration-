"""Dynamic execution plans produced by the Planner node."""

from __future__ import annotations

from typing import Any

from agent_orchestrator.core.budget import ensure_budget_state
from agent_orchestrator.core.state import State

# Legacy logical types → graph nodes (optional on plan steps; prefer explicit ``node``).
PLAN_TYPE_TO_NODE: dict[str, str] = {
    "research": "researcher",
    "write": "writer",
    "critic": "critic",
}

# Specialists the research planner may schedule (never includes ``planner`` itself).
RESEARCH_PLANNABLE_NODES: frozenset[str] = frozenset(
    {
        "knowledge_lookup",
        "researcher",
        "writer",
        "source_guard",
        "critic",
        "deliver",
    }
)

FAST_PATH_PLAN: list[dict[str, Any]] = [
    {
        "step_id": "1",
        "node": "knowledge_lookup",
        "reason": "Quick scan of uploaded docs",
    },
    {
        "step_id": "2",
        "node": "researcher",
        "reason": "Single bounded research pass (budget-aware fast path)",
    },
    {
        "step_id": "3",
        "node": "writer",
        "reason": "Draft report without extra debate loops",
    },
    {
        "step_id": "4",
        "node": "deliver",
        "reason": "Hand off the answer",
    },
]

AGENTIC_PATH_PLAN: list[dict[str, Any]] = [
    {
        "step_id": "1",
        "node": "knowledge_lookup",
        "reason": "Check organisation knowledge first",
    },
    {
        "step_id": "2",
        "node": "researcher",
        "reason": "Full ReAct research with tools",
    },
    {
        "step_id": "3",
        "node": "writer",
        "reason": "Draft grounded report",
    },
    {
        "step_id": "4",
        "node": "source_guard",
        "reason": "Keep only verified citation URLs",
    },
    {
        "step_id": "5",
        "node": "critic",
        "reason": "Quality gate",
    },
    {
        "step_id": "6",
        "node": "deliver",
        "reason": "Hand off the answer",
    },
]


def _as_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _step_to_node(item: dict[str, Any]) -> str | None:
    raw_node = str(item.get("node") or "").strip()
    if raw_node:
        return raw_node
    step_type = str(item.get("type") or "").strip().lower()
    return PLAN_TYPE_TO_NODE.get(step_type)


def _normalize_steps(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(raw, start=1):
        if not isinstance(item, dict):
            continue
        node = _step_to_node(item)
        if not node:
            continue
        step: dict[str, Any] = {
            "step_id": str(item.get("step_id") or idx),
            "node": node,
            "reason": str(item.get("reason") or ""),
        }
        step_type = str(item.get("type") or "").strip().lower()
        if step_type in PLAN_TYPE_TO_NODE:
            step["type"] = step_type
        out.append(step)
    return out


def finalize_plan_steps(plan_steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Keep planner order; drop unknown nodes and repeat visits (first wins)."""
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for step in plan_steps:
        node = str(step.get("node") or _step_to_node(step) or "").strip()
        if not node or node in seen:
            continue
        seen.add(node)
        item: dict[str, Any] = {
            "step_id": str(len(out) + 1),
            "node": node,
            "reason": str(step.get("reason") or "").strip(),
        }
        if step.get("type"):
            item["type"] = step["type"]
        out.append(item)
    return out


def ensure_quality_pipeline_steps(
    plan: list[dict[str, Any]],
    *,
    recommendation: str,
    fact_check: bool,
    debate_loop: bool,
) -> list[dict[str, Any]]:
    """Keep planner order but add verifier (and source guard) when quality path is expected."""
    require_verifier = recommendation == "agentic_path" or debate_loop
    if not require_verifier or not plan:
        return plan
    nodes = [str(s.get("node")) for s in plan]
    if "writer" not in nodes:
        return plan

    steps = [dict(s) for s in plan]

    if fact_check and "source_guard" not in nodes:
        for i, s in enumerate(steps):
            if s.get("node") == "writer":
                steps.insert(
                    i + 1,
                    {
                        "node": "source_guard",
                        "reason": "Verify citations against search results",
                    },
                )
                break

    nodes = [str(s.get("node")) for s in steps]
    if "critic" not in nodes:
        deliver_idx = next(
            (i for i, s in enumerate(steps) if s.get("node") == "deliver"),
            len(steps),
        )
        steps.insert(
            deliver_idx,
            {
                "node": "critic",
                "reason": "Score report quality before delivery",
            },
        )

    return finalize_plan_steps(steps)


def canonicalize_plan(plan_steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Backward-compatible alias — order is no longer forced to research → write → critic."""
    normalized = _normalize_steps(plan_steps)
    return finalize_plan_steps(normalized)


def expand_plan_to_nodes(
    plan_steps: list[dict[str, Any]],
    available_nodes: set[str],
    *,
    include_source_guard: bool = True,  # noqa: ARG001 — kept for call-site compatibility
) -> list[str]:
    """Map plan steps to graph node names in planner order (no auto-injected agents)."""
    queue: list[str] = []
    for step in plan_steps:
        node = str(step.get("node") or _step_to_node(step) or "")
        if not node or node not in available_nodes:
            continue
        if queue and queue[-1] == node:
            continue
        queue.append(node)

    if "deliver" in available_nodes and (not queue or queue[-1] != "deliver"):
        queue.append("deliver")
    return queue


def seed_fallback_plan(state: State, *, reason: str = "") -> None:
    """Install a deterministic fast-path plan when the Planner LLM is unavailable."""
    ensure_budget_state(state)
    plan = list(FAST_PATH_PLAN)
    note = reason.strip() or "Planner unavailable"
    state.set("execution_plan", plan)
    state.set("plan_recommendation", "fast_path")
    state.set(
        "plan_reasoning",
        f"Fallback plan used ({note}). Continuing with a bounded fast-path team.",
    )
    state.set("estimated_tokens", 2500)
    state.set("estimated_time_ms", 45_000)
    state.set(
        "planner_output",
        {
            "plan": plan,
            "estimated_tokens": 2500,
            "estimated_time_ms": 45_000,
            "recommendation": "fast_path",
            "reasoning": state.get("plan_reasoning"),
            "fallback": True,
        },
    )
    state.set("planner_degraded", True)
    state.set("use_dynamic_plan", False)
    state.set("plan_queue", [])
    state.set("plan_cursor", 0)
    if not state.get("circuit_breaker_triggered"):
        state.set("execution_mode", "fast_fallback")


def apply_planner_result(state: State, *, available_nodes: set[str] | None = None) -> bool:
    """Normalize planner JSON into state and build ``plan_queue``.

    Returns True when a usable dynamic plan was activated.
    Enforces: if estimated_tokens > 80% of max_tokens_total → fast_path + simplified plan.
    """
    from agent_orchestrator.api.workflow_config import feature_enabled

    ensure_budget_state(state)
    budget = state.get("budget") or {}
    max_tokens = _as_int(budget.get("max_tokens_total"), 8000)
    threshold = int(max_tokens * 0.8)

    payload = state.get("planner_output")
    if not isinstance(payload, dict):
        payload = {}

    plan = _normalize_steps(payload.get("plan") or state.get("execution_plan"))
    estimated_tokens = _as_int(
        payload.get("estimated_tokens", state.get("estimated_tokens")), 0
    )
    estimated_time_ms = _as_int(
        payload.get("estimated_time_ms", state.get("estimated_time_ms")), 0
    )
    recommendation = str(
        payload.get("recommendation") or state.get("plan_recommendation") or ""
    ).strip().lower()
    reasoning = str(payload.get("reasoning") or state.get("plan_reasoning") or "")

    if recommendation not in {"fast_path", "agentic_path"}:
        recommendation = "agentic_path" if estimated_tokens <= threshold else "fast_path"

    forced_fast = estimated_tokens > threshold
    if forced_fast:
        recommendation = "fast_path"
        plan = list(FAST_PATH_PLAN)
        if reasoning:
            reasoning = f"{reasoning} | Budget guard: estimated_tokens {estimated_tokens} > 80% of {max_tokens}."
        else:
            reasoning = (
                f"Budget guard forced fast_path: estimated_tokens {estimated_tokens} "
                f"> 0.8 * max_tokens_total ({threshold})."
            )

    if not plan:
        plan = list(FAST_PATH_PLAN if recommendation == "fast_path" else AGENTIC_PATH_PLAN)
    else:
        plan = finalize_plan_steps(plan)
        if not plan:
            plan = list(FAST_PATH_PLAN if recommendation == "fast_path" else AGENTIC_PATH_PLAN)

    fact_check = feature_enabled(state, "fact_check_critic", True)
    debate_loop = feature_enabled(state, "debate_loop", False)
    plan = ensure_quality_pipeline_steps(
        plan,
        recommendation=recommendation,
        fact_check=fact_check,
        debate_loop=debate_loop,
    )

    # Persist planner artifacts (checkpointed with the rest of state).
    state.set("execution_plan", plan)
    state.set("plan_recommendation", recommendation)
    state.set("plan_reasoning", reasoning)
    state.set("estimated_tokens", estimated_tokens)
    state.set("estimated_time_ms", estimated_time_ms)
    state.set(
        "planner_output",
        {
            "plan": plan,
            "estimated_tokens": estimated_tokens,
            "estimated_time_ms": estimated_time_ms,
            "recommendation": recommendation,
            "reasoning": reasoning,
        },
    )

    if recommendation == "fast_path":
        state.set("execution_mode", "fast_fallback")
    else:
        # Don't undo an already-tripped circuit breaker.
        if not state.get("circuit_breaker_triggered"):
            state.set("execution_mode", "agentic")

    # Feature flag: keep planner artifacts but follow static edges.
    if not feature_enabled(state, "dynamic_planning", True):
        state.set("use_dynamic_plan", False)
        state.set("plan_queue", [])
        state.set("plan_cursor", 0)
        return False

    nodes = available_nodes or set()
    queue = expand_plan_to_nodes(plan, nodes) if nodes else []
    # Only activate dynamic plan when we can resolve at least one step to a graph node.
    if not queue:
        state.set("use_dynamic_plan", False)
        state.set("plan_queue", [])
        state.set("plan_cursor", 0)
        return False

    state.set("plan_queue", queue)
    state.set("plan_cursor", 0)
    state.set("use_dynamic_plan", True)
    return True


def next_planned_node(state: State) -> str | None:
    """Advance the plan cursor and return the next graph node, or None if exhausted."""
    if not state.get("use_dynamic_plan"):
        return None
    queue = state.get("plan_queue") or []
    if not isinstance(queue, list) or not queue:
        state.set("use_dynamic_plan", False)
        return None
    cursor = _as_int(state.get("plan_cursor"), 0)
    if cursor >= len(queue):
        state.set("use_dynamic_plan", False)
        return None
    node = str(queue[cursor])
    state.set("plan_cursor", cursor + 1)
    state.set("current_plan_step", node)
    return node
