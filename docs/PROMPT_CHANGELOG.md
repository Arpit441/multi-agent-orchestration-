# Prompt & behavior changelog

Log **meaningful** changes to prompts, thresholds, models, or planner policy—not every commit.

Format:

```text
## YYYY-MM-DD — short title
- **Area:** planner | researcher | writer | critic | plan_exec | model | UI
- **Change:** what you changed
- **Why:** user bug / interview demo / cost / quality
- **Verify:** pytest targets + manual topic(s) you re-ran
```

---

## Example

## 2026-08-09 — Variable plan order + agentic quality gates
- **Area:** plan_exec, planner prompt, UI
- **Change:** Planner orders nodes explicitly; runtime injects source_guard + critic on agentic_path when writer present.
- **Why:** Pipeline was hardcoded; verifier was skipped on minimal plans.
- **Verify:** `pytest tests/test_planner.py -q`; manual topic “best hiring portals”.

---

*(Add entries below.)*
