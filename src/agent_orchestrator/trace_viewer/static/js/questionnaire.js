import {
  detectProviderFromKey,
  getUserApiKey,
  getUserProvider,
  hasUserApiKey,
  setUserApiKey,
} from "./byok.js";
import { DEMO_TICKETS } from "./constants.js";

export function createIntakeQuestionnaire({
  onRunLive,
  onRunDemoReplay,
}) {
  let step = 1; // 1: Name, 2: API Key or Demo, 3: Token Budget & Review, 4: Customer Message
  let visitorName = "";

  function getSavedName() {
    if (visitorName) return visitorName;
    try {
      return (sessionStorage.getItem("ao_visitor_name") || "").trim();
    } catch {
      return "";
    }
  }

  function saveName(name) {
    visitorName = String(name || "").trim();
    try {
      if (visitorName) sessionStorage.setItem("ao_visitor_name", visitorName);
      else sessionStorage.removeItem("ao_visitor_name");
    } catch {
      /* ignore */
    }
    const hiddenNameInput = document.getElementById("customer-name");
    if (hiddenNameInput) hiddenNameInput.value = visitorName;
  }

  function displayName() {
    return getSavedName() || "there";
  }

  function syncPersonalizedCopy() {
    const name = displayName();
    const q2Title = document.getElementById("q-step2-title");
    const q3Title = document.getElementById("q-step3-title");
    const q4Title = document.getElementById("q-step4-title");

    if (q2Title) {
      q2Title.textContent =
        name === "there"
          ? "Hi there! Add your Gemini or Groq API key — or try the demo"
          : `Hi ${name}! Add your Gemini or Groq API key — or try the demo`;
    }
    if (q3Title) {
      q3Title.textContent =
        name === "there"
          ? "How many tokens can the agents use?"
          : `${name}, how many tokens can the agents use?`;
    }
    if (q4Title) {
      q4Title.textContent =
        name === "there"
          ? "What message do you want to send as a customer?"
          : `${name}, what message do you want to send as a customer?`;
    }
  }

  function showError(id, msg) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = msg || "";
    el.classList.toggle("hidden", !msg);
  }

  function open(initialStep = 1) {
    const modal = document.getElementById("onboard-modal");
    if (!modal) return;
    const nameInput = document.getElementById("q-name-input");
    if (nameInput && !nameInput.value) {
      nameInput.value = getSavedName();
    }
    const keyInput = document.getElementById("q-api-key-input");
    const providerSel = document.getElementById("q-provider-select");
    if (keyInput) keyInput.value = getUserApiKey();
    if (providerSel) providerSel.value = getUserProvider();

    modal.classList.remove("hidden");
    document.body.classList.add("wizard-open");
    showStep(initialStep);
  }

  function close() {
    const modal = document.getElementById("onboard-modal");
    if (modal) modal.classList.add("hidden");
    document.body.classList.remove("wizard-open");
    showError("q-name-error", "");
    showError("q-key-error", "");
    showError("q-msg-error", "");
  }

  function showStep(nextStep) {
    step = Math.max(1, Math.min(4, nextStep));
    syncPersonalizedCopy();

    document.querySelectorAll(".q-step[data-q-step]").forEach((el) => {
      const active = Number(el.dataset.qStep) === step;
      el.classList.toggle("hidden", !active);
      if (active) {
        el.classList.remove("wizard-step--animate");
        void el.offsetWidth;
        el.classList.add("wizard-step--animate");
      }
    });

    const label = document.getElementById("q-step-label");
    const fill = document.getElementById("q-progress-fill");
    if (label) label.textContent = `Question ${step} of 4`;
    if (fill) fill.style.width = `${Math.round((step / 4) * 100)}%`;

    if (step === 1) document.getElementById("q-name-input")?.focus();
    else if (step === 2) document.getElementById("q-api-key-input")?.focus();
    else if (step === 3) document.getElementById("token-budget-select")?.focus();
    else if (step === 4) document.getElementById("composer-input")?.focus();
  }

  function bind() {
    document.getElementById("welcome-start-btn")?.addEventListener("click", () => {
      open(1);
    });

    document.querySelectorAll("[data-close-q]").forEach((el) => {
      el.addEventListener("click", close);
    });

    // Step 1: Name
    const nameInput = document.getElementById("q-name-input");
    const submitName = () => {
      const name = (nameInput?.value || "").trim();
      if (name.length < 1) {
        showError("q-name-error", "Please enter your name so we can personalize the steps.");
        nameInput?.focus();
        return;
      }
      showError("q-name-error", "");
      saveName(name);
      showStep(2);
    };
    document.getElementById("q-step1-next")?.addEventListener("click", submitName);
    nameInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitName();
      }
    });

    // Step 2: API Key or Demo
    const keyInput = document.getElementById("q-api-key-input");
    const providerSel = document.getElementById("q-provider-select");
    keyInput?.addEventListener("input", () => {
      const val = keyInput.value.trim();
      if (providerSel && (val.startsWith("gsk_") || val.startsWith("AIza"))) {
        providerSel.value = detectProviderFromKey(val);
      }
      showError("q-key-error", "");
    });

    const submitKey = () => {
      const val = (keyInput?.value || "").trim();
      if (val.length < 10) {
        showError(
          "q-key-error",
          "Paste a valid Gemini (AIza...) or Groq (gsk_...) API key, or click Watch Demo below."
        );
        keyInput?.focus();
        return;
      }
      showError("q-key-error", "");
      setUserApiKey(val, providerSel?.value || "auto");
      showStep(3);
    };
    document.getElementById("q-step2-next")?.addEventListener("click", submitKey);
    keyInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitKey();
      }
    });

    document.querySelectorAll("[data-q-demo]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const demoId = btn.dataset.qDemo || "angry_billing";
        close();
        onRunDemoReplay?.(demoId);
      });
    });

    // Step 3: Token budget & Human review
    document.getElementById("q-step3-next")?.addEventListener("click", () => {
      showStep(4);
    });

    // Back buttons
    document.querySelectorAll("[data-q-back]").forEach((btn) => {
      btn.addEventListener("click", () => {
        showStep(Number(btn.dataset.qBack));
      });
    });

    // Step 4: Sample fill & Submit customer message
    document.querySelectorAll("[data-q-fill]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ticket = DEMO_TICKETS[btn.dataset.qFill];
        const msgBox = document.getElementById("composer-input");
        if (ticket && msgBox) {
          msgBox.value = ticket.message;
          msgBox.dispatchEvent(new Event("input", { bubbles: true }));
          msgBox.focus();
          showError("q-msg-error", "");
        }
      });
    });

    document.getElementById("q-step4-run")?.addEventListener("click", () => {
      const msg = (document.getElementById("composer-input")?.value || "").trim();
      if (msg.length < 5) {
        showError("q-msg-error", "Please enter a customer message (or pick a sample above).");
        document.getElementById("composer-input")?.focus();
        return;
      }
      if (!hasUserApiKey()) {
        showStep(2);
        showError("q-key-error", "Please enter your API key or choose a Demo option.");
        return;
      }
      showError("q-msg-error", "");
      close();
      onRunLive?.();
    });
  }

  return {
    bind,
    open,
    close,
    showStep,
  };
}
