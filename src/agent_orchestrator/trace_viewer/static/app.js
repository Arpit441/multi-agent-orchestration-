import {
  PIPELINE_NODES,
  UI_VISIBLE_WORKFLOWS,
  DEMO_TICKETS,
  AGENT_META,
  AGENT_TOOLS,
  USER_STAGES,
  STATUS_LABELS,
  COMPARE_SLOT_IDS,
  COMPARE_SLOT_PRESETS,
  TOKEN_BUDGET_OPTIONS,
  SYSTEM_TRACE_NODES,
  USD_PER_TOKEN_FALLBACK,
  TOKEN_BUDGET_HINTS,
  TOKEN_USAGE_HELP,
} from "./js/constants.js";
import {
  sleep,
  api,
  parseApiErrorMessage,
  newIdempotencyKey,
  fmtTime,
  esc,
  mdToHtml,
  relativeTime,
  slugify,
  formatCostUsd,
  formatLatencyShort,
  formatTokenCount,
} from "./js/utils.js";
import { refreshKnowledge, bindKnowledgePanel } from "./js/knowledge.js";
import {
  bindByokUi,
  ensureUserApiKey,
  getUserLlmHeaders,
  closeByokModal,
  hasUserApiKey,
} from "./js/byok.js";
import { fetchDemoRun, showDemoReplayBanner } from "./js/demo_replay.js";
import { createIntakeQuestionnaire } from "./js/questionnaire.js";

let intakeQuestionnaire = null;

let pendingDemoTicket = null;

function isWorkflowVisibleInUi(workflowId) {
  return UI_VISIBLE_WORKFLOWS.includes(workflowId);
}

function applyWorkflowPickerVisibility() {
  const single = UI_VISIBLE_WORKFLOWS.length === 1;
  const cards = document.querySelectorAll(".workflow-card[data-workflow]");
  let visibleCount = 0;
  cards.forEach((btn) => {
    const on = isWorkflowVisibleInUi(btn.dataset.workflow);
    btn.classList.toggle("hidden", !on);
    if (on) visibleCount += 1;
  });
  document.querySelector(".workflow-cards")?.classList.toggle("workflow-cards--single", visibleCount <= 1);
  document.getElementById("change-workflow-btn")?.classList.toggle("hidden", single);
  document.getElementById("workflow-picker")?.classList.toggle("hidden", single);

  const heroEyebrow = document.getElementById("compose-hero-eyebrow");
  const heroTitle = document.getElementById("compose-hero-title");
  heroEyebrow?.classList.toggle("hidden", !single);
  heroTitle?.classList.toggle("hidden", !single);

  const picker = document.getElementById("workflow-picker");
  const h1 = picker?.querySelector("h1");
  const lead = picker?.querySelector("p.muted");
  if (!single && h1) {
    h1.textContent = "Available workflows";
  }
  if (!single && lead) {
    lead.innerHTML =
      "Pick a workflow. A <strong>planner</strong> assigns specialists; each agent reads shared state, acts, and <strong>hands off</strong> to the next.";
  }
}

let selectedRunId = null;
let compareModeActive = false;
let comparePanelsBuilt = false;
let replayGeneration = 0;
let activeReplayRun = null;
let replaySkipRequested = false;
let replaySkipResolver = null;

function replayWait(ms, gen) {
  if (replaySkipRequested || gen !== replayGeneration) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (replaySkipResolver === finish) replaySkipResolver = null;
      resolve();
    };
    replaySkipResolver = finish;
    setTimeout(finish, ms);
  });
}

document.getElementById("demo-replay-skip-btn")?.addEventListener("click", () => {
  replaySkipRequested = true;
  if (typeof replaySkipResolver === "function") {
    replaySkipResolver();
  }
});

document.getElementById("demo-replay-dismiss-btn")?.addEventListener("click", () => {
  showDemoReplayBanner(false);
});

const compareSlots = {
  left: { runId: null, pollTimer: null },
  right: { runId: null, pollTimer: null },
};

/** @type {Map<string, boolean>} user open/closed prefs for agent cards across poll refreshes */
const agentCardOpenPrefs = new Map();
/** @type {string|null} workflow chosen on the landing picker before composer shows */
let selectedWorkflow = null;
let pollTimer = null;
/** @type {EventSource | null} */
let liveSource = null;
/** @type {string} */
let liveRunId = "";
/** Accumulated live thinking text per node while SSE streams */
const liveThinkingBuf = new Map();

/** Staged Activity feed: finish plan reveal, then show agents one-by-one. */
const runPresentation = {
  runId: null,
  planLocked: false,
  /** Inclusive index into traceEventsForRun(); Infinity = show all */
  eventCutoff: Infinity,
  revealing: false,
  /** While revealing, only this node may use live SSE cards */
  liveNode: null,
  /** Show this trace index as "running" briefly before the recorded outcome */
  forceRunningIdx: -1,
  /** Graph node names from plan_ready SSE until state.plan_queue is checkpointed */
  plannedQueue: [],
};
let handlePlanReadyBusy = null;
let handleRoutingReadyBusy = null;
let agentRevealGeneration = 0;
/** @type {Set<string>} HITL sessions where the user already clicked approve/revise */
const hitlDecisionSubmittedFor = new Set();

function traceEventsForRun(run) {
  return (run.trace || []).filter((ev) => !SYSTEM_TRACE_NODES.has(ev.node_name));
}

function lastPlannerTraceIndex(events) {
  let i = -1;
  events.forEach((ev, idx) => {
    if (ev.node_name === "planner") i = idx;
  });
  return i;
}

function lastTraceEventForNode(run, nodeName) {
  const events = traceEventsForRun(run);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].node_name === nodeName) return events[i];
  }
  return null;
}

function visibleTraceEvents(run) {
  const events = traceEventsForRun(run);
  if (runPresentation.runId !== run.run_id || runPresentation.eventCutoff === Infinity) {
    return events;
  }
  if (runPresentation.eventCutoff < 0) return [];
  return events.filter((_, idx) => idx <= runPresentation.eventCutoff);
}

function traceEventForDisplay(run, ev, idx) {
  if (
    runPresentation.revealing &&
    runPresentation.runId === run.run_id &&
    idx === runPresentation.forceRunningIdx
  ) {
    return { ...ev, outcome: "running", error: null };
  }
  return ev;
}

function isFirstTraceIndexForNode(events, idx) {
  const name = events[idx]?.node_name;
  if (!name) return true;
  for (let i = 0; i < idx; i += 1) {
    if (events[i].node_name === name) return false;
  }
  return true;
}

function presentationPaceMs({ first = 6500, retry = 2400, done = 2000, handoff = 1100 } = {}) {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
    return { work: 400, done: 200, handoff: 100 };
  }
  return { work: first, retry, done, handoff };
}

function isRunSettled(run) {
  return Boolean(run && ["COMPLETED", "FAILED"].includes(run.status));
}

function shouldHideHandoffs() {
  return Boolean(selectedRunId && document.querySelector(".chat-app.has-sources"));
}

function showAgentSpotlight(nodeName, subtitle = "Working on this step…") {
  if (shouldHideHandoffs()) return;
  const bar = document.getElementById("active-agent-spotlight");
  const text = document.getElementById("active-agent-spotlight-text");
  if (!bar || !text || !nodeName) return;
  const meta = AGENT_META[nodeName] || { label: nodeName, icon: "•" };
  text.textContent = `${meta.icon} ${meta.label} Agent — ${subtitle}`;
  bar.dataset.node = nodeName;
  bar.classList.remove("hidden");
}

function hideAgentSpotlight() {
  document.getElementById("active-agent-spotlight")?.classList.add("hidden");
}

async function scheduleAgentSequenceAfterPlan(runId) {
  if (runPresentation.revealing || handlePlanReadyBusy === runId) return;
  runPresentation.runId = runId;
  const run = await api(`/api/runs/${runId}`);
  const events = traceEventsForRun(run);
  const lastPlanner = lastPlannerTraceIndex(events);
  runPresentation.eventCutoff = lastPlanner >= 0 ? lastPlanner : -1;
  runPresentation.planLocked = false;
  setWorkspaceView("activity", { persist: false, status: run.status });
  await sleep(350);
  await advanceAgentReveal(runId);
}

function activityThreadEl() {
  return document.getElementById("thread");
}

function userNearActivityBottom(threshold = 140) {
  const thread = activityThreadEl();
  if (!thread) return true;
  return thread.scrollHeight - thread.scrollTop - thread.clientHeight <= threshold;
}

function shouldAutoScrollActivity(run) {
  if (!run) return false;
  if (presentationActive(run.run_id)) return true;
  if (["RUNNING", "RETRYING", "PENDING"].includes(run.status)) return true;
  return false;
}

function scrollActivityToBottom(behavior = "smooth") {
  const thread = activityThreadEl();
  if (!thread) return;
  const top = thread.scrollHeight;
  if (behavior === "auto") {
    thread.scrollTop = top;
  } else {
    thread.scrollTo({ top, behavior });
  }
}

function maybeScrollActivityToBottom(run, { force = false } = {}) {
  if (workspaceView === "report" && run && !presentationActive(run.run_id)) return;
  if (force || shouldAutoScrollActivity(run) || userNearActivityBottom()) {
    requestAnimationFrame(() => {
      scrollActivityToBottom(force ? "auto" : "smooth");
    });
  }
}

/** If plan finished but agent walkthrough never started, kick it (e.g. missed SSE). */
function maybeKickStuckAgentSequence(run) {
  if (!run?.run_id || handlePlanReadyBusy === run.run_id) return;
  if (runPresentation.revealing || runPresentation.planLocked) return;
  const feed = document.getElementById("main-chat-feed");
  const hasPlan =
    typedPlanKeys.has(planStreamKey(run)) ||
    feed?.querySelector('[data-plan-announce="1"]');
  if (!hasPlan) return;
  const events = traceEventsForRun(run);
  const lastPlanner = lastPlannerTraceIndex(events);
  if (lastPlanner < 0 || events.length <= lastPlanner + 1) return;
  if (runPresentation.eventCutoff === Infinity) return;
  if (runPresentation.eventCutoff > lastPlanner) return;
  if (runPresentation.runId !== run.run_id) {
    runPresentation.runId = run.run_id;
    runPresentation.eventCutoff = lastPlanner;
  }
  void scheduleAgentSequenceAfterPlan(run.run_id);
}

function presentationActive(runId) {
  return (
    runPresentation.runId === runId &&
    (runPresentation.planLocked || runPresentation.revealing)
  );
}

function agentLiveUiBlocked(runId, nodeName) {
  if (!nodeName || nodeName === "planner") return false;
  if (runPresentation.runId !== runId) return false;
  if (runPresentation.planLocked) return true;
  if (runPresentation.revealing) {
    return runPresentation.liveNode !== nodeName;
  }
  return false;
}

function resetRunPresentation(runId) {
  agentRevealGeneration += 1;
  runPresentation.runId = runId;
  runPresentation.planLocked = false;
  runPresentation.eventCutoff = Infinity;
  runPresentation.revealing = false;
  runPresentation.liveNode = null;
  runPresentation.forceRunningIdx = -1;
  runPresentation.plannedQueue = [];
  hideAgentSpotlight();
}

async function waitForNodeTraceOutcome(runId, nodeName, gen) {
  while (gen === agentRevealGeneration) {
    const run = await api(`/api/runs/${runId}`);
    const ev = lastTraceEventForNode(run, nodeName);
    if (ev && ["success", "ok", "error", "paused"].includes(ev.outcome)) return;
    if (!["RUNNING", "RETRYING", "PENDING"].includes(run.status)) return;
    await sleep(700);
  }
}

async function advanceAgentReveal(runId) {
  const gen = ++agentRevealGeneration;
  runPresentation.revealing = true;
  runPresentation.runId = runId;
  setWorkspaceView("activity", { persist: false });

  try {
    let idleRounds = 0;
    while (gen === agentRevealGeneration) {
      const run = await api(`/api/runs/${runId}`);
      setWorkspaceView("activity", { persist: false, status: run.status });
      const events = traceEventsForRun(run);
      const nextIdx = runPresentation.eventCutoff + 1;
      if (nextIdx >= events.length) {
        if (!["RUNNING", "RETRYING", "PENDING"].includes(run.status)) break;
        idleRounds += 1;
        if (idleRounds > 300) break;
        await sleep(500);
        continue;
      }
      idleRounds = 0;
      const ev = events[nextIdx];
      const firstForNode = isFirstTraceIndexForNode(events, nextIdx);
      const pace = presentationPaceMs({
        first: 6500,
        retry: 2400,
        done: firstForNode ? 2000 : 800,
        handoff: 1100,
      });

      runPresentation.eventCutoff = nextIdx;
      runPresentation.liveNode = ev.node_name;
      runPresentation.forceRunningIdx = nextIdx;

      showAgentSpotlight(
        ev.node_name,
        firstForNode ? "Working on this step…" : `Retry · attempt ${ev.attempt || 2}…`
      );
      renderAgentFeed(run);
      renderRunPipelineRail(run);
      ensureLiveAgentCard(ev.node_name);
      maybeScrollActivityToBottom(run, { force: true });
      await sleep(pace.work);
      if (gen !== agentRevealGeneration) return;

      const stillRunning =
        ev.outcome === "running" ||
        (run.current_node === ev.node_name &&
          ["RUNNING", "RETRYING", "PENDING"].includes(run.status));

      if (stillRunning) {
        showAgentSpotlight(ev.node_name, "Still working…");
        await waitForNodeTraceOutcome(runId, ev.node_name, gen);
        if (gen !== agentRevealGeneration) return;
        finishLiveAgentCard(ev.node_name);
      }

      runPresentation.forceRunningIdx = -1;
      const runAfter = await api(`/api/runs/${runId}`);
      renderAgentFeed(runAfter);
      renderRunPipelineRail(runAfter);
      maybeScrollActivityToBottom(runAfter, { force: true });
      await sleep(pace.done);
      await sleep(pace.handoff);
      runPresentation.liveNode = null;
    }
  } finally {
    hideAgentSpotlight();
    if (gen === agentRevealGeneration) {
      runPresentation.revealing = false;
      runPresentation.liveNode = null;
      runPresentation.forceRunningIdx = -1;
      runPresentation.eventCutoff = Infinity;
      const run = await api(`/api/runs/${runId}`);
      const preferred =
        workspaceViewPrefs.get(runId) || defaultWorkspaceView(run.status);
      setWorkspaceView(preferred, { persist: false, status: run.status });
      await selectRun(runId);
    }
  }
}

let activeTab = "answer";
let lastStatus = null;
let hitlAutoOpenedFor = null;
let currentReportText = "";
let currentTopic = "";
let pipelines = [];
let currentPipelineId = "support_resolution";
/** @type {Array<Record<string, any>>} */
let historyRunsCache = [];
/** @type {{ key: string, dir: "asc" | "desc" }} */
let historySort = { key: "created_at", dir: "desc" };
/** @type {"report" | "activity" | null} */
let workspaceView = null;
/** Remember explicit user choice per run so polls don't fight the toggle. */
const workspaceViewPrefs = new Map();

function showCompareSlotError(panel, message) {
  const results = panel?.querySelector(".ticket-compare-results");
  if (!results) return;
  results.classList.remove("ticket-compare-results--idle");
  results.innerHTML = `<p class="ticket-compare-error">${esc(message)}</p>`;
}

function disconnectLiveStream() {
  if (liveSource) {
    try {
      liveSource.close();
    } catch {
      /* ignore */
    }
  }
  liveSource = null;
  liveRunId = "";
}

