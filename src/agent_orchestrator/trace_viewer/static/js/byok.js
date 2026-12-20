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

  const topBtn = document.getElementById("byok-top-btn");
  if (topBtn) {
    topBtn.textContent = key ? `🔑 ${providerLabel} key active` : "🔑 API Key: Not set";
    topBtn.classList.toggle("toolbar-pill-btn--ready", Boolean(key));
  }

  const compareNotice = document.getElementById("compare-byok-banner");
  compareNotice?.classList.toggle("hidden", Boolean(key));

  const demoChipsKicker = document.querySelector(".demo-ticket-kicker");
  if (demoChipsKicker) {
    demoChipsKicker.textContent = key ? "Quick scenarios:" : "Try a scenario:";
  }

  window.dispatchEvent(new CustomEvent("ao-byok-changed", { detail: { hasKey: Boolean(key) } }));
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

export function ensureUserApiKey() {
  if (hasUserApiKey()) return true;
  openByokModal(
    "Add your Gemini or Groq API key to run custom tickets (we never store your key)."
  );
  return false;
}

export function bindByokUi() {
  const modalInput = document.getElementById("byok-modal-key");
  const modalProvider = document.getElementById("byok-modal-provider");

  modalInput?.addEventListener("input", () => {
    const val = modalInput.value.trim();
    if (modalProvider && (val.startsWith("gsk_") || val.startsWith("AIza"))) {
      modalProvider.value = detectProviderFromKey(val);
    }
    showByokError("byok-modal-error", "");
  });

  modalInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      document.getElementById("byok-modal-save")?.click();
    }
  });

  document.getElementById("byok-top-btn")?.addEventListener("click", () => openByokModal(""));
  document.getElementById("compare-byok-btn")?.addEventListener("click", () => openByokModal(""));
  document.getElementById("demo-replay-add-key-btn")?.addEventListener("click", () =>
    openByokModal("")
  );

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
