# Interview prep: judgment, boundaries, operability & tradeoffs

Use this doc when interviewers push past “what does it do?” into **why you built it this way**, **what you refused to build**, and **how you’d run it in production**. Everything here is aligned with the actual codebase—adjust only if your fork diverges.

**Companion:** tactical Q&A and demo script live in [`INTERVIEW_PREP.md`](INTERVIEW_PREP.md).

---

## 1. One sentence you own

> I built a **durable graph runtime** for LLM workflows: explicit state, budgets, checkpoints, and human gates—agents are **plugins**, not the architecture.

If you only remember one line, use that.

---

## 2. Judgment (decisions worth defending)

### 2.1 Orchestration vs “multi-agent swarm”

**Decision:** Control flow is a **declared graph** (nodes + conditional edges). Optional **dynamic `plan_queue`** after the planner; otherwise static edges.

**Why:** Reliability and debuggability beat emergent agent chatter. You can trace `run_id → node → state_diff → next_node`. Handoffs are auditable.

**Interview line:** “It’s multi-agent in *roles* (research, write, verify), not a free-form swarm. That’s intentional for SDE-owned systems.”

---

### 2.2 Planner: variable order, non-variable quality gates

**Decision:** Planner returns an **ordered list of graph nodes** (`knowledge_lookup`, `researcher`, `writer`, `source_guard`, `critic`, `deliver`). Order is topic-specific. On **`agentic_path`** (and Deep Research / debate), if `writer` is present we **enforce** `source_guard` + `critic` when the planner skips them.

**Why:** Full autonomy on sequencing; **policy** on “don’t ship unverified reports” when we promised quality.

**Tradeoff:** Slight tension between “planner owns the team” and “runtime injects steps.” Defend as **guardrails**, like middleware auth—not overriding business logic, enforcing invariants.

---

### 2.3 Fast path vs agentic path

**Decision:** Planner recommends `fast_path` or `agentic_path`; budget guard can **force** fast path when estimated tokens &gt; ~80% of `max_tokens_total`. Circuit breaker can degrade mid-run to `fast_fallback`.

**Why:** Users get *some* answer under pressure instead of a hung run or empty failure.

**Interview line:** “Autonomy is **budget-scoped**. The system degrades gracefully; it doesn’t pretend unlimited ReAct.”

---

### 2.4 HITL: not on every run

**Decision:** Research: human only after critic stays weak (and auto-revise loops exhaust if Deep Research / `debate_loop`). Support: optional force review; otherwise critic + escalation rules.

**Why:** HITL is expensive and slow. Use it when automation has **failed a defined quality bar**, not as default UX.

---

### 2.5 Fixer: once per failed node

**Decision:** After retries exhaust, run **Fixer** at most **once per node name**, write recovery notes, retry the failed node once—no Fixer loop.

**Why:** Recovery without unbounded “agent fixes agent” spend.

---

### 2.6 Citations: source guard, not hope

**Decision:** Writer instructed to cite only search URLs; **`source_guard`** strips links not in `search_results`.

**Why:** Reduces hallucinated citations without claiming zero hallucination elsewhere.

**Honest limit:** Lexical KB + web search quality cap the ceiling; guard is **necessary, not sufficient**.

---

### 2.7 SQLite checkpoints in-process

**Decision:** Full state JSON snapshots before/after each node; API and runner in one process (demo/portfolio scale).

**Why:** Simple durability story: crash → resume from `current_node`. No Redis/Temporal required to **prove** the design.

**When challenged:** “Correct for portfolio and single-tenant demo; wrong default for multi-tenant SaaS at scale”—see §6.

---

### 2.8 Own engine vs LangGraph / CrewAI

**Decision:** Custom `GraphRunner`, registry, state machine.

**Why:** Portfolio goal was to **show** retries, HITL, checkpoints, and illegal transition guards—not hide them behind a framework.

**Not a claim:** That custom is always better in production. It’s **legible** for interviews and fully owned.

---

### 2.9 Support cost routing (fast vs deep)