function stripThinkingMarkers(text) {
  let t = String(text || "");
  t = t.replace(/<<<\s*THINKING\s*>>>/gi, "").replace(/<<<\s*END_THINKING\s*>>>/gi, "");
  // Once the model starts emitting the JSON plan, stop showing that in thinking.
  const nlJson = t.search(/\n\s*\{\s*"/);
  if (nlJson >= 0) t = t.slice(0, nlJson);
  else if (/^\s*\{\s*"/.test(t)) {
    const m = t.match(/"thinking"\s*:\s*"((?:\\.|[^"\\])*)/);
    if (m) {
      return m[1]
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
    return "";
  }
  return t.trimStart();
}

function ensureLiveAgentCard(nodeName = "planner") {
  const runId = liveRunId || selectedRunId;
  if (agentLiveUiBlocked(runId, nodeName)) return null;
  const feed = document.getElementById("main-chat-feed");
  if (!feed) return null;
  feed.classList.remove("hidden");
  let card = feed.querySelector(`.chat-msg[data-node="${nodeName}"][data-live="1"]`);
  if (card) return card;

  const meta = AGENT_META[nodeName] || { icon: "•", label: nodeName };
  const synthEv = { outcome: "running", attempt: 1 };
  card = document.createElement("article");
  card.className = "chat-msg running";
  card.dataset.node = nodeName;
  card.dataset.live = "1";
  card.innerHTML = `
    <div class="chat-msg-header">
      <span class="chat-msg-avatar" aria-hidden="true">${esc(meta.icon || "•")}</span>
      <span class="chat-msg-name">${esc(meta.label)} Agent</span>
      <span class="chat-msg-status">Thinking…</span>
    </div>
    <p class="chat-msg-lead">${esc(agentLeadText(nodeName, synthEv, {}))}</p>
    <details class="thought-toggle live" open data-live-thought="1">
      <summary>
        <span class="thought-pulse" aria-hidden="true"></span>
        Thinking…
      </summary>
      <div class="thought-body" data-live-body="1"></div>
    </details>
  `;
  const existing = feed.querySelector(`.chat-msg[data-node="${nodeName}"]:not([data-live="1"])`);
  if (existing) {
    existing.replaceWith(card);
  } else {
    feed.appendChild(card);
  }
  showAgentSpotlight(nodeName, "Thinking…");
  maybeScrollActivityToBottom(null, { force: true });
  return card;
}

/** @deprecated use ensureLiveAgentCard */
function ensureLivePlannerCard(nodeName) {
  return ensureLiveAgentCard(nodeName);
}

function appendLiveThinking(nodeName, piece) {
  if (!piece) return;
  const runId = liveRunId || selectedRunId;
  if (agentLiveUiBlocked(runId, nodeName)) return;
  const key = `${liveRunId}:${nodeName}`;
  const prev = liveThinkingBuf.get(key) || "";
  const next = prev + piece;
  liveThinkingBuf.set(key, next);

  const card = ensureLiveAgentCard(nodeName);
  if (!card) return;
  const body = card.querySelector("[data-live-body]");
  if (!body) return;
  const display = stripThinkingMarkers(next).trimStart();
  // Avoid showing pure JSON fragments as "thinking".
  if (/^\s*[{[]/.test(display) && !display.includes(" ")) {
    return;
  }
  body.textContent = display;
  const details = card.querySelector("details.thought-toggle");
  if (details) details.open = true;
  maybeScrollActivityToBottom(null, { force: true });
}

function finishLiveAgentCard(nodeName, { awaitingPlan = false, thinkingOnly = false } = {}) {
  const card = document.querySelector(
    `#main-chat-feed .chat-msg[data-node="${nodeName}"][data-live="1"]`
  );
  if (!card) return;
  const status = card.querySelector(".chat-msg-status");
  const details = card.querySelector("details.thought-toggle");
  if (thinkingOnly) {
    if (status) status.textContent = "Working…";
    if (details) {
      details.classList.remove("live");
      details.open = false;
      const summary = details.querySelector("summary");
      if (summary) summary.innerHTML = "Thought process";
    }
    return;
  }
  if (status) status.textContent = awaitingPlan ? "Planning…" : "Done";
  if (!awaitingPlan) {
    card.classList.remove("running");
    card.classList.add("success");
  }
  if (details) {
    details.classList.remove("live");
    if (!awaitingPlan) details.open = false;
    const summary = details.querySelector("summary");
    if (summary && !awaitingPlan) summary.innerHTML = "Thought process";
  }
  if (!awaitingPlan) {
    card.removeAttribute("data-live");
  }
  if (!runPresentation.revealing || runPresentation.liveNode !== nodeName) {
    hideAgentSpotlight();
  }
}

function finishLiveThinking(nodeName) {
  finishLiveAgentCard(nodeName, { awaitingPlan: nodeName === "planner" });
}

async function handlePlanReady(runId) {
  if (handlePlanReadyBusy === runId) return;
  handlePlanReadyBusy = runId;

  const feed = document.getElementById("main-chat-feed");
  feed?.classList.remove("hidden");
  finishLiveAgentCard("planner");

  runPresentation.runId = runId;
  runPresentation.planLocked = true;
  runPresentation.revealing = false;
  runPresentation.liveNode = null;

  try {
    const run = await api(`/api/runs/${runId}`);
    const events = traceEventsForRun(run);
    const lastPlanner = lastPlannerTraceIndex(events);
    runPresentation.eventCutoff = lastPlanner >= 0 ? lastPlanner : Math.max(0, events.length - 1);

    renderAgentFeed(run);

    let planEl = feed?.querySelector('[data-plan-announce="1"]');
    if (!planEl) {
      planEl = createPlanAnnounceElement(run);
      if (planEl) feed.appendChild(planEl);
    }
    if (planEl && planEl.dataset.streaming === "1") {
      await startPlanTypewriter(planEl);
    } else if (planEl && planEl.dataset.streaming !== "1") {
      typedPlanKeys.add(planStreamKey(run));
    }

    await sleep(650);
    runPresentation.planLocked = false;
    renderRunPipelineRail(run);
    await advanceAgentReveal(runId);
  } catch {
    runPresentation.planLocked = false;
    runPresentation.eventCutoff = Infinity;
    runPresentation.revealing = false;
    await selectRun(runId);
  } finally {
    if (handlePlanReadyBusy === runId) handlePlanReadyBusy = null;
  }
}

function feedHasLiveOrStreamingPlan() {
  const feed = document.getElementById("main-chat-feed");
  if (!feed) return false;
  if (feed.querySelector('.chat-msg[data-live="1"]')) return true;
  if (feed.querySelector('[data-plan-announce="1"][data-streaming="1"]')) return true;
  if (runPresentation.planLocked && selectedRunId === runPresentation.runId) return true;
  if (runPresentation.revealing && selectedRunId === runPresentation.runId) return true;
  return false;
}

function connectLiveStream(runId) {
  if (!runId) return;
  if (liveSource && liveRunId === runId) return;
  disconnectLiveStream();
  liveRunId = runId;
  liveThinkingBuf.clear();
  // EventSource sends cookies same-origin; auth session works.
  const src = new EventSource(`/api/runs/${encodeURIComponent(runId)}/live`);
  liveSource = src;
  src.onmessage = (ev) => {
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    const type = data.type;
    const node = data.node || "planner";
    if (type === "node_start") {
      if (!agentLiveUiBlocked(runId, node)) ensureLiveAgentCard(node);
    } else if (type === "token" && data.channel === "thinking") {
      appendLiveThinking(node, data.text || "");
    } else if (type === "node_done" && data.channel === "thinking") {
      if (node === "planner") {
        finishLiveAgentCard(node, { awaitingPlan: true });
      } else {
        finishLiveAgentCard(node, { thinkingOnly: true });
      }
    } else if (type === "node_done" && node !== "planner") {
      finishLiveAgentCard(node);
      if (!runPresentation.revealing || runPresentation.runId !== runId) {
        void selectRun(runId);
      }
    } else if (type === "plan_ready") {
      runPresentation.plannedQueue = (data.steps || [])
        .map((s) => s.node)
        .filter(Boolean);
      void handlePlanReady(runId);
    } else if (type === "run_status" && ["COMPLETED", "FAILED"].includes(data.status)) {
      disconnectLiveStream();
    } else if (type === "bye") {
      disconnectLiveStream();
    }
  };
  src.onerror = () => {
    // Browser will retry; if run ended, close to avoid spam.
    if (lastStatus && !["RUNNING", "RETRYING", "PENDING"].includes(lastStatus)) {
      disconnectLiveStream();
    }
  };
}

function historyStatusLabel(status, error) {
  const err = String(error || "");
  const interrupted =
    /Process restarted|Interrupted — server restarted/i.test(err) ||
    (["RUNNING", "RETRYING", "PENDING"].includes(status) &&
      /resume to continue/i.test(err));
  if (interrupted) {
    return { icon: "⊘", text: "Interrupted", cls: "bad" };
  }
  switch (status) {
    case "COMPLETED":
      return { icon: "✓", text: "Completed", cls: "ok" };
    case "FAILED":
      return { icon: "✕", text: "Failed", cls: "bad" };
    case "PAUSED":
      return { icon: "★", text: "Needs review", cls: "paused" };
    case "RUNNING":
    case "RETRYING":
    case "PENDING":
      return { icon: "●", text: "Working", cls: "working" };
    default:
      return { icon: "•", text: status || "Unknown", cls: "" };
  }
}

async function deleteHistoryRun(runId) {
  await api(`/api/runs/${runId}`, { method: "DELETE" });
  if (selectedRunId === runId) {
    selectedRunId = null;
    showEmptyState(true);
  }
  await refreshRuns();
}

async function refreshRuns() {
  const data = await api("/api/runs?limit=20");
  historyRunsCache = data.runs || [];
  renderDemoComparePanel();
  const list = document.getElementById("run-list");
  list.innerHTML = "";
  const singleWorkflow = UI_VISIBLE_WORKFLOWS.length === 1;
  const runs = historyRunsCache.slice(0, 12);

  for (const run of runs) {
    const li = document.createElement("li");
    if (run.run_id === selectedRunId) li.classList.add("active");

    const title = (run.title || "Untitled task").trim();
    const status = historyStatusLabel(run.status, run.error);
    const stamp = Date.parse(run.updated_at || run.created_at || "") || 0;
    const ageMs = stamp ? Date.now() - stamp : Infinity;
    const isDeadWorking =
      status.text === "Interrupted" ||
      (["RUNNING", "RETRYING", "PENDING"].includes(run.status) &&
        (ageMs > 90_000 ||
          /restarted|Interrupted/i.test(String(run.error || ""))));

    const badgeLabel =
      run.status === "COMPLETED" ? "Resolved" : status.text;
    const badgeCls =
      run.status === "COMPLETED" ? "ok" : status.cls;
    const rawTag =
      run.demo_label ||
      (run.recommended_agent ? agentDisplayName(run.recommended_agent) : "") ||
      (run.graph_label || "");
    const tagMap = {
      "simple faq": "FAQ",
      "angry billing": "Billing",
      "technical bug": "Tech",
      "customer support": "Support",
      "research report": "Research",
      "fast": "FAQ",
      "billing": "Billing",
      "technical": "Tech",
      "integration": "API",
      "account": "Account",
      "outage": "Outage",
    };
    const categoryTag =
      tagMap[String(rawTag).trim().toLowerCase()] ||
      String(rawTag).replace(/\s+agent$/i, "").trim();

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "history-item";
    if (isDeadWorking) btn.title = "Stuck session — click to delete";
    btn.innerHTML = `
      <span class="history-main">
        <span class="history-title">${esc(title || "Untitled")}</span>
        <span class="history-meta-row">
          <span class="history-badge history-badge--${badgeCls}"><span class="history-dot"></span>${esc(badgeLabel)}</span>
          ${categoryTag ? `<span class="history-tag">${esc(categoryTag)}</span>` : ""}
        </span>
      </span>
      <span class="history-actions" aria-hidden="true">
        <span class="history-copy" title="Copy run id" role="button" tabindex="0">⧉</span>
        <span class="history-delete" title="Delete" role="button" tabindex="0">✕</span>
      </span>
    `;
    btn.addEventListener("click", async (e) => {
      const copy = e.target.closest(".history-copy");
      const del = e.target.closest(".history-delete");
      if (copy) {
        e.preventDefault();
        e.stopPropagation();
        navigator.clipboard.writeText(run.run_id).then(() => {
          copy.textContent = "✓";
          setTimeout(() => {
            copy.textContent = "⧉";
          }, 1000);
        });
        return;
      }
      if (del) {
        e.preventDefault();
        e.stopPropagation();
        await deleteHistoryRun(run.run_id);
        return;
      }
      if (isDeadWorking) {
        await deleteHistoryRun(run.run_id);
        return;
      }
      selectRun(run.run_id);
    });
    li.appendChild(btn);
    list.appendChild(li);
  }
}

function compareRunsForDemoPanel() {
  const support = historyRunsCache.filter(
    (r) =>
      r.graph_name === "support_resolution" &&
      r.status === "COMPLETED" &&
      Number(r.tokens_used || 0) > 0
  );
  if (support.length < 2) return null;

  const byDemo = (id) => support.find((r) => r.demo_ticket === id);

  const faq = byDemo("simple_faq");
  const billing = byDemo("angry_billing");
  const tech = byDemo("technical_bug");

  if (faq && billing) return [faq, billing];
  if (faq && tech) return [faq, tech];
  if (billing && tech) return [billing, tech];

  const sorted = [...support].sort(
    (a, b) => Date.parse(b.updated_at || b.created_at || "") - Date.parse(a.updated_at || a.created_at || "")
  );
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      const a = sorted[i];
      const b = sorted[j];
      if (a.path !== b.path || a.recommended_agent !== b.recommended_agent) {
        return [a, b];
      }
    }
  }
  return sorted.length >= 2 ? [sorted[0], sorted[1]] : null;
}

function agentsUsedInRun(run) {
  const seen = new Set();
  const out = [];
  for (const ev of traceEventsForRun(run)) {
    if (!["success", "ok"].includes(ev.outcome)) continue;
    if (seen.has(ev.node_name)) continue;
    seen.add(ev.node_name);
    out.push(ev.node_name);
  }
  return out;
}

function comparePanelReplyPreview(run) {
  const state = run.state || {};
  const text =
    state.final_reply ||
    state.draft_reply ||
    state.final_report ||
    state.report ||
    "";
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    return run.status === "COMPLETED"
      ? "No reply text recorded."
      : "Run still in progress…";
  }
  return trimmed.length > 420 ? `${trimmed.slice(0, 417)}…` : trimmed;
}

function compareTokenSelectHtml(selected) {
  return TOKEN_BUDGET_OPTIONS.map(
    (o) =>
      `<option value="${o.value}"${Number(selected) === o.value ? " selected" : ""}>${esc(o.label)}</option>`
  ).join("");
}

function buildCompareRunPayload(message, tokenLimit) {
  const firstLine = message.split(/\r?\n/).find((l) => l.trim()) || message;
  const subject = firstLine.trim().slice(0, 120);
  return {
    graph: "support_resolution",
    subject,
    message,
    customer_name: "Customer",
    source: "manual",
    config_override: {
      budget: { max_tokens_total: Math.min(Math.max(tokenLimit, 1000), 50000) },
    },
  };
}

function compareRunMetrics(run) {
  const tel = telemetryFromRun(run);
  const routing = supportRoutingFromState(run.state || {});
  let specialist = "—";
  if (routing.escalate) specialist = "Human review";
  else if (routing.recommended_agent) specialist = agentDisplayName(routing.recommended_agent);
  return {
    path: tel.path_label || "—",
    specialist,
    tokens: formatTokenCount(tel.tokens_used || 0),
    cost: formatCostUsd(tel.estimated_cost_usd),
  };
}

function comparePanelShellHtml(slotId) {
  const preset = COMPARE_SLOT_PRESETS[slotId];
  return `
    <article class="ticket-compare-panel" data-compare-slot="${esc(slotId)}">
      <header class="ticket-compare-panel-head">
        <div>
          <h3>${esc(preset.title)}</h3>
          <p class="muted ticket-compare-panel-sub">Edit the message or keep the sample</p>
        </div>
        <span class="pill ticket-compare-status" data-status="idle">Ready</span>
      </header>
      <div class="ticket-compare-compose">
        <textarea
          class="ticket-compare-input"
          rows="4"
          maxlength="5000"
          placeholder="Paste a customer message…"
        ></textarea>
        <div class="ticket-compare-controls">
          <label class="ticket-compare-budget-wrap">
            <span class="ticket-compare-budget-label">Token limit</span>
            <select class="ticket-compare-budget">${compareTokenSelectHtml(preset.tokens)}</select>
          </label>
          <button type="button" class="ticket-compare-run-btn" data-slot="${esc(slotId)}">Run</button>
        </div>
      </div>
      <div class="ticket-compare-results ticket-compare-results--idle">
        <p class="muted ticket-compare-results-placeholder">Run this ticket to see path, specialist, agents, and reply.</p>
      </div>
    </article>`;
}

function compareResultsHtml(run) {
  const metrics = compareRunMetrics(run);
  const status = STATUS_LABELS[run.status] || run.status;
  const agents = agentsUsedInRun(run);
  const agentChips = agents.length
    ? agents
        .map(
          (n) =>
            `<span class="ticket-compare-agent-chip">${esc(agentDisplayName(n))}</span>`
        )
        .join("")
    : `<span class="muted ticket-compare-agents-empty">Waiting for agents…</span>`;
  const reply = comparePanelReplyPreview(run);
  const openRun =
    run.run_id && !["RUNNING", "RETRYING", "PENDING"].includes(run.status)
      ? `<footer class="ticket-compare-panel-foot">
          <button type="button" class="ghost ticket-compare-open-run" data-run-id="${esc(run.run_id)}">
            Open full run →
          </button>
        </footer>`
      : "";

  return `
    <dl class="ticket-compare-stats">
      <div><dt>Path</dt><dd>${esc(metrics.path)}</dd></div>
      <div><dt>Specialist</dt><dd>${esc(metrics.specialist)}</dd></div>
      <div><dt>Tokens</dt><dd>${esc(metrics.tokens)}</dd></div>
      <div><dt>Est. cost</dt><dd>${esc(metrics.cost)}</dd></div>
    </dl>
    <section class="ticket-compare-agents">
      <p class="ticket-compare-section-label">Agents used</p>
      <div class="ticket-compare-agent-list">${agentChips}</div>
    </section>
    <section class="ticket-compare-reply">
      <p class="ticket-compare-section-label">Reply preview</p>
      <div class="ticket-compare-reply-body">${esc(reply)}</div>
    </section>
    ${openRun}`;
}

function setCompareSlotStatus(slotId, run) {
  const panel = document.querySelector(`[data-compare-slot="${slotId}"]`);
  const pill = panel?.querySelector(".ticket-compare-status");
  if (!pill) return;
  if (!run) {
    pill.textContent = "Ready";
    pill.className = "pill ticket-compare-status";
    return;
  }
  pill.textContent = STATUS_LABELS[run.status] || run.status;
  pill.className = `pill ticket-compare-status ${run.status || ""}`;
}

function updateCompareSlotResults(slotId, run) {
  const panel = document.querySelector(`[data-compare-slot="${slotId}"]`);
  if (!panel) return;
  const results = panel.querySelector(".ticket-compare-results");
  if (!results) return;

  setCompareSlotStatus(slotId, run);
  results.classList.remove("ticket-compare-results--idle");
  results.innerHTML = compareResultsHtml(run);

  results.querySelector(".ticket-compare-open-run")?.addEventListener("click", (e) => {
    const id = e.currentTarget.dataset.runId;
    if (id) void openFullRunFromCompare(id);
  });
}

function clearCompareSlotPoll(slotId) {
  const slot = compareSlots[slotId];
  if (!slot?.pollTimer) return;
  clearInterval(slot.pollTimer);
  slot.pollTimer = null;
}

function clearAllComparePolls() {
  COMPARE_SLOT_IDS.forEach(clearCompareSlotPoll);
}

function startCompareSlotPolling(slotId) {
  clearCompareSlotPoll(slotId);
  compareSlots[slotId].pollTimer = setInterval(async () => {
    const runId = compareSlots[slotId].runId;
    if (!runId || !compareModeActive) return;
    try {
      const run = await api(`/api/runs/${runId}`);
      updateCompareSlotResults(slotId, run);
      if (!["RUNNING", "RETRYING", "PENDING"].includes(run.status)) {
        clearCompareSlotPoll(slotId);
        await refreshRuns();
      }
    } catch {
      clearCompareSlotPoll(slotId);
    }
  }, 2000);
}

function inferCompareDemoId(slotId, message) {
  const low = String(message || "").toLowerCase();
  if (low.includes("webhook") || low.includes("/v1/") || low.includes("500")) {
    return "technical_bug";
  }
  if (low.includes("charged") || low.includes("order #") || low.includes("refund now")) {
    return "angry_billing";
  }
  if (low.includes("refund policy") || low.includes("comparing options")) {
    return "simple_faq";
  }
  return COMPARE_SLOT_PRESETS[slotId]?.demoId || "simple_faq";
}

async function runCompareSlot(slotId) {
  const panel = document.querySelector(`[data-compare-slot="${slotId}"]`);
  if (!panel) return;
  const message = (panel.querySelector(".ticket-compare-input")?.value || "").trim();
  const tokenLimit = Number(panel.querySelector(".ticket-compare-budget")?.value || 4000);
  const btn = panel.querySelector(".ticket-compare-run-btn");
  if (message.length < 5) {
    alert("Enter at least a short customer message.");
    return;
  }

  clearCompareSlotPoll(slotId);
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Running…";
  }
  setCompareSlotStatus(slotId, { status: "RUNNING" });

  const results = panel.querySelector(".ticket-compare-results");
  if (results) {
    results.classList.remove("ticket-compare-results--idle");
    results.innerHTML = `<p class="muted ticket-compare-results-placeholder">Agents working…</p>`;
  }

  if (!hasUserApiKey()) {
    try {
      await sleep(750);
      const demoRun = await fetchDemoRun(inferCompareDemoId(slotId, message));
      compareSlots[slotId].runId = demoRun.run_id;
      updateCompareSlotResults(slotId, demoRun);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Run";
      }
    }
    return;
  }

  try {
    const payload = buildCompareRunPayload(message, tokenLimit);
    const data = await api("/api/runs", {
      method: "POST",
      headers: {
        "Idempotency-Key": newIdempotencyKey(),
        ...getUserLlmHeaders(),
      },
      body: JSON.stringify(payload),
    });
    compareSlots[slotId].runId = data.run_id;
    const run = await api(`/api/runs/${data.run_id}`);
    updateCompareSlotResults(slotId, run);
    startCompareSlotPolling(slotId);
    await refreshRuns();
  } catch (err) {
    setCompareSlotStatus(slotId, null);
    showCompareSlotError(panel, err?.message || "Run failed.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Run";
    }
  }
}

function wireComparePanelEvents() {
  document.getElementById("ticket-compare-panels")?.addEventListener("click", (e) => {
    const runBtn = e.target.closest(".ticket-compare-run-btn");
    if (runBtn?.dataset.slot) {
      void runCompareSlot(runBtn.dataset.slot);
    }
  });
}

function initTicketComparePanels() {
  const panels = document.getElementById("ticket-compare-panels");
  if (!panels) return;

  if (!comparePanelsBuilt) {
    panels.innerHTML = COMPARE_SLOT_IDS.map((id) => comparePanelShellHtml(id)).join("");
    COMPARE_SLOT_IDS.forEach((id) => {
      const preset = COMPARE_SLOT_PRESETS[id];
      const demo = DEMO_TICKETS[preset.demoId];
      const panel = document.querySelector(`[data-compare-slot="${id}"]`);
      const input = panel?.querySelector(".ticket-compare-input");
      if (input && demo?.message) input.value = demo.message;
    });
    wireComparePanelEvents();
    comparePanelsBuilt = true;
  }

  panels.classList.remove("hidden");
}

function renderDemoComparePanel() {
  /* Compare is interactive on the main page — no sidebar refresh needed. */
}

function enterWorkspace() {
  document.querySelector(".chat-app")?.classList.remove("welcome-only");
}

function setCompareMode(active) {
  compareModeActive = active;
  const main = document.querySelector(".chat-main");
  const view = document.getElementById("ticket-compare-view");
  const form = document.getElementById("start-form");
  main?.classList.toggle("compare-mode", active);
  view?.classList.toggle("hidden", !active);

  if (active) {
    enterWorkspace();
    document.getElementById("new-task-btn")?.classList.remove("hidden");
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    disconnectLiveStream();
    form?.classList.add("composer-tucked");
    document.getElementById("empty-state")?.classList.add("hidden");
    document.getElementById("main-chat-feed")?.classList.add("hidden");
    document.getElementById("simple-progress")?.classList.add("hidden");
    document.getElementById("team-orchestration")?.classList.add("hidden");
    document.getElementById("view-switcher")?.classList.add("hidden");
    document.getElementById("right-panel")?.classList.add("hidden");
    document.querySelector(".chat-app")?.classList.remove("has-sources", "view-report", "view-activity");
  } else {
    clearAllComparePolls();
    COMPARE_SLOT_IDS.forEach((id) => {
      compareSlots[id].runId = null;
    });
    view?.classList.add("hidden");
  }
}

async function openTicketCompare() {
  if (!selectedWorkflow && UI_VISIBLE_WORKFLOWS.length === 1) {
    selectWorkflow("support_resolution");
  }
  setCompareMode(true);
  initTicketComparePanels();
}

function closeTicketCompare() {
  setCompareMode(false);
  if (selectedRunId) {
    void selectRun(selectedRunId);
  } else {
    showEmptyState(true);
    if (selectedWorkflow) {
      document.getElementById("workflow-picker")?.classList.add("hidden");
      document.getElementById("compose-hero")?.classList.remove("hidden");
      document.getElementById("start-form")?.classList.remove("composer-awaiting");
      syncDemoTicketChips();
    }
  }
}

async function openFullRunFromCompare(runId) {
  setCompareMode(false);
  await selectRun(runId);
  setWorkspaceView("activity", { persist: true, status: "COMPLETED" });
}

function syncDemoTicketChips() {
  const section = document.getElementById("composer-demo-section");
  const compareBtn = document.getElementById("open-ticket-compare-btn");
  const pipeline = document.getElementById("pipeline")?.value || "support_resolution";
  const tucked = document.getElementById("start-form")?.classList.contains("composer-tucked");
  const hide = pipeline !== "support_resolution" || tucked || compareModeActive;
  section?.classList.toggle("hidden", hide);
  compareBtn?.classList.toggle("hidden", hide);
}

