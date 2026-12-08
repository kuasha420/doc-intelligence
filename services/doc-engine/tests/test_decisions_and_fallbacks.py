"""Tests for Dec 2026 frontier models, Decision API, and local fallback cascades."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
from fastapi.testclient import TestClient

from app.config import Settings
from app.decisions import DecisionRouter
from app.embeddings import generate_embeddings
from app.extraction.extractor import extract_invoices
from app.extraction.providers import OllamaProvider
from app.main import app
from app.schemas import (
    DecideRequest,
    EmbedRequest,
    ExtractPageInput,
    ExtractRequest,
    ReconcileRecordInput,
    ReconcileRequest,
)
from app.validation import reconcile_records


def _mock_decision_response(
    *,
    is_complex: float = 0.88,
    doc_type: str = "invoice",
    quality_score: float = 2.0,
    requires_review: float = 0.75,
    math_risk: float = 0.15,
    trust_score: float = 4.0,
    same_supplier: float = 0.91,
    root_cause: str = "amount_discrepancy",
) -> SimpleNamespace:
    from google.genai.decisions import ChoiceAnswer, NoulAnswer, ScoreAnswer

    answers = {
        "document_type": ChoiceAnswer(
            type="choice",
            choice=doc_type,
            probabilities={
                "invoice": 0.89,
                "receipt": 0.06,
                "ledger_table": 0.03,
                "cover_or_blank": 0.01,
                "unreadable": 0.01,
            },
            confidence=0.89,
        ),
        "is_complex_or_degraded": NoulAnswer(
            type="noul",
            noul=is_complex,
            confidence=0.92,
        ),
        "starts_new_invoice": NoulAnswer(
            type="noul",
            noul=0.94,
            confidence=0.94,
        ),
        "quality_score": ScoreAnswer(
            type="score",
            score=quality_score,
            legend={"1": "Unreadable", "2": "Noisy", "3": "Moderate", "4": "Clean", "5": "Crisp"},
            probabilities={"1": 0.05, "2": 0.70, "3": 0.20, "4": 0.04, "5": 0.01},
            confidence=0.70,
        ),
        "requires_manual_review": NoulAnswer(
            type="noul",
            noul=requires_review,
            confidence=0.84,
        ),
        "has_math_or_grounding_risk": NoulAnswer(
            type="noul",
            noul=math_risk,
            confidence=0.85,
        ),
        "extraction_trust_score": ScoreAnswer(
            type="score",
            score=trust_score,
            legend={"1": "Untrusted", "2": "Low", "3": "Acceptable", "4": "Good", "5": "Verified"},
            probabilities={"1": 0.01, "2": 0.04, "3": 0.15, "4": 0.70, "5": 0.10},
            confidence=0.70,
        ),
        "same_supplier_entity": NoulAnswer(
            type="noul",
            noul=same_supplier,
            confidence=0.91,
        ),
        "discrepancy_root_cause": ChoiceAnswer(
            type="choice",
            choice=root_cause,
            probabilities={
                "amount_discrepancy": 0.87,
                "tax_or_rounding_delta": 0.08,
                "ocr_or_formatting_drift": 0.05,
            },
            confidence=0.87,
        ),
    }
    return SimpleNamespace(
        answers=answers,
        usage=SimpleNamespace(output_tokens=0),
    )


async def test_gemini_decision_answers_and_neon_escalation() -> None:
    cfg = Settings(
        gemini_api_key="fake-key",
        llm_provider="gemini",
        llm_fallback_chain="gemini,ollama,heuristic",
        decision_fallback_chain="gemini-decision-1,ollama,local-calibrated",
    )
    mock_decision_resp = _mock_decision_response(is_complex=0.88, requires_review=0.72)

    mock_gemini_extract_resp = SimpleNamespace(
        text=json.dumps(
            {
                "invoice_number": "INV-420",
                "invoice_date": "2026-12-01",
                "supplier_name": "Neon Supplies Ltd",
                "customer_name": "PSL",
                "currency": "USD",
                "subtotal": 100.0,
                "tax": 10.0,
                "total": 110.0,
                "line_items": [{"description": "GPU Node", "quantity": 1, "unit_price": 100.0, "amount": 100.0}],
                "field_confidences": {"invoice_number": 0.96, "total": 0.95},
            }
        )
    )

    mock_client = MagicMock()
    mock_client.decisions.create.return_value = mock_decision_resp
    mock_client.aio.models.generate_content = AsyncMock(return_value=mock_gemini_extract_resp)

    with patch("google.genai.Client", return_value=mock_client):
        req = ExtractRequest(
            document_id="doc-neon-1",
            pages=[
                ExtractPageInput(
                    page_number=1,
                    raw_text="INVOICE #INV-420 Neon Supplies Ltd Subtotal 100.00 Tax 10.00 Total 110.00",
                    ocr_confidence=0.68,
                )
            ],
        )
        res = await extract_invoices(req, settings=cfg)

    assert res.extraction_provider == "gemini"
    assert res.extraction_model == "gemini-4-neon"
    assert res.escalated is True
    assert res.decision_triage["escalated"] is True
    assert res.records[0].needs_manual_review is True
    assert res.records[0].decision_triage["pre_triage"]["output_tokens"] == 0
    assert res.records[0].decision_triage["pre_triage"]["provider"] == "gemini-decision-1"
    mock_client.aio.models.generate_content.assert_awaited_once()
    call_kwargs = mock_client.aio.models.generate_content.call_args.kwargs
    assert call_kwargs["model"] == "gemini-4-neon"


async def test_ollama_json_schema_extraction_retry_and_decision_fallback() -> None:
    # 1) OllamaProvider JSON-schema format + 1-shot Pydantic validation self-correction retry
    bad_payload = json.dumps({"invoice_number": "INV-99", "line_items": "INVALID_NOT_A_LIST"})
    good_payload = json.dumps(
        {
            "invoice_number": "INV-99",
            "invoice_date": "2026-12-02",
            "supplier_name": "Ollama Vendor LLC",
            "currency": "USD",
            "subtotal": 200.0,
            "tax": 20.0,
            "total": 220.0,
            "line_items": [],
            "field_confidences": {"invoice_number": 0.91},
        }
    )

    post_calls: list[dict] = []

    async def fake_post(self, url: str, json: dict, **kwargs):
        post_calls.append(json)
        content = bad_payload if len(post_calls) == 1 else good_payload
        return httpx.Response(200, json={"message": {"content": content}}, request=httpx.Request("POST", url))

    with patch.object(httpx.AsyncClient, "post", new=fake_post):
        provider = OllamaProvider(base_url="http://localhost:11434", model_name="qwen2.5vl:7b")
        result = await provider.extract_invoice(
            pages=[
                ExtractPageInput(
                    page_number=1,
                    raw_text="INVOICE #INV-99 Total $220.00",
                    image_base64="iVBORw0KGgoAAAANSUhEUgAAAAE=",
                )
            ],
            system_prompt="Extract invoice.",
        )

    assert len(post_calls) == 2
    assert isinstance(post_calls[0]["format"], dict)
    assert "properties" in post_calls[0]["format"]
    assert post_calls[0]["messages"][1]["images"] == ["iVBORw0KGgoAAAANSUhEUgAAAAE="]
    assert result.invoice_number == "INV-99"
    assert result.total == 220.0

    # 2) Ollama decision fallback when gemini-decision-1 raises
    cfg = Settings(
        gemini_api_key="fake-key",
        decision_fallback_chain="gemini-decision-1,ollama,local-calibrated",
        ollama_decision_model="gemma3:4b",
    )
    ollama_decision_json = json.dumps(
        {
            "answers": {
                "document_type": {
                    "type": "choice",
                    "choice": "invoice",
                    "probabilities": {"invoice": 0.93, "receipt": 0.07},
                    "confidence": 0.93,
                },
                "is_complex_or_degraded": {"type": "noul", "noul": 0.14, "confidence": 0.86},
                "starts_new_invoice": {"type": "noul", "noul": 0.95, "confidence": 0.95},
                "quality_score": {
                    "type": "score",
                    "score": 5,
                    "probabilities": {"5": 0.85, "4": 0.15},
                    "confidence": 0.85,
                },
            }
        }
    )

    mock_client = MagicMock()
    mock_client.decisions.create.side_effect = RuntimeError("Gemini Decision API unavailable")

    async def fake_ollama_decision_post(self, url: str, json: dict, **kwargs):
        assert json["model"] == "gemma3:4b"
        assert isinstance(json["format"], dict)
        return httpx.Response(
            200,
            json={"message": {"content": ollama_decision_json}},
            request=httpx.Request("POST", url),
        )

    with (
        patch("google.genai.Client", return_value=mock_client),
        patch.object(httpx.AsyncClient, "post", new=fake_ollama_decision_post),
    ):
        router = DecisionRouter(settings=cfg)
        dec_resp = await router.decide(
            DecideRequest(task="page_triage", input_text="INVOICE #INV-99 Total $220.00")
        )

    assert dec_resp.provider == "ollama"
    assert dec_resp.model == "gemma3:4b"
    assert dec_resp.fallback_trail == ["gemini-decision-1:RuntimeError", "ollama:ok"]
    assert dec_resp.answers["document_type"].choice == "invoice"
    assert dec_resp.answers["is_complex_or_degraded"].noul == 0.14


async def test_full_decision_cascade_to_local_calibrated() -> None:
    cfg = Settings(
        gemini_api_key="fake-key",
        decision_fallback_chain="gemini-decision-1,ollama,local-calibrated",
    )
    mock_client = MagicMock()
    mock_client.decisions.create.side_effect = TimeoutError("Gemini timed out")

    async def failing_ollama(self, url: str, json: dict, **kwargs):
        raise httpx.ConnectError("Ollama offline")

    with (
        patch("google.genai.Client", return_value=mock_client),
        patch.object(httpx.AsyncClient, "post", new=failing_ollama),
    ):
        router = DecisionRouter(settings=cfg)
        resp = await router.decide(
            DecideRequest(
                task="page_triage",
                input_text="INVOICE #INV-1001 Supplier: Acme Ltd Total: $500.00",
                context={"ocr_confidence": 0.96},
            )
        )

    assert resp.provider == "local-calibrated"
    assert resp.model == "local-calibrated-v1"
    assert resp.output_tokens == 0
    assert resp.fallback_trail == [
        "gemini-decision-1:TimeoutError",
        "ollama:ConnectError",
        "local-calibrated:ok",
    ]
    assert resp.answers["document_type"].choice == "invoice"
    assert 0.01 <= resp.answers["is_complex_or_degraded"].noul <= 0.99
    assert 1.0 <= resp.answers["quality_score"].score <= 5.0


def test_embedding_gemini_2_to_fastembed_fallback() -> None:
    cfg = Settings(
        gemini_api_key="fake-key",
        embedding_provider="auto",
        gemini_embedding_model="gemini-embedding-2",
        embedding_fallback_chain="gemini-embedding-2,fastembed",
        embedding_dimensions=768,
    )

    mock_client = MagicMock()
    mock_client.models.embed_content.side_effect = RuntimeError("Gemini embedding quota exceeded")

    fake_fastembed_vecs = [[0.05] * 768]
    with (
        patch("google.genai.Client", return_value=mock_client),
        patch("app.embeddings.provider._embed_with_fastembed", return_value=fake_fastembed_vecs) as mock_fe,
    ):
        res = generate_embeddings(EmbedRequest(texts=["Acme Supplies INV-1001"]), settings=cfg)

    mock_client.models.embed_content.assert_called_once()
    assert mock_client.models.embed_content.call_args.kwargs["model"] == "gemini-embedding-2"
    assert mock_client.models.embed_content.call_args.kwargs["config"].output_dimensionality == 768
    mock_fe.assert_called_once()
    assert res.provider == "fastembed"
    assert res.model == "BAAI/bge-base-en-v1.5"
    assert res.dimensions == 768
    assert len(res.embeddings[0]) == 768


def test_decide_endpoint_health_and_reconciliation_adjudication() -> None:
    client = TestClient(app)

    health_resp = client.get("/health")
    assert health_resp.status_code == 200
    health_data = health_resp.json()
    assert health_data["models"]["gemini_extraction"] == "gemini-4-hydrogen"
    assert health_data["models"]["gemini_escalation"] == "gemini-4-neon"
    assert health_data["models"]["gemini_decision"] == "gemini-decision-1"
    assert health_data["models"]["gemini_embedding"] == "gemini-embedding-2"
    assert health_data["fallback_chains"]["decision"] == ["gemini-decision-1", "ollama", "local-calibrated"]

    decide_resp = client.post(
        "/v1/decide",
        json={
            "task": "page_triage",
            "input_text": "INVOICE #INV-555 Supplier: Global Cloud Inc Total: $1250.00",
            "context": {"ocr_confidence": 0.99},
        },
    )
    assert decide_resp.status_code == 200
    decide_data = decide_resp.json()
    assert decide_data["output_tokens"] == 0
    assert decide_data["answers"]["document_type"]["choice"] == "invoice"

    rec_resp = reconcile_records(
        ReconcileRequest(
            mode="PDF_VS_EXCEL",
            source_records=[
                ReconcileRecordInput(
                    id="src-1",
                    invoice_number="INV-200",
                    supplier_name="Acme Supplies Ltd.",
                    total=500.0,
                ),
                ReconcileRecordInput(
                    id="src-2",
                    invoice_number="INV-201",
                    supplier_name="Beta Corp",
                    total=300.0,
                ),
            ],
            target_records=[
                ReconcileRecordInput(
                    id="tgt-1",
                    invoice_number="INV-200",
                    supplier_normalized="acme supplies",
                    total=500.0,
                ),
                ReconcileRecordInput(
                    id="tgt-2",
                    invoice_number="INV-201",
                    supplier_normalized="beta",
                    total=340.0,
                ),
            ],
        )
    )
    by_src = {f.source_record_id: f for f in rec_resp.findings}
    assert by_src["src-1"].match_status == "EXACT_MATCH"
    assert "decision_adjudication" not in by_src["src-1"].discrepancy_details

    mismatch = by_src["src-2"]
    assert mismatch.match_status == "AMOUNT_MISMATCH"
    adj = mismatch.discrepancy_details["decision_adjudication"]
    assert adj["discrepancy_root_cause"] == "amount_discrepancy"
    assert 0.01 <= adj["same_supplier_entity"] <= 0.99
    assert adj["confidence"] > 0.0