**Decision:** Support tickets go through **sentiment** which outputs `complexity`, `recommended_agent` (from a fixed **roster**), and `plan_recommendation` (`fast_path` vs `agentic_path`). Simple FAQs hit **`fast_agent`** (cheaper/shorter timeout); hard issues hit deep specialists (`technical`, `billing`, `account`, `outage`, `integration`); **quality_critic** verifies; angry/high-risk → **human_escalate**.

**Why:** Same economic pattern as research planner — not every message deserves a deep specialist. At scale, FAQs must not burn deep-agent tokens.

**Interview line:** “Sentiment is our support router: cheap path for ‘refund policy?’ vs deep path for ‘debug my webhook.’”

---

## 3. Boundaries (what we deliberately do *not* do)

| Boundary | What we do instead |
|----------|-------------------|
| Unbounded tool loops | ReAct capped (`max_tool_iterations` / calls); circuit breaker |
| Support invents specialists | Fixed support roster; sentiment picks one |
| Planner invents arbitrary agents | Fixed allowlist of graph node names |
| Planner reordering quality to skip verify | Policy injects critic/source_guard on agentic/deep when `writer` runs |
| Every run needs a human | Auto-deliver on critic pass; HITL on sustained failure |
| Infinite writer↔critic debate | `MAX_AUTO_REVISIONS`; then HITL or deliver (support has stricter caps) |
| Fixer forever | `fixer_used_for` set |
| Embeddings / vector DB (today) | Lexical KB overlap—documented as demo-grade |
| Real Zendesk in core path | Simulated integration; hooks for idempotent ticket start |
| Multi-region / horizontal scale | Single process; design notes only |
| Strong prompt-injection guarantees | Session auth + rate limits; no claim of full LLM security |

**Phrase to use:** “We **bounded** autonomy—tokens, steps, tools, fixer, and graph terminal nodes.”

---

## 4. Operability (how you’d run and debug it)

### 4.1 Lifecycle

1. **Start:** `POST /api/runs` with graph + topic; optional `Idempotency-Key`, `config_override`, `ui_preset` (`deep_research`).
2. **Observe:** Dashboard polls `GET /api/runs/{id}`; SSE `/live` for thinking tokens and `plan_ready`.
3. **Pause:** `PAUSED` on checkpoint nodes; approve / reject / revise APIs.
4. **Resume:** `POST /resume` after crash or interrupt; orphaned `RUNNING` marked failed on startup.
5. **Complete / fail:** Terminal states enforced; illegal transitions raise `IllegalStateTransition`.

### 4.2 What to look at when something goes wrong

| Symptom | First checks |
|---------|----------------|
| Run stuck “Working” | `current_node`, last trace event, budget / `circuit_breaker_triggered` |
| Empty or bad report | `search_results`, `source_guard` output, `research_trace` |
| Human never prompted | `debate_loop`, critic score vs threshold, `revision_count` |
| Planner “wrong” team | `execution_plan`, `plan_queue`, `plan_recommendation` in state |
| Cost spike | `budget.tokens_used`, path badge, planner `estimated_tokens` |

### 4.3 CI and local dev

- **CI:** GitHub Actions runs `pytest -q` on push/PR—**no Gemini key required** (stubs/mocks in tests).
- **Local:** `uvicorn` + `.env` for API keys; SQLite `orchestrator.db` for runs.

**Interview line:** “Merge gate is unit/integration tests without live LLM—agent behavior changes need evals before I’d trust them in CI.” (Eval harness is a **future** improvement; say so honestly if asked.)

### 4.4 Security / abuse (portfolio level)

- Optional `APP_PASSWORD` / session; API key for scripts; rate limits on sensitive routes.
- **Do not claim** full SSRF/injection hardening unless you’ve audited `browse_url` and tool inputs—say “timeouts, bounded fetches, allowlist would be next step.”

---

## 5. Tradeoffs cheat sheet

| Choice | Upside | Downside | When I’d revisit |
|--------|--------|----------|------------------|
| Graph + plan queue | Traceable, testable routing | Planner + policy must stay in sync | More workflows |
| Variable node order | Topic-fit pipelines | Harder to explain in one diagram | Planner eval set |
| In-process runner | Simple deploy | API and work compete for CPU | Worker queue |
| SQLite snapshots | Easy resume demo | Write amplification, not multi-writer | Postgres + job table |
| Lexical KB | No embedding infra | Weak paraphrase retrieval | pgvector / embeddings |
| DuckDuckGo-style search | Free demo | Noisy / blocked in prod | Paid search API + cache |
| Gemini via thread pool | FastAPI stays async | Thread overhead | Native async client |
| Critic score routing | Clear HITL trigger | Threshold is arbitrary | Offline eval for threshold |
| Dynamic planning feature flag | Can fall back to static edges | Two behaviors to test | Single path once stable |