async function replayDemoTicket(demoId) {
  const gen = ++replayGeneration;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  disconnectLiveStream();

  const fullRun = await fetchDemoRun(demoId);
  if (gen !== replayGeneration) return;

  activeReplayRun = fullRun;
  selectedRunId = fullRun.run_id;
  replaySkipRequested = false;
  replaySkipResolver = null;
  const demoLabel = fullRun.state?.demo_label || demoId;
  enterWorkspace();
  setSidebarLandingHidden(false);
  showEmptyState(false);
  showDemoReplayBanner(true, {
    demoLabel,
    stepText: `Demo (${demoLabel}) · Reading customer message…`,
    showSkip: true,
  });

  const title = fullRun.state?.topic || fullRun.state?.subject || "Interactive Demo";
  document.getElementById("detail-title").textContent = title;
  const kicker = document.getElementById("detail-kicker");
  if (kicker) kicker.textContent = `Interactive demo · ${demoLabel}`;

  const pill = document.getElementById("status-pill");
  const allTrace = fullRun.trace || [];
  const totalTokens = Number(fullRun.telemetry?.tokens_used || fullRun.state?.budget?.tokens_used || 0);
  const maxTokens = Number(fullRun.telemetry?.max_tokens_total || fullRun.state?.budget?.max_tokens_total || 4000);

  runPresentation.runId = fullRun.run_id;
  runPresentation.revealing = true;
  runPresentation.eventCutoff = -1;
  setWorkspaceView("activity", { persist: false, status: "RUNNING" });

  // Pause briefly on the customer's incoming message so viewers read it before agents start.
  const initialRun = {
    ...fullRun,
    status: "RUNNING",
    current_node: allTrace[0]?.node_name || "knowledge_lookup",
    trace: [],
    telemetry: {
      ...fullRun.telemetry,
      tokens_used: 0,
      token_ratio: 0,
      estimated_cost_usd: 0,
    },
    state: {
      ...fullRun.state,
      budget: { ...(fullRun.state?.budget || {}), tokens_used: 0 },
    },
  };
  pill.textContent = STATUS_LABELS.RUNNING;
  pill.className = "pill RUNNING";
  renderUserPrompt(initialRun);
  renderAgentFeed(initialRun);
  renderRunPipelineRail(initialRun);
  renderSources(initialRun);
  renderCostTelemetry(initialRun);
  updateRunHeaderSubtitle(initialRun);
  showAgentSpotlight(allTrace[0]?.node_name || "knowledge_lookup", "Reading customer message…");
  await replayWait(1250, gen);
  if (gen !== replayGeneration) return;

  for (let i = 0; i < allTrace.length; i += 1) {
    if (gen !== replayGeneration) return;
    if (replaySkipRequested) break;
    const nodeName = allTrace[i].node_name;
    const meta = AGENT_META[nodeName] || { label: nodeName, role: "" };
    const stepRole = meta.role ? ` — ${meta.role}` : "";
    showDemoReplayBanner(true, {
      demoLabel,
      stepText: `Demo (${demoLabel}) · Step ${i + 1} of ${allTrace.length}: ${meta.label}${stepRole}`,
      showSkip: true,
    });

    const partialFrac = (i + 0.5) / Math.max(1, allTrace.length);
    const stepTokens = Math.round(totalTokens * partialFrac);
    const stepRun = {
      ...fullRun,
      status: "RUNNING",
      current_node: nodeName,
      trace: allTrace.slice(0, i + 1).map((ev, idx) =>
        idx === i ? { ...ev, outcome: "running" } : ev
      ),
      telemetry: {
        ...fullRun.telemetry,
        tokens_used: stepTokens,
        token_ratio: stepTokens / Math.max(1, maxTokens),
        estimated_cost_usd: stepTokens * USD_PER_TOKEN_FALLBACK,
      },
      state: {
        ...fullRun.state,
        budget: { ...(fullRun.state?.budget || {}), tokens_used: stepTokens },
      },
    };
    pill.textContent = STATUS_LABELS.RUNNING;
    pill.className = "pill RUNNING";
    runPresentation.eventCutoff = i;
    runPresentation.forceRunningIdx = i;
    renderUserPrompt(stepRun);
    renderAgentFeed(stepRun);
    renderRunPipelineRail(stepRun);
    renderSources(stepRun);
    renderCostTelemetry(stepRun);
    updateRunHeaderSubtitle(stepRun);
    showAgentSpotlight(nodeName, `Working on step ${i + 1}/${allTrace.length}…`);
    maybeScrollActivityToBottom(stepRun, { force: true });

    await replayWait(1650, gen);
    if (gen !== replayGeneration) return;
    if (replaySkipRequested) break;

    runPresentation.forceRunningIdx = -1;
    const doneFrac = (i + 1) / Math.max(1, allTrace.length);
    const doneTokens = Math.round(totalTokens * doneFrac);
    const doneStepRun = {
      ...stepRun,
      trace: allTrace.slice(0, i + 1),
      telemetry: {
        ...fullRun.telemetry,
        tokens_used: doneTokens,
        token_ratio: doneTokens / Math.max(1, maxTokens),
        estimated_cost_usd: doneTokens * USD_PER_TOKEN_FALLBACK,
      },
      state: {
        ...fullRun.state,
        budget: { ...(fullRun.state?.budget || {}), tokens_used: doneTokens },
      },
    };
    renderAgentFeed(doneStepRun);
    renderRunPipelineRail(doneStepRun);
    renderSources(doneStepRun);
    renderCostTelemetry(doneStepRun);
    await replayWait(850, gen);
    if (replaySkipRequested) break;
  }

  if (gen !== replayGeneration) return;
  hideAgentSpotlight();
  runPresentation.revealing = false;
  runPresentation.eventCutoff = Infinity;
  runPresentation.forceRunningIdx = -1;
  replaySkipRequested = false;
  replaySkipResolver = null;
  showDemoReplayBanner(false);

  pill.textContent = STATUS_LABELS.COMPLETED;
  pill.className = "pill COMPLETED";
  renderUserPrompt(fullRun);
  renderAgentFeed(fullRun);
  renderReport(fullRun);
  renderTrace(fullRun);
  renderRunPipelineRail(fullRun);
  renderSources(fullRun);
  renderCostTelemetry(fullRun);
  updateRunHeaderSubtitle(fullRun);
  setWorkspaceView("activity", { persist: false, status: "COMPLETED" });
  await refreshRuns();
}

async function runDemoTicket(demoId) {
  const ticket = DEMO_TICKETS[demoId];
  if (!ticket) return;

  if (!hasUserApiKey()) {
    await replayDemoTicket(demoId);
    return;
  }

  if (selectedRunId) {
    document.getElementById("new-task-btn")?.click();
    await sleep(120);
  }

  selectWorkflow("support_resolution");

  const input = document.getElementById("composer-input");
  if (input) {
    input.value = ticket.message;
    input.style.height = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  pendingDemoTicket = { id: demoId, label: ticket.label };

  document.querySelectorAll(".demo-ticket-chip").forEach((btn) => {
    btn.disabled = true;
    btn.classList.add("loading");
  });

  try {
    await startSupportRunFromComposer();
  } catch (err) {
    alert(err?.message || "Could not start demo run. Is the server running?");
  } finally {
    document.querySelectorAll(".demo-ticket-chip").forEach((btn) => {
      btn.disabled = false;
      btn.classList.remove("loading");
    });
  }
}

async function startSupportRunFromComposer() {
  if (!ensureUserApiKey()) return;
  const pipeline = document.getElementById("pipeline")?.value || "support_resolution";
  const input = document.getElementById("composer-input");
  const text = (input?.value || "").trim();
  if (text.length < 5) {
    throw new Error("Message too short.");
  }
  const firstLine = text.split(/\r?\n/).find((l) => l.trim()) || text;
  const subject = firstLine.trim().slice(0, 120);
  const payload = {
    graph: "support_resolution",
    subject,
    message: text,
    customer_name: document.getElementById("customer-name")?.value.trim() || "Customer",
    source: "manual",
  };
  if (pendingDemoTicket) {
    payload.demo_ticket = pendingDemoTicket.id;
    payload.demo_label = pendingDemoTicket.label;
  }
  const advanced = readAdvancedConfig(pipeline);
  if (advanced.ui_preset) payload.ui_preset = advanced.ui_preset;
  if (advanced.config_override) payload.config_override = advanced.config_override;

  const data = await api("/api/runs", {
    method: "POST",
    headers: {
      "Idempotency-Key": newIdempotencyKey(),
      ...getUserLlmHeaders(),
    },
    body: JSON.stringify(payload),
  });

  if (input) {
    input.value = "";
    input.style.height = "";
  }
  pendingDemoTicket = null;

  await refreshRuns();
  resetRunPresentation(data.run_id);
  runPresentation.eventCutoff = Infinity;
  workspaceViewPrefs.delete(data.run_id);
  await selectRun(data.run_id);
  setWorkspaceView("activity", { persist: true, status: "PENDING" });
}

function nodeTokenDelta(run, nodeName) {
  const hits = (run.trace || []).filter(
    (t) => t.node_name === nodeName && ["success", "ok"].includes(t.outcome)
  );
  if (!hits.length) return null;
  const ev = hits[hits.length - 1];
  const diff = ev.state_diff || {};
  const b = diff.budget;
  if (b && typeof b === "object" && b.before != null && b.after != null) {
    const before =
      typeof b.before === "object" ? Number(b.before.tokens_used ?? 0) : Number(b.before ?? 0);
    const after =
      typeof b.after === "object" ? Number(b.after.tokens_used ?? 0) : Number(b.after ?? 0);
    const delta = after - before;
    if (delta > 0) return delta;
  }
  const inB = ev.input_snapshot?.budget;
  const outB = ev.output_snapshot?.budget;
  if (inB && outB) {
    const delta = Number(outB.tokens_used ?? 0) - Number(inB.tokens_used ?? 0);
    if (delta > 0) return delta;
  }
  return null;
}

function formatNodeTokenDelta(run, nodeName) {
  if (pipelineStepStatus(run, nodeName) !== "done") return "";
  const delta = nodeTokenDelta(run, nodeName);
  if (delta == null || delta <= 0) return "";
  return `+${formatTokenCount(delta)} tokens`;
}

function supportRoutingFromState(state) {
  const s = state?.sentiment_output || {};
  const agent = String(state?.recommended_agent || s.recommended_agent || state?.route_taken || "").trim();
  const path = String(state?.plan_recommendation || s.plan_recommendation || "").toLowerCase();
  return {
    sentiment_label: String(s.sentiment_label || "").trim(),
    urgency: String(s.urgency || state?.urgency || "").trim(),
    complexity: String(s.complexity || state?.complexity || "").trim(),
    frustrated: s.frustrated ?? state?.frustrated,
    recommended_agent: agent,
    plan_recommendation: path,
    reason: String(s.reason || "").trim(),
    escalate: state?.force_escalate === true || s.escalate === true,
  };
}

function agentDisplayName(nodeName) {
  const meta = AGENT_META[nodeName];
  if (meta?.label) return meta.label;
  return String(nodeName || "")
    .replace(/_agent$/, "")
    .replace(/_/g, " ")
    .trim();
}

function buildSentimentStepReason(state) {
  const routing = supportRoutingFromState(state);
  if (!routing.recommended_agent && !routing.escalate) {
    return AGENT_META.sentiment?.role || "";
  }
  if (routing.escalate) {
    return routing.reason || "High-risk tone — escalating to a human before auto-reply.";
  }
  const agentLabel = agentDisplayName(routing.recommended_agent);
  const pathHint = routing.plan_recommendation === "fast_path" ? "fast/cheap path" : "deep specialist path";
  const signal = [
    routing.sentiment_label ? `${routing.sentiment_label} tone` : "",
    routing.complexity ? `${routing.complexity} complexity` : "",
    state.intent ? `intent: ${state.intent}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return `Picked ${agentLabel} on ${pathHint}${signal ? ` (${signal})` : ""}${
    routing.reason ? `. ${routing.reason}` : ""
  }`;
}

function buildSpecialistStepReason(state, specialistNode) {
  const routing = supportRoutingFromState(state);
  const agentLabel = agentDisplayName(specialistNode);
  const frontline = state.frontline_output || {};
  const intent = String(state.intent || frontline.intent || "").trim();
  const signals = [
    intent ? `this looks like a ${intent} question` : "",
    routing.sentiment_label ? `${routing.sentiment_label} customer tone` : "",
    routing.complexity ? `${routing.complexity} complexity` : "",
  ].filter(Boolean);
  const because = routing.reason || `${agentLabel} handles this type of ticket`;
  if (signals.length) {
    return `Because ${signals.join(" & ")}, we routed here — ${because}`;
  }
  return `Because sentiment chose ${agentLabel} — ${because}`;
}

function supportRoutingReady(run) {
  const routing = supportRoutingFromState(run?.state || {});
  if (routing.escalate) return true;
  return Boolean(routing.recommended_agent);
}

function supportPathLabel(routing) {
  if (routing.escalate) return "Human escalate";
  const agent = agentDisplayName(routing.recommended_agent);
  if (routing.plan_recommendation === "fast_path") return agent ? `Fast · ${agent}` : "Fast path";
  if (routing.plan_recommendation === "agentic_path") return agent ? `Deep · ${agent}` : "Deep path";
  return agent ? `Routed · ${agent}` : "Routing…";
}

function buildRoutingAnnounceParts(run) {
  const routing = supportRoutingFromState(run?.state || {});
  if (!supportRoutingReady(run)) return null;

  if (routing.escalate) {
    return {
      intro: "Escalating to a human before any auto-reply.",
      body: routing.reason || "High-risk tone needs a person first.",
      agent: "human_escalate",
      pathLabel: "Human escalate",
    };
  }

  const agentLabel = agentDisplayName(routing.recommended_agent);
  const isFast = routing.plan_recommendation === "fast_path";
  const pathLabel = isFast ? "Fast path" : "Deep path";
  const signal = [
    routing.sentiment_label ? `${routing.sentiment_label} tone` : "",
    routing.complexity ? `${routing.complexity} complexity` : "",
    run?.state?.intent ? `intent: ${run.state.intent}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return {
    intro: `Sentiment router picked ${agentLabel} on the ${isFast ? "fast" : "deep"} path.`,
    body: `${signal}${routing.reason ? `. ${routing.reason}` : ""}`,
    agent: routing.recommended_agent,
    pathLabel,
  };
}

function routingAnnounceHtml(run) {
  const parts = buildRoutingAnnounceParts(run);
  if (!parts) return "";
  const meta = AGENT_META[parts.agent] || { icon: "💬", label: agentDisplayName(parts.agent) };
  const tail =
    parts.pathLabel === "Fast path"
      ? "Billing, Technical, and other deep specialists were skipped (~5× cheaper)."
      : parts.pathLabel === "Human escalate"
        ? "Auto specialists skipped — human review comes first."
        : "Fast FAQ agent was skipped — this ticket needs a deep specialist.";
  return `
    <div class="chat-msg routing-announce" data-routing-announce="1">
      <div class="chat-msg-header">
        <span class="chat-msg-avatar" aria-hidden="true">${esc(meta.icon || "💬")}</span>
        <span class="chat-msg-name">Team changed</span>
        <span class="routing-path-badge">${esc(parts.pathLabel)}</span>
      </div>
      <p class="chat-msg-lead">${esc(parts.intro)}</p>
      <p class="muted">${esc(parts.body)}</p>
      <p class="routing-tail muted">${esc(tail)}</p>
    </div>`;
}

const SUPPORT_ROSTER_DISPLAY = [
  "fast_agent",
  "billing_agent",
  "technical_agent",
  "account_agent",
  "outage_agent",
  "integration_agent",
];

function renderSpecialistRoster(run) {
  const root = document.getElementById("specialist-roster");
  const list = document.getElementById("specialist-roster-list");
  const sub = document.getElementById("specialist-roster-sub");
  if (!root || !list) return;

  if (!selectedRunId || run?.graph_name !== "support_resolution") {
    root.classList.add("hidden");
    list.innerHTML = "";
    return;
  }

  root.classList.remove("hidden");
  const routing = supportRoutingFromState(run.state || {});
  const chosen = resolveSupportSpecialistFromState(run.state || {});
  const sentimentDone = (run.trace || []).some(
    (t) => t.node_name === "sentiment" && ["success", "ok"].includes(t.outcome)
  );

  if (sub) {
    if (!sentimentDone) {
      sub.textContent = "Waiting for Sentiment — then one specialist runs, the rest are skipped.";
    } else if (routing.escalate) {
      sub.textContent = "Escalating to human — all auto specialists skipped.";
    } else if (chosen) {
      const pathHint =
        routing.plan_recommendation === "fast_path"
          ? "Fast path (~1× cost)"
          : "Deep path (~5× cost vs fast)";
      sub.textContent = `${supportPathLabel(routing)} · ${pathHint}`;
    } else {
      sub.textContent = "One agent handles this ticket — the rest are skipped to save cost.";
    }
  }

  list.innerHTML = "";
  SUPPORT_ROSTER_DISPLAY.forEach((node) => {
    const meta = AGENT_META[node] || { icon: "•", label: node };
    let status = "pending";
    let statusLabel = "Waiting";
    if (sentimentDone && routing.escalate) {
      status = "skipped";
      statusLabel = "Skipped";
    } else if (sentimentDone && node === chosen) {
      status = "chosen";
      statusLabel = "Selected";
    } else if (sentimentDone && chosen) {
      status = "skipped";
      statusLabel = "Skipped";
    }

    const li = document.createElement("li");
    li.className = `roster-chip roster-chip--${status}`;
    li.title =
      status === "chosen"
        ? routing.reason || "Chosen by sentiment router"
        : status === "skipped"
          ? "Not needed for this ticket — saves tokens"
          : "Awaiting sentiment routing";
    li.innerHTML = `
      <span class="roster-chip-icon" aria-hidden="true">${esc(meta.icon || "•")}</span>
      <span class="roster-chip-copy">
        <span class="roster-chip-name">${esc(meta.label)}</span>
        ${status === "chosen" ? `<span class="roster-chip-meta">${esc(meta.role || "")}</span>` : ""}
      </span>
      ${status === "skipped" ? "" : `<span class="roster-chip-badge">${esc(statusLabel)}</span>`}
    `;
    list.appendChild(li);
  });
}

function telemetryFromRun(run) {
  const t = run?.telemetry;
  if (t && typeof t === "object") return t;
  const state = run?.state || {};
  const budget = state.budget || run?.budget || {};
  const tokens = Number(budget.tokens_used ?? run?.tokens_used ?? 0) || 0;
  const max = Math.max(1, Number(budget.max_tokens_total ?? run?.max_tokens_total ?? 8000) || 8000);
  const ratio = tokens / max;
  const rate = Number(t?.usd_per_token) || USD_PER_TOKEN_FALLBACK;
  const cost = Number(run?.estimated_cost_usd);
  let path =
    run?.path ||
    (String(state.plan_recommendation || "").toLowerCase() === "fast_path" ||
    state.execution_mode === "fast_fallback"
      ? "fast_path"
      : "agentic_path");
  let path_label = run?.path_label || (path === "fast_path" ? "Fast path" : "Agentic path");

  if (run?.graph_name === "support_resolution" && supportRoutingReady(run)) {
    const routing = supportRoutingFromState(state);
    if (routing.escalate) {
      path = "agentic_path";
      path_label = "Human escalate";
    } else {
      path = routing.plan_recommendation === "fast_path" ? "fast_path" : "agentic_path";
      path_label = supportPathLabel(routing);
    }
  }

  return {
    tokens_used: tokens,
    max_tokens_total: max,
    token_ratio: ratio,
    bar_level: ratio >= 0.9 ? "red" : ratio >= 0.7 ? "yellow" : "green",
    estimated_cost_usd: Number.isFinite(cost) ? cost : tokens * rate,
    latency_ms: Number(run?.latency_ms ?? 0) || 0,
    latency_seconds: Number(run?.latency_seconds ?? 0) || 0,
    path,
    path_label,
    circuit_breaker_triggered: !!(
      state.circuit_breaker_triggered || run?.circuit_breaker_triggered
    ),
    steps_taken: Number(budget.steps_taken || 0) || 0,
    max_agent_steps: Number(budget.max_agent_steps || 5) || 5,
  };
}

function costSummaryLine(tel, _run) {
  const used = formatTokenCount(tel.tokens_used);
  const max = formatTokenCount(tel.max_tokens_total);
  const cost = formatCostUsd(tel.estimated_cost_usd);
  const lat = formatLatencyShort(tel.latency_ms);
  return tel.latency_ms > 0
    ? `${used} / ${max} · ~${cost} · ${lat}`
    : `${used} / ${max} · ~${cost}`;
}

function tokenUsageTooltip(tel) {
  const pct = Math.round((tel.token_ratio || 0) * 100);
  const level =
    tel.bar_level === "red"
      ? "Near limit — fast fallback may activate."
      : tel.bar_level === "yellow"
        ? "Approaching limit — planner may choose a faster path."
        : "Within budget.";
  return `${TOKEN_USAGE_HELP} ${level} (${pct}% of ${formatTokenCount(tel.max_tokens_total)} tokens).`;
}

function setPathBadge(el, tel) {
  if (!el) return;
  el.textContent = tel.path_label || "—";
  el.className = `path-badge ${tel.path || ""}`;
  el.title =
    tel.path === "fast_path"
      ? "Fast path — cheap FAQ-style agent only"
      : tel.path_label?.includes("Deep")
        ? "Deep path — full specialist agent (~5× token cost vs fast)"
        : tel.path_label || "Execution path";
}

function setTokenBar(el, tel) {
  if (!el) return;
  const pct = Math.max(0, Math.min(100, (tel.token_ratio || 0) * 100));
  el.style.width = `${pct}%`;
  el.className = `token-bar ${tel.bar_level || "green"}`;
}

function renderCostTelemetry(run) {
  const tel = telemetryFromRun(run);
  const line = costSummaryLine(tel, run);
  const tooltip = tokenUsageTooltip(tel);

  const strip = document.getElementById("cost-strip");
  strip?.classList.remove("hidden");
  if (strip) strip.title = tooltip;
  document.getElementById("cost-strip-label")?.setAttribute("title", tooltip);
  const track = document.getElementById("token-bar-track");
  if (track) track.title = tooltip;
  setTokenBar(document.getElementById("token-bar"), tel);
  const stripText = document.getElementById("cost-strip-text");
  if (stripText) {
    stripText.textContent = line;
    stripText.title = `Steps ${tel.steps_taken || 0}/${tel.max_agent_steps || 5} · ${tooltip}`;
  }
  setPathBadge(document.getElementById("path-badge"), tel);

  const banner = document.getElementById("circuit-banner");
  banner?.classList.toggle("hidden", !tel.circuit_breaker_triggered);
}

function hideCostTelemetry() {
  document.getElementById("cost-strip")?.classList.add("hidden");
  document.getElementById("circuit-banner")?.classList.add("hidden");
}

function historySortValue(run, key) {
  switch (key) {
    case "run_id":
      return String(run.run_id || "");
    case "title":
      return String(run.title || "").toLowerCase();
    case "path":
      return String(run.path_label || run.path || "");
    case "cost":
      return Number(run.estimated_cost_usd) || 0;
    case "latency":
      return Number(run.latency_ms) || 0;
    case "status":
      return String(run.status || "");
    case "created_at":
    default:
      return String(run.created_at || run.updated_at || "");
  }
}

function sortedHistoryRuns() {
  const rows = [...historyRunsCache];
  const { key, dir } = historySort;
  const mult = dir === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const av = historySortValue(a, key);
    const bv = historySortValue(b, key);
    if (typeof av === "number" && typeof bv === "number") return (av - bv) * mult;
    return String(av).localeCompare(String(bv)) * mult;
  });
  return rows;
}

