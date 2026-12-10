import { api, esc } from "./utils.js";

export async function refreshKnowledge() {
  const list = document.getElementById("knowledge-list");
  const status = document.getElementById("knowledge-status");
  if (!list) return;
  try {
    const data = await api("/api/knowledge/documents");
    const docs = data.documents || [];
    status.textContent = docs.length
      ? `${docs.length} document(s) available to agents`
      : "No documents yet — upload a policy or FAQ to ground replies.";
    list.innerHTML = "";
    for (const d of docs) {
      const li = document.createElement("li");
      li.className = "knowledge-doc-item";
      li.innerHTML = `
        <div class="knowledge-doc-copy">
          <strong class="knowledge-doc-name" title="${esc(d.filename)}">${esc(d.filename)}</strong>
          <span class="knowledge-doc-meta">${esc(d.char_count)} chars · ${esc(d.chunk_count)} chunk${
        d.chunk_count === 1 ? "" : "s"
      }</span>
        </div>`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ghost danger-text knowledge-doc-delete";
      btn.textContent = "Delete";
      btn.title = "Remove document";
      btn.setAttribute("aria-label", `Delete ${d.filename}`);
      btn.addEventListener("click", async () => {
        await api(`/api/knowledge/documents/${d.doc_id}`, { method: "DELETE" });
        await refreshKnowledge();
      });
      li.appendChild(btn);
      list.appendChild(li);
    }
  } catch (err) {
    status.textContent = String(err);
  }
}

export function bindKnowledgePanel() {
  document.getElementById("knowledge-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("knowledge-file");
    const status = document.getElementById("knowledge-status");
    const file = input?.files?.[0];
    if (!file) {
      status.textContent = "Choose a file first.";
      return;
    }
    status.textContent = "Uploading…";
    const body = new FormData();
    body.append("file", file);
    const res = await fetch("/api/knowledge/documents", {
      method: "POST",
      credentials: "same-origin",
      body,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      status.textContent = data.detail || "Upload failed";
      return;
    }
    input.value = "";
    const fileLabel = document.getElementById("knowledge-file-name");
    if (fileLabel) fileLabel.textContent = "No file selected";
    status.textContent = `Uploaded ${data.document?.filename} (${data.document?.chunk_count} chunks)`;
    await refreshKnowledge();
  });

  document.getElementById("knowledge-file")?.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    const label = document.getElementById("knowledge-file-name");
    if (!label) return;
    label.textContent = file ? file.name : "No file selected";
    label.title = file ? file.name : "";
  });
}