---

## 6. Scale story (honest “SDE-3 at 10×”)

If they ask “production?”—don’t pretend this deploy *is* production. Walk this path:

1. **Split API and worker** — API enqueues run; worker(s) run `GraphRunner`; idempotent step execution.
2. **Postgres** (or Temporal) — run row + checkpoint versions; lease/lock on `run_id`.
3. **Object store** — large state blobs if traces grow.
4. **Redis** — rate limits, search cache, SSE fan-out.
5. **Eval pipeline** — golden topics/tickets; citation validity, cost p95, HITL rate.
6. **Observability** — structured log per node; metric: tokens/latency by node and path.

**Line:** “The **abstractions** (state, graph, checkpoints) survive; the **deployment** changes.”

---

## 7. “Defend this” scenarios (short answers)

**“Why not LangGraph?”**  
I wanted owned, visible control of checkpoints, transitions, and HITL. Frameworks are fine for product velocity; this repo proves I understand what they’re wrapping.

**“Is the planner real autonomy?”**  
Bounded autonomy: it picks **which** allowed nodes and **order**, under budget and quality policy. Not open-ended tool creation.

**“What if the planner is wrong?”**  
Fallback plans, budget guard, feature flags, static edges if dynamic plan fails to activate, and quality injection on agentic path.

**“Multi-agent or pipeline?”**  
Both: **pipeline orchestration**, **agent cognition** inside nodes. Reliability comes from the pipeline.

**“Biggest production gap?”**  
No worker isolation, no embedding retrieval, no systematic LLM eval in CI yet—I'd prioritize eval + worker split before more agents.

**“Hardest bug class?”**  
Almost-JSON from LLM, UI race with polling/SSE, routing on critic score vs boolean approve—fixed with salvage parsers, presentation locks, explicit score threshold.

---

## 8. What *not* to say

- “Fully autonomous agents with no limits.”
- “Production-ready RAG” (lexical KB only today).
- “We never hardcode anything” (quality gates and graph edges are policy).
- “More agents = better” without reliability/cost story.

---

## 9. 5-minute verbal drill

Practice out loud, in order:

1. **Thesis** (§1)  
2. **One boundary** (e.g. bounded ReAct + circuit breaker)  
3. **One tradeoff** (SQLite vs Postgres—why SQLite here)  
4. **One operability path** (stuck run → trace + state keys)  
5. **Scale** (§6 in two sentences)

Repeat until you can do it without reading.

---

## 10. Files that back your claims

| Topic | Code |
|-------|------|
| Execute loop, plan, fixer | `src/agent_orchestrator/core/runner.py` |
| State machine | `src/agent_orchestrator/core/state.py` |
| Plan queue & quality gates | `src/agent_orchestrator/core/plan_exec.py` |
| Budget / circuit breaker | `src/agent_orchestrator/core/budget.py` |
| Research routing | `src/agent_orchestrator/examples/research_report_pipeline.py` |
| Workflow presets | `src/agent_orchestrator/api/workflow_config.py` |
| API surface | `src/agent_orchestrator/api/routes.py` |

---

## 11. Maintaining an AI project (how you *operate* it over time)

LLM apps rot when **models, prompts, and tools** change silently. Maintenance means **versioning behavior**, **regression checks**, and **controlled rollouts**—same discipline as any backend, with extra eval surface.

### 11.1 What “maintenance” means here

| Layer | What drifts | What you maintain |
|-------|-------------|-------------------|
| **Model** | `GEMINI_MODEL`, API behavior, rate limits | Pin model id; re-run smoke + eval before bump |
| **Prompts** | System/user templates in graph configs | Treat as code: PR review, changelog note |
| **Graph / policy** | Edges, thresholds, `plan_exec` gates | Unit tests + golden routing tests |
| **Tools** | Search, browse, KB | Mock in CI; monitor failure rate live |
| **UI** | Trace viewer, planner UX | Manual demo script after UI changes |
| **Dependencies** | Python packages, Gemini SDK | CI on every PR; pin major versions |