function renderHistoryTable() {
  const body = document.getElementById("history-table-body");
  const empty = document.getElementById("history-table-empty");
  if (!body) return;
  body.innerHTML = "";
  const rows = sortedHistoryRuns();
  if (empty) empty.classList.toggle("hidden", rows.length > 0);

  document.querySelectorAll("#history-table th[data-sort]").forEach((th) => {
    th.classList.remove("sort-asc", "sort-desc");
    if (th.dataset.sort === historySort.key) {
      th.classList.add(historySort.dir === "asc" ? "sort-asc" : "sort-desc");
    }
  });

  for (const run of rows) {
    const tr = document.createElement("tr");
    if (run.run_id === selectedRunId) tr.classList.add("active");
    const shortId = String(run.run_id || "").slice(0, 8);
    tr.innerHTML = `
      <td title="${esc(run.run_id || "")}">${esc(shortId)}</td>
      <td title="${esc(run.title || "")}">${esc(run.title || "Untitled")}</td>
      <td>${esc(run.path_label || "—")}</td>
      <td>${esc(formatCostUsd(run.estimated_cost_usd))}</td>
      <td>${esc(formatLatencyShort(run.latency_ms))}</td>
      <td>${esc(STATUS_LABELS[run.status] || run.status || "—")}</td>
    `;
    tr.addEventListener("click", () => selectRun(run.run_id));
    body.appendChild(tr);
  }
}

document.getElementById("history-table")?.addEventListener("click", (e) => {
  const th = e.target.closest("th[data-sort]");
  if (!th) return;
  const key = th.dataset.sort;
  if (!key) return;
  if (historySort.key === key) {
    historySort.dir = historySort.dir === "asc" ? "desc" : "asc";
  } else {
    historySort = { key, dir: key === "title" || key === "run_id" || key === "status" ? "asc" : "desc" };
  }
  renderHistoryTable();
});

function nodeOrderFor(run) {
  const name = run.graph_name || "research_report";
  return PIPELINE_NODES[name] || PIPELINE_NODES.research_report;
}

function stagesFor(run) {
  return USER_STAGES[run.graph_name] || USER_STAGES.research_report;
}

function stageDurationMs(stageEvents) {
  return stageEvents.reduce((sum, ev) => sum + (Number(ev.duration_ms) || 0), 0);
}

