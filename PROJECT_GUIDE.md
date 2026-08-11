# Agent Orchestrator — Complete Project Guide

One reference document for the whole codebase: what it does, how it is built, which files matter, and which techniques are used.

---

## 1. What this project is

**Agent Orchestrator** is a lightweight, **graph-based multi-agent orchestration framework** (LangGraph-style, but custom — no LangGraph or CrewAI). It runs AI agent workflows with:

- Explicit shared **state** passed between nodes
- **Retries, timeouts, and fallback edges**
- **Token & latency budgets** with a **circuit breaker**
- **Human-in-the-loop (HITL)** checkpoints
- **Crash-resumable** runs via SQLite snapshots
- A **web dashboard** for live progress, routing, cost telemetry, and review

Two end-to-end demo workflows are included:

1. **Research report** — planner → knowledge → ReAct web research → writer → critic → deliver  
2. **Customer support** — frontline → sentiment → one specialist (FAQ/billing/technical/etc.) → quality critic → deliver or escalate to human

**Primary language:** Python 3.11+  
**Entry point:** `uvicorn agent_orchestrator.api.app:app` or CLI `agent-orchestrator`

---

## 2. Tech stack

| Layer | Technology | Role |
|-------|------------|------|
| **Backend API** | [FastAPI](https://fastapi.tiangolo.com/) | REST API, file uploads, SSE streaming |
| **ASGI server** | [Uvicorn](https://www.uvicorn.org/) | Runs the app locally and in Docker |
| **Validation / config** | [Pydantic v2](https://docs.pydantic.dev/) + [pydantic-settings](https://docs.pydantic.dev/latest/concepts/pydantic_settings/) | `State`, request bodies, `.env` settings |
| **LLM (primary)** | [Google GenAI SDK](https://github.com/googleapis/python-genai) (`google-genai`) | Gemini models for agent nodes |
| **LLM (fallback)** | [httpx](https://www.python-httpx.org/) | Groq API streaming when `GROQ_API_KEY` is set |
| **Web search** | [ddgs](https://pypi.org/project/ddgs/) | DuckDuckGo search for research tools |
| **Persistence** | SQLite (stdlib) | Runs, traces, snapshots, idempotency, knowledge docs |
| **Auth** | [itsdangerous](https://itsdangerous.palletsprojects.com/) | Signed session cookies for password login |
| **Rate limiting** | [SlowAPI](https://github.com/laurentS/slowapi) | Per-IP limits on runs, login, mutations |
| **Caching** | [cachetools](https://cachetools.readthedocs.io/) | TTL caches for graph metadata, search, health |
| **PDF parsing** | [pypdf](https://pypdf.readthedocs.io/) | Extract text from uploaded knowledge PDFs |
| **Env loading** | [python-dotenv](https://github.com/theskumar/python-dotenv) | Load `.env` at startup |
| **Frontend** | Vanilla HTML / CSS / JavaScript | No React/Vue — single-page trace viewer dashboard |
| **Fonts (UI)** | Google Fonts — DM Sans, JetBrains Mono | Typography in static UI |
| **Packaging** | [Hatchling](https://hatch.pypa.io/) | Build wheel from `src/agent_orchestrator` |
| **Tests** | [pytest](https://docs.pytest.org/) + pytest-asyncio | 19 test modules under `tests/` |
| **CI** | GitHub Actions | `.github/workflows/ci.yml` |
| **Deploy** | Docker + docker-compose | `Dockerfile`, `docker-compose.yml` |

There is **no** separate frontend build step (no npm/webpack). Static files are served directly by FastAPI.

---

## 3. Dependencies (from `pyproject.toml`)

### Runtime

| Package | Version constraint | Used for |
|---------|-------------------|----------|
| `fastapi` | ≥0.115.0 | HTTP API, routers, uploads, SSE |
| `uvicorn[standard]` | ≥0.32.0 | ASGI server |
| `pydantic` | ≥2.9.0 | Models, state serialization |
| `pydantic-settings` | ≥2.6.0 | `Settings` from environment |
| `google-genai` | ≥1.0.0 | Gemini client |
| `ddgs` | ≥9.14.4 | DuckDuckGo web search |
| `python-dotenv` | ≥1.0.0 | `.env` loading |
| `httpx` | ≥0.27.0 | Groq HTTP streaming |
| `slowapi` | ≥0.1.9 | Rate limiting |
| `itsdangerous` | ≥2.2.0 | Session cookie signing |
| `cachetools` | ≥5.5.0 | In-memory TTL caches |
| `python-multipart` | ≥0.0.12 | Multipart file uploads |
| `pypdf` | ≥5.0.0 | PDF text extraction |

### Dev (optional — `pip install -e ".[dev]"`)

| Package | Used for |
|---------|----------|
| `pytest` | Test runner |
| `pytest-asyncio` | Async tests (`asyncio_mode = auto`) |
| `anyio` | Async test utilities |

---

## 4. Repository layout

```
multiagentcursorlatest/
├── pyproject.toml              # Package metadata, dependencies, pytest config
├── README.md                   # User-facing setup, features, API summary
├── PROJECT_GUIDE.md            # This file — full project reference
├── INTERVIEW_JUDGMENT.md       # Design rationale / interview notes
├── Dockerfile                  # Container image for deploy
├── docker-compose.yml          # Local/production container + volume
├── .env.example                # Environment variable template
├── .github/workflows/ci.yml    # CI: install + pytest
├── sample_docs/                # Sample policy doc for knowledge demo
├── data/                       # SQLite DBs (gitignored; created at runtime)
├── tests/                      # 19 pytest modules
└── src/agent_orchestrator/     # Main Python package
    ├── api/                    # FastAPI layer
    ├── core/                   # Graph engine (heart of the project)
    ├── nodes/                  # Pluggable node implementations
    ├── llm/                    # Gemini + Groq clients
    ├── knowledge/              # Document store + retrieval
    ├── persistence/            # SQLite store for runs
    ├── examples/               # Research + support pipeline graphs
    ├── integrations/           # Placeholder for future connectors
    └── trace_viewer/static/    # Dashboard UI (HTML/CSS/JS)
```

---

## 5. Main files and what they do

### 5.1 Core engine (`src/agent_orchestrator/core/`)

These files contain the **orchestration logic** — the most important part of the project.

| File | Responsibility |
|------|----------------|
| **`runner.py`** | **`GraphRunner`** — executes graphs step-by-step: node calls, retries, timeouts, parallel branches, checkpoint pauses, fixer recovery, trace events, budget checks, circuit breaker, resume from snapshots. |
| **`graph.py`** | **`Graph`**, **`GraphBuilder`**, **`NodeSpec`**, **`Edge`** — declarative graph definition, conditional edges, parallel fan-out. |
| **`state.py`** | **`State`** (Pydantic), **`RunStatus`** enum, **`LEGAL_TRANSITIONS`** — shared run state and strict state machine (illegal transitions raise errors). |
| **`registry.py`** | **`NodeRegistry`**, **`@register_node("type")`** — plugin system; new node types register without editing the runner. |
| **`policies.py`** | **`RetryPolicy`** — fixed/exponential backoff, max attempts, per-node timeout, fallback edge names. |
| **`budget.py`** | **`BudgetTracker`** — token/latency/step counting; soft caps; circuit-breaker trip into `fast_fallback` mode. |
| **`plan_exec.py`** | Dynamic **planner** integration — normalize planner JSON, seed fallback plans, advance `plan_queue`. |
| **`live_bus.py`** | **`RunLiveBus`** — in-process pub/sub for SSE events (thinking streams, routing updates). |
| **`errors.py`** | Typed errors: `CheckpointPaused`, `RetryableError`, `NonRetryableError`, `GraphValidationError`, etc. |

### 5.2 Node implementations (`src/agent_orchestrator/nodes/`)

| File | Node type | Responsibility |
|------|-----------|----------------|
| **`llm_agent_node.py`** | `llm_agent` | Calls Gemini/Groq with prompts; optional **bounded ReAct** tool loop; streams thinking to live bus; respects budget. |
| **`tool_node.py`** | `tool` | Graph-level tools (web search, deliver, etc.) via DuckDuckGo. |
| **`checkpoint_node.py`** | `checkpoint` | Pauses run for **HITL** — raises `CheckpointPaused` with preview for approve/reject/revise. |
| **`agent_tools.py`** | (tools) | ReAct tools: `search_web`, `browse_url`, synthesize — used inside LLM agent nodes. |
| **`thinking.py`** | (utility) | Parses `<<<THINKING>>>` blocks and salvages JSON from messy LLM output. |
| **`__init__.py`** | — | Imports nodes so `@register_node` runs at startup. |

### 5.3 API layer (`src/agent_orchestrator/api/`)

| File | Responsibility |
|------|----------------|
| **`app.py`** | **App factory** — wires LLM, knowledge store, SQLite, graph runners, CORS, rate limits, static files, login redirect, cache-busted index HTML. |
| **`routes.py`** | **All HTTP routes** — start/list/get/delete runs, approve/resume, SSE `/live`, pipelines, knowledge upload, auth, background task execution. |
| **`settings.py`** | **`Settings`** — env vars: API keys, DB paths, auth, rate limit strings, CORS. |
| **`auth.py`** | Password login, session cookies, optional `X-API-Key` / Bearer auth. |
| **`runners.py`** | Global map: graph name → `GraphRunner` instance + shared store. |
| **`workflow_config.py`** | Per-workflow defaults, **`config_override`** deep-merge, UI presets (`deep_research`, `force_human_review`), budget ceilings. |
| **`telemetry.py`** | Token bar, cost estimate, path badge (fast vs agentic), routing labels for API/UI. |
| **`metrics.py`** | Aggregate metrics: run counts, failure rate, HITL wait times. |
| **`idempotency.py`** | Fingerprint start-run payloads; dedupe duplicate POSTs. |
| **`rate_limit.py`** | SlowAPI limiter instance and limit strings (from settings). |
| **`cache_util.py`** | TTL caches for graph metadata, search results, health. |

### 5.4 LLM (`src/agent_orchestrator/llm/__init__.py`)

Single module containing:

- **`GeminiClient`** — Google GenAI SDK, streaming, JSON mode, timeouts  
- **`GroqClient`** — httpx streaming chat completions  
- **`build_llm_client()`** — prefers Groq when `GROQ_API_KEY` is set  
- JSON extraction / salvage helpers for structured agent outputs  

### 5.5 Knowledge base (`src/agent_orchestrator/knowledge/__init__.py`)

Single module containing **`KnowledgeStore`**:

- SQLite storage for uploaded docs (txt, md, csv, pdf)  
- Chunking + lexical retrieval (no vector DB / embeddings)  
- **`format_context()`** for injecting policy/FAQ into agent prompts  
- Used by support specialists and research knowledge lookup  

### 5.6 Persistence (`src/agent_orchestrator/persistence/__init__.py`)

**`SQLiteStore`**:

- Tables: `runs`, `trace_events`, `snapshots`, `idempotency_keys`  
- Save/load runs, append trace, snapshot state before/after nodes  
- Resume after crash; prune history (keep latest **5** runs)  
- Mark orphaned `RUNNING` rows as `FAILED` on server restart  

### 5.7 Example pipelines (`src/agent_orchestrator/examples/`)

| File | Graph name | What it defines |
|------|------------|-----------------|
| **`research_report_pipeline.py`** | `research_report` | Planner → knowledge → ReAct researcher → writer → source guard → critic → checkpoint → deliver; conditional revise/HITL; fixer node. |
| **`support_resolution_pipeline.py`** | `support_resolution` | Frontline → sentiment → route to **one** specialist from fixed roster (fast, billing, technical, account, outage, integration) → quality critic → deliver or human escalate; economic routing. |

These files are the **reference implementations** showing how to build workflows on the engine.

### 5.8 Trace viewer / dashboard (`src/agent_orchestrator/trace_viewer/static/`)

| File | Responsibility |
|------|----------------|
| **`index.html`** | SPA shell: sidebar, welcome/onboarding, compose form, chat feed, HITL modal, setup questionnaire modal, compare view, right panel (run plan, which agent runs, resources). |
| **`app.js`** | **~4,700 lines** — all frontend logic: API client, run polling, **SSE EventSource**, workflow picker, onboarding flow, demo tickets, ticket compare, HITL approve/revise/reject, knowledge upload, specialist roster UI, cost strip, routing banners. |
| **`styles.css`** | Full UI styling: chat layout, hero mode, modals, questionnaire, compare panels, sidebar. |
| **`login.html`** | Password login page when `APP_PASSWORD` is set. |

### 5.9 Other root files

| File | Purpose |
|------|---------|
| **`Dockerfile`** | Production container image |
| **`docker-compose.yml`** | Run orchestrator on port 8000 with persistent `orchestrator_data` volume |
| **`.env.example`** | Template for API keys, auth, rate limits, DB paths |
| **`sample_docs/acme_support_policy.md`** | Demo policy for knowledge-grounded support replies |
| **`tests/*.py`** | Automated tests (see §9) |

---

## 6. How a run flows (end-to-end)

```
User (browser)
    → POST /api/runs  (FastAPI routes.py)
    → workflow_config merge + idempotency check
    → GraphRunner.execute()  (core/runner.py)
        → for each node:
            → budget check (circuit breaker?)
            → snapshot state (SQLite)
            → node.run() via registry (llm_agent / tool / checkpoint)
            → trace event recorded
            → evaluate conditional edges → next node
        → on CheckpointPaused → status PAUSED, wait for POST /approve
    → GET /api/runs/{id} + SSE /live  (dashboard polls + streams)
    → UI renders agents, routing, token bar, final answer
```

### Run state machine

```
PENDING → RUNNING ⇄ RETRYING
RUNNING → PAUSED (HITL) → RUNNING
RUNNING → COMPLETED | FAILED
```

Illegal transitions (e.g. `COMPLETED → RUNNING`) raise **`IllegalStateTransition`**.

---

## 7. Workflows in detail

### 7.1 Research report (`research_report`)

**Path:** Topic → Planner → Knowledge lookup → ReAct Researcher → Writer → Source guard → Critic → Deliver  

**Techniques:**

- **Autonomous planner** picks fast vs agentic path from topic + budget  
- **Bounded ReAct** — max tool calls; falls back to single-shot when budget tight  
- **Critic threshold** — score ≥ 7 auto-delivers; below 7 may revise (if debate on) or pause for human  
- **Debate loop** — optional extra revise cycles (`ui_preset=deep_research`)  
- **Fixer agent** — recovers some node failures after retries exhaust  

**Default budget:** 8,000 tokens, 120s latency  

### 7.2 Customer support (`support_resolution`)

**Path:** Ticket → Frontline (intent) → Sentiment → **one specialist** → Quality critic → Deliver  

**Specialist roster (fixed):** Fast (FAQ), Billing, Technical, Account, Outage, Integration  

**Techniques:**

- **Economic routing** — sentiment picks **one** specialist; others skipped (saves tokens)  
- **Fast path vs deep path** — simple FAQ uses cheap `fast_agent`; complex issues use deep specialists (~5× cost)  
- **Human escalation** — angry/high-risk tickets → `human_escalate` checkpoint  
- **Force human review** — UI preset always pauses before send  
- **Knowledge base** — uploaded policies/FAQs ground replies  

**Default budget:** 4,000 tokens, 90s latency  

---

## 8. Techniques and patterns used

| Technique | What it means here | Where it lives |
|-----------|-------------------|----------------|
| **Directed graph execution** | Nodes + edges as data; runner walks the graph | `core/graph.py`, `core/runner.py` |
| **Plugin registry** | `@register_node("type")` decouples node types from runner | `core/registry.py`, `nodes/` |
| **Shared mutable state** | JSON-serializable `State` passed between nodes | `core/state.py` |
| **Strict FSM** | Run status transitions validated | `core/state.py` |
| **Retry with backoff** | Fixed or exponential delay; retryable vs fatal errors | `core/policies.py`, `core/runner.py` |
| **Per-node timeout** | Async timeout around each node execution | `core/policies.py`, `core/runner.py` |
| **Fallback edges** | On failure, route to alternate node instead of failing run | `core/graph.py`, example pipelines |
| **Conditional routing** | Edge predicates on state (critic score, sentiment, escalate flag) | `examples/*_pipeline.py` |
| **Parallel fan-out/join** | Multiple edges with `parallel=True` | `core/graph.py`, `core/runner.py` |
| **Token & latency budget** | Track usage; soft planner caps (~80%); hard stop | `core/budget.py` |
| **Circuit breaker** | Over budget → `execution_mode = fast_fallback` | `core/budget.py`, `core/runner.py` |
| **Dynamic planner** | LLM outputs plan queue; runner follows it | `core/plan_exec.py`, research pipeline |
| **Bounded ReAct** | LLM calls tools in a loop with hard max iterations | `nodes/llm_agent_node.py`, `nodes/agent_tools.py` |
| **Thinking streams** | `<<<THINKING>>>` parsed and pushed live | `nodes/thinking.py`, `core/live_bus.py` |
| **HITL checkpoint** | Pause run; human approve / reject / revise with comment | `nodes/checkpoint_node.py`, `api/routes.py` |
| **Fixer recovery** | Dedicated agent attempts repair after retries fail | `core/runner.py`, example pipelines |
| **Crash resume** | SQLite snapshots restore state mid-graph | `persistence/`, `core/runner.py` |
| **Idempotent run start** | Same key + same body → same run_id | `api/idempotency.py` |
| **SSE live updates** | Server-Sent Events for thinking/routing during run | `core/live_bus.py`, `api/routes.py`, `app.js` |
| **Lexical RAG** | Chunk + keyword retrieval (no embeddings) | `knowledge/__init__.py` |
| **Config override deep-merge** | UI sends partial budget/feature overrides | `api/workflow_config.py` |
| **UI presets** | Named bundles: `deep_research`, `force_human_review` | `api/workflow_config.py` |
| **Session auth** | Signed cookie after password login | `api/auth.py` |
| **Rate limiting** | SlowAPI per IP on expensive endpoints | `api/rate_limit.py` |
| **TTL caching** | Reduce repeated graph/search/health work | `api/cache_util.py` |
| **Cost telemetry** | Estimated USD, token %, fast vs agentic path badge | `api/telemetry.py`, `app.js` |

---

## 9. Frontend / dashboard features

| Feature | Description |
|---------|-------------|
| **Onboarding** | Welcome page → setup questionnaire (token budget, human review) → compose screen |
| **Demo tickets** | One-click Simple FAQ, Angry billing, Technical bug |
| **Ticket compare** | Side-by-side two runs with message + token limit per panel |
| **Live execution** | Chat-style feed, agent spotlight, pipeline rail |
| **Which agent runs** | Right panel shows selected vs skipped specialists after sentiment |
| **Cost strip** | Token bar (green/yellow/red), path badge, estimated cost |
| **Circuit breaker banner** | Visible when run switches to fast fallback |
| **Report vs Agent team views** | Toggle polished answer vs handoff timeline |
| **HITL modal** | Approve, reject, or request revision with feedback |
| **Knowledge upload** | Sidebar panel for policy/FAQ documents (support workflow) |
| **Run history** | Sidebar lists latest 5 runs; delete stuck sessions |
| **Auth** | `/login` when `APP_PASSWORD` set; logout clears onboarding session |

---

## 10. Configuration (environment variables)

See `.env.example` for the full template.

| Variable | Purpose |
|----------|---------|
| `GEMINI_API_KEY` | Google Gemini API key |
| `GEMINI_MODEL` | Model name (default `gemini-flash-lite-latest`) |
| `GEMINI_HTTP_TIMEOUT_MS` | Abort hung Gemini calls (default 45000) |
| `GROQ_API_KEY` | If set, **Groq is preferred** over Gemini |
| `GROQ_MODEL` | Default `llama-3.3-70b-versatile` |
| `GROQ_HTTP_TIMEOUT_MS` | Groq timeout |
| `DATABASE_PATH` | Run/trace SQLite (default `data/orchestrator.db`) |
| `KNOWLEDGE_DB_PATH` | Knowledge docs SQLite (default `data/knowledge.db`) |
| `HOST` / `PORT` | Server bind (default `0.0.0.0:8000`) |
| `APP_PASSWORD` | Demo login password; empty = open local access |
| `API_KEY` | Optional header auth for scripts |
| `SESSION_SECRET` | Signs session cookies |
| `COOKIE_SECURE` | `true` on HTTPS deployments |
| `RATE_LIMIT_RUNS` | e.g. `30/hour` for POST `/api/runs` |
| `RATE_LIMIT_LOGIN` | e.g. `10/minute` |
| `RATE_LIMIT_MUTATE` | e.g. `30/minute` for approve/resume/delete |
| `CORS_ORIGINS` | CORS allowed origins |

---

## 11. API endpoints (summary)

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/api/auth/login` | Password login |
| `POST` | `/api/auth/logout` | Clear session |
| `GET` | `/api/auth/status` | Whether auth is required |
| `POST` | `/api/runs` | Start a run |
| `GET` | `/api/runs` | List recent runs (max 5) |
| `GET` | `/api/runs/{id}` | Run detail + telemetry |
| `DELETE` | `/api/runs/{id}` | Delete run |
| `GET` | `/api/runs/{id}/trace` | Execution trace |
| `GET` | `/api/runs/{id}/live` | SSE live stream |
| `POST` | `/api/runs/{id}/approve` | HITL approve / reject / revise |
| `POST` | `/api/runs/{id}/resume` | Resume paused or crashed run |
| `GET` | `/api/pipelines` | Workflow catalog |
| `GET` | `/api/report-types` | Research report types |
| `GET` | `/api/graphs/{name}` | Graph metadata |
| `GET` | `/api/metrics` | Ops metrics |
| `GET` | `/api/health` | Health check |
| `GET/POST/DELETE` | `/api/knowledge/...` | Upload/list/delete knowledge docs |

Interactive docs: **http://localhost:8000/docs**

---

## 12. Tests (`tests/`)

| Test file | What it verifies |
|-----------|------------------|
| `test_graph.py` | Graph validation, conditional edges |
| `test_transitions.py` | Legal/illegal run status transitions |
| `test_retries.py` | Backoff, retry limits, fallback edges |
| `test_timeouts.py` | Node timeout → retry → fail |
| `test_budget_circuit_breaker.py` | Budget tracking, circuit breaker, fast fallback |
| `test_planner.py` | Planner output, plan queue, fallback plans |
| `test_react_researcher.py` | ReAct loop, streaming, tool traces |
| `test_thinking.py` | Thinking block + JSON salvage |
| `test_critic_threshold_routing.py` | Auto-deliver vs revise vs HITL |
| `test_human_revise.py` | HITL revise loops back to writer |
| `test_fixer_recovery.py` | Fixer agent recovery path |
| `test_resume_after_crash.py` | SQLite snapshot resume |
| `test_knowledge.py` | Doc upload, retrieval, standing guides |
| `test_web_search.py` | Search anchoring, source guard URLs |
| `test_support_routing.py` | Sentiment → specialist roster routing |
| `test_support_escalation.py` | Escalation vs specialist paths |
| `test_workflow_config.py` | Config merge, presets, ceilings |
| `test_telemetry.py` | Cost/path telemetry serialization |
| `test_idempotency_metrics.py` | Idempotent starts, metrics aggregation |

Run: `pytest -q` (after `pip install -e ".[dev]"`)

---

## 13. Deployment

### Local

```bash
python -m venv .venv
.venv\Scripts\activate          # Windows
pip install -e ".[dev]"
copy .env.example .env          # edit keys
uvicorn agent_orchestrator.api.app:app --reload --host 0.0.0.0 --port 8000
```

Open **http://localhost:8000**

### Docker

```bash
docker compose up --build
```

Persistent volume: `orchestrator_data` → `/app/data`

---

## 14. How to extend the project

### Add a new node type

```python
from agent_orchestrator.core.registry import register_node

@register_node("my_node")
class MyNode:
    async def run(self, state, config): ...
```

Import the module in `nodes/__init__.py` so registration runs at startup.

### Add a new workflow

1. Create `src/agent_orchestrator/examples/my_pipeline.py` using `GraphBuilder`  
2. Register the graph in `api/app.py` via `runner_registry`  
3. Expose it in `GET /api/pipelines` and the UI workflow picker  

### Change UI behavior

Edit `trace_viewer/static/app.js`, `index.html`, `styles.css` — no build step; bump `?v=` cache param or rely on `app.py` mtime-based cache busting.

---

## 15. Design principles (why it is built this way)

1. **Engine vs demos** — `core/` is reusable; `examples/` prove two real workflows.  
2. **No framework lock-in** — custom graph runner instead of LangGraph/CrewAI for full control and interview clarity.  
3. **Budget-aware autonomy** — agents plan and use tools, but token/latency limits and circuit breaker prevent runaway cost.  
4. **Observable by default** — traces, SSE, telemetry, and dashboard make multi-agent behavior visible.  
5. **Production-minded demo** — auth, rate limits, idempotency, persistence, Docker, CI — not just a notebook.  
6. **Plain-language UI** — onboarding, questionnaires, and labels aimed at non-expert users demoing the system.

---

## 16. Quick file lookup (“where do I change X?”)

| I want to… | Look in |
|------------|---------|
| Change how graphs execute | `core/runner.py` |
| Add/edit graph edges | `examples/*_pipeline.py` |
| Change LLM provider/model | `llm/__init__.py`, `.env` |
| Add API endpoint | `api/routes.py` |
| Change auth / login | `api/auth.py`, `trace_viewer/static/login.html` |
| Change rate limits | `api/rate_limit.py`, `api/settings.py`, `.env` |
| Change default budgets/presets | `api/workflow_config.py` |
| Change support routing roster | `examples/support_resolution_pipeline.py` |
| Change dashboard UI | `trace_viewer/static/app.js`, `index.html`, `styles.css` |
| Change DB schema / persistence | `persistence/__init__.py` |
| Change knowledge upload/retrieval | `knowledge/__init__.py` |
| Add tests | `tests/test_*.py` |

---

*Generated as a living reference for the Agent Orchestrator codebase. For setup and demo instructions, see `README.md`. For design tradeoffs and interview talking points, see `INTERVIEW_JUDGMENT.md`.*
