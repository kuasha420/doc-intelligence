"""Invoice extraction orchestrator combining segmentation, LLM/heuristic providers, and grounding."""

from __future__ import annotations

import re

from typing import Any

from app.assets import load_prompt
from app.config import Settings, get_settings
from app.decisions import DecisionRouter
from app.extraction.grounding import verify_grounding
from app.extraction.providers import BaseLLMProvider, FallbackExtractionRouter
from app.parsers.pdf_stream import segment_invoice_pages
from app.schemas import ExtractedInvoice, ExtractRequest, ExtractResponse

_LEGAL_SUFFIX_RE = re.compile(
    r"\b(ltd|limited|llc|inc|incorporated|corp|corporation|co|gmbh|plc|sa|bv)\b\.?",
    re.IGNORECASE,
)


def normalize_supplier_name(name: str | None) -> str | None:
    """Normalize supplier name by stripping legal suffixes, punctuation, and extra spaces."""
    if not name:
        return None
    cleaned = _LEGAL_SUFFIX_RE.sub("", name)
    cleaned = re.sub(r"[^a-zA-Z0-9\s]", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip().lower()
    return cleaned or None


async def extract_invoices(
    request: ExtractRequest,
    provider: BaseLLMProvider | None = None,
    settings: Settings | None = None,
    decision_router: DecisionRouter | None = None,
) -> ExtractResponse:
    """Segment pages into invoice packets, triage complexity, extract fields, verify grounding, and audit."""
    cfg = settings or get_settings()
    router = decision_router or DecisionRouter(settings=cfg)
    fallback_router = FallbackExtractionRouter(settings=cfg)
    system_prompt = load_prompt("invoice_extraction", request.prompt_version)

    packets = segment_invoice_pages(request.pages)
    records: list[ExtractedInvoice] = []
    any_escalated = False
    last_provider = provider.provider_name if provider else "heuristic"
    last_model = provider.model_name if provider else "deterministic-regex-v1"
    packet_triages: list[dict[str, Any]] = []

    for idx, packet in enumerate(packets):
        # Stage (a): Pre-extraction document/page triage & escalation
        pre_triage = await router.triage_packet(packet.pages)
        escalated = bool(pre_triage.get("escalated", False))
        any_escalated = any_escalated or escalated
        gemini_model_override = cfg.gemini_escalation_model if escalated else cfg.gemini_extraction_model

        if provider is not None:
            if provider.provider_name == "gemini":
                payload = await provider.extract_invoice(
                    packet.pages,
                    system_prompt,
                    model_override=gemini_model_override,
                )
            else:
                payload = await provider.extract_invoice(packet.pages, system_prompt)
            used_provider = provider.provider_name
            used_model = (
                gemini_model_override
                if provider.provider_name == "gemini"
                else provider.model_name
            )
            extraction_trail = [f"{used_provider}({used_model}):injected"]
        else:
            payload, used_provider, used_model, extraction_trail = await fallback_router.extract_with_fallback(
                packet.pages,
                system_prompt,
                gemini_model_override=gemini_model_override,
            )

        last_provider = used_provider
        last_model = used_model
        avg_ocr = sum(p.ocr_confidence for p in packet.pages) / max(1, len(packet.pages))

        conf_values = list(payload.field_confidences.values())
        avg_conf = (
            round(sum(conf_values) / len(conf_values), 4)
            if conf_values
            else round(avg_ocr, 4)
        )

        record = ExtractedInvoice(
            record_index=idx,
            page_start=packet.page_start,
            page_end=packet.page_end,
            sheet_name=packet.sheet_name,
            invoice_number=payload.invoice_number,
            invoice_date=payload.invoice_date,
            supplier_name=payload.supplier_name,
            supplier_normalized=normalize_supplier_name(payload.supplier_name),
            customer_name=payload.customer_name,
            currency=payload.currency.upper() if payload.currency else None,
            subtotal=payload.subtotal,
            tax=payload.tax,
            total=payload.total,
            line_items=payload.line_items,
            field_confidences=payload.field_confidences,
            avg_confidence=avg_conf,
            raw_extraction=payload.model_dump(),
        )
        record = verify_grounding(record, packet.pages, strict=request.strict_grounding)

        # Stage (b): Post-extraction audit & manual review triage
        post_audit = await router.audit_extraction(record, packet.pages)
        triage_meta = {
            "pre_triage": pre_triage,
            "post_audit": post_audit,
            "extraction_fallback_trail": extraction_trail,
            "escalated": escalated,
        }
        record.decision_triage = triage_meta
        record.needs_manual_review = bool(post_audit.get("needs_manual_review", False))
        packet_triages.append(
            {
                "record_index": idx,
                "escalated": escalated,
                "needs_manual_review": record.needs_manual_review,
                "triage_provider": pre_triage.get("provider"),
                "audit_provider": post_audit.get("provider"),
                "extraction_fallback_trail": extraction_trail,
            }
        )
        records.append(record)

    return ExtractResponse(
        document_id=request.document_id,
        extraction_provider=last_provider,
        extraction_model=last_model,
        prompt_version=request.prompt_version,
        escalated=any_escalated,
        decision_triage={
            "escalated": any_escalated,
            "packet_count": len(packets),
            "packets": packet_triages,
        },
        records=records,
    )
