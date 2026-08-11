# Interview Q&A — Agent Orchestrator (Complete Guide)

Everything an interviewer might ask: **what you built**, **why**, **how it works**, **tradeoffs**, **operability**, **behavioral angles**, and **future roadmap**. Aligned with the actual codebase — adjust only if your fork diverges.

**Companions:**
- [`PROJECT_GUIDE.md`](PROJECT_GUIDE.md) — file map, tech stack, dependencies, techniques
- [`README.md`](README.md) — setup, demo, API summary

---

## Table of contents

1. [One sentence you own](#1-one-sentence-you-own)
2. [Elevator pitch & project overview Q&A](#2-elevator-pitch--project-overview-qa)
3. [Architecture & system design Q&A](#3-architecture--system-design-qa)
4. [Core engine Q&A (graph, state, runner)](#4-core-engine-qa-graph-state-runner)
5. [LLM, agents & ReAct Q&A](#5-llm-agents--react-qa)
6. [Research workflow Q&A](#6-research-workflow-qa)
7. [Customer support workflow Q&A](#7-customer-support-workflow-qa)
8. [API, persistence & operability Q&A](#8-api-persistence--operability-qa)
9. [Frontend & dashboard Q&A](#9-frontend--dashboard-qa)
10. [Security, auth & abuse Q&A](#10-security-auth--abuse-qa)
11. [Testing & CI Q&A](#11-testing--ci-qa)
12. [Performance, cost & reliability Q&A](#12-performance-cost--reliability-qa)
13. [Comparison questions (LangGraph, CrewAI, etc.)](#13-comparison-questions-langgraph-crewai-etc)
14. [Judgment & design decisions (defend this)](#14-judgment--design-decisions-defend-this)
15. [Boundaries (what we deliberately do not do)](#15-boundaries-what-we-deliberately-do-not-do)
16. [Tradeoffs cheat sheet](#16-tradeoffs-cheat-sheet)
17. [“Defend this” rapid scenarios](#17-defend-this-rapid-scenarios)
18. [Behavioral & experience questions](#18-behavioral--experience-questions)
19. [5-minute demo script](#19-5-minute-demo-script)
20. [5-minute verbal drill](#20-5-minute-verbal-drill)
21. [Maintaining an AI project over time](#21-maintaining-an-ai-project-over-time)
22. [Future roadmap & extensions](#22-future-roadmap--extensions)
23. [What not to say](#23-what-not-to-say)
24. [Files that back your claims](#24-files-that-back-your-claims)
25. [Rapid-fire cheat sheet (30-second answers)](#25-rapid-fire-cheat-sheet-30-second-answers)

---

## 1. One sentence you own

> I built a **durable graph runtime** for LLM workflows: explicit state, budgets, checkpoints, and human gates — agents are **plugins**, not the architecture.

If you only remember one line, use that.

---

## 2. Elevator pitch & project overview Q&A

### Q: What is this project in one minute?

**A:** A custom multi-agent orchestration engine — like LangGraph conceptually, but I own every layer. You define workflows as graphs (nodes + edges). Each node can be an LLM agent, a tool, or a human checkpoint. State flows between nodes; the runner handles retries, timeouts, budgets, and crash resume. Two demos prove it: a **research report** pipeline with web search and citation guard, and a **customer support** pipeline that routes tickets to one cheap or deep specialist. A web dashboard shows live agent handoffs, token usage, and human review.

---

### Q: What problem does it solve?

**A:** LLM demos often look like “one big prompt” or an unbounded agent loop. That breaks in production: no audit trail, runaway cost, no pause for humans, no recovery after failure. This project separates **orchestration** (reliable, testable) from **agent cognition** (inside nodes). You get traceability, budget caps, HITL, and resume — the things SDE teams actually need.

---

### Q: Who is the user?

**A:** Portfolio/interview audience plus anyone running internal AI workflows (research briefs, support drafts). The UI is demo-grade but real: login, rate limits, knowledge upload, compare runs. Not multi-tenant SaaS yet — honest about that.

---

### Q: What was your role / scope?

**A:** End-to-end: graph engine, node plugins, two reference pipelines, FastAPI layer, SQLite persistence, trace viewer UI, tests, Docker, CI. No separate frontend team — vanilla JS dashboard.

---

### Q: What are you most proud of?

**A:** The **runner + state machine + checkpoints** — you can kill the process mid-run and resume. Second: **budget-scoped autonomy** — planner and ReAct degrade under pressure instead of hanging. Third: making multi-agent behavior **visible** in the UI (routing, which agent runs, token bar).

---

### Q: What would you do differently if you started over?

**A:** Worker queue from day one if I knew it would grow. Golden eval fixtures earlier. Maybe keep the custom engine but adopt LangGraph *visualization* tools. I’d also split the 4,700-line `app.js` into modules once the UX stabilized.

---

### Q: Is this production-ready?

**A:** **Production-minded demo**, not multi-tenant production. It has auth, rate limits, idempotency, persistence, Docker, CI. Missing: worker isolation, embedding retrieval, systematic LLM eval in CI, multi-region scale. The **abstractions** are production-shaped; the **deployment** is portfolio-scale.

---

## 3. Architecture & system design Q&A

### Q: Draw the architecture.

**A:** Browser → FastAPI (`routes.py`) → `GraphRunner` → `NodeRegistry` → node types (`llm_agent`, `tool`, `checkpoint`). Runner reads/writes `SQLiteStore`. LLM calls go to Gemini or Groq. Tools use DuckDuckGo. SSE `RunLiveBus` pushes live events to the UI. See `PROJECT_GUIDE.md` §6 for the flow diagram.

---

### Q: Why a graph instead of a chain or swarm?

**A:** **Chain** is too rigid for conditional routing (critic fail → revise vs deliver). **Swarm** (agents messaging each other freely) is hard to debug and cap on cost. A **declared graph** gives conditional edges, parallel branches, and a clear `run_id → node → state_diff` audit trail. Agents collaborate through **shared state**, not chat.

---

### Q: How is this different from a simple pipeline?

**A:** It *is* a pipeline at the orchestration layer — but nodes contain **agent cognition** (LLM + tools). Plus: dynamic plan queue after planner, parallel fan-out, HITL checkpoints, fixer recovery, circuit breaker. Reliability comes from the pipeline; intelligence lives in nodes.

---

### Q: What is shared state?

**A:** A Pydantic `State` object (`core/state.py`) — JSON-serializable dict-like structure passed between nodes. Holds topic, search results, draft, critic score, plan queue, budget fields, routing decisions, etc. Snapshotted to SQLite before/after each node for resume.

---

### Q: How do nodes communicate?

**A:** Only through **mutated state** — no direct node-to-node calls. The runner passes state in, node returns updated state, runner evaluates edges to pick the next node. This makes replay and testing straightforward.

---

### Q: Plugin architecture — how do you add a node type?

**A:** `@register_node("my_type")` in `core/registry.py`. Implement `run(state, config)`. Import in `nodes/__init__.py`. Reference in graph builder. Runner resolves type from registry — never hardcodes all node classes.

---

### Q: Monolith vs microservices?

**A:** Single process today: API + runner + SQLite. For scale: API service enqueues jobs; worker(s) run `GraphRunner`; Postgres + object store for state. Idempotent step execution so workers can retry safely.

---

## 4. Core engine Q&A (graph, state, runner)

### Q: Explain the run state machine.

**A:** `PENDING → RUNNING ⇄ RETRYING → COMPLETED | FAILED`, plus `RUNNING → PAUSED` (HITL) → `RUNNING`. Illegal transitions raise `IllegalStateTransition`. On server restart, orphaned `RUNNING` rows become `FAILED` so the UI doesn’t show ghost sessions.

---

### Q: How do retries work?

**A:** `RetryPolicy` per node: max attempts, fixed or exponential backoff, retryable vs non-retryable errors. Runner catches `RetryableError`, waits, retries same node. After exhaustion: optional **fallback edge** to another node, or **Fixer** once, or `FAILED`.

---

### Q: How do timeouts work?

**A:** Per-node timeout in policy. Async wrapper around node execution. Timeout → treated as retryable (or fail after max attempts). Prevents one hung LLM call from blocking forever.

---

### Q: What is the circuit breaker?

**A:** When token or latency budget is exceeded, runner sets `execution_mode = fast_fallback` and continues with cheaper behavior (e.g. skip ReAct tool loop, shorter paths). User still gets an answer; dashboard shows a banner. Implemented in `core/budget.py` + `core/runner.py`.

---

### Q: How does crash resume work?

**A:** Before and after each node, full state JSON is written to SQLite `snapshots`. `POST /api/runs/{id}/resume` reloads latest snapshot + `current_node` and continues the graph. Proves durability without Redis/Temporal.

---

### Q: What is the fixer agent?

**A:** After normal retries fail, a dedicated LLM node reads error context and attempts recovery notes / state repair, then **retries the failed node once**. Tracked in `fixer_used_for` — **at most once per node name** to prevent unbounded “agent fixes agent” loops.

---

### Q: Dynamic plan queue vs static edges?

**A:** Research workflow: **planner** LLM outputs ordered list of allowed node names → `plan_queue`. Runner advances through queue. If planner fails, **seed_fallback_plan** uses static template. Static conditional edges still exist for critic routing, HITL, etc. Support workflow uses mostly static graph; sentiment picks specialist via state + edges.

---

### Q: Parallel execution?

**A:** Graph edges can be marked parallel. Runner fan-outs with `asyncio.gather`, merges results into state, then continues. Used sparingly in demos; infrastructure supports it.

---

## 5. LLM, agents & ReAct Q&A

### Q: Which LLM providers?

**A:** **Gemini** via `google-genai` SDK (default). **Groq** via httpx streaming when `GROQ_API_KEY` is set — preferred automatically to save Gemini quota. Configurable models and HTTP timeouts in `.env`.

---

### Q: What is ReAct here?

**A:** **Reason + Act loop** inside `LLMAgentNode`: model can call tools (`search_web`, `browse_url`, synthesize) up to a **hard cap** on iterations. Trace recorded in state. When budget is tight, falls back to single-shot LLM call without tools.

---

### Q: How do you handle bad JSON from the LLM?

**A:** `thinking.py` salvages JSON from markdown fences, partial blocks, `<<<THINKING>>>` prefixes. Planner and structured nodes get retry + parse recovery. Tests in `test_thinking.py`. Honest: this is a permanent maintenance area.

---

### Q: How do you prevent hallucinated citations?

**A:** Writer instructed to cite only URLs from `search_results`. **`source_guard`** node strips links not in that set. Necessary but not sufficient — search quality and writer behavior still matter. Not a guarantee of zero hallucination elsewhere.

---

### Q: Prompt injection — how do you handle it?

**A:** Portfolio level: session auth, rate limits, bounded tool fetches. **Do not claim** full security. Next steps: URL allowlists for browse, sandboxed fetch, input sanitization, separate system/user channel hardening.

---

### Q: Why thread pool for Gemini?

**A:** FastAPI stays async; sync GenAI SDK runs in executor. Tradeoff: thread overhead vs blocking the event loop. Revisit with native async client when stable.

---

### Q: Token counting — accurate?

**A:** Estimates from provider usage metadata where available + conservative heuristics. Good enough for budget bar and circuit breaker; not billing-grade without provider token APIs on every call.

---

## 6. Research workflow Q&A

### Q: Walk through the research pipeline.

**A:** Topic → **Planner** (fast vs agentic path, ordered steps) → **Knowledge lookup** (uploaded docs) → **ReAct Researcher** (web tools, bounded) → **Writer** → **Source guard** → **Critic** (score 1–10) → Deliver or revise or HITL.

---

### Q: When does human review happen?

**A:** Not on every run. Auto-deliver if critic ≥ 7. If below 7 and **debate_loop** on: auto-revise up to `MAX_AUTO_REVISIONS`, then HITL if still weak. If debate off: pause for human without long auto-revise. **force_human_review** preset always pauses.

---

### Q: What is “Deep research” preset?

**A:** UI preset `deep_research`: enables debate loops, suggests 15k token budget, agentic features. Sent as `ui_preset` + optional `config_override` on `POST /api/runs`.

---

### Q: Report types?

**A:** `general`, `market_analysis`, `tech_comparison`, `competitor_research`, `literature_review` — affect writer prompts. `GET /api/report-types`.

---

## 7. Customer support workflow Q&A

### Q: Walk through the support pipeline.

**A:** Ticket → **Frontline** (intent) → **Sentiment** (tone + complexity + routing) → **one specialist** from fixed roster → **Quality critic** → Deliver. Angry/high-risk → **human_escalate** instead of auto-send.

---

### Q: What is the specialist roster?

**A:** Fixed set: **Fast** (FAQ/cheap), **Billing**, **Technical**, **Account**, **Outage**, **Integration**. Sentiment picks **one**; others marked skipped in UI (“Which agent runs”) to save tokens. Not invented at runtime — economic routing.

---

### Q: Fast path vs deep path in support?

**A:** Simple FAQs → `fast_agent` (~1× cost). Complex issues → deep specialists (~5× vs fast). Shown in UI path badge and specialist panel subtitle.

---

### Q: Knowledge base — how does it work?

**A:** Upload txt/md/csv/pdf → chunked in SQLite → lexical overlap retrieval (no embeddings). Injected into specialist prompts. `KnowledgeStore` in `knowledge/__init__.py`. Demo-grade RAG — honest about paraphrase weakness.

---

### Q: Zendesk integration?

**A:** Simulated hooks + idempotent `zendesk:<ticket_id>` keys. Real OAuth/webhooks would live in `integrations/` (placeholder today).

---

## 8. API, persistence & operability Q&A

### Q: Key API endpoints?

**A:** `POST /api/runs` start, `GET /api/runs/{id}` status + telemetry, `GET /api/runs/{id}/live` SSE, `POST .../approve` HITL, `POST .../resume` crash resume, knowledge CRUD, `GET /api/health`. Full table in `README.md` and `PROJECT_GUIDE.md` §11.

---

### Q: Idempotency?

**A:** `Idempotency-Key` header or body field. Same key + same payload → same `run_id` (`idempotent_replay: true`). Same key + different body → `409`. Prevents double-click duplicate runs.

---

### Q: Why SQLite?

**A:** Zero infra for portfolio demo. Snapshots, traces, runs in one file. **Wrong default** for multi-writer production — migrate to Postgres + job table at scale. Right for proving checkpoint design.

---

### Q: How many runs do you keep?

**A:** Prune to latest **5** runs (and related rows) after saves. Keeps demo DB small.

---

### Q: Debugging a stuck run?

**A:** Check `current_node`, last trace event in `GET /trace`, `budget.tokens_used`, `circuit_breaker_triggered`, `plan_queue`, SSE still connected. Symptom table in §21.6 below.

---

### Q: Rate limits?

**A:** SlowAPI per IP: runs (~30/hour configurable), login, mutations. Protects Gemini quota on public deploy. See `RATE_LIMIT_*` in `.env`.

---

## 9. Frontend & dashboard Q&A

### Q: Why vanilla JS, not React?

**A:** No build step, fast iteration for portfolio demo, served directly by FastAPI. Tradeoff: `app.js` is large (~4.7k lines) — would modularize for a team.

---

### Q: How does live updates work?

**A:** Polling `GET /api/runs/{id}` every 5s + **SSE** `EventSource` on `/live` for thinking tokens, `plan_ready`, routing events. `RunLiveBus` pub/sub in-process.

---

### Q: Onboarding flow?

**A:** After login: welcome page → **Start** → setup modal (token budget + human review questionnaire) → compose screen with demo chips. Session flag `ao_compose_ready` in `sessionStorage`.

---

### Q: Ticket compare feature?

**A:** Side-by-side two panels — paste message, pick token limit, run independently. Compares path, specialist, cost, reply preview. Pauses main polling to avoid flicker.

---

### Q: “Which agent runs” panel?

**A:** Renamed from “Team roster” — shows which support specialist was **selected** vs **skipped** after sentiment routing. Makes cost routing visible to demo audience.

---

## 10. Security, auth & abuse Q&A

### Q: Authentication model?

**A:** Optional `APP_PASSWORD` → `/login` page, signed session cookie (`itsdangerous`). Optional `API_KEY` header for scripts. If password empty → open local access only.

---

### Q: What attacks do you mitigate?

**A:** Session forgery (signed cookies), brute force (login rate limit), quota burn (run rate limit), basic CSRF same-site patterns. Not a full security audit.

---

### Q: SSRF from browse_url?

**A:** Bounded fetches, timeouts. **Would add** URL allowlist/block private IP ranges for production. Say this honestly if asked.

---

## 11. Testing & CI Q&A

### Q: What does CI run?

**A:** GitHub Actions: `pip install -e ".[dev]"` + `pytest -q`. No live Gemini key — stubs/mocks in tests.

---

### Q: Test coverage areas?

**A:** 19 modules: graph, transitions, retries, timeouts, budget/circuit breaker, planner, ReAct, thinking/JSON salvage, critic routing, HITL revise, fixer, crash resume, knowledge, web search, support routing/escalation, workflow config, telemetry, idempotency/metrics. List in `PROJECT_GUIDE.md` §12.

---

### Q: What isn’t tested in CI?

**A:** Prose quality, planner semantic choices, live citation accuracy. Needs golden eval fixtures + optional `workflow_dispatch` smoke with real API key.

---

### Q: How would you add LLM eval?

**A:** Record input state fixtures → assert expected next node, URLs in output, critic routing. Offline snapshots from real runs. Separate nightly job with API key — not blocking PR CI.

---

## 12. Performance, cost & reliability Q&A

### Q: How do you control cost?

**A:** Per-run token/latency/step budgets, planner fast-path recommendation, ReAct iteration cap, circuit breaker, support fast vs deep routing, skip unused specialists. UI token bar shows usage.

---

### Q: Default budgets?

**A:** Research: 8k tokens, 120s. Support: 4k tokens, 90s. UI can override 4k/8k/15k/25k. Hard ceilings: 50k tokens, 300s, 50 steps.

---

### Q: p95 latency concerns?

**A:** Sequential LLM nodes dominate. Mitigations: fast path, circuit breaker, Groq fallback, parallel where safe, worker queue at scale so API stays responsive.

---

### Q: Single point of failure?

**A:** Yes — one process today. Scale path: horizontal workers + leased run rows in Postgres.

---

## 13. Comparison questions (LangGraph, CrewAI, etc.)

### Q: Why not LangGraph?

**A:** I wanted **owned, visible** checkpoints, transition guards, HITL, and fixer logic — not hidden inside a framework. LangGraph is fine for product velocity; this repo proves I understand what it wraps. I’d use LangGraph on a team if time-to-market beat education value.

---

### Q: Why not CrewAI?

**A:** CrewAI optimizes for role-based agent teams with less explicit graph control. I needed **illegal transition rejection**, **SQLite resume**, and **budget circuit breaker** as first-class — custom runner was clearer for that story.

---

### Q: Why not AutoGPT / bare ReAct agent?

**A:** Unbounded loops, no durable state machine, no HITL contract, hard to test. Fine for experiments; not for SDE-owned systems.

---

### Q: Why not Temporal / Airflow?

**A:** Great for durable workflows — heavier ops. SQLite + snapshots prove the **resume pattern** without ops burden for a portfolio. Temporal would be my choice for multi-day HITL at enterprise scale.

---

### Q: LangGraph vs your engine — feature matrix?

| Feature | This project | LangGraph |
|---------|--------------|-----------|
| Custom state machine guards | Yes, explicit | Via framework |
| Checkpoint/resume | SQLite snapshots | Checkpointers |
| HITL | First-class checkpoint nodes | Supported |
| Budget circuit breaker | Custom | Roll your own |
| Plugin nodes | `@register_node` | Similar |
| Maturity/ecosystem | Portfolio | Production |

---

## 14. Judgment & design decisions (defend this)

### 14.1 Orchestration vs “multi-agent swarm”

**Decision:** Control flow is a **declared graph**. Optional dynamic `plan_queue` after planner; otherwise static edges.

**Why:** Reliability and debuggability beat emergent agent chatter. Trace `run_id → node → state_diff → next_node`.

**Line:** “Multi-agent in *roles*, not a free-form swarm — intentional for SDE-owned systems.”

---

### 14.2 Planner: variable order, non-variable quality gates

**Decision:** Planner returns ordered allowed nodes. On agentic/deep path, runtime **injects** `source_guard` + `critic` if planner skipped them when `writer` runs.

**Why:** Autonomy on sequencing; **policy** on “don’t ship unverified reports.”

**Line:** “Guardrails like middleware — enforce invariants, not business whims.”

---

### 14.3 Fast path vs agentic path

**Decision:** Planner recommends path; budget guard can force fast at ~80% tokens; circuit breaker degrades mid-run.

**Line:** “Autonomy is **budget-scoped**. Degrades gracefully.”

---

### 14.4 HITL: not on every run

**Decision:** Human when automation fails a **defined quality bar** — not default UX.

---

### 14.5 Fixer: once per failed node

**Decision:** At most **one** fixer attempt per node name — no fixer loop.

---

### 14.6 SQLite checkpoints in-process

**Decision:** Full state JSON snapshots; single process for demo scale.

**When challenged:** “Correct for portfolio; wrong default for multi-tenant SaaS” — see §22.

---

### 14.7 Support cost routing

**Decision:** Sentiment → one specialist from **fixed roster**; fast vs deep path.

**Line:** “Cheap path for ‘refund policy?’ — deep path for ‘debug my webhook.’”

---

## 15. Boundaries (what we deliberately do not do)

| Boundary | What we do instead |
|----------|-------------------|
| Unbounded tool loops | ReAct cap + circuit breaker |
| Support invents specialists | Fixed roster; sentiment picks one |
| Planner invents arbitrary agents | Fixed allowlist of node names |
| Skip verify on agentic path | Policy injects critic/source_guard |
| Every run needs human | Auto-deliver on critic pass |
| Infinite writer↔critic debate | `MAX_AUTO_REVISIONS` |
| Fixer forever | `fixer_used_for` set |
| Embeddings / vector DB (today) | Lexical KB — documented as demo-grade |
| Real Zendesk in core | Simulated + idempotent hooks |
| Multi-region horizontal scale | Single process; design notes in §22 |
| Strong prompt-injection guarantees | Auth + rate limits only |

**Phrase:** “We **bounded** autonomy — tokens, steps, tools, fixer, terminal nodes.”

---

## 16. Tradeoffs cheat sheet

| Choice | Upside | Downside | Revisit when |
|--------|--------|----------|--------------|
| Graph + plan queue | Traceable routing | Planner + policy sync | More workflows |
| Variable node order | Topic-fit pipelines | Harder one-diagram explain | Planner eval set |
| In-process runner | Simple deploy | API + work share CPU | Worker queue |
| SQLite snapshots | Easy resume demo | Not multi-writer | Postgres + job table |
| Lexical KB | No embedding infra | Weak paraphrase | pgvector / embeddings |
| DuckDuckGo search | Free demo | Noisy in prod | Paid search API |
| Gemini via thread pool | FastAPI async | Thread overhead | Native async SDK |
| Critic threshold routing | Clear HITL trigger | Arbitrary threshold | Offline eval |
| Vanilla JS UI | No build step | Large monolithic app.js | Module bundler |

---

## 17. “Defend this” rapid scenarios

| Question | Short answer |
|----------|--------------|
| Why not LangGraph? | Owned checkpoints, transitions, HITL visible in code |
| Is planner real autonomy? | Bounded: allowed nodes + order under budget/policy |
| Planner wrong? | Fallback plans, budget guard, quality injection |
| Multi-agent or pipeline? | Pipeline orchestration; agent cognition inside nodes |
| Biggest production gap? | Worker isolation, embeddings, LLM eval in CI |
| Hardest bug class? | Almost-JSON, UI polling/SSE races, critic threshold — fixed with salvage, locks, explicit scores |
| Why two workflows? | Proves engine generalizes: research (plan+ReAct) vs support (routing) |
| Why Groq fallback? | Quota/region resilience without rewriting nodes |

---

## 18. Behavioral & experience questions

Use **STAR** (Situation, Task, Action, Result). Templates below — substitute your real timeline.

### Q: Tell me about a hard technical decision.

**A:** “I chose a custom graph runner over LangGraph because the interview goal was to demonstrate checkpoints and illegal transition guards, not just call an API. Situation: needed credible HITL + resume. Task: build in weeks without framework magic. Action: implemented `GraphRunner`, snapshot persistence, `IllegalStateTransition`. Result: crash-resume works in demo and tests; I can explain every line in the execute loop.”

---

### Q: Tell me about a tradeoff you made.

**A:** “Lexical KB vs embeddings. Situation: support agents need policy context. Task: ship without vector infra. Action: SQLite chunk + overlap retrieval. Result: good for exact policy language; weak on paraphrase — documented and planned pgvector in roadmap.”

---

### Q: Tell me about debugging a production-ish issue.

**A:** “UI flicker during ticket compare — polling `showEmptyState` fought compare mode. Action: `compareModeActive` guard, pause polling, CSS lock. Result: stable side-by-side demo.”

---

### Q: Tell me about something you cut scope on.

**A:** “Real Zendesk OAuth — cut to simulated idempotent ticket start so core orchestration stayed the focus. Hooks remain for future `integrations/` module.”

---

### Q: Conflict with “just use LangChain”?

**A:** “Acknowledged framework value for teams under deadline. Argued portfolio needs to show engine understanding. Offered hybrid: custom runner + LangSmith tracing later.”

---

## 19. 5-minute demo script

1. **Login** (if auth on) — mention rate limits protect quota.
2. **Welcome → Start → Setup modal** — pick 8k tokens, auto-send vs human review.
3. **Demo ticket: Angry billing** — watch sentiment route to Billing, others skipped (“Which agent runs”).
4. **Point at token bar + path badge** — deep vs fast cost story.
5. **Switch to Agent team view** — handoffs, pipeline rail.
6. **Optional: Compare tickets** — same message, 4k vs 15k tokens.
7. **Research path (if time)** — one topic, show planner plan, source guard, critic score.
8. **Close:** “Same engine, two graphs — state, budgets, checkpoints throughout.”

**Regression topics to keep handy:** simple FAQ (fast path), angry billing (deep + escalate risk), ambiguous research topic (planner agentic).

---

## 20. 5-minute verbal drill

Practice out loud:

1. **Thesis** (§1)
2. **One boundary** (bounded ReAct + circuit breaker)
3. **One tradeoff** (SQLite vs Postgres)
4. **One debug path** (stuck run → trace + state keys)
5. **Scale** (§22 in two sentences)

---

## 21. Maintaining an AI project over time

### 21.1 What drifts

| Layer | Drifts | Maintain |
|-------|--------|----------|
| Model | API behavior, limits | Pin model; smoke on bump |
| Prompts | Templates in graph configs | PR review + changelog |
| Graph/policy | Edges, thresholds | Unit + golden routing tests |
| Tools | Search, browse, KB | Mock in CI; monitor failures |
| UI | Trace viewer | Demo script after changes |
| Dependencies | SDK versions | CI every PR |

**Line:** “I maintain the **orchestration contract** in tests; **agent behavior** with eval sets and pinned models.”

---

### 21.2 Day-to-day (solo)

1. Every change: `pytest -q`
2. Prompt/threshold change: 2–3 fixed manual runs + commit note
3. Model change: same topics, watch JSON failures + token bar
4. Before demo: fresh end-to-end run, no stale `RUNNING` ghosts

---

### 21.3 CI today vs gap

**Today:** Full pytest without Gemini.

**Gap:** prose quality, planner order, live citations → add `tests/golden/` fixtures.

---

### 21.4 Maintenance tiers

**Tier A (now):** CI green, pinned model in `.env.example`, manual regression topics, docs aligned.

**Tier B (SDE-3):** PROMPT_CHANGELOG, 10–30 golden fixtures, weekly smoke with real key (`workflow_dispatch`).

**Tier C (production team):** staging/prod models, metrics/alerts, prompts in config service.

---

### 21.5 Pre-merge checklist

```
[ ] pytest -q passes
[ ] Prompt/graph/plan_exec change → manual run on fixed topic
[ ] GEMINI_MODEL change → compare tokens + JSON failures
[ ] API/auth change → start → poll → complete smoke
[ ] README / PROJECT_GUIDE / this doc still accurate
[ ] No secrets in commits
```

---

### 21.6 Production incident playbook

| Symptom | First checks |
|---------|--------------|
| Stuck “Working” | `current_node`, last trace, budget, circuit breaker |
| Bad/empty report | `search_results`, source_guard, research_trace |
| No human prompt | debate_loop, critic score, revision_count |
| Wrong planner team | execution_plan, plan_queue, plan_recommendation |
| Cost spike | tokens_used, path badge, planner estimated_tokens |

**Steps:** identify layer → pull state/trace → mitigate (fast path, pin model) → fix + fixture → postmortem.

---

### 21.7 “How do you maintain an AI project?”

> “Same as any service: CI, review, pinned deps. **Additionally:** prompts and models are versioned behavior — golden eval on routing and citations, smoke on model bumps, structured traces to see which **node** regressed. Orchestrator is stable; churn is in node configs.”

---

## 22. Future roadmap & extensions

Honest “what’s next” — use in interviews to show maturity. **Not implemented unless marked done in codebase.**

### 22.1 Infrastructure & scale

| Item | Why | Approach |
|------|-----|----------|
| **Worker queue** | API latency, CPU isolation | Redis/RQ or SQS; worker runs `GraphRunner` |
| **Postgres** | Multi-writer, larger history | Runs + snapshots tables; lease on `run_id` |
| **Object store (S3)** | Large traces/state | Offload blob snapshots |
| **Redis** | Rate limits, SSE fan-out, search cache | Replace in-memory cache |
| **Temporal / Step Functions** | Long HITL waits (days) | Durable timers vs polling |
| **Horizontal scale** | Throughput | Stateless API + N workers |
| **Multi-tenancy** | SaaS | `tenant_id` on runs, quota per tenant |

**Line:** “Abstractions survive; deployment changes.”

---

### 22.2 AI / retrieval / eval

| Item | Why | Approach |
|------|-----|----------|
| **Embedding retrieval** | Better KB paraphrase | pgvector, OpenAI embeddings, hybrid search |
| **Golden eval suite** | CI for routing/citations | Fixture states, expected next node/URLs |
| **LLM-as-judge** | Prose quality nightly | Separate job, not blocking PR |
| **Planner eval** | Bad plan order | Topic suite + cost/latency metrics |
| **Fine-tuned routers** | Cheaper support routing | Small classifier before sentiment LLM |
| **Multi-model routing** | Cost/latency optimization | Haiku for classify, Sonnet for write |
| **Structured output mode** | Less JSON salvage | Provider JSON schema / tool mode everywhere |

---

### 22.3 Product & workflows

| Item | Why | Approach |
|------|-----|----------|
| **Real Zendesk/Intercom** | Production support | OAuth, webhooks, bi-directional sync |
| **Slack/email HITL** | Approve outside dashboard | Notification + deep link |
| **More workflows** | Prove generalization | Code review agent, incident triage, sales research |
| **Workflow builder UI** | Non-dev users | Visual graph editor → `GraphBuilder` JSON |
| **A/B presets** | Tune critic threshold | Experiment flags on `ui_preset` |
| **Customer-facing chat widget** | Embeddable support | WebSocket + same support graph |
| **Audit export** | Compliance | PDF/JSON run report with trace |

---

### 22.4 Security & compliance

| Item | Why | Approach |
|------|-----|----------|
| **SSRF hardening** | `browse_url` risk | Block private IPs, domain allowlist |
| **PII redaction** | Logs/traces | Scrub before persist |
| **SOC2-style audit log** | Enterprise | Append-only admin actions |
| **RBAC** | Teams | Role per workflow |
| **Secret management** | Keys | Vault / cloud secret manager |
| **Content moderation** | Abuse | Input/output filters |

---

### 22.5 Observability

| Item | Why | Approach |
|------|-----|----------|
| **OpenTelemetry** | Standard traces | Span per node, export to Jaeger/Datadog |
| **Cost dashboards** | FinOps | Tokens/$ by workflow, node, tenant |
| **Alerting** | Incidents | Parse-error rate, p95 latency, breaker rate |
| **LangSmith / Langfuse** | LLM-specific tracing | Optional integration layer |

---

### 22.6 Frontend

| Item | Why | Approach |
|------|-----|----------|
| **Modular JS / TypeScript** | Maintainability | Split `app.js`, Vite build |
| **Accessibility audit** | WCAG | Keyboard HITL, ARIA on modals |
| **Mobile layout** | Responsive demo | Already partial; polish compare view |
| **Run replay** | Debugging | Step through snapshots in UI |

---

### 22.7 Developer experience

| Item | Why | Approach |
|------|-----|----------|
| **CLI for runs** | Scripts/CI | `agent-orchestrator run --graph ...` |
| **Graph validation CLI** | CI | Detect unreachable nodes |
| **Plugin package** | Third-party nodes | Entry points via setuptools |
| **LangGraph adapter** | Adoption | Export/import graphs both ways |

---

### 22.8 How to answer “What’s next if you had 3 months?”

> “Month 1: worker queue + Postgres + golden eval in CI. Month 2: embedding retrieval + real Zendesk webhook + OTel. Month 3: multi-tenant quotas + LLM routing tier + production hardening (SSRF, PII). The graph engine wouldn’t be rewritten — only deployment and retrieval layers.”

---

## 23. What not to say

- “Fully autonomous agents with no limits.”
- “Production-ready RAG” (lexical KB only today).
- “We never hardcode anything” (quality gates are policy).
- “More agents = better” without cost/reliability story.
- “We solve hallucination” (source guard reduces bad citations; doesn’t eliminate).
- “LangGraph is bad” (say you chose visibility/ownership for portfolio).

---

## 24. Files that back your claims

| Topic | Code |
|-------|------|
| Execute loop, plan, fixer | `src/agent_orchestrator/core/runner.py` |
| State machine | `src/agent_orchestrator/core/state.py` |
| Plan queue & quality gates | `src/agent_orchestrator/core/plan_exec.py` |
| Budget / circuit breaker | `src/agent_orchestrator/core/budget.py` |
| Graph builder | `src/agent_orchestrator/core/graph.py` |
| Node registry | `src/agent_orchestrator/core/registry.py` |
| LLM + ReAct node | `src/agent_orchestrator/nodes/llm_agent_node.py` |
| HITL checkpoint | `src/agent_orchestrator/nodes/checkpoint_node.py` |
| Research pipeline | `src/agent_orchestrator/examples/research_report_pipeline.py` |
| Support pipeline | `src/agent_orchestrator/examples/support_resolution_pipeline.py` |
| Workflow presets | `src/agent_orchestrator/api/workflow_config.py` |
| API surface | `src/agent_orchestrator/api/routes.py` |
| SSE live bus | `src/agent_orchestrator/core/live_bus.py` |
| Persistence | `src/agent_orchestrator/persistence/__init__.py` |
| Knowledge store | `src/agent_orchestrator/knowledge/__init__.py` |
| Dashboard UI | `src/agent_orchestrator/trace_viewer/static/app.js` |
| Full project map | `PROJECT_GUIDE.md` |

---

## 25. Rapid-fire cheat sheet (30-second answers)

| Topic | Answer |
|-------|--------|
| **What is it?** | Custom graph runtime for LLM workflows with budgets, HITL, resume |
| **Tech stack** | Python, FastAPI, SQLite, Gemini/Groq, vanilla JS |
| **Multi-agent?** | Yes — roles in a graph, not a swarm |
| **State** | Shared Pydantic `State`, snapshotted each node |
| **Resume** | SQLite snapshots + `POST /resume` |
| **Cost control** | Budget tracker + circuit breaker + fast/deep routing |
| **HITL** | Checkpoint nodes → PAUSED → approve/reject/revise |
| **ReAct** | Bounded tool loop in LLM node |
| **Citations** | source_guard strips unknown URLs |
| **Support routing** | Sentiment picks one of six specialists |
| **KB** | Lexical chunk retrieval, no vectors yet |
| **Auth** | Optional password session + API key |
| **Tests** | 19 pytest modules, no live LLM in CI |
| **vs LangGraph** | Owned engine for visibility; framework fine for teams |
| **Biggest gap** | Workers, embeddings, LLM eval |
| **Next step** | Worker queue + Postgres + golden eval |
| **Maintaining AI** | Pin models, golden routing tests, prompt changelog |
| **Your one-liner** | §1 |

---

*Last updated: onboarding UX, setup questionnaire modal, “Which agent runs” panel, Groq fallback, ticket compare, PROJECT_GUIDE.md companion.*
