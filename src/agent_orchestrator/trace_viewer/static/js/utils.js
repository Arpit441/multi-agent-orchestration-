export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseApiErrorMessage(text, status) {
  const raw = String(text || "").trim();
  if (!raw) {
    return status === 429
      ? "Too many runs started — please wait a few minutes, then try again."
      : "Request failed.";
  }
  try {
    const body = JSON.parse(raw);
    const msg =
      (typeof body.error === "string" && body.error) ||
      (typeof body.message === "string" && body.message) ||
      (typeof body.detail === "string" && body.detail);
    if (msg) {
      if (/rate limit exceeded/i.test(msg)) {
        return "Too many runs started — wait a few minutes or raise RATE_LIMIT_RUNS in .env, then restart the server.";
      }
      return msg;
    }
  } catch {
    /* not JSON */
  }
  if (/rate limit exceeded/i.test(raw)) {
    return "Too many runs started — wait a few minutes or raise RATE_LIMIT_RUNS in .env, then restart the server.";
  }
  return raw.length > 180 ? `${raw.slice(0, 177)}…` : raw;
}

export async function api(path, options = {}) {
  const { headers: extraHeaders, ...rest } = options;
  const res = await fetch(path, {
    credentials: "same-origin",
    ...rest,
    headers: { "Content-Type": "application/json", ...(extraHeaders || {}) },
  });
  const text = await res.text();
  if (res.status === 429) {
    throw new Error(parseApiErrorMessage(text, res.status));
  }
  if (!res.ok) {
    throw new Error(parseApiErrorMessage(text, res.status));
  }
  return text ? JSON.parse(text) : {};
}

export function newIdempotencyKey() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `idem-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function fmtTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export function esc(s) {
  const d = document.createElement("div");
  d.textContent = s == null ? "" : String(s);
  return d.innerHTML;
}

export function mdToHtml(md) {
  if (!md) return "";
  if (window.marked) {
    try {
      return window.marked.parse(String(md));
    } catch {
      /* fall through */
    }
  }
  return `<pre>${esc(md)}</pre>`;
}

export function relativeTime(iso) {
  if (!iso) return "";
  try {
    const then = new Date(iso).getTime();
    if (Number.isNaN(then)) return "";
    const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
    if (seconds < 45) return "just now";
    if (seconds < 90) return "1 min ago";
    if (seconds < 3600) return `${Math.floor(seconds / 60)} mins ago`;
    if (seconds < 5400) return "1 hour ago";
    if (seconds < 86400) return `${Math.floor(seconds / 3600)} hours ago`;
    if (seconds < 172800) return "1 day ago";
    return `${Math.floor(seconds / 86400)} days ago`;
  } catch {
    return "";
  }
}

export function slugify(s) {
  return (
    String(s || "report")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "report"
  );
}

export function formatCostUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "$0.000";
  if (n < 0.001) return `$${n.toFixed(5)}`;
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

export function formatLatencyShort(ms) {
  const n = Number(ms) || 0;
  if (n < 1000) return `${Math.round(n)}ms`;
  const secs = n / 1000;
  if (secs < 60) return `${secs < 10 ? secs.toFixed(1) : Math.round(secs)}s`;
  const m = Math.floor(secs / 60);
  const s = Math.round(secs % 60);
  return `${m}m ${s}s`;
}

export function formatTokenCount(n) {
  return Number(n || 0).toLocaleString("en-US");
}