function formatStageDuration(ms) {
  if (!ms || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs < 10 ? secs.toFixed(1) : Math.round(secs)}s`;
  const m = Math.floor(secs / 60);
  const s = Math.round(secs % 60);
  return `${m}m ${s}s`;
}

function scrollToStage(stageId, stages) {
  const stage = stages.find((s) => s.id === stageId);
  if (!stage) return;
  const steps = [...document.querySelectorAll(".chat-msg[data-node], .agent-step[data-node]")];
  const target = steps.find((el) => stage.nodes.includes(el.dataset.node));
  if (!target) return;
  if ("open" in target) target.open = true;
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.classList.add("flash");
  setTimeout(() => target.classList.remove("flash"), 1200);
}

function renderSimpleProgress(run) {
  const el = document.getElementById("simple-progress");
  if (!el) return;
  // Research uses the Plan board for clearer “planner vs agents” UX.
  if (run.graph_name === "research_report") {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }
  el.classList.remove("hidden");
  el.innerHTML = "";
  const stages = stagesFor(run);
  const events = run.trace || [];
  const current = run.current_node;

  stages.forEach((stage, idx) => {
    const li = document.createElement("li");
    const stageEvents = events.filter((t) => stage.nodes.includes(t.node_name));
    const hasError = stageEvents.some((t) => t.outcome === "error");
    const touched = stageEvents.length > 0 || stage.nodes.includes(current);
    const isCurrent = stage.nodes.includes(current);
    const duration = stageDurationMs(stageEvents);

    let cls = "todo";
    if (run.status === "COMPLETED") cls = "done";
    else if (hasError) cls = "error";
    else if (run.status === "PAUSED" && isCurrent) cls = "paused";
    else if (["RUNNING", "RETRYING", "PENDING"].includes(run.status) && isCurrent) cls = "current";
    else if (touched && !isCurrent) cls = "done";

    const durationLabel =
      cls === "current" && duration <= 0
        ? "…"
        : cls === "todo"
        ? "—"
        : formatStageDuration(duration);

    li.className = cls;
    li.dataset.stage = stage.id;
    li.setAttribute("role", "button");
    li.tabIndex = 0;
    li.title = `Jump to ${stage.label}`;
    li.innerHTML = `
      <span class="step-icon" aria-hidden="true">${stage.icon || "•"}</span>
      <span class="step-copy">
        <span class="step-label">${esc(stage.label)}</span>
        <span class="step-duration">${esc(durationLabel)}</span>
      </span>
      ${idx < stages.length - 1 ? `<span class="step-connector" aria-hidden="true"></span>` : ""}
    `;
    li.addEventListener("click", () => scrollToStage(stage.id, stages));
    li.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        scrollToStage(stage.id, stages);
      }
    });
    el.appendChild(li);
  });
}

const PLAN_TYPE_TO_NODE = {
  research: "researcher",
  write: "writer",
  critic: "critic",
};

function reasonForPlannedNode(state, nodeName) {
  const plan = state.execution_plan || state.planner_output?.plan || [];
  if (!Array.isArray(plan)) return AGENT_META[nodeName]?.role || "";
  const step = plan.find(
    (s) =>
      s.node === nodeName ||
      PLAN_TYPE_TO_NODE[String(s.type || "").toLowerCase()] === nodeName
  );
  if (step?.reason) return String(step.reason);
  if (nodeName === "knowledge_lookup") return "Check uploaded docs first for anything useful";
  if (nodeName === "source_guard") return "Keep only verified citation URLs";
  if (nodeName === "deliver") return "Hand you the final answer";
  if (nodeName === "human_approve") return "Ask you only if quality stays below threshold";
  if (nodeName === "fixer") return "Recover if a previous agent fails";
  return AGENT_META[nodeName]?.role || "";
}

function uniquePlanSteps(steps) {
  const seen = new Set();
  const out = [];
  for (const step of steps) {
    if (!step?.node || seen.has(step.node)) continue;
    seen.add(step.node);
    out.push(step);
  }
  return out;
}

function researchPlannerReady(run) {
  if (run.graph_name !== "research_report") return true;
  const state = run.state || {};
  if (Array.isArray(state.plan_queue) && state.plan_queue.length) return true;
  if (Array.isArray(state.execution_plan) && state.execution_plan.length) return true;
  if (runPresentation.runId === run.run_id && runPresentation.plannedQueue.length) return true;
  const events = traceEventsForRun(run);
  const idx = lastPlannerTraceIndex(events);
  if (idx < 0) return false;
  const outcome = events[idx]?.outcome;
  return outcome === "success" || outcome === "ok";
}

function expandLogicalPlanToNodes(logicalPlan, run) {
  if (!Array.isArray(logicalPlan) || !logicalPlan.length) return [];
  const expanded = [];
  const seen = new Set();
  for (const step of logicalPlan) {
    const node =
      step.node || PLAN_TYPE_TO_NODE[String(step.type || "").toLowerCase()];
    if (!node || seen.has(node)) continue;
    seen.add(node);
    if (expanded.length && expanded[expanded.length - 1] === node) continue;
    expanded.push(node);
  }
  const state = run?.state || {};
  const rec = String(state.plan_recommendation || "").toLowerCase();
  const cfg = state.workflow_config?.features || {};
  const debate = !!cfg.debate_loop;
  const agentic = rec === "agentic_path" || debate;
  const factCheck = cfg.fact_check_critic !== false;
  if (agentic && expanded.includes("writer")) {
    if (factCheck && !expanded.includes("source_guard")) {
      const wi = expanded.indexOf("writer");
      expanded.splice(wi + 1, 0, "source_guard");
    }
    if (!expanded.includes("critic")) {
      const di = expanded.indexOf("deliver");
      if (di >= 0) expanded.splice(di, 0, "critic");
      else expanded.push("critic");
    }
  }
  if (!expanded.includes("deliver")) expanded.push("deliver");
  return expanded;
}

function resolvedPlanQueue(run) {
  const state = run.state || {};
  const fromState = Array.isArray(state.plan_queue) ? state.plan_queue.filter(Boolean) : [];
  if (fromState.length) return fromState;
  if (runPresentation.runId === run.run_id && runPresentation.plannedQueue.length) {
    return runPresentation.plannedQueue.filter(Boolean);
  }
  const logical = Array.isArray(state.execution_plan) ? state.execution_plan : [];
  return expandLogicalPlanToNodes(logical, run);
}

function buildPlanBoardSteps(run) {
  const state = run.state || {};
  const isResearch = run.graph_name === "research_report";

  if (isResearch) {
    if (!researchPlannerReady(run)) return [];

    const queue = resolvedPlanQueue(run);
    if (!queue.length) return [];

    const steps = uniquePlanSteps(
      queue.map((node) => ({
        node,
        reason: reasonForPlannedNode(state, node),
        fromPlanner: !["deliver", "human_approve"].includes(node),
      }))
    );

    const hasCritic = queue.includes("critic");
    if (hasCritic && !steps.some((s) => s.node === "human_approve")) {
      const deliverIdx = steps.findIndex((s) => s.node === "deliver");
      const hitl = {
        node: "human_approve",
        reason: "Ask you only if quality stays below threshold",
        fromPlanner: false,
        optional: true,
      };
      if (deliverIdx >= 0) steps.splice(deliverIdx, 0, hitl);
      else steps.push(hitl);
    }
    return steps;
  }

  // Support: show triage first; after sentiment, show only the chosen specialist path.
  if (run.graph_name === "support_resolution") {
    return buildSupportPipelineSteps(run);
  }

  return (PIPELINE_NODES.support_resolution || []).map((node) => ({
    node,
    reason: AGENT_META[node]?.role || "",
    fromPlanner: false,
  }));
}

const SUPPORT_SPECIALISTS = new Set([
  "fast_agent",
  "faq_agent",
  "technical_agent",
  "billing_agent",
  "account_agent",
  "outage_agent",
  "integration_agent",
]);

function resolveSupportSpecialistFromState(state) {
  let chosen = String(state.recommended_agent || state.route_taken || "").trim();
  if (chosen === "faq_agent" || chosen === "faq" || chosen === "fast") chosen = "fast_agent";
  if (SUPPORT_SPECIALISTS.has(chosen) && chosen !== "faq_agent") return chosen;
  const intent = String(state.intent || "").toLowerCase();
  const complexity = String(state.complexity || "").toLowerCase();
  if (complexity === "low" || intent === "faq" || intent === "general") return "fast_agent";
  if (["billing", "payment", "refund", "invoice"].includes(intent)) return "billing_agent";
  if (["outage", "status", "downtime"].includes(intent)) return "outage_agent";
  if (["account", "password", "login", "access"].includes(intent)) return "account_agent";
  if (["integration", "api", "webhook", "sdk"].includes(intent)) return "integration_agent";
  if (["technical", "bug", "product"].includes(intent)) return "technical_agent";
  return "";
}

function buildSupportPipelineSteps(run) {
  const state = run.state || {};
  const specialist = resolveSupportSpecialistFromState(state);
  const sentimentDone = (run.trace || []).some(
    (t) => t.node_name === "sentiment" && ["success", "ok"].includes(t.outcome)
  );
  const specialistRan = (run.trace || []).some(
    (t) => SUPPORT_SPECIALISTS.has(t.node_name) && ["success", "ok", "running", "error"].includes(t.outcome)
  );
  const earlyEscalate =
    run.current_node === "human_escalate" && !specialistRan;
  const escalateFlag =
    state.force_escalate === true || state.sentiment_output?.escalate === true;

  if (!sentimentDone && !specialist) {
    return ["knowledge_lookup", "frontline", "sentiment"].map((node) => ({
      node,
      reason: AGENT_META[node]?.role || "",
      fromPlanner: false,
      pendingPlan: true,
    }));
  }

  const nodes = ["knowledge_lookup", "frontline", "sentiment"];
  // Early escalate path: skip specialists in the strip (matches graph edges).
  if (earlyEscalate || (escalateFlag && !specialistRan && sentimentDone)) {
    nodes.push("human_escalate", "deliver");
  } else if (specialist) {
    nodes.push(specialist, "quality_critic");
    if (run.status === "PAUSED" || run.current_node === "human_escalate") {
      nodes.push("human_escalate");
    }
    nodes.push("deliver");
  } else {
    nodes.push("fast_agent", "quality_critic", "deliver");
  }

  return uniquePlanSteps(
    nodes.map((node) => ({
      node,
      reason:
        node === "sentiment"
          ? buildSentimentStepReason(state)
          : node === specialist
            ? buildSpecialistStepReason(state, specialist)
            : AGENT_META[node]?.role || "",
      fromPlanner: SUPPORT_SPECIALISTS.has(node),
      optional: node === "human_escalate",
      routingDecision: node === "sentiment" || node === specialist,
    }))
  );
}

function planStepClass(run, step, index, steps) {
  const events = (run.trace || []).filter((t) => t.node_name === step.node);
  const hasError = events.some((t) => t.outcome === "error");
  const completed = events.some((t) => t.outcome === "success" || t.outcome === "ok" || (!t.outcome && t.output_snapshot));
  const touched = events.length > 0;
  const isCurrent = run.current_node === step.node;
  const currentIdx = steps.findIndex((s) => s.node === run.current_node);

  if (run.status === "COMPLETED" && (touched || completed || (currentIdx >= 0 && index <= currentIdx))) {
    return "done";
  }
  if (hasError && (isCurrent || run.status === "FAILED")) return "error";
  if (run.status === "PAUSED" && isCurrent) return "paused";
  if (["RUNNING", "RETRYING", "PENDING"].includes(run.status) && isCurrent) return "current";
  if (touched && !isCurrent) return "done";
  // Optional HITL never visited → keep todo (not error).
  if (step.optional && run.status === "COMPLETED") return "done";
  // Mark prior steps done when we've moved past them on the board.
  if (currentIdx > index && ["RUNNING", "RETRYING", "PAUSED", "COMPLETED"].includes(run.status)) {
    return "done";
  }
  return "todo";
}

function planStatusLabel(cls) {
  if (cls === "done") return "Done";
  if (cls === "current") return "Working";
  if (cls === "paused") return "Your turn";
  if (cls === "error") return "Failed";
  return "Queued";
}

function renderPlanBoard(run) {
  const board = document.getElementById("plan-board");
  // Plan is announced in the main chat feed after the planner finishes.
  if (board) {
    board.classList.add("hidden");
    return;
  }
}

function renderGraphPath(run) {
  renderPlanBoard(run);
  renderSimpleProgress(run);
}

// Build a human-readable "what this agent produced" summary per node.
function agentContribution(nodeName, ev, state) {
  const out = ev.output_snapshot || {};
  switch (nodeName) {
    case "knowledge_lookup": {
      const hits = out.knowledge_hits || state.knowledge_hits || [];
      const standing = out.knowledge_standing || state.knowledge_standing || [];
      const n = out.knowledge_doc_count ?? state.knowledge_doc_count ?? 0;
      const ctx = String(out.knowledge_context || state.knowledge_context || "").trim();
      if (standing.length && !hits.length) {
        const names = standing.map((d) => d.filename || d.title).filter(Boolean).join(", ");
        return {
          kind: "text",
          body: `Knowledge base: ${n} document(s). No lexical match to the ticket words — injected standing policy/tone guide(s): ${names}. Downstream agents should follow this tone.`,
        };
      }
      if (!hits.length && !standing.length) {
        return {
          kind: "text",
          body: `Knowledge base: ${n} document(s). No strong match for this query — agents will still see a fallback note.`,
        };
      }
      const preview = ctx.length > 480 ? `${ctx.slice(0, 480)}…` : ctx;
      return {
        kind: "text",
        body: `Pulled ${hits.length || standing.length} knowledge chunk(s) for specialists.\n\n${preview}`,
      };
    }
    case "planner": {
      const plan = out.execution_plan || state.execution_plan || out.plan || [];
      const rec = out.plan_recommendation || state.plan_recommendation || out.recommendation || "";
      const reason = out.plan_reasoning || state.plan_reasoning || out.reasoning || "";
      const est = out.estimated_tokens ?? state.estimated_tokens;
      const steps = Array.isArray(plan)
        ? `<ol>${plan
            .map(
              (s) =>
                `<li><strong>${esc(s.type || "")}</strong> — ${esc(s.reason || "")}</li>`
            )
            .join("")}</ol>`
        : "";
      return {
        kind: "html",
        body: `<p><strong>Recommendation:</strong> ${esc(rec || "—")} · est. tokens ${esc(
          est ?? "—"
        )}</p>${reason ? `<p class="muted">${esc(reason)}</p>` : ""}${steps}`,
      };
    }
    case "researcher": {
      const plan = out.research_plan || state.research_plan || {};
      const brief = out.research_brief || plan.research_brief || state.research_brief || "";
      const queries = out.search_queries || plan.search_queries || state.search_queries || [];
      const trace = out.research_trace || state.research_trace || [];
      const results = out.search_results || state.search_results || [];
      const queryHtml = Array.isArray(queries) && queries.length
        ? `<p class="muted"><strong>Queries used</strong></p><ul>${queries
            .map((q) => `<li><code>${esc(q)}</code></li>`)
            .join("")}</ul>`
        : "";
      const traceHtml = Array.isArray(trace) && trace.length
        ? `<p class="muted"><strong>ReAct trace</strong> (${trace.length} step(s))</p><ol>${trace
            .map((step) => {
              const action = step.action
                ? `<code>${esc(step.action)}</code> ${esc(
                    JSON.stringify(step.action_input || {})
                  )}`
                : "final";
              return `<li><em>${esc(step.thought || "")}</em><br/>→ ${action}<br/><span class="muted">${esc(
                String(step.observation || "").slice(0, 220)
              )}</span></li>`;
            })
            .join("")}</ol>`
        : "";
      const sourcesHtml = Array.isArray(results) && results.length
        ? `<p class="muted"><strong>Sources gathered</strong></p><ul class="sources">${results
            .map(
              (r) =>
                `<li><a href="${esc(r.href)}" target="_blank" rel="noreferrer">${esc(
                  r.title || r.href
                )}</a></li>`
            )
            .join("")}</ul>`
        : "";
      return {
        kind: "html",
        body: `${mdToHtml(brief)}${queryHtml}${traceHtml}${sourcesHtml}`,
      };
    }
    case "web_search": {
      const results = out.search_results || state.search_results || [];
      const used = out.search_queries_used || state.search_queries_used || [];
      const cacheHit = out.search_cache_hit ?? state.search_cache_hit;
      const meta = Array.isArray(used) && used.length
        ? `<p class="muted">Queries used: ${used.map((q) => `<code>${esc(q)}</code>`).join(" · ")}${
            cacheHit ? " · cache hit" : " · live search"
          }</p>`
        : "";
      if (Array.isArray(results) && results.length) {
        const items = results
          .map(
            (r) =>
              `<li><a href="${esc(r.href)}" target="_blank" rel="noreferrer">${esc(
                r.title || r.href
              )}</a><br /><span class="muted">${esc((r.body || "").slice(0, 180))}</span></li>`
          )
          .join("");
        return { kind: "html", body: `${meta}<ul class="sources">${items}</ul>` };
      }
      const warning = out.search_warning || state.search_warning || "No relevant sources captured.";
      return { kind: "html", body: `${meta}<p class="feedback">${esc(warning)}</p>` };
    }
    case "writer":
      return { kind: "markdown", body: out.report || state.report };
    case "source_guard": {
      const check = out.source_validation || state.source_validation || {};
      const removed = check.removed_url_count || 0;
      return {
        kind: "html",
        body: `<p><strong>${esc(check.allowed_url_count || 0)}</strong> search URL(s) allowed · <strong>${esc(
          removed
        )}</strong> invented/unverified URL(s) removed.</p>`,
      };
    }
    case "critic":
    case "quality_critic": {
      const c = out.critic_output || out.quality_output || state.critic_output || state.quality_output || {};
      const approved = c.approved ?? out.approved ?? state.approved;
      const score = c.score ?? out.score ?? state.score;
      const feedback = c.feedback ?? out.feedback ?? state.feedback;
      const badge = approved
        ? `<span class="verdict ok">APPROVED</span>`
        : `<span class="verdict bad">NEEDS REVISION</span>`;
      const scoreHtml = score != null ? `<span class="score">Score: ${esc(score)}/10</span>` : "";
      return {
        kind: "html",
        body: `<div class="critic-head">${badge}${scoreHtml}</div>${
          feedback ? `<p class="feedback">${esc(feedback)}</p>` : ""
        }`,
      };
    }
    case "frontline": {
      const f = out.frontline_output || state.frontline_output || {};
      return {
        kind: "html",
        body: `<p><strong>Intent:</strong> ${esc(f.intent || state.intent || "—")} · <strong>Escalate hint:</strong> ${esc(
          String(f.escalate ?? "—")
        )}</p><p class="muted">${esc(f.summary || state.summary || "")}</p><div class="report">${mdToHtml(
          f.preliminary_reply || state.preliminary_reply || ""
        )}</div>`,
      };
    }
    case "sentiment": {
      const s = out.sentiment_output || state.sentiment_output || {};
      const fr = s.frustrated ?? state.frustrated;
      const badge = fr
        ? `<span class="verdict bad">FRUSTRATED / RISK</span>`
        : `<span class="verdict ok">CALM ENOUGH</span>`;
      return {
        kind: "html",
        body: `<div class="critic-head">${badge}<span class="score">${esc(
          s.sentiment_label || ""
        )} · urgency ${esc(s.urgency || state.urgency || "")}${
          s.complexity || state.complexity
            ? ` · ${esc(s.complexity || state.complexity)}`
            : ""
        }${
          s.recommended_agent || state.recommended_agent
            ? ` · → ${esc(s.recommended_agent || state.recommended_agent)}`
            : ""
        }</span></div><p class="feedback">${esc(
          s.reason || ""
        )}</p>`,
      };
    }
    case "faq_agent":
    case "fast_agent":
    case "technical_agent":
    case "billing_agent":
    case "account_agent":
    case "outage_agent":
    case "integration_agent": {
      const sp = out.specialist_output || state.specialist_output || {};
      const reply = sp.draft_reply || state.draft_reply || "";
      const action = sp.suggested_action || state.suggested_action || "";
      return {
        kind: "html",
        body: `<p class="muted">Suggested action: <code>${esc(action)}</code></p><div class="report">${mdToHtml(
          reply
        )}</div>`,
      };
    }
    case "human_approve":
    case "human_escalate":
      return {
        kind: "text",
        body:
          ev.outcome === "paused"
            ? "Paused — waiting for your approval."
            : `Human decision: ${state.human_decision || "approved"}.`,
      };
    case "deliver":
      return {
        kind: "markdown",
        body: out.final_report || out.final_reply || state.final_reply || state.final_report || state.report,
      };
    default:
      return { kind: "text", body: ev.outcome };
  }
}

function friendlyStepError(raw) {
  const msg = String(raw || "");
  if (!msg) return "";
  if (/Could not parse JSON/i.test(msg)) {
    return "This step had trouble formatting its reply. It will retry automatically when possible.";
  }
  if (/timed\s*out|timeout/i.test(msg)) {
    return "This step timed out waiting for the model. Retrying automatically…";
  }
  if (/RESOURCE_EXHAUSTED|quota|exceeded your current quota/i.test(msg)) {
    return "Gemini quota is exhausted. Set GROQ_API_KEY in .env and restart the server to switch providers.";
  }
  if (/GROQ_API_KEY is not set/i.test(msg)) {
    return "GROQ_API_KEY is missing. Add it to .env and restart the server.";
  }
  if (/Groq API error/i.test(msg)) {
    return "Groq rejected this request (check the API key / model). See the failed run error for details.";
  }
  if (/Gemini|rate limit|429|503|unavailable/i.test(msg)) {
    return "The model hit a temporary error on this step. Retrying automatically…";
  }
  return "Something went wrong on this step. The run will retry when possible.";
}

function stepErrorHtml(ev) {
  const raw = String(ev.error || "").trim();
  if (!raw) return "";
  const friendly = friendlyStepError(raw);
  const hideDetail = friendly === raw;
  return `
    <div class="agent-error-block">
      <p class="agent-error">${esc(friendly)}</p>
      <details class="agent-error-details"${hideDetail ? ' data-only-raw="1"' : ""}>
        <summary>Technical details</summary>
        <pre class="agent-error-raw">${esc(raw)}</pre>
      </details>
    </div>`;
}

/** @type {Map<string, boolean>} user open/closed prefs for thought toggles */
const thoughtOpenPrefs = new Map();

function thinkingText(nodeName, ev, state) {
  const thoughts = state.agent_thoughts || {};
  const fromState = thoughts[nodeName] || state[`${nodeName}_thinking`] || "";
  const fromOut =
    (ev.output_snapshot &&
      (ev.output_snapshot[`${nodeName}_thinking`] ||
        (ev.output_snapshot.agent_thoughts || {})[nodeName])) ||
    "";
  return String(fromOut || fromState || "").trim();
}

function thinkingHtml(nodeName, ev, state) {
  const text = thinkingText(nodeName, ev, state);
  if (ev.outcome === "running" && !text) {
    return `<p class="thinking-text muted">Working on this step…</p>`;
  }
  if (!text) return "";
  return `<p class="thinking-text">${esc(text)}</p>`;
}

function thoughtSummaryLabel(ev, isLive) {
  if (isLive) return `Thinking…`;
  if (ev.duration_ms != null && ev.duration_ms > 0) {
    const secs = ev.duration_ms / 1000;
    const label = secs < 10 ? secs.toFixed(1) : String(Math.round(secs));
    return `Thought for ${label}s`;
  }
  return "Thought process";
}

function thoughtToggleHtml(nodeName, ev, state, prefKey, run) {
  const text = thinkingText(nodeName, ev, state);
  const isLive = ev.outcome === "running";
  if (!text && !isLive) {
    // Still show a closed placeholder so missing reasoning is noticeable.
    if (["human_approve", "human_escalate", "deliver", "knowledge_lookup", "source_guard", "web_search"].includes(nodeName)) {
      return "";
    }
    return `
    <details class="thought-toggle thought-missing" data-thought-key="${esc(prefKey)}">
      <summary>Thought process</summary>
      <div class="thought-body muted">No reasoning text was stored for this agent. Check the result section below or retry the run.</div>
    </details>`;
  }
  const body = text || "Working toward your request…";
  const settled = isRunSettled(run);
  const pref = thoughtOpenPrefs.get(prefKey);
  let open;
  if (isLive) {
    open = true;
  } else if (settled) {
    open = pref === true;
  } else {
    open = pref === undefined ? true : pref === true;
  }
  return `
    <details class="thought-toggle${isLive ? " live" : ""}" data-thought-key="${esc(prefKey)}"${
      open ? " open" : ""
    }>
      <summary>
        ${isLive ? `<span class="thought-pulse" aria-hidden="true"></span>` : ""}
        ${esc(thoughtSummaryLabel(ev, isLive))}
      </summary>
      <div class="thought-body">${esc(body)}</div>
    </details>`;
}

function summarizeFinishedAgent(nodeName, ev, state, meta) {
  const out = ev?.output_snapshot || {};
  switch (nodeName) {
    case "knowledge_lookup": {
      const hits = out.knowledge_hits || state.knowledge_hits || [];
      const standing = out.knowledge_standing || state.knowledge_standing || [];
      const n = Number(out.knowledge_doc_count ?? state.knowledge_doc_count ?? 0);
      if (hits.length) {
        return `Matched ${hits.length} policy/help doc${hits.length === 1 ? "" : "s"} for downstream agents.`;
      }
      if (standing.length) {
        return `Applied ${standing.length} standing policy/tone guide${standing.length === 1 ? "" : "s"}.`;
      }
      return n > 0
        ? `Checked ${n} doc${n === 1 ? "" : "s"} — no specific match; using baseline guidelines.`
        : "Checked knowledge base — using standard support guidelines.";
    }
    case "frontline": {
      const f = out.frontline_output || state.frontline_output || {};
      const rawIntent = String(f.intent || state.intent || "").trim();
      const intentMap = { faq: "FAQ", api: "API" };
      const intent = rawIntent
        ? intentMap[rawIntent.toLowerCase()] ||
          `${rawIntent[0].toUpperCase()}${rawIntent.slice(1).replace(/_/g, " ")}`
        : "";
      const rawUrgency = String(f.urgency || state.urgency || "").trim();
      const urgency = rawUrgency
        ? `${rawUrgency[0].toUpperCase()}${rawUrgency.slice(1)} urgency`
        : "";
      const summary = String(f.summary || state.summary || "").trim();
      const head = [intent ? `Classified as ${intent}` : "Triaged ticket", urgency]
        .filter(Boolean)
        .join(" · ");
      if (!summary) return `${head}.`;
      const clip = summary.length > 90 ? `${summary.slice(0, 87)}…` : summary;
      return `${head} — ${clip}`;
    }
    case "sentiment": {
      const s = out.sentiment_output || state.sentiment_output || {};
      const tone = String(s.sentiment_label || "").trim();
      const agent = s.recommended_agent || state.recommended_agent || "";
      const path = s.plan_recommendation || state.plan_recommendation || "";
      const label = String(agent).replace(/_agent$/, "").replace(/_/g, " ") || "specialist";
      const pathText =
        path === "fast_path"
          ? "Fast path"
          : path === "agentic_path"
            ? "Deep path"
            : String(path).replace(/_/g, " ");
      const tonePrefix = tone ? `${tone[0].toUpperCase()}${tone.slice(1)} tone · ` : "";
      return `${tonePrefix}Routed to ${label}${pathText ? ` (${pathText})` : ""}.`;
    }
    case "faq_agent":
    case "fast_agent":
    case "billing_agent":
    case "technical_agent":
    case "account_agent":
    case "outage_agent":
    case "integration_agent": {
      const sp = out.specialist_output || state.specialist_output || {};
      const action = String(sp.suggested_action || state.suggested_action || "")
        .trim()
        .replace(/_/g, " ");
      return action
        ? `Drafted ${meta.label.toLowerCase()} reply · action: ${action}.`
        : `Drafted tailored ${meta.label.toLowerCase()} reply.`;
    }
    case "critic":
    case "quality_critic": {
      const c = out.critic_output || out.quality_output || state.critic_output || state.quality_output || {};
      const score = c.score ?? out.score ?? state.score ?? state.quality_score;
      const approved = c.approved ?? out.approved ?? state.approved;
      const verdict = approved === false ? "Flagged draft for revision" : "Approved draft reply";
      return score != null ? `${verdict} · Quality ${score}/10.` : `${verdict}.`;
    }
    case "deliver":
      return "Final customer reply delivered.";
    case "planner":
      return "Execution plan ready.";
    case "web_search": {
      const count = (out.search_results || state.search_results || []).length;
      return count ? `Gathered ${count} web source${count === 1 ? "" : "s"}.` : "Web search finished.";
    }
    case "writer":
      return "Drafted report ready for quality review.";
    case "source_guard":
      return "Verified citations against gathered sources.";
    default:
      return `${meta.label} finished.`;
  }
}

function agentLeadText(nodeName, ev, state, run) {
  const meta = AGENT_META[nodeName] || { label: nodeName };
  const running = ev.outcome === "running";
  if (!running && ev.outcome !== "error" && ev.outcome !== "paused") {
    return summarizeFinishedAgent(nodeName, ev, state, meta);
  }
  if (nodeName === "planner") {
    return running
      ? "Looking at your request and deciding which agents I need…"
      : "I’ve decided how to handle your request. Here’s the plan:";
  }
  if (nodeName === "researcher") {
    return running
      ? `${meta.label} agent is researching your topic with tools…`
      : `${meta.label} agent finished gathering findings.`;
  }
  if (nodeName === "writer") {
    return running
      ? `${meta.label} agent is drafting the report…`
      : `${meta.label} agent finished the draft.`;
  }
  if (nodeName === "critic" || nodeName === "quality_critic") {
    return running
      ? `${meta.label} agent is scoring quality…`
      : `${meta.label} agent finished the quality check.`;
  }
  if (nodeName === "deliver") {
    return running ? "Packaging the final answer…" : "Final answer delivered.";
  }
  if (["human_approve", "human_escalate"].includes(nodeName)) {
    return "Needs your review before continuing.";
  }
  if (running) {
    return `${meta.label} agent is working on your request…`;
  }
  return `${meta.label} agent completed this step.`;
}

/** @type {Set<string>} plan cards that already finished typewriter */
const typedPlanKeys = new Set();

function planStreamKey(run) {
  const state = run.state || {};
  const narrative = String(state.plan_reasoning || state.planner_output?.reasoning || "").trim();
  return [
    run.run_id,
    state.plan_recommendation || "",
    state.estimated_tokens ?? "",
    narrative.slice(0, 120),
  ].join("|");
}

function typeTextInto(el, fullText, { cps = 42, signal } = {}) {
  return new Promise((resolve) => {
    if (!el) {
      resolve();
      return;
    }
    const text = String(fullText || "");
    if (!text) {
      el.textContent = "";
      resolve();
      return;
    }
    // Prefer reduced motion / already-shown: snap.
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      el.textContent = text;
      resolve();
      return;
    }
    el.classList.add("typing");
    el.textContent = "";
    let i = 0;
    const tickMs = Math.max(12, Math.round(1000 / cps));
    const timer = setInterval(() => {
      if (signal?.aborted) {
        clearInterval(timer);
        el.classList.remove("typing");
        el.textContent = text;
        resolve();
        return;
      }
      i += 1;
      el.textContent = text.slice(0, i);
      if (i >= text.length) {
        clearInterval(timer);
        el.classList.remove("typing");
        resolve();
      }
    }, tickMs);
  });
}

function buildPlanAnnounceParts(run) {
  const state = run.state || {};
  const steps = uniquePlanSteps(buildPlanBoardSteps(run).filter((s) => s.node !== "planner"));
  if (!steps.length) return null;
  const rec = String(state.plan_recommendation || "").toLowerCase();
  const pathLabel =
    rec === "fast_path" ? "fast path" : rec === "agentic_path" ? "agentic path" : "plan";
  const narrative = String(state.plan_reasoning || state.planner_output?.reasoning || "").trim();
  const est = state.estimated_tokens;
  const topic = String(state.topic || "").trim();

  const introBits = [
    topic ? `For “${topic}”` : "For your request",
    `I’ll use an ${pathLabel}`,
    est != null ? `(~${est} tokens estimated)` : "",
  ].filter(Boolean);
  const intro = `${introBits[0]}, ${introBits.slice(1).join(" ").replace(/\s+/g, " ").trim()}.`;

  const body =
    narrative ||
    "I’ll research first, draft the report, verify sources, then quality-check before delivering.";

  const core = steps.filter((s) => !["human_approve", "deliver"].includes(s.node));
  return { intro, body, core };
}

function createPlanAnnounceElement(run, { instant = false } = {}) {
  const parts = buildPlanAnnounceParts(run);
  if (!parts) return null;
  const { intro, body, core } = parts;
  const key = planStreamKey(run);
  const done = instant || typedPlanKeys.has(key);

  const wrap = document.createElement("div");
  wrap.className = "chat-msg plan-announce";
  wrap.dataset.planAnnounce = "1";
  wrap.dataset.planKey = key;
  if (!done) wrap.dataset.streaming = "1";

  const items = core
    .map((s, idx) => {
      const meta = AGENT_META[s.node] || { label: s.node, icon: "•" };
      const line = `${meta.label} — ${s.reason || meta.role || ""}`;
      return `<li class="plan-step-line${done ? "" : " plan-step-pending"}" data-step-order="${idx + 1}" data-full="${esc(line)}"><strong class="plan-agent-name">${esc(meta.label)}</strong> — ${esc(s.reason || meta.role || "")}</li>`;
    })
    .join("");

  wrap.innerHTML = `
    <div class="chat-msg-header">
      <span class="chat-msg-avatar" aria-hidden="true">🗺️</span>
      <span class="chat-msg-name">Plan</span>
    </div>
    <p class="chat-msg-lead" data-stream="intro">${done ? esc(intro) : ""}</p>
    <p class="chat-plan-prose" data-stream="body">${done ? esc(body) : ""}</p>
    <div class="chat-plan-tail${done ? "" : " hidden"}" data-stream="tail">
      <p class="chat-plan-next muted">Agents I’ll run next:</p>
      <ol class="chat-plan-list">${items}</ol>
    </div>
  `;

  wrap._planStream = { intro, body, key, done };
  return wrap;
}

async function startPlanTypewriter(wrap) {
  if (!wrap || !wrap._planStream || wrap._planStream.done) return;
  const { intro, body, key } = wrap._planStream;
  const controller = new AbortController();
  wrap._planAbort = controller;

  const introEl = wrap.querySelector('[data-stream="intro"]');
  const bodyEl = wrap.querySelector('[data-stream="body"]');
  const tailEl = wrap.querySelector('[data-stream="tail"]');

  await typeTextInto(introEl, intro, { cps: 30, signal: controller.signal });
  if (controller.signal.aborted) return;
  maybeScrollActivityToBottom(null, { force: true });
  await sleep(400);
  await typeTextInto(bodyEl, body, { cps: 24, signal: controller.signal });
  if (controller.signal.aborted) return;
  await sleep(550);

  if (tailEl) {
    tailEl.classList.remove("hidden");
    tailEl.classList.add("plan-tail-in");
  }
  await sleep(380);

  const lines = tailEl ? [...tailEl.querySelectorAll(".chat-plan-list li.plan-step-pending")] : [];
  for (const li of lines) {
    if (controller.signal.aborted) return;
    li.classList.remove("plan-step-pending");
    li.classList.add("plan-step-in");
    const full = li.getAttribute("data-full") || "";
    li.textContent = "";
    await typeTextInto(li, full, {
      cps: 36,
      signal: controller.signal,
    });
    await new Promise((r) => setTimeout(r, 380));
  }

  await sleep(600);
  wrap.dataset.streaming = "0";
  wrap._planStream.done = true;
  typedPlanKeys.add(key);

  if (selectedRunId) {
    api(`/api/runs/${selectedRunId}`)
      .then((run) => renderRunPipelineRail(run))
      .catch(() => {});
  }

  if (!handlePlanReadyBusy && selectedRunId && !runPresentation.revealing) {
    void scheduleAgentSequenceAfterPlan(selectedRunId);
  }
}

function planAnnounceHtml(run) {
  // Kept for any legacy callers; prefer createPlanAnnounceElement.
  const el = createPlanAnnounceElement(run, { instant: true });
  return el ? el.outerHTML : "";
}

function statusClassForOutcome(outcome) {
  if (outcome === "running") return "running";
  if (outcome === "error") return "error";
  if (outcome === "paused") return "paused";
  if (outcome === "success" || outcome === "ok") return "success";
  return "";
}

function statusLabelForOutcome(ev) {
  const attemptNum = Number(ev.attempt) || 1;
  if (ev.outcome === "error") {
    return /timed\s*out|timeout/i.test(String(ev.error || "")) ? "Timed out" : "Failed";
  }
  if (ev.outcome === "paused") return "Your turn";
  if (ev.outcome === "running") {
    return attemptNum > 1 ? `Working… (${attemptNum})` : "Working…";
  }
  return "✓";
}

function midResultHtml(contrib, nodeName, run, ev) {
  if (!contrib || !contrib.body) return "";
  let bodyHtml = "";
  if (contrib.kind === "markdown") bodyHtml = `<div class="report">${mdToHtml(contrib.body)}</div>`;
  else if (contrib.kind === "html") bodyHtml = contrib.body;
  else bodyHtml = `<p>${esc(contrib.body)}</p>`;
  const label =
    nodeName === "deliver" ? "Final result" : "Result (passed to next agent)";
  const settled = isRunSettled(run);
  const running = ev?.outcome === "running";
  const open = running || nodeName === "deliver" || !settled;
  return `
    <details class="mid-result"${open ? " open" : ""}>
      <summary>${esc(label)}</summary>
      <div class="mid-result-body">${bodyHtml}</div>
    </details>`;
}

function handoffHtml(fromNode, toNode) {
  const to = AGENT_META[toNode] || { label: toNode || "next", icon: "→" };
  const from = AGENT_META[fromNode] || { label: fromNode || "agent", icon: "•" };
  return `<div class="handoff" role="separator">
    <span class="handoff-line" aria-hidden="true"></span>
    <span class="handoff-label">${esc(from.icon)} ${esc(from.label)} <span class="handoff-arrow">→</span> ${esc(to.icon)} ${esc(to.label)}</span>
    <span class="handoff-line" aria-hidden="true"></span>
  </div>`;
}

function retryHandoffHtml(nodeName, nextAttempt) {
  const meta = AGENT_META[nodeName] || { label: nodeName || "agent" };
  return `<div class="handoff handoff-retry"><span>Retrying ${esc(meta.label)} · attempt ${esc(nextAttempt)}</span></div>`;
}

function hitlAutoOpenKey(run) {
  const s = run.state || {};
  return `${run.run_id}:${s.human_revision_count || 0}:${s.pending_human_revision ? 1 : 0}`;
}

function runNeedsReviewUi(run) {
  if (!run || run.status !== "PAUSED") return false;
  if (workspaceView === "report") return false;
  if (!["human_approve", "human_escalate"].includes(run.current_node)) return false;
  if (hitlDecisionSubmittedFor.has(hitlAutoOpenKey(run))) return false;
  return true;
}

function chatHitlPromptHtml() {
  return `
    <div class="chat-hitl-prompt">
      <p class="muted">Waiting for your decision — the review popup has the draft and actions.</p>
      <button type="button" class="ghost chat-hitl-open" data-open-hitl type="button">Open review</button>
    </div>`;
}

function userBubbleHtml(run) {
  const state = run.state || {};
  const isSupport = run.graph_name === "support_resolution";
  let text = state.topic || "";
  let subjectLine = "";
  if (isSupport) {
    const message = String(state.message || "").trim();
    const subject = String(state.subject || "").trim();
    if (message) {
      const norm = (s) => s.replace(/\s+/g, " ").trim().toLowerCase();
      if (subject && norm(subject) !== norm(message) && !norm(message).startsWith(norm(subject))) {
        subjectLine = subject;
      }
      text = message;
    } else {
      text = subject;
    }
  }
  if (!text) return "";
  const customerName = String(state.customer_name || "").trim();
  const customerPlan = String(state.customer_plan || "").trim();
  const whoLabel = customerName
    ? customerPlan
      ? `${customerName} · ${customerPlan}`
      : customerName
    : isSupport
      ? "Customer ticket"
      : "Task prompt";
  return `
    <div class="user-prompt-card">
      <div class="user-prompt-head">
        <span class="user-prompt-kicker">${isSupport ? "Customer message" : "Prompt"}</span>
        <span class="user-prompt-who">${esc(whoLabel)}</span>
      </div>
      ${subjectLine ? `<div class="user-prompt-subject">${esc(subjectLine)}</div>` : ""}
      <div class="user-prompt-body">${mdToHtml(esc(text))}</div>
    </div>`;
}

function renderUserPrompt(run) {
  const el = document.getElementById("user-prompt");
  if (!el) return;
  if (!run) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = userBubbleHtml(run);
}

function appendChatMessage(el, run, ev, idx, events) {
  const state = run.state || {};
  const nodeName = ev.node_name;
  const meta = AGENT_META[nodeName] || { icon: "?", label: nodeName, role: "" };
  const prefKey = `${run.run_id}:${nodeName}:${ev.attempt || 1}:${idx}`;
  const attemptNum = Number(ev.attempt) || 1;
  const isToolish = ["web_search", "knowledge_lookup", "source_guard", "deliver"].includes(nodeName);

  const cardTitle =
    ["You", "Deliver"].includes(meta.label) || /\bAgent\b/i.test(meta.label)
      ? meta.label
      : `${meta.label} Agent`;

  const thinkToggle =
    isToolish || ev.outcome === "paused"
      ? ""
      : thoughtToggleHtml(nodeName, ev, state, prefKey, run);

  const contrib = agentContribution(nodeName, ev, state);
  const showMid =
    ev.outcome !== "running" &&
    ev.outcome !== "error" &&
    contrib.body &&
    !["human_approve", "human_escalate", "planner"].includes(nodeName);
  let midHtml = showMid ? midResultHtml(contrib, nodeName, run, ev) : "";
  if (nodeName === "deliver" && contrib.body && ev.outcome !== "error") {
    midHtml = midResultHtml(
      { kind: contrib.kind === "markdown" ? "markdown" : "text", body: contrib.body },
      "deliver",
      run,
      ev
    );
  }

  // For completed planner, path + estimate sit under the natural-language plan card.
  let plannerResult = "";
  if (nodeName === "planner" && ev.outcome !== "running" && ev.outcome !== "error") {
    const rec = state.plan_recommendation || "";
    const est = state.estimated_tokens;
    plannerResult = `<div class="chat-msg-result"><strong>${esc(
      rec || "Plan ready"
    )}</strong>${est != null ? ` · est. ${esc(est)} tokens` : ""}</div>`;
  }

  let hitl = "";
  if (
    ev.outcome === "paused" &&
    ["human_approve", "human_escalate"].includes(nodeName) &&
    runNeedsReviewUi(run) &&
    !presentationActive(run.run_id)
  ) {
    hitl = chatHitlPromptHtml();
  }

  const errHtml = ev.error ? stepErrorHtml(ev) : "";

  const msg = document.createElement("article");
  msg.className = `chat-msg ${statusClassForOutcome(ev.outcome)}`.trim();
  msg.dataset.node = nodeName;
  msg.dataset.attempt = String(ev.attempt || 1);
  msg.innerHTML = `
    <div class="chat-msg-header">
      <span class="chat-msg-avatar" aria-hidden="true">${esc(meta.icon || "•")}</span>
      <span class="chat-msg-name">${esc(cardTitle)}${
        attemptNum > 1 ? ` · attempt ${attemptNum}` : ""
      }</span>
      <span class="chat-msg-status">${esc(statusLabelForOutcome(ev))}</span>
    </div>
    ${
      meta.role && !isToolish
        ? `<span class="chat-msg-role">${esc(meta.role)}</span>`
        : ""
    }
    <p class="chat-msg-lead">${esc(agentLeadText(nodeName, ev, state, run))}</p>
    ${thinkToggle}
    ${plannerResult}
    ${errHtml}
    ${midHtml}
    ${hitl}
  `;

  msg.querySelectorAll("details.thought-toggle").forEach((d) => {
    d.addEventListener("toggle", () => {
      const key = d.dataset.thoughtKey;
      if (key) thoughtOpenPrefs.set(key, d.open);
    });
  });

  el.appendChild(msg);

  // After planner completes, announce the cast once (ChatGPT-style typewriter).
  if (
    nodeName === "planner" &&
    ev.outcome !== "running" &&
    ev.outcome !== "error" &&
    (idx === events.length - 1 || events[idx + 1]?.node_name !== "planner")
  ) {
    const existing = el._preservedPlanAnnounce;
    if (existing) {
      el.appendChild(existing);
      el._preservedPlanAnnounce = null;
    } else {
      const planEl = createPlanAnnounceElement(run);
      if (planEl) {
        el.appendChild(planEl);
        if (!planEl._planStream?.done) {
          startPlanTypewriter(planEl);
        }
      }
    }
  }

  // After sentiment completes, show how the team changed (support workflow).
  if (
    nodeName === "sentiment" &&
    run.graph_name === "support_resolution" &&
    ev.outcome !== "running" &&
    ev.outcome !== "error" &&
    supportRoutingReady(run) &&
    (idx === events.length - 1 || events[idx + 1]?.node_name !== "sentiment") &&
    !el.querySelector('[data-routing-announce="1"]')
  ) {
    el.insertAdjacentHTML("beforeend", routingAnnounceHtml(run));
  }

  if (idx < events.length - 1 && !shouldHideHandoffs()) {
    const nextEv = events[idx + 1];
    if (nextEv.node_name === nodeName) {
      el.insertAdjacentHTML(
        "beforeend",
        retryHandoffHtml(nodeName, nextEv.attempt || attemptNum + 1)
      );
    } else if (nodeName !== "planner") {
      el.insertAdjacentHTML("beforeend", handoffHtml(nodeName, nextEv.node_name));
    }
  }
}

function renderAgentFeed(run) {
  const el = document.getElementById("main-chat-feed");
  const rail = document.getElementById("agent-chat");
  if (rail) rail.innerHTML = "";
  if (!el) return;

  const hideForReport =
    run.status === "COMPLETED" &&
    workspaceView === "report" &&
    !presentationActive(run.run_id);
  if (hideForReport) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }

  // Keep an in-progress / finished plan card across poll rebuilds so typing doesn't restart.
  const planKey = planStreamKey(run);
  const existingPlan = el.querySelector("[data-plan-announce='1'], [data-plan-announce]");
  let preservedPlan = null;
  if (
    existingPlan &&
    (existingPlan.dataset.streaming === "1" ||
      typedPlanKeys.has(existingPlan.dataset.planKey || planKey) ||
      typedPlanKeys.has(planKey))
  ) {
    preservedPlan = existingPlan;
    preservedPlan.remove();
  }

  const prevScroll = activityThreadEl()?.scrollTop ?? 0;
  el.innerHTML = "";
  el.classList.remove("hidden");
  el._preservedPlanAnnounce = preservedPlan;

  const events = visibleTraceEvents(run);

  if (!events.length && ["RUNNING", "RETRYING", "PENDING"].includes(run.status)) {
    let synthNode = run.current_node || "planner";
    if (runPresentation.planLocked && runPresentation.runId === run.run_id) {
      synthNode = "planner";
    } else if (runPresentation.revealing && runPresentation.runId === run.run_id) {
      synthNode = runPresentation.liveNode || synthNode;
    }
    const synth = {
      node_name: synthNode,
      outcome: "running",
      attempt: 1,
      duration_ms: null,
    };
    appendChatMessage(el, run, synth, 0, [synth]);
    el._preservedPlanAnnounce = null;
    maybeScrollActivityToBottom(run, { force: true });
    return;
  }

  if (!events.length) {
    el.innerHTML = `<p class="muted chat-empty">Waiting for the first agent to start…</p>`;
    el._preservedPlanAnnounce = null;
    return;
  }

  events.forEach((ev, idx) =>
    appendChatMessage(el, run, traceEventForDisplay(run, ev, idx), idx, events)
  );
  // If planner already finished but we didn't re-attach (edge case), drop preserve.
  if (el._preservedPlanAnnounce) {
    el.appendChild(el._preservedPlanAnnounce);
    el._preservedPlanAnnounce = null;
  }
  if (shouldAutoScrollActivity(run)) {
    maybeScrollActivityToBottom(run, { force: true });
  } else {
    const thread = activityThreadEl();
    if (thread) thread.scrollTop = prevScroll;
  }
}

function renderReport(run) {
  const el = document.getElementById("report-view");
  const section = document.getElementById("answer-section");
  const state = run.state || {};
  const dlBtn = document.getElementById("download-md-btn");
  const printBtn = document.getElementById("print-btn");

  if (presentationActive(run.run_id)) {
    section?.classList.add("hidden");
    return;
  }

  // Only surface the standalone answer card once the run is delivered;
  // mid-run drafts live inside the chat bubbles.
  const report =
    run.status === "COMPLETED"
      ? state.final_report || state.final_reply || state.report || state.draft_reply
      : "";
  if (report) {
    section?.classList.remove("hidden");
    el.classList.remove("empty");
    el.innerHTML = mdToHtml(report);
    currentReportText = report;
    currentTopic = state.topic || state.subject || "output";
    if (dlBtn) dlBtn.disabled = false;
    if (printBtn) printBtn.disabled = false;
  } else {
    section?.classList.add("hidden");
    el.classList.add("empty");
    el.textContent = "No output yet — it appears after agents produce a draft/reply.";
    currentReportText = "";
    if (dlBtn) dlBtn.disabled = true;
    if (printBtn) printBtn.disabled = true;
  }
}

function renderTrace(run) {
  const el = document.getElementById("trace");
  el.innerHTML = "";
  const events = [...(run.trace || [])].reverse();
  for (const ev of events) {
    const item = document.createElement("div");
    item.className = "trace-item";
    const ms = ev.duration_ms != null ? `${Math.round(ev.duration_ms)}ms` : "—";
    const diffKeys = Object.keys(ev.state_diff || {});
    item.innerHTML = `
      <header>
        <span>${esc(ev.node_name)} · attempt ${esc(ev.attempt)} · ${esc(ev.outcome)}</span>
        <span>${esc(ms)}</span>
      </header>
      ${
        diffKeys.length
          ? `<p class="diff">changed: ${diffKeys.map((k) => `<code>${esc(k)}</code>`).join(" ")}</p>`
          : ""
      }
    `;
    if (ev.error) {
      const p = document.createElement("p");
      p.className = "err";
      p.textContent = ev.error;
      item.appendChild(p);
    }
    el.appendChild(item);
  }
}

function openHitlModal() {
  const modal = document.getElementById("hitl-modal");
  modal.classList.remove("hidden");
  document.body.classList.add("modal-open");
  document.getElementById("paused-banner")?.classList.add("hidden");
  requestAnimationFrame(() => {
    modal.querySelector(".modal-card")?.focus({ preventScroll: true });
  });
}

function closeHitlModal() {
  const modal = document.getElementById("hitl-modal");
  modal.classList.add("hidden");
  document.body.classList.remove("modal-open");
  // Banner visibility is owned by renderHitl — do not re-show here (avoids flash after approve).
}

function renderHitl(run) {
  const preview = document.getElementById("hitl-preview");
  const pausedBanner = document.getElementById("paused-banner");
  const deliveredBanner = document.getElementById("delivered-banner");
  const state = run.state || {};

  deliveredBanner.classList.add("hidden");
  pausedBanner.classList.add("hidden");

  const hasFinal =
    state.final_report || state.final_reply || state.report || state.delivered;

  if (run.status === "COMPLETED" && hasFinal) {
    hitlDecisionSubmittedFor.delete(hitlAutoOpenKey(run));
    if (lastStatus !== "COMPLETED") {
      workspaceViewPrefs.delete(run.run_id);
    }
    if (workspaceView === "activity") {
      deliveredBanner.classList.remove("hidden");
      const isSupport = run.graph_name === "support_resolution";
      deliveredBanner.querySelector("strong").textContent = "Ready";
      deliveredBanner.querySelector("p").textContent = isSupport
        ? "Support reply delivered — open Report to read the final answer."
        : "Report delivered — open Report to read the final answer.";
      document.getElementById("view-final-btn").textContent = isSupport
        ? "View final reply"
        : "View final report";
    } else {
      switchTab("answer");
    }
  }

  if (runNeedsReviewUi(run)) {
    if (presentationActive(run.run_id)) {
      pausedBanner.classList.add("hidden");
      return;
    }
    const wasRevised =
      !!state.pending_human_revision || Number(state.human_revision_count || 0) > 0;
    pausedBanner.querySelector("strong").textContent = wasRevised
      ? "Revised — review again"
      : "Needs your review";
    pausedBanner.querySelector("p").textContent = wasRevised
      ? "The draft was updated — reopen the review popup to approve or request another revision."
      : "Review the draft in the popup — click below if you closed it.";
    document.getElementById("hitl-message").textContent = wasRevised
      ? "This is a revised draft after your feedback. Review it again, then approve or revise."
      : "Please review the draft. Comments only apply when you click Request revision.";

    const critic = state.critic_output || {};
    const score = critic.score ?? state.score;
    const feedback = critic.feedback ?? state.feedback;
    const approved = critic.approved ?? state.approved;
    const humanNote = (state.human_feedback || "").trim();
    const report =
      state.draft_reply ||
      state.preliminary_reply ||
      state.report ||
      state.final_report ||
      "";

    let criticHtml = "";
    if (score != null || feedback) {
      const badge = approved
        ? `<span class="verdict ok">LOOKS GOOD</span>`
        : `<span class="verdict bad">NEEDS IMPROVEMENT</span>`;
      criticHtml = `
        <div class="critic-head">${badge}${
          score != null ? `<span class="score">Score: ${esc(score)}/10</span>` : ""
        }</div>
        ${feedback ? `<p class="feedback">${esc(feedback)}</p>` : ""}
      `;
    }

    const routeBits = [
      state.intent ? `Intent: ${state.intent}` : "",
      state.frustrated ? "Frustrated: yes" : "",
      state.urgency ? `Urgency: ${state.urgency}` : "",
      state.suggested_action ? `Action: ${state.suggested_action}` : "",
    ]
      .filter(Boolean)
      .join(" · ");

    preview.innerHTML = `
      ${
        humanNote
          ? `<div class="revision-note"><strong>Your revision notes</strong><p>${esc(humanNote)}</p></div>`
          : ""
      }
      ${criticHtml}
      ${routeBits ? `<p class="muted">${esc(routeBits)}</p>` : ""}
      ${(() => {
        const thoughts = state.agent_thoughts || {};
        const keys = Object.keys(thoughts);
        if (!keys.length) return "";
        const lastKey = keys[keys.length - 1];
        return `<details class="thinking-block"><summary class="thinking-label">Reasoning</summary><p class="thinking-text">${esc(thoughts[lastKey])}</p></details>`;
      })()}
      <h4 class="preview-title">${
        run.graph_name === "support_resolution"
          ? "Draft reply"
          : "Draft answer"
      }</h4>
      <div class="report hitl-report">${
        report ? mdToHtml(report) : "<p class='muted'>No draft text in state yet.</p>"
      }</div>
    `;

    const titleEl = document.getElementById("hitl-title");
    if (titleEl) {
      if (run.graph_name === "support_resolution") {
        titleEl.textContent =
          run.current_node === "human_escalate" ? "Review before sending" : "Review support reply";
      } else {
        titleEl.textContent = "Review draft report";
      }
    }

    // Auto-open review popup so approval is impossible to miss.
    const openKey = hitlAutoOpenKey(run);
    if (hitlAutoOpenedFor !== openKey) {
      hitlAutoOpenedFor = openKey;
      openHitlModal();
    } else if (!document.getElementById("hitl-modal")?.classList.contains("hidden")) {
      document.getElementById("paused-banner")?.classList.add("hidden");
    } else {
      pausedBanner.classList.remove("hidden");
    }
  } else if ((run.error || "").includes("resume") && run.status !== "COMPLETED") {
    pausedBanner.classList.remove("hidden");
    pausedBanner.querySelector("strong").textContent = "Run interrupted";
    pausedBanner.querySelector("p").textContent =
      "You can resume from the last checkpoint.";
    document.getElementById("hitl-message").textContent =
      run.error || "Run interrupted — you can resume from the last checkpoint.";
    preview.innerHTML = `<p class="muted">${esc(run.error || "")}</p>`;
    openHitlModal();
  } else {
    closeHitlModal();
    if (run.status !== "PAUSED") {
      hitlAutoOpenedFor = null;
    }
  }
}

function switchTab(tab) {
  activeTab = tab;
  // Legacy no-op kept for older call sites; answer is always primary now.
  if (tab === "report" || tab === "answer") {
    document.getElementById("report-view")?.scrollIntoView({ behavior: "smooth", block: "start" });
  } else if (tab === "agents") {
    document.getElementById("main-chat-feed")?.scrollIntoView({ behavior: "smooth", block: "start" });
  } else if (tab === "trace" || tab === "state") {
    document.getElementById("tech-panel")?.setAttribute("open", "");
    document.getElementById("tech-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

function sourceHostname(href) {
  try {
    return new URL(href).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function collectRunSources(run) {
  const state = run.state || {};
  const raw = state.search_results || [];
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const href = String(item.href || "").trim();
    if (!href || seen.has(href)) continue;
    seen.add(href);
    out.push({
      title: String(item.title || href).trim(),
      href,
      host: sourceHostname(href),
      body: String(item.body || "").trim(),
    });
  }
  return out;
}

function pipelineStepStatus(run, nodeName) {
  if (runPresentation.runId === run.run_id && runPresentation.planLocked) {
    return "pending";
  }
  if (runPresentation.runId === run.run_id && runPresentation.revealing) {
    const events = traceEventsForRun(run);
    let done = false;
    for (let i = 0; i <= runPresentation.eventCutoff && i < events.length; i += 1) {
      const ev = events[i];
      if (ev.node_name === nodeName && (ev.outcome === "success" || ev.outcome === "ok")) {
        done = true;
      }
    }
    if (done) return "done";
    if (runPresentation.liveNode === nodeName) {
      const active = ["RUNNING", "RETRYING", "PENDING"].includes(run.status);
      if (active && run.current_node === nodeName) return "running";
      const ev = lastTraceEventForNode(run, nodeName);
      if (ev?.outcome === "running") return "running";
    }
    return "pending";
  }

  const trace = run.trace || [];
  const hits = trace.filter((ev) => ev.node_name === nodeName);
  const last = hits.length ? hits[hits.length - 1] : null;
  if (last?.outcome === "error") return "error";
  if (last?.outcome === "paused") return "paused";
  if (last?.outcome === "success") return "done";
  const active = ["RUNNING", "RETRYING", "PENDING"].includes(run.status);
  if (active && run.current_node === nodeName) return "running";
  if (last?.outcome === "running") return "running";
  return "pending";
}

function scrollToAgentCard(nodeName) {
  const cards = document.querySelectorAll(`#main-chat-feed .chat-msg[data-node="${nodeName}"]`);
  const card = cards.length ? cards[cards.length - 1] : null;
  if (!card) return;
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  card.classList.add("highlight-flash");
  window.setTimeout(() => card.classList.remove("highlight-flash"), 1200);
}

