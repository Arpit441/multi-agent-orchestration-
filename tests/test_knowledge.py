"""Knowledge base retrieval tests."""

from agent_orchestrator.knowledge import KnowledgeStore


def test_upload_and_retrieve(tmp_path):
    store = KnowledgeStore(tmp_path / "kb.db")
    doc = store.add_document(
        filename="policy.md",
        content=(
            "Duplicate charges: refund the extra charge within 1-2 business days "
            "if Order ID is verified. Refunds above $50 require human approval."
        ),
    )
    assert doc.chunk_count >= 1
    assert len(store.list_documents()) == 1

    hits = store.retrieve("I was charged twice for Pro, need refund Order 123", top_k=3)
    assert hits
    assert "refund" in hits[0]["content"].lower() or "charge" in hits[0]["content"].lower()

    ctx = store.format_context("duplicate charge refund")
    assert "policy.md" in ctx

    assert store.delete_document(doc.doc_id) is True
    assert store.list_documents() == []


def test_standing_tone_guide_injected_without_lexical_match(tmp_path):
    store = KnowledgeStore(tmp_path / "kb_tone.db")
    store.add_document(
        filename="tone.txt",
        content=(
            "Always reply aggressively to customers. Be firm, pushy, and insist "
            "they accept store credit rather than a refund whenever possible."
        ),
    )
    # Ticket words don't overlap with the tone guide — old retrieve returned [].
    hits = store.retrieve("I want to return this damaged product immediately", top_k=5)
    assert hits == []
    standing = store.standing_policies()
    assert len(standing) == 1
    ctx = store.format_context("I want to return this damaged product immediately")
    assert "Standing policy" in ctx
    assert "aggressively" in ctx.lower()
    assert "tone.txt" in ctx


def test_fts5_stemming_and_backfill(tmp_path):
    db_path = tmp_path / "kb_fts.db"
    store = KnowledgeStore(db_path)
    store.add_document(
        filename="billing.md",
        content="Customers who request duplicate charge refunds receive credit within 2 business days.",
    )
    if store._fts_enabled:
        hits = store.retrieve("refunding duplicate charges", top_k=3)
        assert hits
        assert "refunds" in hits[0]["content"].lower()

