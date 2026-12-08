"""Tests for invoice extraction, externalized prompts, and anti-hallucination grounding."""

from __future__ import annotations

import pytest

from app.assets import load_prompt
from app.extraction import (
    BaseLLMProvider,
    DeterministicHeuristicProvider,
    extract_invoices,
    verify_grounding,
)
from app.extraction.providers import LLMInvoicePayload
from app.schemas import ExtractedInvoice, ExtractPageInput, ExtractRequest, LineItem


def test_load_externalized_prompts() -> None:
    ext_prompt = load_prompt("invoice_extraction", "v1")
    bnd_prompt = load_prompt("boundary_detection", "v1")
    assert "financial document extraction" in ext_prompt.lower()
    assert "boundary detector" in bnd_prompt.lower()


@pytest.mark.asyncio
async def test_heuristic_extraction_and_grounding() -> None:
    req = ExtractRequest(
        document_id="doc-1",
        pages=[
            ExtractPageInput(
                page_number=1,
                raw_text=(
                    "INVOICE #INV-1001\n"
                    "Invoice Date: 2026-11-15\n"
                    "Supplier: Acme Supplies Ltd.\n"
                    "Bill To: Purrfect Software Limited\n"
                    "Currency: USD\n"
                    "Cloud Compute Credits  10  100.00  1000.00\n"
                    "Subtotal: 1000.00\n"
                    "Tax: 100.00\n"
                    "Total: 1100.00\n"
                ),
                ocr_confidence=0.99,
            )
        ],
    )
    resp = await extract_invoices(req, provider=DeterministicHeuristicProvider())
    assert resp.extraction_provider == "heuristic"
    assert len(resp.records) == 1
    rec = resp.records[0]
    assert rec.invoice_number == "INV-1001"
    assert rec.invoice_date == "2026-11-15"
    assert rec.supplier_normalized == "acme supplies"
    assert rec.currency == "USD"
    assert rec.subtotal == 1000.0
    assert rec.tax == 100.0
    assert rec.total == 1100.0
    assert len(rec.line_items) == 1
    assert rec.raw_extraction["ungrounded_fields"] == []
    assert rec.field_provenance["total"].grounded is True


def test_grounding_flags_and_nulls_hallucinations() -> None:
    pages = [
        ExtractPageInput(
            page_number=1,
            raw_text="INVOICE #INV-777\nSupplier: Real Vendor Inc.\nTotal: 500.00 USD",
        )
    ]
    hallucinated = ExtractedInvoice(
        record_index=0,
        page_start=1,
        page_end=1,
        invoice_number="INV-777",
        supplier_name="Fake Hallucinated Corp",
        total=9999.99,
        currency="EUR",
        line_items=[LineItem(description="Ghost Item", amount=9999.99)],
    )

    flagged = verify_grounding(hallucinated.model_copy(deep=True), pages, strict=False)
    assert "UNGROUNDED_FIELD" in flagged.raw_extraction["grounding_flags"]
    assert "supplier_name" in flagged.raw_extraction["ungrounded_fields"]
    assert "total" in flagged.raw_extraction["ungrounded_fields"]
    assert "currency" in flagged.raw_extraction["ungrounded_fields"]

    nulled = verify_grounding(hallucinated.model_copy(deep=True), pages, strict=True)
    assert nulled.invoice_number == "INV-777"
    assert nulled.supplier_name is None
    assert nulled.total is None
    assert nulled.currency is None
    assert nulled.line_items == []


class _MockHallucinatingProvider(BaseLLMProvider):
    provider_name = "mock"
    model_name = "mock-llm"

    async def extract_invoice(self, pages, system_prompt):
        return LLMInvoicePayload(
            invoice_number="INV-REAL",
            total=1234.56,
        )


@pytest.mark.asyncio
async def test_extract_invoices_strict_grounding_with_mock_provider() -> None:
    req = ExtractRequest(
        document_id="doc-2",
        strict_grounding=True,
        pages=[ExtractPageInput(page_number=1, raw_text="INVOICE #INV-REAL\nTotal: 50.00")],
    )
    resp = await extract_invoices(req, provider=_MockHallucinatingProvider())
    assert resp.records[0].invoice_number == "INV-REAL"
    assert resp.records[0].total is None