function pipelineStepStatusLabel(status, step) {
  if (status === "running") return "Working";
  if (status === "done") return "✓";
  if (status === "error") return "Failed";
  if (status === "paused") return "Review";
  if (step?.optional) return "If needed";
  return "Queued";
}

/** Research runs: show the pipeline strip only after the Plan card is on screen. */
function shouldShowTeamPipeline(run) {
  if (!run || run.graph_name !== "research_report") return true;
  if (runPresentation.planLocked && runPresentation.runId === run.run_id) return false;

  const feed = document.getElementById("main-chat-feed");
  if (feed?.querySelector('[data-plan-announce="1"][data-streaming="1"]')) return false;

  const key = planStreamKey(run);
  if (typedPlanKeys.has(key)) return true;

  const settledPlan = feed?.querySelector('[data-plan-announce="1"][data-streaming="0"]');
  if (settledPlan) return true;

  if (["COMPLETED", "FAILED", "PAUSED"].includes(run.status)) {
    return researchPlannerReady(run);
  }

  return false;
}

function renderTeamOrchestration(run) {
  const root = document.getElementById("team-orchestration");
  const list = document.getElementById("team-orchestration-steps");
  const lead = document.getElementById("team-orchestration-lead");
  if (!root || !list) return;

  if (!selectedRunId || workspaceView === "report") {
    root.classList.add("hidden");
    return;
  }

  const rail = document.getElementById("run-pipeline-rail");
  if (rail && !rail.classList.contains("hidden")) {
    root.classList.add("hidden");
    list.innerHTML = "";
    return;
  }

  if (!shouldShowTeamPipeline(run)) {
    root.classList.add("hidden");
    list.innerHTML = "";
    return;
  }

  const steps = buildPlanBoardSteps(run).filter((s) => {
    if (s.node === "planner") return false;
    if (s.node === "human_approve" && run.status !== "PAUSED") return false;
    return true;
  });

  if (!steps.length) {
    root.classList.add("hidden");
    return;
  }

  root.classList.remove("hidden");
  if (lead) {
    const rec = String(run.state?.plan_recommendation || "").toLowerCase();
    const path =
      rec === "fast_path" ? "Fast path" : rec === "agentic_path" ? "Agentic path" : "Planned";
    const n = steps.length;
    lead.textContent = `${path} · ${n} agent${n === 1 ? "" : "s"} from the planner · shared run state`;
  }

  list.innerHTML = "";
  steps.forEach((step, idx) => {
    if (idx > 0) {
      const arrow = document.createElement("span");
      arrow.className = "team-orch-arrow";
      arrow.setAttribute("aria-hidden", "true");
      arrow.textContent = "→";
      list.appendChild(arrow);
    }
    const meta = AGENT_META[step.node] || { label: step.node, icon: "•" };
    const status = pipelineStepStatus(run, step.node);
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `team-orch-step team-orch-step--${status}`;
    chip.dataset.node = step.node;
    chip.setAttribute("role", "listitem");
    chip.title = `Jump to ${meta.label} in the conversation`;
    chip.innerHTML = `
      <span class="team-orch-step-icon" aria-hidden="true">${esc(meta.icon || "•")}</span>
      <span class="team-orch-step-name">${esc(meta.label)}</span>
      <span class="team-orch-step-status">${esc(pipelineStepStatusLabel(status, step))}</span>
    `;
    chip.addEventListener("click", () => scrollToAgentCard(step.node));
    list.appendChild(chip);
  });
}

