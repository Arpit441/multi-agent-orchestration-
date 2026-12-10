"""Verify the routing & budget evaluation benchmark runs cleanly offline."""

from __future__ import annotations

import asyncio
import importlib.util
import sys
from pathlib import Path


def _load_eval_module():
    path = Path(__file__).resolve().parent.parent / "benchmarks" / "eval_routing.py"
    spec = importlib.util.spec_from_file_location("eval_routing", path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_offline_routing_and_budget_benchmark() -> None:
    mod = _load_eval_module()
    summary = asyncio.run(mod.run_benchmark(live=False))
    assert summary["total_cases"] == len(mod.EVAL_CASES)
    assert summary["routing_accuracy_pct"] == 100.0
    assert summary["avg_fast_path_tokens"] < summary["avg_deep_path_tokens"]
    assert summary["fast_vs_deep_token_savings_pct"] > 50.0
    cb = summary["circuit_breaker_stress"]
    assert cb["tripped"] is True
    assert cb["completed_gracefully"] is True
    assert cb["final_mode"] == "fast_fallback"
