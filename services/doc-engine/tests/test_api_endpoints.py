"""End-to-end FastAPI endpoint tests aligned with docs/API_CONTRACTS.md."""

from __future__ import annotations

from pathlib import Path

import fitz
import numpy as np
from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)


def test_health_endpoint() -> None:
    resp = client.get("/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["service"] == "doc-engine"
    assert "providers" in body


def test_process_file_and_corrupted_422(tmp_path: Path) -> None:
    pdf_path = tmp_path / "good.pdf"
    doc = fitz.open()
    p = doc.new_page()
    p.insert_text((72, 72), "INVOICE #INV-888\nSupplier: Acme Supplies Ltd.\nDate: 2026-11-15\nTotal: 1100.00 USD")
    doc.save(str(pdf_path))
    doc.close()

    resp = client.post(
        "/v1/process-file",
        json={
            "document_id": "550e8400-e29b-41d4-a716-446655440000",
            "storage_path": str(pdf_path),
            "filename": "good.pdf",
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["detected_mime"] == "application/pdf"
    assert data["page_count"] == 1
    assert data["is_corrupted"] is False

    # Corrupted truncated PDF
    bad_pdf = tmp_path / "corrupted.pdf"
    bad_pdf.write_bytes(b"%PDF-1.4\n%corrupted-truncated-stream")
    bad_resp = client.post(
        "/v1/process-file",
        json={
            "document_id": "bad-1",
            "storage_path": str(bad_pdf),
            "filename": "corrupted.pdf",
        },
    )
    assert bad_resp.status_code == 422
    bad_data = bad_resp.json()
    assert bad_data["is_corrupted"] is True
    assert "error_code" in bad_data


def test_extract_validate_reconcile_endpoints(monkeypatch) -> None:
    monkeypatch.setenv("LLM_PROVIDER", "heuristic")

    ext_resp = client.post(
        "/v1/extract",
        json={
            "document_id": "doc-e2e",
            "pages": [
                {
                    "page_number": 1,
                    "raw_text": (
                        "INVOICE #INV-3001\n"
                        "Invoice Date: 2026-11-20\n"
                        "Supplier: Acme Supplies Ltd.\n"
                        "Currency: USD\n"
                        "Subtotal: 100.00\n"
                        "Tax: 10.00\n"
                        "Total: 110.00\n"
                    ),
                    "ocr_confidence": 0.99,
                }
            ],
        },
    )
    assert ext_resp.status_code == 200
    rec = ext_resp.json()["records"][0]
    assert rec["invoice_number"] == "INV-3001"

    val_resp = client.post(
        "/v1/validate",
        json={"document_id": "doc-e2e", "records": [rec]},
    )
    assert val_resp.status_code == 200
    assert val_resp.json()["results"][0]["is_valid"] is True

    rec_resp = client.post(
        "/v1/reconcile",
        json={
            "mode": "PDF_VS_PDF",
            "source_records": [{"id": "s1", "invoice_number": "INV-3001", "total": 110.0}],
            "target_records": [{"id": "t1", "invoice_number": "INV-3001", "total": 110.0}],
        },
    )
    assert rec_resp.status_code == 200
    assert rec_resp.json()["findings"][0]["match_status"] == "EXACT_MATCH"


def test_embed_endpoint_mock_768(monkeypatch) -> None:
    from app.config import get_settings

    monkeypatch.setenv("EMBEDDING_PROVIDER", "mock")
    get_settings.cache_clear()
    try:
        resp = client.post(
            "/v1/embed",
            json={"texts": ["Acme Supplies Ltd. INV-1001 USD 1100.00"]},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["dimensions"] == 768
        assert len(body["embeddings"]) == 1
        vec = np.array(body["embeddings"][0])
        assert len(vec) == 768
        assert abs(float(np.linalg.norm(vec)) - 1.0) < 1e-3
    finally:
        get_settings.cache_clear()