function updateRunHeaderSubtitle(run) {
  const sub = document.getElementById("detail-subtitle");
  if (!sub) return;
  if (!selectedRunId || !run?.run_id) {
    sub.classList.add("hidden");
    sub.textContent = "";
    return;
  }
  if (document.querySelector(".chat-app.has-sources")) {
    sub.classList.add("hidden");
    sub.textContent = "";
    return;
  }
  sub.classList.remove("hidden");
  if (run.graph_name === "support_resolution") {
    const parts = buildRoutingAnnounceParts(run);
    if (parts && supportRoutingReady(run)) {
      const meta = AGENT_META[parts.agent] || { label: agentDisplayName(parts.agent) };
      sub.textContent = `Team changed: ${parts.pathLabel} → ${meta.label}. ${parts.body}`;
      return;
    }
    sub.textContent =
      "Sentiment reads tone & complexity, then picks one specialist — the rest of the team is skipped.";
  } else {
    sub.textContent =
      "Planner chooses which specialists run; the pipeline below updates only after the plan is ready.";
  }
}

function renderRunPipelineRail(run) {
  const root = document.getElementById("run-pipeline-rail");
  const list = document.getElementById("pipeline-steps");
  const sub = document.getElementById("pipeline-rail-sub");
  if (!root || !list) return;

  const steps = buildPlanBoardSteps(run).filter((s) => {
    if (s.node === "planner") return false;
    if (s.node === "human_approve" && run.status !== "PAUSED") return false;
    return true;
  });
  if (!steps.length) {
    root.classList.add("hidden");
    list.innerHTML = "";
    renderTeamOrchestration(run);
    return;
  }
  root.classList.remove("hidden");

  const state = run.state || {};
  let path = "Pipeline";
  if (run.graph_name === "support_resolution" && supportRoutingReady(run)) {
    path = supportPathLabel(supportRoutingFromState(state));
  } else {
    const rec = String(state.plan_recommendation || "").toLowerCase();
    path = rec === "fast_path" ? "Fast path" : rec === "agentic_path" ? "Agentic path" : "Pipeline";
  }
  if (sub) {
    sub.textContent =
      run.status === "COMPLETED"
        ? `${path} · completed`
        : run.status === "FAILED"
          ? `${path} · failed`
          : `${path} · ${STATUS_LABELS[run.status] || run.status}`;
  }

  list.innerHTML = "";
  steps.forEach((step, idx) => {
    const meta = AGENT_META[step.node] || { icon: "•", label: step.node };
    const status = pipelineStepStatus(run, step.node);
    const li = document.createElement("li");
    li.className = `pipeline-step pipeline-step--${status}${step.optional ? " optional" : ""}`;
    li.dataset.node = step.node;
    li.tabIndex = 0;
    li.title = `Jump to ${meta.label} in the conversation`;
    const statusLabel = pipelineStepStatusLabel(status, step);
    const tokenDelta = formatNodeTokenDelta(run, step.node);
    const reasonText = step.reason || meta.role || "";
    li.innerHTML = `
      <span class="pipeline-order" aria-hidden="true">${idx + 1}</span>
      <span class="pipeline-icon" aria-hidden="true">${esc(meta.icon || "•")}</span>
      <span class="pipeline-copy">
        <span class="pipeline-name">${esc(meta.label)}${tokenDelta ? ` <span class="pipeline-token-delta">${esc(tokenDelta)}</span>` : ""}</span>
        <span class="pipeline-reason${step.routingDecision ? " pipeline-reason--routing" : ""}">${esc(reasonText)}</span>
      </span>
      <span class="pipeline-badge">${esc(statusLabel)}</span>
    `;
    const jump = () => scrollToAgentCard(step.node);
    li.addEventListener("click", jump);
    li.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        jump();
      }
    });
    list.appendChild(li);
  });
  renderTeamOrchestration(run);
  renderSpecialistRoster(run);
}

function renderSources(run) {
  const panel = document.getElementById("right-panel");
  const list = document.getElementById("sources-list");
  const countEl = document.getElementById("sources-count");
  const emptyEl = document.getElementById("sources-empty");
  const fold = document.getElementById("resources-fold");
  if (!panel || !list) return;

  // Always show the right rail while a run is open (agents live here).
  panel.classList.remove("hidden");
  document.querySelector(".chat-app")?.classList.add("has-sources");

  const sources = collectRunSources(run);
  list.innerHTML = "";
  if (countEl) countEl.textContent = `(${sources.length})`;
  if (fold) {
    const hideEmptySupportResources =
      run?.graph_name === "support_resolution" && sources.length === 0;
    fold.classList.toggle("hidden", hideEmptySupportResources);
  }

  // Keep Resources collapsed by default so Agents stay fully visible.
  // User can expand the toggle when they want sources.
  if (fold && fold.dataset.userToggled !== "1") fold.open = false;

  if (!sources.length) {
    if (emptyEl) emptyEl.classList.remove("hidden");
    return;
  }

  if (emptyEl) emptyEl.classList.add("hidden");

  sources.forEach((s, idx) => {
    const li = document.createElement("li");
    li.innerHTML = `
      <a href="${esc(s.href)}" target="_blank" rel="noreferrer" class="source-link">
        <span class="source-index">${idx + 1}</span>
        <span class="source-copy">
          <span class="source-title">${esc(s.title)}</span>
          <span class="source-host">${esc(s.host || s.href)}</span>
        </span>
      </a>`;
    list.appendChild(li);
  });
}

function hideSourcesPanel() {
  document.getElementById("right-panel")?.classList.add("hidden");
  document.querySelector(".chat-app")?.classList.remove("has-sources");
  document.getElementById("run-pipeline-rail")?.classList.add("hidden");
  const pipelineList = document.getElementById("pipeline-steps");
  if (pipelineList) pipelineList.innerHTML = "";
  const list = document.getElementById("sources-list");
  if (list) list.innerHTML = "";
  const countEl = document.getElementById("sources-count");
  if (countEl) countEl.textContent = "(0)";
  const fold = document.getElementById("resources-fold");
  if (fold) {
    fold.open = false;
    delete fold.dataset.userToggled;
  }
  const agents = document.getElementById("agent-chat");
  if (agents) agents.innerHTML = "";
  const mainFeed = document.getElementById("main-chat-feed");
  if (mainFeed) {
    mainFeed.innerHTML = "";
    mainFeed.classList.add("hidden");
  }
  const prompt = document.getElementById("user-prompt");
  if (prompt) prompt.innerHTML = "";
}

const EXEC_LOG_STEPS = {
  research_report: [
    { node: "planner", label: "Planning execution path..." },
    { node: "knowledge_lookup", label: "Reading knowledge docs..." },
    { node: "researcher", label: "Researching (ReAct tools)..." },
    { node: "writer", label: "Drafting report..." },
    { node: "source_guard", label: "Verifying citations..." },
    { node: "critic", label: "Checking quality..." },
    { node: "fixer", label: "Fixing agent failure..." },
    { node: "human_approve", label: "Waiting for your review..." },
    { node: "deliver", label: "Delivering answer..." },
  ],
  support_resolution: [
    { node: "knowledge_lookup", label: "Reading knowledge docs..." },
    { node: "frontline", label: "Triaging ticket..." },
    { node: "sentiment", label: "Routing by sentiment & complexity..." },
    { node: "fast_agent", label: "Fast path — drafting cheap FAQ reply..." },
    { node: "technical_agent", label: "Deep path — technical reply..." },
    { node: "billing_agent", label: "Deep path — billing reply..." },
    { node: "account_agent", label: "Deep path — account reply..." },
    { node: "outage_agent", label: "Deep path — outage reply..." },
    { node: "integration_agent", label: "Deep path — integration reply..." },
    { node: "quality_critic", label: "Verifying reply quality..." },
    { node: "fixer", label: "Fixing agent failure..." },
    { node: "human_escalate", label: "Waiting for your review..." },
    { node: "deliver", label: "Sending reply..." },
  ],
};

function renderLiveLog(_run) {
  // Live execution checklist removed — progress is shown in the main agent chat.
}

function hideLiveLog() {
  // no-op (panel removed from HTML)
}

function defaultWorkspaceView(status) {
  if (status === "FAILED") return "report";
  if (status === "PAUSED") return "activity";
  if (status === "COMPLETED") return "activity";
  if (["RUNNING", "RETRYING", "PENDING"].includes(status)) return "activity";
  return "activity";
}

function setWorkspaceView(view, { persist = true, status = null } = {}) {
  if (compareModeActive) return;
  workspaceView = view === "activity" ? "activity" : "report";
  if (persist && selectedRunId) {
    workspaceViewPrefs.set(selectedRunId, workspaceView);
  }

  const app = document.querySelector(".chat-app");
  const switcher = document.getElementById("view-switcher");
  const form = document.getElementById("start-form");
  const right = document.getElementById("right-panel");
  const st = status || lastStatus;

  switcher?.classList.remove("hidden");
  switcher?.querySelectorAll(".view-tab").forEach((btn) => {
    const on = btn.dataset.view === workspaceView;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  });

  if (workspaceView === "report") {
    app?.classList.add("view-report");
    app?.classList.remove("view-activity");
  } else {
    app?.classList.remove("view-report");
    app?.classList.add("view-activity");
  }
  form?.classList.add("composer-tucked");

  // Right rail: plan queue + sources whenever a run is open.
  if (selectedRunId) {
    right?.classList.remove("hidden");
    app?.classList.add("has-sources");
  }

  // Completed + Report: hide process chrome in the center column only.
  if (st === "COMPLETED" && workspaceView === "report") {
    document.getElementById("simple-progress")?.classList.add("hidden");
    document.getElementById("plan-board")?.classList.add("hidden");
    document.getElementById("main-chat-feed")?.classList.add("hidden");
    document.getElementById("live-log")?.classList.add("hidden");
    document.getElementById("delivered-banner")?.classList.add("hidden");
    document.getElementById("user-prompt")?.classList.add("prompt-compact");
  } else {
    document.getElementById("user-prompt")?.classList.remove("prompt-compact");
    if (workspaceView === "activity" || st !== "COMPLETED") {
      document.getElementById("main-chat-feed")?.classList.remove("hidden");
    }
  }
}

function applyRunLayout(run) {
  if (presentationActive(run.run_id)) {
    setWorkspaceView("activity", { persist: false, status: run.status });
    return;
  }
  const status = run.status;
  const preferred =
    (selectedRunId && workspaceViewPrefs.get(selectedRunId)) ||
    defaultWorkspaceView(status);
  setWorkspaceView(preferred, { persist: false, status });
}

document.getElementById("view-switcher")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".view-tab");
  if (!btn || !btn.dataset.view) return;
  setWorkspaceView(btn.dataset.view);
  if (activeReplayRun && selectedRunId === activeReplayRun.run_id) {
    renderAgentFeed(activeReplayRun);
    renderReport(activeReplayRun);
    applyRunLayout(activeReplayRun);
    return;
  }
  if (selectedRunId) selectRun(selectedRunId);
});

async function selectRun(runId) {
  if (compareModeActive) return;
  enterWorkspace();
  replayGeneration += 1;
  activeReplayRun = null;
  showDemoReplayBanner(false);
  if (selectedRunId && selectedRunId !== runId) {
    resetRunPresentation(runId);
  }
  selectedRunId = runId;
  setSidebarLandingHidden(false);
  showEmptyState(false);
  await refreshRuns();
  const run = await api(`/api/runs/${runId}`);
  const title = run.state?.topic || run.state?.subject || "Untitled task";
  document.getElementById("detail-title").textContent = title;
  const kicker = document.getElementById("detail-kicker");
  if (kicker) {
    kicker.textContent =
      run.graph_name === "support_resolution" ? "Support reply" : "Research report";
  }
  const pill = document.getElementById("status-pill");
  pill.textContent = STATUS_LABELS[run.status] || run.status;
  pill.className = `pill ${run.status}`;

  const revisions = run.state?.revision_count ? `${run.state.revision_count} revision(s) · ` : "";
  document.getElementById("detail-meta").textContent =
    `${revisions}id ${run.run_id} · step ${run.step} · updated ${fmtTime(run.updated_at)}`;

  renderUserPrompt(run);
  renderGraphPath(run);
  renderLiveLog(run);
  const liveThinkingActive =
    liveSource &&
    liveRunId === runId &&
    ["RUNNING", "RETRYING", "PENDING"].includes(run.status);
  const skipFeedRebuild = liveThinkingActive && feedHasLiveOrStreamingPlan();
  const staged = presentationActive(runId);

  if (staged && runPresentation.revealing) {
    document.getElementById("main-chat-feed")?.classList.remove("hidden");
  } else if (staged && runPresentation.planLocked) {
    renderAgentFeed(run);
  } else if (!skipFeedRebuild) {
    renderAgentFeed(run);
  } else {
    document.getElementById("main-chat-feed")?.classList.remove("hidden");
  }
  renderReport(run);
  renderTrace(run);
  renderHitl(run);
  renderSources(run);
  renderRunPipelineRail(run);
  updateRunHeaderSubtitle(run);
  renderCostTelemetry(run);
  maybeKickStuckAgentSequence(run);
  if (!["RUNNING", "RETRYING", "PENDING"].includes(run.status)) {
    hideAgentSpotlight();
  }
  if (run.status === "COMPLETED" && lastStatus !== "COMPLETED") {
    workspaceViewPrefs.delete(run.run_id);
  }
  applyRunLayout(run);
  lastStatus = run.status;
  syncDemoTicketChips();
  renderDemoComparePanel();
  document.getElementById("state-view").textContent = JSON.stringify(run.state, null, 2);

  if (pollTimer) clearInterval(pollTimer);
  const keepPolling =
    ["RUNNING", "RETRYING", "PENDING"].includes(run.status) ||
    (runPresentation.revealing && runPresentation.runId === runId);
  if (keepPolling) {
    connectLiveStream(runId);
    pollTimer = setInterval(() => selectRun(runId), 2000);
  } else {
    disconnectLiveStream();
  }
}

document.getElementById("start-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pipeline = document.getElementById("pipeline").value || "support_resolution";
  const input = document.getElementById("composer-input");
  const text = (input?.value || "").trim();

  try {
    if (pipeline === "support_resolution") {
      if (text.length < 5) {
        alert("Paste the customer's message (at least a short sentence).");
        return;
      }
      await startSupportRunFromComposer();
      return;
    }

    if (text.length < 2) {
      alert("Type what you want researched.");
      return;
    }
    if (!ensureUserApiKey()) return;
    const payload = {
      graph: "research_report",
      topic: text,
      report_type: document.getElementById("report-type").value || "general",
    };
    const advanced = readAdvancedConfig(pipeline);
    if (advanced.ui_preset) payload.ui_preset = advanced.ui_preset;
    if (advanced.config_override) payload.config_override = advanced.config_override;
    const data = await api("/api/runs", {
      method: "POST",
      headers: {
        "Idempotency-Key": newIdempotencyKey(),
        ...getUserLlmHeaders(),
      },
      body: JSON.stringify(payload),
    });
    input.value = "";
    input.style.height = "";
    await refreshRuns();
    resetRunPresentation(data.run_id);
    runPresentation.eventCutoff = -1;
    workspaceViewPrefs.delete(data.run_id);
    await selectRun(data.run_id);
    setWorkspaceView("activity", { persist: true, status: "PENDING" });
  } catch (err) {
    alert(err?.message || "Could not start run. Check the server and try again.");
  }
});

const composerInput = document.getElementById("composer-input");
composerInput?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    const runBtn = document.getElementById("q-step4-run");
    if (runBtn) runBtn.click();
    else document.getElementById("start-form").requestSubmit();
  }
});
composerInput?.addEventListener("input", () => {
  composerInput.style.height = "auto";
  composerInput.style.height = `${Math.min(composerInput.scrollHeight, 180)}px`;
});

function showEmptyState(show) {
  if (compareModeActive) return;
  document.getElementById("new-task-btn")?.classList.toggle("hidden", show);
  document.getElementById("empty-state")?.classList.toggle("hidden", !show);
  // Legacy research plan board — real plan/routing lives in the chat feed + right rail.
  document.getElementById("plan-board")?.classList.add("hidden");
  document.getElementById("simple-progress")?.classList.toggle("hidden", show);
  document.getElementById("main-chat-feed")?.classList.toggle("hidden", show);
  // Hero mode: top-aligned landing (workflow picker + composer).
  document.querySelector(".chat-main")?.classList.toggle("hero", show);
  // Keep technical details out of the chat surface.
  document.getElementById("tech-panel")?.classList.add("hidden");
  if (show) {
    replayGeneration += 1;
    activeReplayRun = null;
    showDemoReplayBanner(false);
    hideSourcesPanel();
    hideLiveLog();
    hideCostTelemetry();
    document.getElementById("answer-section")?.classList.add("hidden");
    document.getElementById("delivered-banner")?.classList.add("hidden");
    document.getElementById("paused-banner")?.classList.add("hidden");
    document.getElementById("view-switcher")?.classList.add("hidden");
    document.getElementById("start-form")?.classList.remove("composer-tucked");
    document.querySelector(".chat-app")?.classList.remove("view-report", "view-activity", "has-sources");
    document.getElementById("user-prompt")?.classList.remove("prompt-compact");
    document.getElementById("team-orchestration")?.classList.add("hidden");
    document.getElementById("detail-subtitle")?.classList.add("hidden");
    hideAgentSpotlight();
    workspaceView = null;
    const chat = document.getElementById("agent-chat");
    if (chat) chat.innerHTML = "";
    const mainFeed = document.getElementById("main-chat-feed");
    if (mainFeed) {
      mainFeed.innerHTML = "";
      mainFeed.classList.add("hidden");
    }
    const prompt = document.getElementById("user-prompt");
    if (prompt) prompt.innerHTML = "";
    // New task / landing always starts at workflow picker.
    resetWorkflowPicker();
  } else {
    document.getElementById("start-form")?.classList.remove("composer-awaiting");
  }
  syncDemoTicketChips();
}

