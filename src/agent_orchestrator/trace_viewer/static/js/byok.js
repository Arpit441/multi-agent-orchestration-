const KEY_STORAGE = "ao_byok_key";
const PROVIDER_STORAGE = "ao_byok_provider";

export function detectProviderFromKey(key, fallback = "groq") {
  const k = String(key || "").trim();
  if (k.startsWith("gsk_")) return "groq";
  if (k.startsWith("AIza")) return "gemini";
  return fallback === "gemini" ? "gemini" : "groq";
}

export function getUserApiKey() {
  try {
    return (sessionStorage.getItem(KEY_STORAGE) || "").trim();
  } catch {
    return "";
  }
}

export function getUserProvider() {
  try {
    const saved = (sessionStorage.getItem(PROVIDER_STORAGE) || "").trim().toLowerCase();
    if (saved === "groq" || saved === "gemini") return saved;
  } catch {
    /* ignore */
  }
  const key = getUserApiKey();
  return key ? detectProviderFromKey(key, "groq") : "groq";
}

export function hasUserApiKey() {
  return Boolean(getUserApiKey());
}

export function setUserApiKey(key, provider = "auto") {
  const cleanKey = String(key || "").trim();
  const resolved =
    provider === "groq" || provider === "gemini"
      ? provider
      : detectProviderFromKey(cleanKey, getUserProvider());
  try {
    if (cleanKey) {
      sessionStorage.setItem(KEY_STORAGE, cleanKey);
      sessionStorage.setItem(PROVIDER_STORAGE, resolved);
    } else {
      sessionStorage.removeItem(KEY_STORAGE);
      sessionStorage.removeItem(PROVIDER_STORAGE);
    }
  } catch {
    /* ignore */
  }
  syncByokUi();
}

export function clearUserApiKey() {
  setUserApiKey("", "groq");
}

export function getUserLlmHeaders() {
  const key = getUserApiKey();
  if (!key) return {};
  return {
    "X-LLM-API-Key": key,
    "X-LLM-Provider": getUserProvider(),
  };
}

function showByokError(targetId, message) {
  const el = document.getElementById(targetId);
  if (!el) return;
  el.textContent = message || "";
  el.classList.toggle("hidden", !message);
}

export function syncByokUi() {
  const key = getUserApiKey();
  const provider = getUserProvider();
  const providerLabel = provider === "gemini" ? "Gemini" : "Groq";

  const card = document.getElementById("byok-card");
  const setupBox = document.getElementById("byok-setup-box");
  const activeBox = document.getElementById("byok-active-box");
  const activeLabel = document.getElementById("byok-active-label");
  const providerSel = document.getElementById("byok-provider");
  const keyInput = document.getElementById("byok-api-key");

  if (card) card.classList.toggle("byok-ready", Boolean(key));
  setupBox?.classList.toggle("hidden", Boolean(key));
  activeBox?.classList.toggle("hidden", !key);
  if (activeLabel && key) {
    activeLabel.textContent = `${providerLabel} key active (this browser tab only — never stored on server)`;
  }
  if (providerSel && key) providerSel.value = provider;
  if (keyInput && !key) keyInput.value = "";
  showByokError("byok-error", "");

  const sidebarBtn = document.getElementById("byok-sidebar-btn");
  if (sidebarBtn) {
    sidebarBtn.classList.toggle("byok-sidebar-ready", Boolean(key));
    sidebarBtn.textContent = key
      ? `🔑 ${providerLabel} key ready`
      : "🔑 Add API key (required)";
  }

  const compareNotice = document.getElementById("compare-byok-banner");
  compareNotice?.classList.toggle("hidden", Boolean(key));
}

export function openByokModal(message = "") {
  const modal = document.getElementById("byok-modal");
  const input = document.getElementById("byok-modal-key");
  const sel = document.getElementById("byok-modal-provider");
  if (!modal) return;
  if (sel) sel.value = getUserProvider();
  if (input) input.value = getUserApiKey();
  showByokError("byok-modal-error", message);
  modal.classList.remove("hidden");
  input?.focus();
}

