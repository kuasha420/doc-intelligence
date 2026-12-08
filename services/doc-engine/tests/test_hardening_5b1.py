"""Unit tests for Step 5B.1 hardening: Ollama circuit breaker, Gemini schema/vision, heuristics, ledger segmentation, and decision scoring."""

from __future__ import annotations

import base64
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

import app.decisions.engine as decision_engine
import app.extraction.providers as extraction_providers
from app.decisions.engine import (
    GeminiDecisionProvider,
    LocalCalibratedDecisionProvider,
    OllamaDecisionProvider,
)
from app.extraction.providers import (
    DeterministicHeuristicProvider,
    FallbackExtractionRouter,
    GeminiFieldConfidences,
    GeminiInvoiceSchema,
    GeminiProvider,
    LLMInvoicePayload,
    OllamaProvider,
)
from app.parsers.pdf_stream import segment_invoice_pages
from app.schemas import DecisionQuestionSpec, ExtractPageInput


async def test_ollama_circuit_breaker_fast_fail(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(extraction_providers, "_OLLAMA_UNAVAILABLE_UNTIL", 0.0)
    monkeypatch.setattr(decision_engine, "_OLLAMA_UNAVAILABLE_UNTIL", 0.0)

    ext_calls = 0

    async def failing_post(self, url: str, **kwargs):
        nonlocal ext_calls
        ext_calls += 1
        raise httpx.ConnectError("Connection refused")

    provider = OllamaProvider(base_url="http://host.docker.internal:11434", model_name="qwen2.5vl:7b")
    pages = [ExtractPageInput(page_number=1, raw_text="Invoice INV-1 Total 10.00", ocr_confidence=0.95)]

    with patch.object(httpx.AsyncClient, "post", new=failing_post):
        with pytest.raises(httpx.ConnectError):
            await provider.extract_invoice(pages, "extract")
        assert ext_calls == 1

        # Second call must fast-fail via circuit breaker without invoking httpx.post
        with pytest.raises(httpx.ConnectError, match="circuit breaker open"):
            await provider.extract_invoice(pages, "extract")
        assert ext_calls == 1

    dec_calls = 0

    def failing_sync_post(self, url: str, **kwargs):
        nonlocal dec_calls
        dec_calls += 1
        raise httpx.ConnectTimeout("Timed out")

    dec_provider = OllamaDecisionProvider(base_url="http://host.docker.internal:11434", model_name="gemma3:4b")
    questions = {"needs_review": DecisionQuestionSpec(type="noul", instructions="Review?")}

    with patch.object(httpx.Client, "post", new=failing_sync_post):
        with pytest.raises(httpx.ConnectTimeout):
            dec_provider.decide_sync("Invoice text", questions)
        assert dec_calls == 1

        with pytest.raises(httpx.ConnectError, match="circuit breaker open"):
            dec_provider.decide_sync("Invoice text", questions)
        assert dec_calls == 1

    monkeypatch.setattr(extraction_providers, "_OLLAMA_UNAVAILABLE_UNTIL", 0.0)
    monkeypatch.setattr(decision_engine, "_OLLAMA_UNAVAILABLE_UNTIL", 0.0)


def test_gemini_invoice_schema_typed_field_confidences_conversion() -> None:
    schema = GeminiInvoiceSchema(
        invoice_number="INV-900",
        total=1663.75,
        field_confidences=GeminiFieldConfidences(
            invoice_number=0.98,
            total=0.96,
            supplier_name=None,
        ),
    )
    payload = schema.to_llm_payload()
    assert payload.invoice_number == "INV-900"
    assert payload.total == 1663.75
    assert payload.field_confidences == {"invoice_number": 0.98, "total": 0.96}


async def test_gemini_provider_multimodal_vision_and_transient_retry() -> None:
    png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode("ascii")
    pages = [
        ExtractPageInput(
            page_number=1,
            raw_text="Blurry scan",
            ocr_confidence=0.55,
            image_base64=png_b64,
        )
    ]

    class Transient429Error(Exception):
        code = 429

    ok_resp = SimpleNamespace(
        text=json.dumps(
            {
                "invoice_number": "INV-VIS-1",
                "total": 250.0,
                "field_confidences": {"invoice_number": 0.91, "total": 0.93},
            }
        )
    )
    mock_client = MagicMock()
    mock_client.aio.models.generate_content = AsyncMock(side_effect=[Transient429Error("429"), ok_resp])

    provider = GeminiProvider(api_key="fake-key", model_name="gemini-4-hydrogen")
    with patch("google.genai.Client", return_value=mock_client), patch("asyncio.sleep", new=AsyncMock()):
        payload = await provider.extract_invoice(pages, "Extract invoice")

    assert payload.invoice_number == "INV-VIS-1"
    assert payload.field_confidences == {"invoice_number": 0.91, "total": 0.93}
    assert mock_client.aio.models.generate_content.await_count == 2
    call_kwargs = mock_client.aio.models.generate_content.call_args.kwargs
    assert isinstance(call_kwargs["contents"], list)
    assert len(call_kwargs["contents"]) == 2
    assert call_kwargs["config"].response_schema is GeminiInvoiceSchema


async def test_heuristic_iso_currency_and_columnar_line_items() -> None:
    raw_text = (
        "Apex Precision Supplies Ltd\n"
        "INVOICE\n"
        "Invoice Number: INV-2026-0001\n"
        "Invoice Date: 2026-11-04\n"
        "Supplier:\n"
        "Apex Precision Supplies Ltd\n"
        "Currency: USD\n"
        "Bill To:\n"
        "Metro Infrastructure Ltd\n"
        "Description\n"
        "Qty\n"
        "Unit Price\n"
        "Amount\n"
        "Cloud Telemetry License\n"
        "2.00\n"
        "150.00\n"
        "300.00\n"
        "Optical Sensor Module\n"
        "9.00\n"
        "95.00\n"
        "855.00\n"
        "Subtotal: USD 1,512.50\n"
        "Tax: USD 151.25\n"
        "Total: USD 1,663.75\n"
    )
    provider = DeterministicHeuristicProvider()
    payload = await provider.extract_invoice(
        [ExtractPageInput(page_number=1, raw_text=raw_text, ocr_confidence=0.99)],
        "extract",
    )
    assert payload.invoice_number == "INV-2026-0001"
    assert payload.invoice_date == "2026-11-04"
    assert payload.supplier_name == "Apex Precision Supplies Ltd"
    assert payload.customer_name == "Metro Infrastructure Ltd"
    assert payload.currency == "USD"
    assert payload.subtotal == 1512.50
    assert payload.tax == 151.25
    assert payload.total == 1663.75
    assert len(payload.line_items) == 2
    assert payload.line_items[0].description == "Cloud Telemetry License"
    assert payload.line_items[0].quantity == 2.0
    assert payload.line_items[0].unit_price == 150.0
    assert payload.line_items[0].amount == 300.0
    assert payload.line_items[1].description == "Optical Sensor Module"
    assert payload.line_items[1].amount == 855.0


def test_multi_row_spreadsheet_ledger_segmentation() -> None:
    ledger_page = ExtractPageInput(
        page_number=1,
        sheet_name="Invoices_Q1",
        ocr_confidence=1.0,
        raw_text=(
            "SHEET: Invoices_Q1\n"
            "TABLE_HEADERS: invoice_number | invoice_date | supplier_name | customer_name | currency | subtotal | tax | total\n"
            "ROW: invoice_number=INV-2026-0052 | invoice_date=2026-08-04 | supplier_name=Alpine Precision AG | customer_name=Atlas Partners | currency=BDT | subtotal=225362.50 | tax=22536.25 | total=247898.75\n"
            "ROW: invoice_number=INV-2026-0053 | invoice_date=2026-08-14 | supplier_name=Pacific Freight Co | customer_name=Atlas Partners | currency=EUR | subtotal=440.00 | tax=44.00 | total=484.00\n"
            "ROW: invoice_number=INV-2026-0054 | invoice_date=2026-10-20 | supplier_name=Alpine Precision AG | customer_name=Atlas Partners | currency=USD | subtotal=2840.00 | tax=284.00 | total=3124.00"
        ),
    )
    packets = segment_invoice_pages([ledger_page])
    assert len(packets) == 3
    assert [p.sheet_name for p in packets] == ["Invoices_Q1", "Invoices_Q1", "Invoices_Q1"]
    assert "INV-2026-0052" in packets[0].pages[0].raw_text
    assert "INV-2026-0053" in packets[1].pages[0].raw_text
    assert "INV-2026-0054" in packets[2].pages[0].raw_text

    # Single-invoice line-item sheet must remain grouped as 1 packet
    single_inv_sheet = ExtractPageInput(
        page_number=1,
        sheet_name="INV-100",
        ocr_confidence=1.0,
        raw_text=(
            "SHEET: INV-100\n"
            "TABLE_HEADERS: invoice_number | description | qty | unit_price | amount\n"
            "ROW: invoice_number=INV-100 | description=Widget A | qty=2 | unit_price=50 | amount=100\n"
            "ROW: invoice_number=INV-100 | description=Widget B | qty=1 | unit_price=25 | amount=25"
        ),
    )
    grouped = segment_invoice_pages([single_inv_sheet])
    assert len(grouped) == 1


def test_custom_choice_list_dict_and_needs_review_scoring() -> None:
    local = LocalCalibratedDecisionProvider()
    questions = {
        "needs_review": DecisionQuestionSpec(type="noul", instructions="Needs human review?"),
        "doc_route": DecisionQuestionSpec(
            type="choice",
            instructions="Route document",
            criteria=["auto_approve", "manual_review", "escalate"],
        ),
    }

    clean_ans, _ = local.decide_sync(
        "INVOICE INV-100 Bill To: Acme Corp Subtotal: USD 100.00 Tax: USD 10.00 Total: USD 110.00",
        questions,
        context={"ocr_confidence": 0.99, "grounding_ratio": 1.0, "math_ok": True, "missing_fields": 0},
    )
    assert clean_ans["needs_review"].noul < 0.3
    assert clean_ans["doc_route"].choice == "auto_approve"

    degraded_ans, _ = local.decide_sync(
        "garbled",
        questions,
        context={"ocr_confidence": 0.45, "grounding_ratio": 0.3, "math_ok": False, "missing_fields": 3},
    )
    assert degraded_ans["needs_review"].noul > 0.7
    assert degraded_ans["doc_route"].choice == "escalate"

    # GeminiDecisionProvider and OllamaDecisionProvider accept list[str] criteria cleanly
    gem_sdk_q = GeminiDecisionProvider("k")._to_sdk_questions(questions)
    assert gem_sdk_q["doc_route"]["criteria"] == {
        "auto_approve": "auto_approve",
        "manual_review": "manual_review",
        "escalate": "escalate",
    }

    ol_schema = OllamaDecisionProvider("http://localhost:11434")._build_json_schema(questions)
    assert ol_schema["properties"]["answers"]["properties"]["doc_route"]["properties"]["choice"]["enum"] == [
        "auto_approve",
        "manual_review",
        "escalate",
    ]



async def test_fallback_router_503_failover_hydrogen_to_neon() -> None:
    cfg = SimpleNamespace(
        llm_provider="gemini",
        llm_fallback_chain="gemini,ollama,heuristic",
        gemini_api_key="fake-key",
        gemini_extraction_model="gemini-4-hydrogen",
        gemini_escalation_model="gemini-4-neon",
        ollama_base_url="http://localhost:11434",
        ollama_extraction_model="qwen2.5vl:7b",
        openai_api_key="",
        openai_model="gpt-4o-mini",
        parsed_chain=lambda raw: [s.strip() for s in raw.split(",") if s.strip()],
    )
    neon_payload = LLMInvoicePayload(invoice_number="INV-NEON-503", total=999.0)
    calls: list[str] = []

    async def mock_extract_invoice(self, pages, system_prompt, model_override=None):
        model = model_override or self.model_name
        calls.append(model)
        if model == "gemini-4-hydrogen":
            raise RuntimeError("503 UNAVAILABLE: high demand")
        return neon_payload

    router = FallbackExtractionRouter(settings=cfg)
    pages = [ExtractPageInput(page_number=1, raw_text="Invoice INV-NEON-503 Total 999.00", ocr_confidence=0.99)]

    with patch.object(GeminiProvider, "extract_invoice", new=mock_extract_invoice):
        payload, provider_name, model_name, trail = await router.extract_with_fallback(pages, "Extract invoice")

    assert calls == ["gemini-4-hydrogen", "gemini-4-neon"]
    assert payload.invoice_number == "INV-NEON-503"
    assert provider_name == "gemini"
    assert model_name == "gemini-4-neon"
    assert any("503_failover" in step for step in trail)
    assert "gemini(gemini-4-neon):ok(503_failover)" in trail