function resetWorkflowPicker() {
  selectedWorkflow = null;
  document.querySelectorAll(".workflow-card").forEach((btn) => btn.classList.remove("selected"));
  if (composerInput) {
    composerInput.value = "";
    composerInput.style.height = "";
  }
  resetAdvancedToggles();
  applyWorkflowPickerVisibility();

  if (UI_VISIBLE_WORKFLOWS.length === 1) {
    selectWorkflow(UI_VISIBLE_WORKFLOWS[0]);
    return;
  }

  hideWelcomePage();
  document.getElementById("workflow-picker")?.classList.remove("hidden");
  document.getElementById("compose-hero")?.classList.add("hidden");
  document.getElementById("start-form")?.classList.add("composer-awaiting");
  document.querySelector(".composer-pipeline-wrap")?.classList.remove("hidden");
  setSidebarLandingHidden(false);
}

function selectWorkflow(workflowId) {
  const sel = document.getElementById("pipeline");
  if (!sel) return;
  hideWelcomePage();
  selectedWorkflow = workflowId;
  setSidebarLandingHidden(false);
  if ([...sel.options].some((o) => o.value === workflowId)) {
    sel.value = workflowId;
  }
  syncPipelineForm();

  document.getElementById("workflow-picker")?.classList.add("hidden");
  document.getElementById("compose-hero")?.classList.remove("hidden");
  document.getElementById("start-form")?.classList.remove("composer-awaiting");

  document.querySelectorAll(".workflow-card").forEach((btn) => {
    btn.classList.toggle("selected", btn.dataset.workflow === workflowId);
  });

  const isSupport = workflowId === "support_resolution";
  // Workflow already chosen on the picker — hide the redundant select.
  document.querySelector(".composer-pipeline-wrap")?.classList.add("hidden");

  const desc = document.getElementById("compose-hero-desc");
  const detailTitle = document.getElementById("detail-title");
  const kicker = document.getElementById("detail-kicker");
  if (isSupport) {
    if (desc && !document.getElementById("welcome-start-btn")) {
      desc.textContent =
        "Enter a ticket below to inspect live triage, cost-aware specialist routing, and token budgets.";
    }
    if (detailTitle) detailTitle.textContent = "Support router";
    if (kicker) kicker.textContent = "Simulation";
  } else {
    if (desc) desc.textContent = "Ask anything for a detailed report at one place.";
    if (detailTitle) detailTitle.textContent = "Research report";
    if (kicker) kicker.textContent = "Research workflow";
  }

  composerInput?.focus();
}

document.getElementById("workflow-picker")?.addEventListener("click", (e) => {
  const card = e.target.closest("[data-workflow]");
  if (!card || card.classList.contains("hidden")) return;
  selectWorkflow(card.getAttribute("data-workflow"));
});

document.getElementById("change-workflow-btn")?.addEventListener("click", () => {
  resetWorkflowPicker();
  document.getElementById("detail-title").textContent = "Ready when you are.";
  document.getElementById("detail-kicker").textContent = "New task";
  document.querySelector(".composer-pipeline-wrap")?.classList.remove("hidden");
});

document.getElementById("live-log-copy")?.addEventListener("click", async () => {
  const lines = [...document.querySelectorAll("#live-log-list li")]
    .map((li) => li.innerText.trim())
    .join("\n");
  if (!lines) return;
  await navigator.clipboard.writeText(lines);
  const btn = document.getElementById("live-log-copy");
  if (!btn) return;
  btn.textContent = "✓";
  setTimeout(() => {
    btn.textContent = "⧉";
  }, 1000);
});

document.getElementById("sources-copy-btn")?.addEventListener("click", async (e) => {
  e.preventDefault();
  e.stopPropagation();
  const links = [...document.querySelectorAll("#sources-list .source-link")]
    .map((a, i) => `${i + 1}. ${a.querySelector(".source-title")?.textContent || ""} — ${a.href}`)
    .join("\n");
  if (!links) return;
  await navigator.clipboard.writeText(links);
  const btn = document.getElementById("sources-copy-btn");
  if (!btn) return;
  btn.textContent = "✓";
  setTimeout(() => {
    btn.textContent = "⧉";
  }, 1000);
});

document.getElementById("resources-fold")?.addEventListener("toggle", (e) => {
  const fold = e.currentTarget;
  if (fold instanceof HTMLDetailsElement) fold.dataset.userToggled = "1";
});

document.getElementById("new-task-btn")?.addEventListener("click", () => {
  replayGeneration += 1;
  activeReplayRun = null;
  showDemoReplayBanner(false);
  compareModeActive = false;
  document.querySelector(".chat-main")?.classList.remove("compare-mode");
  document.getElementById("ticket-compare-view")?.classList.add("hidden");
  selectedRunId = null;
  agentCardOpenPrefs.clear();
  handlePlanReadyBusy = null;
  resetRunPresentation(null);
  runPresentation.runId = null;
  if (pollTimer) clearInterval(pollTimer);
  disconnectLiveStream();
  lastStatus = null;
  document.getElementById("detail-title").textContent = "Ready when you are.";
  document.getElementById("detail-kicker").textContent = "New task";
  const pill = document.getElementById("status-pill");
  pill.textContent = "—";
  pill.className = "pill";
  document.querySelector(".chat-app")?.classList.add("welcome-only");
  showEmptyState(true);
  refreshRuns().catch(() => {});
});

function syncPipelineForm() {
  const id = document.getElementById("pipeline").value;
  currentPipelineId = id;
  const meta = pipelines.find((p) => p.id === id);
  document.getElementById("pipeline-desc").textContent = meta?.description || "";
  const support = document.getElementById("support-fields");
  const isSupport = id === "support_resolution";
  if (support && !document.getElementById("onboard-modal")) {
    support.classList.toggle("hidden", !isSupport);
  }
  document.getElementById("report-type-wrap")?.classList.toggle("hidden", isSupport);
  if (composerInput) {
    composerInput.placeholder = isSupport
      ? "Type or paste any customer message — billing, bugs, refunds, FAQs…"
      : "Ask anything — e.g. Edge AI market for industrial IoT";
  }

  // Company knowledge is org-wide; customer tickets are separate below.
  document.getElementById("sidebar-company")?.classList.toggle("hidden", !isSupport);
  if (isSupport) {
    refreshKnowledge().catch(() => {});
  }
  syncAdvancedPanel(id);
  syncDemoTicketChips();
}

function syncTokenBudgetHint() {
  /* Help text lives in the questionnaire fieldsets. */
}

function syncRunQuestionnaireUI() {
  const budgetSel = document.getElementById("token-budget-select");
  const selectedTokens = String(budgetSel?.value || "4000");
  document.querySelectorAll("#token-budget-options .run-q-option[data-tokens]").forEach((btn) => {
    btn.classList.toggle("selected", btn.dataset.tokens === selectedTokens);
  });

  const forceOn = !!document.getElementById("force-human-toggle")?.checked;
  const humanMode = forceOn ? "always" : "auto";
  document.querySelectorAll("#human-review-options .run-q-option[data-human-review]").forEach((btn) => {
    btn.classList.toggle("selected", btn.dataset.humanReview === humanMode);
  });

  const deepOn = !!document.getElementById("deep-research-toggle")?.checked;
  const deepMode = deepOn ? "on" : "off";
  document.querySelectorAll("#deep-research-options .run-q-option[data-deep-research]").forEach((btn) => {
    btn.classList.toggle("selected", btn.dataset.deepResearch === deepMode);
  });

  const summary = document.getElementById("run-options-summary");
  if (summary) {
    const budgetOpt = TOKEN_BUDGET_OPTIONS.find((o) => String(o.value) === selectedTokens);
    const budgetLabel = budgetOpt ? budgetOpt.label.replace(" · ", " ") : `${selectedTokens} tok`;
    const pipeline = document.getElementById("pipeline")?.value || currentPipelineId;
    const secondLabel =
      pipeline === "research_report"
        ? deepOn
          ? "Deep research"
          : "Standard report"
        : forceOn
          ? "Pause for review"
          : "Auto-send";
    summary.textContent = `Run options · ${budgetLabel} · ${secondLabel}`;
  }
}

function syncAdvancedPanel(workflowId) {
  const deepWrap = document.getElementById("adv-deep-research");
  const forceWrap = document.getElementById("adv-force-human");
  const budgetWrap = document.getElementById("adv-token-budget");
  const empty = document.getElementById("advanced-empty");
  const budgetSel = document.getElementById("token-budget-select");
  const isResearch = workflowId === "research_report";
  const isSupport = workflowId === "support_resolution";
  deepWrap?.classList.toggle("hidden", !isResearch);
  forceWrap?.classList.toggle("hidden", !isSupport);
  budgetWrap?.classList.toggle("hidden", !(isResearch || isSupport));
  empty?.classList.toggle("hidden", isResearch || isSupport);
  if (budgetSel && !budgetSel.dataset.userSet) {
    budgetSel.value = isSupport ? "4000" : "8000";
  }
  updateAdvancedEstimates();
  syncRunQuestionnaireUI();
  syncTokenBudgetHint();
}

function resetAdvancedToggles() {
  const deep = document.getElementById("deep-research-toggle");
  const force = document.getElementById("force-human-toggle");
  const budgetSel = document.getElementById("token-budget-select");
  if (deep) deep.checked = false;
  if (force) force.checked = false;
  if (budgetSel) {
    delete budgetSel.dataset.userSet;
    const pipeline = document.getElementById("pipeline")?.value || "research_report";
    budgetSel.value = pipeline === "support_resolution" ? "4000" : "8000";
  }
  updateAdvancedEstimates();
  syncRunQuestionnaireUI();
  syncTokenBudgetHint();
}

function updateAdvancedEstimates() {
  const deepOn = !!document.getElementById("deep-research-toggle")?.checked;
  const forceOn = !!document.getElementById("force-human-toggle")?.checked;
  const budgetSel = document.getElementById("token-budget-select");
  if (deepOn && budgetSel && !budgetSel.dataset.userSet) {
    budgetSel.value = "15000";
  }
  syncRunQuestionnaireUI();
}

function readAdvancedConfig(pipeline) {
  const out = {};
  const budgetSel = document.getElementById("token-budget-select");
  const tokens = Number(budgetSel?.value || 0);
  const defaults = {
    research_report: 8000,
    support_resolution: 4000,
  };
  const workflowDefault = defaults[pipeline] ?? 8000;
  if (tokens > 0 && tokens !== workflowDefault) {
    out.config_override = {
      budget: { max_tokens_total: Math.min(tokens, 50000) },
    };
  } else if (tokens > 0 && tokens === workflowDefault && budgetSel?.dataset.userSet) {
    // Explicitly confirm default when user touched the control.
    out.config_override = {
      budget: { max_tokens_total: tokens },
    };
  }

  if (pipeline === "research_report") {
    const on = !!document.getElementById("deep-research-toggle")?.checked;
    if (on) {
      out.ui_preset = "deep_research";
      // Keep user's token pick — deep preset also sets 15k, so re-apply override after.
      if (tokens > 0) {
        out.config_override = {
          ...(out.config_override || {}),
          budget: {
            ...((out.config_override && out.config_override.budget) || {}),
            max_tokens_total: Math.min(tokens, 50000),
          },
          features: { debate_loop: true },
        };
      }
    }
  }
  if (pipeline === "support_resolution") {
    const on = !!document.getElementById("force-human-toggle")?.checked;
    if (on) out.ui_preset = "force_human_review";
  }
  return out;
}

document.getElementById("token-budget-options")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".run-q-option[data-tokens]");
  if (!btn) return;
  const sel = document.getElementById("token-budget-select");
  if (sel) {
    sel.value = btn.dataset.tokens;
    sel.dataset.userSet = "1";
  }
  syncRunQuestionnaireUI();
});

document.getElementById("token-budget-select")?.addEventListener("change", () => {
  const sel = document.getElementById("token-budget-select");
  if (sel) sel.dataset.userSet = "1";
  updateAdvancedEstimates();
});

document.getElementById("human-review-options")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".run-q-option[data-human-review]");
  if (!btn) return;
  const force = document.getElementById("force-human-toggle");
  if (force) force.checked = btn.dataset.humanReview === "always";
  syncRunQuestionnaireUI();
  updateAdvancedEstimates();
});

document.getElementById("deep-research-options")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".run-q-option[data-deep-research]");
  if (!btn) return;
  const deep = document.getElementById("deep-research-toggle");
  if (deep) deep.checked = btn.dataset.deepResearch === "on";
  syncRunQuestionnaireUI();
  updateAdvancedEstimates();
});

document.getElementById("deep-research-toggle")?.addEventListener("change", updateAdvancedEstimates);
document.getElementById("force-human-toggle")?.addEventListener("change", updateAdvancedEstimates);

async function loadPipelines() {
  const sel = document.getElementById("pipeline");
  try {
    const data = await api("/api/pipelines");
    pipelines = data.pipelines || [];
  } catch {
    pipelines = [
      {
        id: "support_resolution",
        label: "Customer Support Resolution Network",
        description: "",
        input_mode: "support",
      },
    ];
  }
  pipelines = pipelines.filter((p) => isWorkflowVisibleInUi(p.id));
  sel.innerHTML = "";
  for (const p of pipelines) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.label;
    sel.appendChild(opt);
  }
  sel.addEventListener("change", syncPipelineForm);
  syncPipelineForm();
  applyWorkflowPickerVisibility();
}

loadPipelines().then(() => {
  if (!selectedRunId) showEmptyState(true);
});

async function loadReportTypes() {
  const sel = document.getElementById("report-type");
  if (!sel) return;
  try {
    const data = await api("/api/report-types");
    sel.innerHTML = "";
    for (const rt of data.report_types || []) {
      const opt = document.createElement("option");
      opt.value = rt.id;
      opt.textContent = rt.label;
      sel.appendChild(opt);
    }
  } catch {
    sel.innerHTML = '<option value="general">General research brief</option>';
  }
}
loadReportTypes();

bindKnowledgePanel();

document.getElementById("download-md-btn")?.addEventListener("click", () => {
  if (!currentReportText) return;
  const blob = new Blob([currentReportText], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${slugify(currentTopic)}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
});

document.getElementById("print-btn")?.addEventListener("click", () => {
  if (!currentReportText) return;
  const w = window.open("", "_blank");
  if (!w) return;
  w.document.write(`
    <html><head><title>${esc(currentTopic)}</title>
    <style>body{font-family:Georgia,serif;max-width:760px;margin:2rem auto;padding:0 1rem;line-height:1.6;}
    h1,h2,h3{line-height:1.25;} code{background:#f2f2f2;padding:0.1rem 0.3rem;border-radius:4px;}
    table{border-collapse:collapse;width:100%;} th,td{border:1px solid #ccc;padding:6px;}</style>
    </head><body>${mdToHtml(currentReportText)}</body></html>
  `);
  w.document.close();
  w.focus();
  setTimeout(() => w.print(), 300);
});

document.getElementById("view-final-btn")?.addEventListener("click", () => {
  setWorkspaceView("report", { persist: true, status: lastStatus });
  if (selectedRunId) selectRun(selectedRunId);
});

async function submitHitlDecision(decision, comment) {
  if (!selectedRunId) return;
  if (decision === "revise" && !ensureUserApiKey({ preferModal: true })) return;

  let openKey = `${selectedRunId}:0:0`;
  try {
    const run = await api(`/api/runs/${selectedRunId}`);
    openKey = hitlAutoOpenKey(run);
  } catch {
    /* proceed with approve anyway */
  }
  hitlDecisionSubmittedFor.add(openKey);
  document.getElementById("paused-banner")?.classList.add("hidden");
  closeHitlModal();

  await api(`/api/runs/${selectedRunId}/approve`, {
    method: "POST",
    headers: getUserLlmHeaders(),
    body: JSON.stringify({ decision, comment: comment || "" }),
  });
  const watch = async () => {
    await selectRun(selectedRunId);
    if (["RUNNING", "RETRYING", "PENDING"].includes(lastStatus)) {
      setTimeout(watch, 1500);
    }
  };
  setTimeout(watch, 500);
}

document.getElementById("main-chat-feed")?.addEventListener("click", (e) => {
  if (e.target.closest("[data-open-hitl]")) {
    openHitlModal();
  }
});

document.getElementById("agent-chat")?.addEventListener("click", async (e) => {
  const copyBtn = e.target.closest(".agent-copy");
  if (copyBtn) {
    e.preventDefault();
    e.stopPropagation();
    const step = copyBtn.closest(".agent-step");
    const text = step?.querySelector(".agent-step-body")?.innerText?.trim() || "";
    if (text) {
      await navigator.clipboard.writeText(text);
      copyBtn.textContent = "✓";
      copyBtn.title = "Copied";
      setTimeout(() => {
        copyBtn.textContent = "⧉";
        copyBtn.title = "Copy agent output";
      }, 1200);
    }
    return;
  }
});

document.getElementById("approve-btn").addEventListener("click", async () => {
  if (!selectedRunId) return;
  const comment = document.getElementById("hitl-comment").value;
  if (comment.trim()) {
    const useApproveAnyway = confirm(
      "You typed feedback, but Approve does not rewrite the draft.\n\n" +
        "OK = Approve as-is (ignore the comment for rewriting)\n" +
        "Cancel = go back and use Request revision instead"
    );
    if (!useApproveAnyway) return;
  }
  await submitHitlDecision("approve", comment);
});

document.getElementById("revise-btn")?.addEventListener("click", async () => {
  if (!selectedRunId) return;
  const comment = document.getElementById("hitl-comment").value.trim();
  if (!comment) {
    alert("Add revision notes in the comment box (e.g. what the writer should fix).");
    return;
  }
  document.getElementById("hitl-comment").value = "";
  await submitHitlDecision("revise", comment);
});

document.getElementById("reject-btn").addEventListener("click", async () => {
  if (!selectedRunId) return;
  const comment = document.getElementById("hitl-comment").value;
  await submitHitlDecision("reject", comment);
});

document.getElementById("resume-btn").addEventListener("click", async () => {
  if (!selectedRunId) return;
  if (!ensureUserApiKey({ preferModal: true })) return;
  closeHitlModal();
  await api(`/api/runs/${selectedRunId}/resume`, {
    method: "POST",
    headers: getUserLlmHeaders(),
    body: JSON.stringify({}),
  });
  setTimeout(() => selectRun(selectedRunId), 500);
});

document.getElementById("open-modal-btn").addEventListener("click", () => openHitlModal());

document.querySelectorAll("[data-close-modal]").forEach((el) => {
  el.addEventListener("click", () => closeHitlModal());
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeHitlModal();
    closeByokModal();
    intakeQuestionnaire?.close();
  }
});

document.getElementById("welcome-skip-btn")?.addEventListener("click", () => {
  enterWorkspace();
});

intakeQuestionnaire = createIntakeQuestionnaire({
  onRunLive: () => {
    void startSupportRunFromComposer();
  },
  onRunDemoReplay: (demoId) => {
    void replayDemoTicket(demoId);
  },
});
intakeQuestionnaire.bind();

bindByokUi();

refreshRuns().catch(console.error);
setInterval(() => refreshRuns().catch(() => {}), 5000);

document.getElementById("demo-ticket-chips")?.addEventListener("click", (e) => {
  const chip = e.target.closest(".demo-ticket-chip");
  if (!chip?.dataset.demo) return;
  void runDemoTicket(chip.dataset.demo);
});

document.getElementById("open-ticket-compare-btn")?.addEventListener("click", () => {
  void openTicketCompare();
});

document.getElementById("ticket-compare-close")?.addEventListener("click", () => {
  closeTicketCompare();
});

function isComposeReady() {
  return true;
}

function setComposeReady() {
  /* Onboarding gate removed so visitors land directly on the composer. */
}

function showWelcomePage() {
  selectWorkflow(UI_VISIBLE_WORKFLOWS[0] || "support_resolution");
}

function hideWelcomePage() {
  document.getElementById("welcome-page")?.classList.add("hidden");
  document.querySelector(".chat-app")?.classList.remove("onboarding-welcome");
}

function showSetupModal() {
  document.getElementById("run-options-fold")?.setAttribute("open", "");
}

function hideSetupModal() {
  document.getElementById("setup-modal")?.classList.add("hidden");
  document.body.classList.remove("setup-open");
}

function completeOnboarding() {
  hideSetupModal();
  hideWelcomePage();
  selectWorkflow("support_resolution");
  document.getElementById("start-form")?.classList.remove("composer-awaiting");
  syncDemoTicketChips();
}

function setSidebarCollapsed(collapsed) {
  const app = document.querySelector(".chat-app");
  const showBtn = document.getElementById("sidebar-show-btn");
  app?.classList.toggle("sidebar-collapsed", !!collapsed);
  if (!app?.classList.contains("sidebar-landing-hidden")) {
    showBtn?.classList.toggle("hidden", !collapsed);
  }
  try {
    localStorage.setItem("ao_sidebar_collapsed", collapsed ? "1" : "0");
  } catch {
    /* ignore */
  }
}

function setSidebarLandingHidden(hidden) {
  const app = document.querySelector(".chat-app");
  const showBtn = document.getElementById("sidebar-show-btn");
  app?.classList.toggle("sidebar-landing-hidden", !!hidden);
  if (hidden) {
    showBtn?.classList.add("hidden");
  } else {
    const collapsed = app?.classList.contains("sidebar-collapsed");
    showBtn?.classList.toggle("hidden", !collapsed);
  }
}

document.getElementById("sidebar-hide-btn")?.addEventListener("click", () => {
  setSidebarCollapsed(true);
});
document.getElementById("sidebar-show-btn")?.addEventListener("click", () => {
  setSidebarCollapsed(false);
});
try {
  if (localStorage.getItem("ao_sidebar_collapsed") === "1") {
    setSidebarCollapsed(true);
  }
} catch {
  /* ignore */
}