export function closeByokModal() {
  document.getElementById("byok-modal")?.classList.add("hidden");
  showByokError("byok-modal-error", "");
}

/**
 * Ensure the user has an API key before starting a live LLM run.
 * Auto-saves a typed-but-unsaved key from the inline input if present.
 */
export function ensureUserApiKey({ preferModal = false } = {}) {
  const inlineInput = document.getElementById("byok-api-key");
  const inlineProvider = document.getElementById("byok-provider");
  const typed = (inlineInput?.value || "").trim();
  if (!hasUserApiKey() && typed) {
    setUserApiKey(typed, inlineProvider?.value || "auto");
  }
  if (hasUserApiKey()) return true;

  const card = document.getElementById("byok-card");
  const cardVisible =
    !preferModal && card && card.offsetParent !== null && !card.closest(".composer-tucked");
  if (cardVisible) {
    document.getElementById("byok-setup-box")?.classList.remove("hidden");
    document.getElementById("byok-active-box")?.classList.add("hidden");
    showByokError(
      "byok-error",
      "Please paste your Gemini or Groq API key first (we never store it on our server)."
    );
    card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    inlineInput?.focus();
  } else {
    openByokModal(
      "Please paste your Gemini or Groq API key to run agents (we never store it on our server)."
    );
  }
  return false;
}

export function bindByokUi() {
  const inlineInput = document.getElementById("byok-api-key");
  const inlineProvider = document.getElementById("byok-provider");
  const modalInput = document.getElementById("byok-modal-key");
  const modalProvider = document.getElementById("byok-modal-provider");

  inlineInput?.addEventListener("input", () => {
    const val = inlineInput.value.trim();
    if (inlineProvider && (val.startsWith("gsk_") || val.startsWith("AIza"))) {
      inlineProvider.value = detectProviderFromKey(val);
    }
    showByokError("byok-error", "");
  });

  modalInput?.addEventListener("input", () => {
    const val = modalInput.value.trim();
    if (modalProvider && (val.startsWith("gsk_") || val.startsWith("AIza"))) {
      modalProvider.value = detectProviderFromKey(val);
    }
    showByokError("byok-modal-error", "");
  });

  document.getElementById("byok-save-btn")?.addEventListener("click", () => {
    const val = (inlineInput?.value || "").trim();
    if (val.length < 10) {
      showByokError("byok-error", "Paste a valid Gemini (AIza...) or Groq (gsk_...) API key.");
      inlineInput?.focus();
      return;
    }
    setUserApiKey(val, inlineProvider?.value || "auto");
  });

  inlineInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      document.getElementById("byok-save-btn")?.click();
    }
  });

  document.getElementById("byok-change-btn")?.addEventListener("click", () => {
    document.getElementById("byok-setup-box")?.classList.remove("hidden");
    document.getElementById("byok-active-box")?.classList.add("hidden");
    if (inlineInput) {
      inlineInput.value = getUserApiKey();
      inlineInput.focus();
    }
  });

  document.getElementById("byok-clear-btn")?.addEventListener("click", () => {
    clearUserApiKey();
  });

  document.getElementById("byok-sidebar-btn")?.addEventListener("click", () => {
    openByokModal("");
  });

  document.getElementById("compare-byok-btn")?.addEventListener("click", () => {
    openByokModal("");
  });

  document.getElementById("byok-modal-save")?.addEventListener("click", () => {
    const val = (modalInput?.value || "").trim();
    if (val.length < 10) {
      showByokError("byok-modal-error", "Paste a valid Gemini (AIza...) or Groq (gsk_...) API key.");
      modalInput?.focus();
      return;
    }
    setUserApiKey(val, modalProvider?.value || "auto");
    closeByokModal();
  });

  document.getElementById("byok-modal-clear")?.addEventListener("click", () => {
    clearUserApiKey();
    closeByokModal();
  });

  document.querySelectorAll("[data-close-byok]").forEach((el) => {
    el.addEventListener("click", closeByokModal);
  });

  syncByokUi();
}
