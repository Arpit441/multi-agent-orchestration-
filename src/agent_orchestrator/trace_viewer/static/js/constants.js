export const PIPELINE_NODES = {
  research_report: [
    "planner",
    "knowledge_lookup",
    "researcher",
    "writer",
    "source_guard",
    "critic",
    "human_approve",
    "deliver",
  ],
  support_resolution: [
    "knowledge_lookup",
    "frontline",
    "sentiment",
    "fast_agent",
    "technical_agent",
    "billing_agent",
    "account_agent",
    "outage_agent",
    "integration_agent",
    "quality_critic",
    "human_escalate",
    "deliver",
  ],
};

/** Workflows on the landing picker / composer (API may still register others). */
export const UI_VISIBLE_WORKFLOWS = ["support_resolution"];

/** One-click interview demo tickets (support workflow). */
export const DEMO_TICKETS = {
  simple_faq: {
    label: "Simple FAQ",
    message:
      "Hi — what's your refund policy for annual Pro plans? I'm comparing options before I buy.",
  },
  angry_billing: {
    label: "Angry billing",
    message:
      "I've been charged TWICE for Pro this month — order #48291. This is unacceptable. I want a refund NOW.",
  },
  technical_bug: {
    label: "Technical bug",
    message:
      "Your API returns 500 on POST /v1/webhooks since yesterday. Our production integration is broken. Error id: wh_9f2a.",
  },
};

/** Plain-language labels for the default UI. */
export const AGENT_META = {
  planner: { icon: "🗺️", label: "Planner", role: "Budget-aware execution plan" },
  knowledge_lookup: { icon: "🧠", label: "Knowledge", role: "Look up uploaded documents" },
  researcher: { icon: "🧠", label: "Research", role: "ReAct search, browse, synthesize" },
  web_search: { icon: "🔍", label: "Search", role: "Finds sources" },
  writer: { icon: "✍️", label: "Writer", role: "Drafts the report" },
  source_guard: { icon: "🛡️", label: "Source guard", role: "Keeps only verified links" },
  critic: { icon: "✅", label: "Verifier", role: "Scores quality" },
  fixer: { icon: "🔧", label: "Fixer", role: "Recovers from agent failures" },
  human_approve: { icon: "👤", label: "You", role: "Human review (below threshold)" },
  deliver: { icon: "📦", label: "Deliver", role: "Final answer" },
  frontline: { icon: "🎫", label: "Frontline", role: "Classifies the ticket" },
  sentiment: { icon: "💬", label: "Sentiment", role: "Tone + cost routing (fast vs deep)" },
  faq_agent: { icon: "📘", label: "FAQ", role: "Legacy FAQ specialist (alias of Fast)" },
  fast_agent: { icon: "⚡", label: "Fast", role: "Cheap path — FAQ / simple policy" },
  technical_agent: { icon: "🛠️", label: "Technical", role: "Deep path — product troubleshooting" },
  billing_agent: { icon: "💳", label: "Billing", role: "Deep path — refunds & invoices" },
  account_agent: { icon: "🔑", label: "Account", role: "Deep path — login & access" },
  outage_agent: { icon: "📉", label: "Outage", role: "Deep path — status / incidents" },
  integration_agent: { icon: "🔌", label: "Integration", role: "Deep path — API / webhooks" },
  quality_critic: { icon: "✅", label: "Verifier", role: "Checks reply quality" },
  human_escalate: { icon: "👤", label: "You", role: "Human review before sending" },
};

export const AGENT_TOOLS = {
  planner: "Budget + path selection",
  knowledge_lookup: "Knowledge base",
  researcher: "search_web · browse_url · synthesize (max 3)",
  web_search: "Web search",
  writer: "Verified sources",
  source_guard: "URL validation",
  critic: "Quality rubric",
  fixer: "Error recovery",
  human_approve: "Human review",
  deliver: "Delivery",
  frontline: "Ticket context",
  sentiment: "Sentiment + complexity router",
  faq_agent: "Knowledge base",
  fast_agent: "Policy / FAQ (cheap)",
  technical_agent: "Knowledge base",
  billing_agent: "Policy lookup",
  account_agent: "Account policy",
  outage_agent: "Status playbook",
  integration_agent: "API playbook",
  quality_critic: "Quality rubric",
  human_escalate: "Human review",
};

/** High-level progress stages shown to everyone. */
export const USER_STAGES = {
  research_report: [
    { id: "plan", label: "Plan", icon: "🗺️", nodes: ["planner"] },
    { id: "search", label: "Search", icon: "🔍", nodes: ["knowledge_lookup", "researcher"] },
    { id: "analyze", label: "Analyze", icon: "🧠", nodes: ["researcher"] },
    { id: "draft", label: "Draft", icon: "✍️", nodes: ["writer", "source_guard"] },
    { id: "verify", label: "Verify", icon: "✅", nodes: ["critic", "human_approve", "deliver"] },
  ],
  support_resolution: [
    { id: "search", label: "Knowledge", icon: "🔍", nodes: ["knowledge_lookup"] },
    { id: "analyze", label: "Triage & route", icon: "🧠", nodes: ["frontline", "sentiment"] },
    {
      id: "draft",
      label: "Specialist",
      icon: "✍️",
      nodes: [
        "fast_agent",
        "technical_agent",
        "billing_agent",
        "account_agent",
        "outage_agent",
        "integration_agent",
        "faq_agent",
      ],
    },
    {
      id: "verify",
      label: "Verify",
      icon: "✅",
      nodes: ["quality_critic", "human_escalate", "deliver"],
    },
  ],
};

export const STATUS_LABELS = {
  PENDING: "Starting",
  RUNNING: "Working",
  RETRYING: "Retrying",
  PAUSED: "Needs review",
  COMPLETED: "Done",
  FAILED: "Failed",
};

export const COMPARE_SLOT_IDS = ["left", "right"];
export const COMPARE_SLOT_PRESETS = {
  left: { title: "Ticket A", demoId: "simple_faq", tokens: 4000 },
  right: { title: "Ticket B", demoId: "angry_billing", tokens: 4000 },
};

export const TOKEN_BUDGET_OPTIONS = [
  { value: 4000, label: "4k · quick reply" },
  { value: 8000, label: "8k · balanced" },
  { value: 15000, label: "15k · deep work" },
  { value: 25000, label: "25k · heavy run" },
];

export const SYSTEM_TRACE_NODES = new Set(["workflow_config", "circuit_breaker"]);

export const USD_PER_TOKEN_FALLBACK = 0.00000645;
export const TOKEN_BUDGET_HINTS = {
  4000: "4k is best for short support replies and quick answers.",
  8000: "8k balances depth and speed for most tasks.",
  15000: "15k allows deeper research, tool use, and debate loops.",
  25000: "25k is for long reports or complex multi-step work.",
};
export const TOKEN_USAGE_HELP =
  "How much of your token limit the agents have used on this run. Near the limit, the planner may switch to a faster, cheaper path.";
