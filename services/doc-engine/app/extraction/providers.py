"""Pluggable LLM and deterministic heuristic extraction providers."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import time
from abc import ABC, abstractmethod
from datetime import datetime
from typing import Any

import httpx
from pydantic import BaseModel, ValidationError

from app.config import Settings, get_settings
from app.schemas import ExtractPageInput, LineItem

logger = logging.getLogger(__name__)

_OLLAMA_TIMEOUT = httpx.Timeout(connect=1.5, read=60.0, write=10.0, pool=1.5)
_OLLAMA_BREAKER_TTL_SECONDS = 30.0
_OLLAMA_UNAVAILABLE_UNTIL: float = 0.0

_CURR_PREFIX = r"(?:(?:USD|EUR|GBP|BDT|JPY|CAD|AUD|INR)\s*)?[$€£৳]?\s*"


class GeminiFieldConfidences(BaseModel):
    """Typed confidence scores for Gemini structured output (no additionalProperties)."""

    invoice_number: float | None = None
    invoice_date: float | None = None
    supplier_name: float | None = None
    customer_name: float | None = None
    currency: float | None = None
    subtotal: float | None = None
    tax: float | None = None
    total: float | None = None


class LLMInvoicePayload(BaseModel):
    """Structured JSON schema expected from LLM providers."""

    invoice_number: str | None = None
    invoice_date: str | None = None
    supplier_name: str | None = None
    customer_name: str | None = None
    currency: str | None = None
    subtotal: float | None = None
    tax: float | None = None
    total: float | None = None
    line_items: list[LineItem] = []
    field_confidences: dict[str, float] = {}


class GeminiInvoiceSchema(BaseModel):
    """Gemini-compatible structured output schema using typed field_confidences."""

    invoice_number: str | None = None
    invoice_date: str | None = None
    supplier_name: str | None = None
    customer_name: str | None = None
    currency: str | None = None
    subtotal: float | None = None
    tax: float | None = None
    total: float | None = None
    line_items: list[LineItem] = []
    field_confidences: GeminiFieldConfidences | None = None

    def to_llm_payload(self) -> LLMInvoicePayload:
        confs: dict[str, float] = {}
        if self.field_confidences is not None:
            confs = {
                k: float(v)
                for k, v in self.field_confidences.model_dump().items()
                if v is not None
            }
        return LLMInvoicePayload(
            invoice_number=self.invoice_number,
            invoice_date=self.invoice_date,
            supplier_name=self.supplier_name,
            customer_name=self.customer_name,
            currency=self.currency,
            subtotal=self.subtotal,
            tax=self.tax,
            total=self.total,
            line_items=self.line_items,
            field_confidences=confs,
        )


class BaseLLMProvider(ABC):
    provider_name: str
    model_name: str

    @abstractmethod
    async def extract_invoice(
        self,
        pages: list[ExtractPageInput],
        system_prompt: str,
        model_override: str | None = None,
    ) -> LLMInvoicePayload:
        """Extract structured invoice fields from a packet of pages."""


def _combine_pages_text(pages: list[ExtractPageInput]) -> str:
    parts = []
    for p in pages:
        header = f"--- Page {p.page_number}"
        if p.sheet_name:
            header += f" (Sheet: {p.sheet_name})"
        header += " ---"
        parts.append(f"{header}\n{p.raw_text}")
    return "\n\n".join(parts)


def _is_transient_gemini_error(exc: Exception) -> bool:
    code = getattr(exc, "code", None) or getattr(exc, "status_code", None)
    if code in (429, 503):
        return True
    msg = str(exc)
    return "429" in msg or "503" in msg or "RESOURCE_EXHAUSTED" in msg or "UNAVAILABLE" in msg


class GeminiProvider(BaseLLMProvider):
    provider_name = "gemini"

    def __init__(self, api_key: str, model_name: str = "gemini-4-hydrogen") -> None:
        self.api_key = api_key
        self.model_name = model_name

    async def extract_invoice(
        self,
        pages: list[ExtractPageInput],
        system_prompt: str,
        model_override: str | None = None,
    ) -> LLMInvoicePayload:
        from google import genai
        from google.genai import types

        active_model = model_override or self.model_name
        client = genai.Client(api_key=self.api_key)
        prompt_text = f"{system_prompt}\n\nDOCUMENT TEXT:\n{_combine_pages_text(pages)}"

        image_parts = []
        for p in pages:
            if p.image_base64:
                b64 = p.image_base64
                if "," in b64 and b64.lstrip().startswith("data:"):
                    b64 = b64.split(",", 1)[1]
                img_bytes = base64.b64decode(b64)
                image_parts.append(types.Part.from_bytes(data=img_bytes, mime_type="image/png"))

        contents: Any = [prompt_text, *image_parts] if image_parts else prompt_text
        config = types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=GeminiInvoiceSchema,
            temperature=0.0,
        )

        max_retries = 2
        for attempt in range(max_retries + 1):
            try:
                response = await client.aio.models.generate_content(
                    model=active_model,
                    contents=contents,
                    config=config,
                )
                data = json.loads(response.text or "{}")
                return GeminiInvoiceSchema.model_validate(data).to_llm_payload()
            except Exception as exc:
                if attempt < max_retries and _is_transient_gemini_error(exc):
                    await asyncio.sleep(0.5 * (2**attempt))
                    continue
                raise


class OpenAIProvider(BaseLLMProvider):
    provider_name = "openai"

    def __init__(self, api_key: str, model_name: str = "gpt-4o-mini") -> None:
        self.api_key = api_key
        self.model_name = model_name

    async def extract_invoice(
        self,
        pages: list[ExtractPageInput],
        system_prompt: str,
        model_override: str | None = None,
    ) -> LLMInvoicePayload:
        async with httpx.AsyncClient(timeout=45.0) as client:
            resp = await client.post(
                "https://api.openai.com/v1/chat/completions",
                headers={"Authorization": f"Bearer {self.api_key}"},
                json={
                    "model": self.model_name,
                    "temperature": 0.0,
                    "response_format": {"type": "json_object"},
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": _combine_pages_text(pages)},
                    ],
                },
            )
            resp.raise_for_status()
            raw = resp.json()["choices"][0]["message"]["content"]
            return LLMInvoicePayload.model_validate_json(raw)


class OllamaProvider(BaseLLMProvider):
    provider_name = "ollama"

    def __init__(self, base_url: str, model_name: str = "qwen2.5vl:7b") -> None:
        self.base_url = base_url.rstrip("/")
        self.model_name = model_name

    async def extract_invoice(
        self,
        pages: list[ExtractPageInput],
        system_prompt: str,
        model_override: str | None = None,
    ) -> LLMInvoicePayload:
        global _OLLAMA_UNAVAILABLE_UNTIL
        if time.monotonic() < _OLLAMA_UNAVAILABLE_UNTIL:
            raise httpx.ConnectError("Ollama circuit breaker open (unreachable)")

        active_model = model_override or self.model_name
        schema = LLMInvoicePayload.model_json_schema()
        user_message: dict[str, Any] = {
            "role": "user",
            "content": _combine_pages_text(pages),
        }
        images = [p.image_base64 for p in pages if p.image_base64]
        if images:
            user_message["images"] = images

        messages: list[dict[str, Any]] = [
            {"role": "system", "content": system_prompt},
            user_message,
        ]

        try:
            async with httpx.AsyncClient(timeout=_OLLAMA_TIMEOUT) as client:
                resp = await client.post(
                    f"{self.base_url}/api/chat",
                    json={
                        "model": active_model,
                        "stream": False,
                        "format": schema,
                        "options": {"temperature": 0.0},
                        "messages": messages,
                    },
                )
                resp.raise_for_status()
                raw = resp.json()["message"]["content"]
                try:
                    return LLMInvoicePayload.model_validate_json(raw)
                except (ValidationError, ValueError) as exc:
                    # 1-shot Pydantic validation self-correction retry
                    messages.append({"role": "assistant", "content": raw})
                    messages.append(
                        {
                            "role": "user",
                            "content": (
                                f"Your previous JSON failed schema validation: {exc}. "
                                "Return corrected JSON matching the schema strictly."
                            ),
                        }
                    )
                    retry_resp = await client.post(
                        f"{self.base_url}/api/chat",
                        json={
                            "model": active_model,
                            "stream": False,
                            "format": schema,
                            "options": {"temperature": 0.0},
                            "messages": messages,
                        },
                    )
                    retry_resp.raise_for_status()
                    retry_raw = retry_resp.json()["message"]["content"]
                    return LLMInvoicePayload.model_validate_json(retry_raw)
        except (httpx.ConnectError, httpx.ConnectTimeout):
            _OLLAMA_UNAVAILABLE_UNTIL = time.monotonic() + _OLLAMA_BREAKER_TTL_SECONDS
            raise


def _parse_float(val: str | None) -> float | None:
    if not val:
        return None
    cleaned = re.sub(r"[,$€£¥₹\s]", "", val)
    try:
        return round(float(cleaned), 4)
    except ValueError:
        return None


def _normalize_date(raw: str | None) -> str | None:
    if not raw:
        return None
    raw = raw.strip()
    for fmt in (
        "%Y-%m-%d",
        "%d/%m/%Y",
        "%m/%d/%Y",
        "%d-%m-%Y",
        "%m-%d-%Y",
        "%b %d, %Y",
        "%B %d, %Y",
        "%d %b %Y",
        "%d %B %Y",
    ):
        try:
            return datetime.strptime(raw, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


def _detect_currency(text: str) -> str | None:
    m = re.search(r"\b(USD|EUR|GBP|BDT|JPY|CAD|AUD|INR)\b", text, re.IGNORECASE)
    if m:
        return m.group(1).upper()
    if "$" in text:
        return "USD"
    if "€" in text:
        return "EUR"
    if "£" in text:
        return "GBP"
    if "৳" in text:
        return "BDT"
    return None


_LABEL_GUARD_RE = re.compile(
    r"^(?:invoice|date|supplier|vendor|from|seller|billed\s+by|bill\s*to|customer|client|buyer|currency|sub[- ]?total|tax|vat|gst|total|page\s+\d+)\b\s*[:#-]",
    re.IGNORECASE,
)


def _extract_party_value(text: str, label_pattern: str) -> str | None:
    pattern = re.compile(
        rf"(?:{label_pattern})\s*[:#-](?:[ \t]*([^\n|]+)|[ \t]*\n[ \t]*([^\n|]+))",
        re.IGNORECASE,
    )
    for m in pattern.finditer(text):
        val = (m.group(1) or m.group(2) or "").strip()
        if val and not _LABEL_GUARD_RE.match(val):
            return val
    return None


class DeterministicHeuristicProvider(BaseLLMProvider):
    """Offline hermetic regex/table invoice extractor."""

    provider_name = "heuristic"
    model_name = "deterministic-regex-v1"

    async def extract_invoice(
        self,
        pages: list[ExtractPageInput],
        system_prompt: str,
        model_override: str | None = None,
    ) -> LLMInvoicePayload:
        full_text = "\n".join(p.raw_text for p in pages)
        avg_ocr = sum(p.ocr_confidence for p in pages) / max(1, len(pages))

        # Invoice number
        inv_match = re.search(
            r"(?:invoice\s*(?:#|no\.?|number|id)\s*[:#-]?\s*)([A-Z0-9][A-Z0-9\-/]{2,})",
            full_text,
            re.IGNORECASE,
        )
        invoice_number = inv_match.group(1).strip() if inv_match else None

        # Invoice date
        date_match = re.search(
            r"(?:(?:invoice\s+)?date\s*[:#-]?\s*)(\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{4}|[A-Za-z]{3,9}\s+\d{1,2},\s+\d{4})",
            full_text,
            re.IGNORECASE,
        )
        if not date_match:
            date_match = re.search(r"\b(\d{4}-\d{2}-\d{2})\b", full_text)
        invoice_date = _normalize_date(date_match.group(1)) if date_match else None

        # Supplier name (same-line or next-line)
        supplier_name = _extract_party_value(
            full_text, r"supplier|vendor|from|seller|billed\s+by"
        )
        if not supplier_name:
            for line in full_text.splitlines():
                s = line.strip()
                if s and not s.startswith(("SHEET:", "TABLE_HEADERS:", "ROW:", "INVOICE", "Invoice", "Page ")):
                    if any(suffix in s for suffix in ("Ltd", "LLC", "Inc", "Corp", "Co.", "GmbH", "Limited")):
                        supplier_name = s
                        break

        # Customer name (same-line or next-line)
        customer_name = _extract_party_value(full_text, r"bill\s*to|customer|client|buyer")

        currency = _detect_currency(full_text)

        # Amounts (with optional ISO currency code + symbol)
        sub_match = re.search(
            rf"(?:sub[- ]?total)\s*[:#-]?\s*{_CURR_PREFIX}([0-9][0-9,]*\.?\d*)",
            full_text,
            re.IGNORECASE,
        )
        tax_match = re.search(
            rf"(?:tax|vat|gst)\s*(?:\([^)]*\))?\s*[:#-]?\s*{_CURR_PREFIX}([0-9][0-9,]*\.?\d*)",
            full_text,
            re.IGNORECASE,
        )
        tot_match = re.search(
            rf"(?:grand\s+total|total\s+due|amount\s+due|(?<!sub)total)\s*[:#-]?\s*{_CURR_PREFIX}([0-9][0-9,]*\.?\d*)",
            full_text,
            re.IGNORECASE,
        )

        subtotal = _parse_float(sub_match.group(1)) if sub_match else None
        tax = _parse_float(tax_match.group(1)) if tax_match else None
        total = _parse_float(tot_match.group(1)) if tot_match else None

        # Line items: first check structured spreadsheet ROW: lines
        line_items: list[LineItem] = []
        for line in full_text.splitlines():
            if line.startswith("ROW: "):
                kv: dict[str, str] = {}
                for part in line[5:].split(" | "):
                    if "=" in part:
                        k, v = part.split("=", 1)
                        kv[k.strip().lower()] = v.strip()
                desc = kv.get("description") or kv.get("item") or kv.get("product")
                if desc:
                    qty = _parse_float(kv.get("qty") or kv.get("quantity"))
                    up = _parse_float(kv.get("unit_price") or kv.get("unit price") or kv.get("price"))
                    amt = _parse_float(kv.get("amount") or kv.get("line_total") or kv.get("total"))
                    line_items.append(
                        LineItem(
                            description=desc,
                            quantity=qty,
                            unit_price=up,
                            amount=amt,
                            confidence=round(min(0.98, avg_ocr), 4),
                        )
                    )
                if not invoice_number and kv.get("invoice_number"):
                    invoice_number = kv["invoice_number"]
                if not invoice_date and (kv.get("invoice_date") or kv.get("date")):
                    invoice_date = _normalize_date(kv.get("invoice_date") or kv.get("date"))
                if not supplier_name and (kv.get("supplier_name") or kv.get("supplier") or kv.get("vendor")):
                    supplier_name = kv.get("supplier_name") or kv.get("supplier") or kv.get("vendor")
                if not customer_name and (kv.get("customer_name") or kv.get("customer") or kv.get("client")):
                    customer_name = kv.get("customer_name") or kv.get("customer") or kv.get("client")
                if not currency and kv.get("currency"):
                    currency = kv["currency"].strip().upper() or None
                if subtotal is None and kv.get("subtotal"):
                    subtotal = _parse_float(kv.get("subtotal"))
                if tax is None and (kv.get("tax") or kv.get("vat") or kv.get("gst")):
                    tax = _parse_float(kv.get("tax") or kv.get("vat") or kv.get("gst"))
                if total is None and (kv.get("total") or kv.get("amount") or kv.get("grand_total")):
                    total = _parse_float(kv.get("total") or kv.get("amount") or kv.get("grand_total"))

        # Text table fallback: pipe-separated, tab-separated, multi-space, or single-space
        if not line_items:
            pipe_or_tab_re = re.compile(
                rf"^([A-Za-z][A-Za-z0-9\s\-/,&().]{{1,60}}?)\s*(?:\||\t)\s*(\d+(?:\.\d+)?)\s*(?:\||\t)\s*{_CURR_PREFIX}([0-9][0-9,]*(?:\.\d+)?)\s*(?:\||\t)\s*{_CURR_PREFIX}([0-9][0-9,]*(?:\.\d+)?)$"
            )
            multi_space_re = re.compile(
                rf"^([A-Za-z][A-Za-z0-9\s\-/,&().]{{1,60}}?)\s{{2,}}(\d+(?:\.\d+)?)\s+{_CURR_PREFIX}([0-9][0-9,]*(?:\.\d+)?)\s+{_CURR_PREFIX}([0-9][0-9,]*(?:\.\d+)?)$"
            )
            single_space_re = re.compile(
                rf"^([A-Za-z][A-Za-z0-9\s\-/,&().]{{1,60}}?)\s+(\d+(?:\.\d+)?)\s+{_CURR_PREFIX}([0-9][0-9,]*\.\d{{2}})\s+{_CURR_PREFIX}([0-9][0-9,]*\.\d{{2}})$"
            )
            for line in full_text.splitlines():
                s = line.strip()
                if not s or _LABEL_GUARD_RE.match(s):
                    continue
                m = pipe_or_tab_re.match(s) or multi_space_re.match(s) or single_space_re.match(s)
                if m:
                    line_items.append(
                        LineItem(
                            description=m.group(1).strip(),
                            quantity=_parse_float(m.group(2)),
                            unit_price=_parse_float(m.group(3)),
                            amount=_parse_float(m.group(4)),
                            confidence=round(min(0.95, avg_ocr), 4),
                        )
                    )

        # Multi-line PyMuPDF columnar blocks (fitz emits each cell on its own line)
        if not line_items:
            qty_re = re.compile(r"^\d+(?:\.\d+)?$")
            amt_re = re.compile(rf"^{_CURR_PREFIX}([0-9][0-9,]*(?:\.\d+)?)$", re.IGNORECASE)
            header_skip = {"description", "item", "qty", "quantity", "unit price", "price", "amount", "total"}
            non_empty_lines = [ln.strip() for ln in full_text.splitlines() if ln.strip()]
            idx = 0
            while idx + 3 < len(non_empty_lines):
                desc_cand = non_empty_lines[idx]
                qty_cand = non_empty_lines[idx + 1]
                up_cand = non_empty_lines[idx + 2]
                amt_cand = non_empty_lines[idx + 3]
                if (
                    desc_cand[0].isalpha()
                    and not desc_cand.endswith(":")
                    and desc_cand.lower() not in header_skip
                    and not _LABEL_GUARD_RE.match(desc_cand)
                    and qty_re.match(qty_cand)
                ):
                    m_up = amt_re.match(up_cand)
                    m_amt = amt_re.match(amt_cand)
                    if m_up and m_amt:
                        line_items.append(
                            LineItem(
                                description=desc_cand,
                                quantity=_parse_float(qty_cand),
                                unit_price=_parse_float(m_up.group(1)),
                                amount=_parse_float(m_amt.group(1)),
                                confidence=round(min(0.95, avg_ocr), 4),
                            )
                        )
                        idx += 4
                        continue
                idx += 1

        confs: dict[str, float] = {}
        base_c = round(min(0.98, max(0.5, avg_ocr)), 4)
        for fname, fval in [
            ("invoice_number", invoice_number),
            ("invoice_date", invoice_date),
            ("supplier_name", supplier_name),
            ("customer_name", customer_name),
            ("currency", currency),
            ("subtotal", subtotal),
            ("tax", tax),
            ("total", total),
        ]:
            if fval is not None:
                confs[fname] = base_c

        return LLMInvoicePayload(
            invoice_number=invoice_number,
            invoice_date=invoice_date,
            supplier_name=supplier_name,
            customer_name=customer_name,
            currency=currency,
            subtotal=subtotal,
            tax=tax,
            total=total,
            line_items=line_items,
            field_confidences=confs,
        )


def resolve_llm_provider(settings: Settings | None = None) -> BaseLLMProvider:
    """Resolve the active LLM provider based on config and available credentials."""
    cfg = settings or get_settings()
    choice = cfg.llm_provider

    if choice == "heuristic":
        return DeterministicHeuristicProvider()
    if choice == "gemini":
        if cfg.gemini_api_key:
            return GeminiProvider(api_key=cfg.gemini_api_key, model_name=cfg.gemini_extraction_model)
        return DeterministicHeuristicProvider()
    if choice == "openai":
        if cfg.openai_api_key:
            return OpenAIProvider(api_key=cfg.openai_api_key, model_name=cfg.openai_model)
        return DeterministicHeuristicProvider()
    if choice == "ollama":
        return OllamaProvider(base_url=cfg.ollama_base_url, model_name=cfg.ollama_extraction_model)

    # auto
    if cfg.gemini_api_key:
        return GeminiProvider(api_key=cfg.gemini_api_key, model_name=cfg.gemini_extraction_model)
    if cfg.openai_api_key:
        return OpenAIProvider(api_key=cfg.openai_api_key, model_name=cfg.openai_model)
    return DeterministicHeuristicProvider()


class FallbackExtractionRouter:
    """Executes LLM_FALLBACK_CHAIN (gemini -> ollama -> heuristic) with explicit trail."""

    def __init__(self, settings: Settings | None = None) -> None:
        self.cfg = settings or get_settings()

    def _build_chain(self) -> list[str]:
        choice = self.cfg.llm_provider
        if choice == "heuristic":
            return ["heuristic"]
        if choice == "openai":
            return ["openai", "heuristic"]
        if choice == "ollama":
            return ["ollama", "heuristic"]
        chain = self.cfg.parsed_chain(self.cfg.llm_fallback_chain)
        return chain or ["gemini", "ollama", "heuristic"]

    async def extract_with_fallback(
        self,
        pages: list[ExtractPageInput],
        system_prompt: str,
        gemini_model_override: str | None = None,
    ) -> tuple[LLMInvoicePayload, str, str, list[str]]:
        trail: list[str] = []
        for step in self._build_chain():
            if step == "gemini":
                if not self.cfg.gemini_api_key:
                    trail.append("gemini:skipped(no_api_key)")
                    continue
                target_model = gemini_model_override or self.cfg.gemini_extraction_model
                try:
                    provider = GeminiProvider(api_key=self.cfg.gemini_api_key, model_name=target_model)
                    payload = await provider.extract_invoice(pages, system_prompt, model_override=target_model)
                    trail.append(f"gemini({target_model}):ok")
                    return payload, "gemini", target_model, trail
                except Exception as exc:
                    logger.warning("GeminiProvider (%s) failed: %s", target_model, exc)
                    trail.append(f"gemini({target_model}):{type(exc).__name__}")
                    escalation_model = self.cfg.gemini_escalation_model
                    if escalation_model and target_model != escalation_model:
                        try:
                            esc_provider = GeminiProvider(api_key=self.cfg.gemini_api_key, model_name=escalation_model)
                            payload = await esc_provider.extract_invoice(
                                pages, system_prompt, model_override=escalation_model
                            )
                            trail.append(f"gemini({escalation_model}):ok(503_failover)")
                            return payload, "gemini", escalation_model, trail
                        except Exception as esc_exc:
                            logger.warning("GeminiProvider escalation (%s) failed: %s", escalation_model, esc_exc)
                            trail.append(f"gemini({escalation_model}):{type(esc_exc).__name__}")

            elif step == "openai":
                if not self.cfg.openai_api_key:
                    trail.append("openai:skipped(no_api_key)")
                    continue
                try:
                    provider_oa = OpenAIProvider(api_key=self.cfg.openai_api_key, model_name=self.cfg.openai_model)
                    payload = await provider_oa.extract_invoice(pages, system_prompt)
                    trail.append(f"openai({self.cfg.openai_model}):ok")
                    return payload, "openai", self.cfg.openai_model, trail
                except Exception as exc:
                    logger.warning("OpenAIProvider failed: %s", exc)
                    trail.append(f"openai:{type(exc).__name__}")

            elif step == "ollama":
                try:
                    provider_ol = OllamaProvider(
                        base_url=self.cfg.ollama_base_url,
                        model_name=self.cfg.ollama_extraction_model,
                    )
                    payload = await provider_ol.extract_invoice(pages, system_prompt)
                    trail.append(f"ollama({self.cfg.ollama_extraction_model}):ok")
                    return payload, "ollama", self.cfg.ollama_extraction_model, trail
                except Exception as exc:
                    logger.warning("OllamaProvider (%s) failed: %s", self.cfg.ollama_extraction_model, exc)
                    trail.append(f"ollama({self.cfg.ollama_extraction_model}):{type(exc).__name__}")

            elif step == "heuristic":
                heur = DeterministicHeuristicProvider()
                payload = await heur.extract_invoice(pages, system_prompt)
                trail.append("heuristic:ok")
                return payload, heur.provider_name, heur.model_name, trail

        heur = DeterministicHeuristicProvider()
        payload = await heur.extract_invoice(pages, system_prompt)
        trail.append("heuristic:ok")
        return payload, heur.provider_name, heur.model_name, trail
