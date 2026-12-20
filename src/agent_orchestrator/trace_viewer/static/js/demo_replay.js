import { api } from "./utils.js";

const SEED_IDS = {
  simple_faq: "demo-simple-faq",
  angry_billing: "demo-angry-billing",
  technical_bug: "demo-technical-bug",
};

const FALLBACK_DEMOS = {
  simple_faq: {
    run_id: "demo-simple-faq",
    graph_name: "support_resolution",
    status: "COMPLETED",
    current_node: "deliver",
    step: 6,
    created_at: new Date(Date.now() - 18 * 60_000).toISOString(),
    updated_at: new Date(Date.now() - 18 * 60_000 + 1840).toISOString(),
    state: {
      subject: "What's your refund policy for annual Pro plans?",
      message:
        "Hi — what's your refund policy for annual Pro plans? I'm comparing options before I buy.",
      customer_name: "Maya Lin",
      customer_plan: "Pro (evaluating)",
      demo_ticket: "simple_faq",
      demo_label: "Simple FAQ",
      intent: "faq",
      complexity: "low",
      frustrated: false,
      urgency: "low",
      plan_recommendation: "fast_path",
      recommended_agent: "fast_agent",
      route_taken: "fast_agent",
      frontline_output: {
        intent: "faq",
        summary: "Pre-purchase inquiry about annual Pro refund policy",
        urgency: "low",
        escalate: false,
      },
      sentiment_output: {
        sentiment_label: "neutral",
        urgency: "low",
        complexity: "low",
        frustrated: false,
        escalate: false,
        recommended_agent: "fast_agent",
        plan_recommendation: "fast_path",
        reason: "Simple pre-purchase policy question — fast FAQ path saves ~65% tokens.",
      },
      final_reply:
        "Hi Maya,\n\nThanks for considering an annual Pro plan! Annual Pro subscriptions include a **14-day full refund window** from the initial purchase date if the plan isn't the right fit. After 14 days, you can cancel renewal anytime and keep access through the end of your billing year.\n\nLet us know if you'd like help comparing plan limits before you decide!",
      final_report:
        "Hi Maya,\n\nThanks for considering an annual Pro plan! Annual Pro subscriptions include a **14-day full refund window** from the initial purchase date if the plan isn't the right fit. After 14 days, you can cancel renewal anytime and keep access through the end of your billing year.\n\nLet us know if you'd like help comparing plan limits before you decide!",
      quality_score: 9,
      quality_feedback: "Clear, concise policy answer matching fast-path guidelines.",
      execution_mode: "agentic",
      circuit_breaker_triggered: false,
      budget: {
        max_tokens_total: 4000,
        max_latency_ms: 90000,
        max_agent_steps: 5,
        tokens_used: 720,
        steps_taken: 4,
      },
    },
    telemetry: {
      tokens_used: 720,
      max_tokens_total: 4000,
      token_ratio: 0.18,
      bar_level: "green",
      estimated_cost_usd: 0.00464,
      latency_ms: 1840,
      latency_seconds: 1.8,
      path: "fast_path",
      path_label: "Fast · Fast",
      execution_mode: "agentic",
      circuit_breaker_triggered: false,
    },
    trace: [
      { node_name: "knowledge_lookup", attempt: 1, outcome: "success", duration_ms: 12 },
      { node_name: "frontline", attempt: 1, outcome: "success", duration_ms: 420 },
      { node_name: "sentiment", attempt: 1, outcome: "success", duration_ms: 390 },
      { node_name: "fast_agent", attempt: 1, outcome: "success", duration_ms: 510 },
      { node_name: "quality_critic", attempt: 1, outcome: "success", duration_ms: 490 },
      { node_name: "deliver", attempt: 1, outcome: "success", duration_ms: 18 },
    ],
  },
  angry_billing: {
    run_id: "demo-angry-billing",
    graph_name: "support_resolution",
    status: "COMPLETED",
    current_node: "deliver",
    step: 6,
    created_at: new Date(Date.now() - 11 * 60_000).toISOString(),
    updated_at: new Date(Date.now() - 11 * 60_000 + 3420).toISOString(),
    state: {
      subject: "Charged TWICE for Pro this month — order #48291",
      message:
        "I've been charged TWICE for Pro this month — order #48291. This is unacceptable. I want a refund NOW.",
      customer_name: "Jordan Patel",
      customer_plan: "Pro",
      demo_ticket: "angry_billing",
      demo_label: "Angry billing",
      intent: "billing",
      complexity: "high",
      frustrated: true,
      urgency: "high",
      plan_recommendation: "agentic_path",
      recommended_agent: "billing_agent",
      route_taken: "billing_agent",
      frontline_output: {
        intent: "billing",
        summary: "Duplicate charge dispute on order #48291",
        urgency: "high",
        escalate: false,
      },
      sentiment_output: {
        sentiment_label: "frustrated",
        urgency: "high",
        complexity: "high",
        frustrated: true,
        escalate: false,
        recommended_agent: "billing_agent",
        plan_recommendation: "agentic_path",
        reason: "Duplicate charge on order #48291 with high urgency — routed to Billing specialist.",
      },
      final_reply:
        "Hi Jordan,\n\nI sincerely apologize for the duplicate Pro charge on **order #48291** — I understand why that's frustrating.\n\nI've flagged **order #48291** for an immediate duplicate-charge refund review. Per our billing policy, verified duplicate charges are refunded to your original payment method within **1–2 business days**, and you'll receive an email confirmation as soon as it processes.\n\nYour Pro subscription remains active with no interruption.",
      final_report:
        "Hi Jordan,\n\nI sincerely apologize for the duplicate Pro charge on **order #48291** — I understand why that's frustrating.\n\nI've flagged **order #48291** for an immediate duplicate-charge refund review. Per our billing policy, verified duplicate charges are refunded to your original payment method within **1–2 business days**, and you'll receive an email confirmation as soon as it processes.\n\nYour Pro subscription remains active with no interruption.",
      quality_score: 9,
      quality_feedback: "Empathetic opening, cites order #48291 and exact 1-2 business day refund timeline.",
      execution_mode: "agentic",
      circuit_breaker_triggered: false,
      budget: {
        max_tokens_total: 8000,
        max_latency_ms: 90000,
        max_agent_steps: 5,
        tokens_used: 2140,
        steps_taken: 4,
      },
    },
    telemetry: {
      tokens_used: 2140,
      max_tokens_total: 8000,
      token_ratio: 0.2675,
      bar_level: "green",
      estimated_cost_usd: 0.0138,
      latency_ms: 3420,
      latency_seconds: 3.4,
      path: "agentic_path",
      path_label: "Deep · Billing",
      execution_mode: "agentic",
      circuit_breaker_triggered: false,
    },
    trace: [
      { node_name: "knowledge_lookup", attempt: 1, outcome: "success", duration_ms: 14 },
      { node_name: "frontline", attempt: 1, outcome: "success", duration_ms: 610 },
      { node_name: "sentiment", attempt: 1, outcome: "success", duration_ms: 580 },
      { node_name: "billing_agent", attempt: 1, outcome: "success", duration_ms: 1420 },
      { node_name: "quality_critic", attempt: 1, outcome: "success", duration_ms: 780 },
      { node_name: "deliver", attempt: 1, outcome: "success", duration_ms: 16 },
    ],
  },
  technical_bug: {
    run_id: "demo-technical-bug",
    graph_name: "support_resolution",
    status: "COMPLETED",
    current_node: "deliver",
    step: 6,
    created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
    updated_at: new Date(Date.now() - 5 * 60_000 + 3890).toISOString(),
    state: {
      subject: "API returns 500 on POST /v1/webhooks (Error id: wh_9f2a)",
      message:
        "Your API returns 500 on POST /v1/webhooks since yesterday. Our production integration is broken. Error id: wh_9f2a.",
      customer_name: "Devon Brooks",
      customer_plan: "Enterprise",
      demo_ticket: "technical_bug",
      demo_label: "Technical bug",
      intent: "integration",
      complexity: "high",
      frustrated: true,
      urgency: "high",
      plan_recommendation: "agentic_path",
      recommended_agent: "integration_agent",
      route_taken: "integration_agent",
      frontline_output: {
        intent: "integration",
        summary: "Production POST /v1/webhooks 500 error (wh_9f2a)",
        urgency: "high",
        escalate: false,
      },
      sentiment_output: {
        sentiment_label: "urgent",
        urgency: "high",
        complexity: "high",
        frustrated: true,
        escalate: false,
        recommended_agent: "integration_agent",
        plan_recommendation: "agentic_path",
        reason: "Production webhook 500 error (wh_9f2a) requires deep Integration specialist diagnostics.",
      },
      final_reply:
        "Hi Devon,\n\nSorry for the disruption to your production webhook integration. We've logged error ID **`wh_9f2a`** for `POST /v1/webhooks` with our engineering team.\n\nTo help us isolate the 500 response immediately, could you confirm:\n1. Your **environment** (production vs. sandbox) and SDK/API version header\n2. Whether the payload schema or signing secret changed in the last 24 hours\n3. A sanitized sample request body and timestamp (UTC) for **`wh_9f2a`**\n\nIn the meantime, check our status page for webhook delivery advisories and reply directly so we can prioritize escalation.",
      final_report:
        "Hi Devon,\n\nSorry for the disruption to your production webhook integration. We've logged error ID **`wh_9f2a`** for `POST /v1/webhooks` with our engineering team.\n\nTo help us isolate the 500 response immediately, could you confirm:\n1. Your **environment** (production vs. sandbox) and SDK/API version header\n2. Whether the payload schema or signing secret changed in the last 24 hours\n3. A sanitized sample request body and timestamp (UTC) for **`wh_9f2a`**\n\nIn the meantime, check our status page for webhook delivery advisories and reply directly so we can prioritize escalation.",
      quality_score: 9,
      quality_feedback: "Actionable integration triage referencing wh_9f2a and exact repro checklist.",
      execution_mode: "agentic",
      circuit_breaker_triggered: false,
      budget: {
        max_tokens_total: 8000,
        max_latency_ms: 90000,
        max_agent_steps: 5,
        tokens_used: 2480,
        steps_taken: 4,
      },
    },
    telemetry: {
      tokens_used: 2480,
      max_tokens_total: 8000,
      token_ratio: 0.31,
      bar_level: "green",
      estimated_cost_usd: 0.016,
      latency_ms: 3890,
      latency_seconds: 3.9,
      path: "agentic_path",
      path_label: "Deep · Integration",
      execution_mode: "agentic",
      circuit_breaker_triggered: false,
    },
    trace: [
      { node_name: "knowledge_lookup", attempt: 1, outcome: "success", duration_ms: 15 },
      { node_name: "frontline", attempt: 1, outcome: "success", duration_ms: 650 },
      { node_name: "sentiment", attempt: 1, outcome: "success", duration_ms: 620 },
      { node_name: "integration_agent", attempt: 1, outcome: "success", duration_ms: 1730 },
      { node_name: "quality_critic", attempt: 1, outcome: "success", duration_ms: 860 },
      { node_name: "deliver", attempt: 1, outcome: "success", duration_ms: 15 },
    ],
  },
};

export async function fetchDemoRun(demoId) {
  const seedId = SEED_IDS[demoId];
  if (seedId) {
    try {
      const run = await api(`/api/runs/${encodeURIComponent(seedId)}`);
      if (run && run.run_id) return run;
    } catch {
      /* fall back to embedded demo snapshot */
    }
  }
  return structuredClone(FALLBACK_DEMOS[demoId] || FALLBACK_DEMOS.simple_faq);
}

export function showDemoReplayBanner(
  active,
  { demoLabel = "", stepText = "", showSkip = false } = {}
) {
  const banner = document.getElementById("demo-replay-banner");
  const label = document.getElementById("demo-replay-label");
  const skipBtn = document.getElementById("demo-replay-skip-btn");
  if (!banner) return;
  banner.classList.toggle("hidden", !active);
  if (skipBtn) {
    skipBtn.classList.toggle("hidden", !active || !showSkip);
  }
  if (label && active) {
    if (stepText) {
      label.textContent = stepText;
    } else {
      label.textContent = demoLabel
        ? `Interactive Demo (${demoLabel}) · No API key required`
        : "Interactive Demo · No API key required";
    }
  }
}