**Interview line:** “I maintain the **orchestration contract** in tests; I maintain **agent behavior** with a small eval set and pinned models—not by eyeballing one demo topic.”

---

### 11.2 Day-to-day workflow (solo / portfolio)

1. **Every code change**  
   - Run `pytest -q` locally (matches CI).  
   - If you touched planner, critic routing, or `plan_exec`: run `tests/test_planner.py` and any graph/routing tests.

2. **Every prompt or threshold change**  
   - Note *what* you changed (e.g. critic threshold, planner allowlist) in commit message.  
   - Manually run **2–3 fixed topics** (one easy, one ambiguous, one budget-tight) and save run ids or screenshots.  
   - Optional: add one line to a running log file `docs/PROMPT_CHANGELOG.md` (date, node, intent).

3. **Model or env change** (`.env` `GEMINI_MODEL`)  
   - Re-run the same fixed topics.  
   - Watch: JSON parse failures, planner plan shape, token bar, citation strip rate.

4. **Before interviews / demos**  
   - Fresh run on one topic end-to-end.  
   - Confirm API key, uvicorn, no stale `RUNNING` ghosts in DB.

---

### 11.3 What CI gives you today (and what it doesn’t)

**Today:** GitHub Actions runs full `pytest -q` without requiring Gemini (stubs/mocks).

**CI does *not* yet catch:**  
- Worse prose quality  
- Planner choosing bad order  
- Hallucinated citations  

**Next step when you “maintain for real”:** add `tests/eval/` or `tests/golden/` — deterministic checks on **routing** and **citation validity** using recorded state fixtures (no live LLM in CI).

---

### 11.4 Recommended maintenance tiers

**Tier A — minimum (you can claim this now)**  
- CI green on every push  
- Pinned model in `.env.example`  
- Manual regression topics documented in `INTERVIEW_PREP.md` demo script  
- README + `INTERVIEW_JUDGMENT.md` aligned with behavior  

**Tier B — credible SDE-3 maintenance**  
- `docs/PROMPT_CHANGELOG.md` or ADR per major behavior change  
- 10–30 golden fixtures: input state → expected next node / expected URLs in report  
- Weekly (or pre-release) **smoke job** with real API key in GitHub Actions `workflow_dispatch` only  

**Tier C — production team**  
- Separate staging model + prod model  
- Metrics: tokens/run, p95 latency, % HITL, % circuit breaker, tool error rate  
- Alert on parse-error spike or cost anomaly  
- Prompts in config service or git tag per release  

---

### 11.5 Change checklist (copy before merging)

```
[ ] pytest -q passes
[ ] If prompts/graph/plan_exec changed: manual run on fixed topic ___
[ ] If GEMINI_MODEL changed: compare token usage + JSON failures on same topic
[ ] If API routes/auth changed: smoke start → poll → complete path
[ ] README / INTERVIEW_JUDGMENT still accurate (one line)
[ ] No secrets in commits (.env only local)
```

---

### 11.6 When something breaks in production (playbook)

1. **Identify layer:** model API vs parse vs routing vs tool vs budget.  
2. **Pull run:** `state`, `trace`, `plan_queue`, `circuit_breaker_reason`.  
3. **Mitigate:** lower traffic, switch `fast_path` default, disable `debate_loop`, or pin previous model.  
4. **Fix forward:** prompt tweak + test; eval fixture so it doesn’t regress.  
5. **Postmortem:** one paragraph—was it unbounded autonomy or missing guardrail?

---

### 11.7 How to answer “How do you maintain an AI project?”

> “Same as any service: CI, code review, pinned dependencies. **Additionally:** prompts and models are versioned behavior—I keep a small golden eval set, smoke tests on model bumps, and structured traces so I can see which **node** regressed. The orchestrator is stable; most churn is in node configs, so tests focus on routing, budgets, and citation rules—not on judging prose in CI.”

---

*Last aligned with: dynamic plan order, agentic quality gates, trace viewer plan-after-pipeline UX.*
