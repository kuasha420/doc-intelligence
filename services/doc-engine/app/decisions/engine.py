"""Decision engine with Gemini Decision-1, Ollama JSON-schema, and local calibrated fallback."""

from __future__ import annotations

import asyncio
import json
import logging
import math
import re
import time
from typing import Any

import httpx

from app.config import Settings, get_settings
from app.schemas import (
    DecideRequest,
    DecideResponse,
    DecisionAnswerItem,
    DecisionQuestionSpec,
    ExtractedInvoice,
    ExtractPageInput,
    ReconcileRecordInput,
)

logger = logging.getLogger(__name__)

_OLLAMA_TIMEOUT = httpx.Timeout(connect=1.5, read=60.0, write=10.0, pool=1.5)
_OLLAMA_BREAKER_TTL_SECONDS = 30.0
_OLLAMA_UNAVAILABLE_UNTIL: float = 0.0


def _is_transient_gemini_error(exc: Exception) -> bool:
    code = getattr(exc, "code", None) or getattr(exc, "status_code", None)
    if code in (429, 503):
        return True
    msg = str(exc)
    return "429" in msg or "503" in msg or "RESOURCE_EXHAUSTED" in msg or "UNAVAILABLE" in msg

_DOCUMENT_TYPE_CRITERIA: dict[str, str] = {
    "invoice": "Commercial invoice or bill requesting payment with line items or totals",
    "receipt": "Point-of-sale or payment confirmation receipt",
    "ledger_table": "Spreadsheet or tabular accounting ledger",
    "cover_or_blank": "Cover sheet, terms page, or mostly blank page",
    "unreadable": "Corrupted, garbled, or unreadable OCR output",
}

_DISCREPANCY_CAUSE_CRITERIA: dict[str, str] = {
    "exact_or_benign": "Records match within tolerance or differ only trivially",
    "ocr_or_formatting_drift": "Minor formatting, whitespace, or OCR character drift",
    "tax_or_rounding_delta": "Tax calculation or rounding difference",
    "amount_discrepancy": "Material subtotal or total amount mismatch",
    "date_shift": "Invoice or posting date outside tolerance window",
    "supplier_alias_or_mismatch": "Different supplier name, alias, or entity",
    "line_item_mismatch": "Line item count or line amount discrepancy",
    "duplicate_or_missing_record": "Duplicate invoice number or missing counterpart record",
}


def build_preset_questions(task: str) -> dict[str, DecisionQuestionSpec]:
    """Return canonical decision question specs for built-in pipeline tasks."""
    if task == "page_triage":
        return {
            "document_type": DecisionQuestionSpec(
                type="choice",
                instructions="Classify the primary document page type.",
                criteria=_DOCUMENT_TYPE_CRITERIA,
            ),
            "is_complex_or_degraded": DecisionQuestionSpec(
                type="noul",
                instructions="Is this page visually degraded, noisy, dense, or complex enough to require escalation?",
            ),
            "starts_new_invoice": DecisionQuestionSpec(
                type="noul",
                instructions="Does this packet/page start a new invoice document?",
            ),
            "quality_score": DecisionQuestionSpec(
                type="score",
                instructions="Rate document readability and structural clarity from 1 (unusable) to 5 (crisp).",
                criteria=[
                    "1: Unreadable or garbled OCR",
                    "2: Heavy noise or missing structure",
                    "3: Moderate quality, partial structure",
                    "4: Clean text with clear fields",
                    "5: Crisp digital text or structured table",
                ],
            ),
        }

    if task == "extraction_audit":
        return {
            "requires_manual_review": DecisionQuestionSpec(
                type="noul",
                instructions="Does the extracted invoice require human manual review before approval?",
            ),
            "has_math_or_grounding_risk": DecisionQuestionSpec(
                type="noul",
                instructions="Is there arithmetic inconsistency or ungrounded field risk?",
            ),
            "extraction_trust_score": DecisionQuestionSpec(
                type="score",
                instructions="Rate overall trustworthiness of the extracted invoice from 1 (untrusted) to 5 (verified).",
                criteria=[
                    "1: Critical missing fields or math failure",
                    "2: Low grounding or low OCR confidence",
                    "3: Acceptable with minor gaps",
                    "4: Well-grounded and consistent",
                    "5: Fully grounded, math-verified, high confidence",
                ],
            ),
        }

    if task == "reconciliation_adjudicate":
        return {
            "same_supplier_entity": DecisionQuestionSpec(
                type="noul",
                instructions="Do the source and target records refer to the same underlying supplier entity?",
            ),
            "discrepancy_root_cause": DecisionQuestionSpec(
                type="choice",
                instructions="Identify the most likely root cause of the reconciliation finding.",
                criteria=_DISCREPANCY_CAUSE_CRITERIA,
            ),
        }

    return {}


def _clamp_noul(val: float) -> float:
    return round(min(0.99, max(0.01, float(val))), 4)


def _normalize_probs(probs: dict[str, float]) -> dict[str, float]:
    total = sum(max(0.0, float(v)) for v in probs.values())
    if total <= 0:
        n = max(1, len(probs))
        return {k: round(1.0 / n, 4) for k in probs}
    return {k: round(max(0.0, float(v)) / total, 4) for k, v in probs.items()}


class GeminiDecisionProvider:
    """Google GenAI v1beta Decisions API provider (gemini-decision-1, output_tokens=0)."""

    provider_name = "gemini-decision-1"

    def __init__(self, api_key: str, model_name: str = "gemini-decision-1") -> None:
        self.api_key = api_key
        self.model_name = model_name

    def _to_sdk_questions(self, questions: dict[str, DecisionQuestionSpec]) -> dict[str, dict[str, Any]]:
        sdk_q: dict[str, dict[str, Any]] = {}
        for key, spec in questions.items():
            q_dict: dict[str, Any] = {
                "type": spec.type,
                "instructions": spec.instructions,
            }
            if spec.type == "choice":
                if isinstance(spec.criteria, dict):
                    q_dict["criteria"] = spec.criteria
                elif isinstance(spec.criteria, list) and spec.criteria:
                    q_dict["criteria"] = {str(k): str(k) for k in spec.criteria}
                else:
                    q_dict["criteria"] = {"yes": "Yes", "no": "No"}
            elif spec.type == "score":
                q_dict["criteria"] = (
                    spec.criteria
                    if isinstance(spec.criteria, list)
                    else ["1: Poor", "2: Fair", "3: Good", "4: Very Good", "5: Excellent"]
                )
            sdk_q[key] = q_dict
        return sdk_q

    def decide_sync(
        self,
        input_text: str,
        questions: dict[str, DecisionQuestionSpec],
    ) -> tuple[dict[str, DecisionAnswerItem], int]:
        from google import genai

        client = genai.Client(
            api_key=self.api_key,
            http_options={"api_version": "v1beta"},
        )
        sdk_questions = self._to_sdk_questions(questions)
        max_retries = 2
        result = None
        for attempt in range(max_retries + 1):
            try:
                result = client.decisions.create(
                    model=self.model_name,
                    input=input_text,
                    questions=sdk_questions,
                )
                break
            except Exception as exc:
                if attempt < max_retries and _is_transient_gemini_error(exc):
                    time.sleep(0.5 * (2**attempt))
                    continue
                raise
        usage = getattr(result, "usage", None)
        output_tokens = int(getattr(usage, "output_tokens", 0) or 0)
        raw_answers = getattr(result, "answers", None) or {}

        parsed: dict[str, DecisionAnswerItem] = {}
        for key, spec in questions.items():
            ans = raw_answers.get(key)
            if ans is None:
                continue
            ans_type = getattr(ans, "type", spec.type)
            conf = float(getattr(ans, "confidence", 0.0) or 0.0)
            if ans_type == "noul" or (hasattr(ans, "noul") and getattr(ans, "noul", None) is not None):
                parsed[key] = DecisionAnswerItem(
                    type="noul",
                    noul=_clamp_noul(float(ans.noul)),
                    confidence=round(min(1.0, max(0.0, conf)), 4),
                )
            elif ans_type == "choice" or (hasattr(ans, "choice") and getattr(ans, "choice", None) is not None):
                probs = dict(getattr(ans, "probabilities", {}) or {})
                parsed[key] = DecisionAnswerItem(
                    type="choice",
                    choice=str(ans.choice),
                    probabilities={str(k): round(float(v), 4) for k, v in probs.items()},
                    confidence=round(min(1.0, max(0.0, conf)), 4),
                )
            elif ans_type == "score" or (hasattr(ans, "score") and getattr(ans, "score", None) is not None):
                probs = dict(getattr(ans, "probabilities", {}) or {})
                parsed[key] = DecisionAnswerItem(
                    type="score",
                    score=float(ans.score),
                    probabilities={str(k): round(float(v), 4) for k, v in probs.items()},
                    confidence=round(min(1.0, max(0.0, conf)), 4),
                )
        return parsed, output_tokens


class OllamaDecisionProvider:
    """Ollama /api/chat provider using native JSON Schema format constraints."""

    provider_name = "ollama"

    def __init__(self, base_url: str, model_name: str = "gemma3:4b") -> None:
        self.base_url = base_url.rstrip("/")
        self.model_name = model_name

    def _build_json_schema(self, questions: dict[str, DecisionQuestionSpec]) -> dict[str, Any]:
        answer_props: dict[str, Any] = {}
        for key, spec in questions.items():
            if spec.type == "noul":
                answer_props[key] = {
                    "type": "object",
                    "properties": {
                        "type": {"type": "string", "enum": ["noul"]},
                        "noul": {"type": "number", "minimum": 0.0, "maximum": 1.0},
                        "confidence": {"type": "number", "minimum": 0.0, "maximum": 1.0},
                    },
                    "required": ["type", "noul", "confidence"],
                }
            elif spec.type == "choice":
                if isinstance(spec.criteria, dict):
                    choices = list(spec.criteria.keys())
                elif isinstance(spec.criteria, list) and spec.criteria:
                    choices = [str(k) for k in spec.criteria]
                else:
                    choices = ["yes", "no"]
                answer_props[key] = {
                    "type": "object",
                    "properties": {
                        "type": {"type": "string", "enum": ["choice"]},
                        "choice": {"type": "string", "enum": choices},
                        "probabilities": {"type": "object"},
                        "confidence": {"type": "number", "minimum": 0.0, "maximum": 1.0},
                    },
                    "required": ["type", "choice", "probabilities", "confidence"],
                }
            else:
                answer_props[key] = {
                    "type": "object",
                    "properties": {
                        "type": {"type": "string", "enum": ["score"]},
                        "score": {"type": "number", "minimum": 1, "maximum": 5},
                        "probabilities": {"type": "object"},
                        "confidence": {"type": "number", "minimum": 0.0, "maximum": 1.0},
                    },
                    "required": ["type", "score", "probabilities", "confidence"],
                }

        return {
            "type": "object",
            "properties": {
                "answers": {
                    "type": "object",
                    "properties": answer_props,
                    "required": list(questions.keys()),
                }
            },
            "required": ["answers"],
        }

    def _build_messages(
        self,
        input_text: str,
        questions: dict[str, DecisionQuestionSpec],
    ) -> list[dict[str, str]]:
        q_desc = {
            k: {
                "type": v.type,
                "instructions": v.instructions,
                "criteria": v.criteria,
            }
            for k, v in questions.items()
        }
        system_msg = (
            "You are a calibrated document decision classifier. "
            "Answer each question strictly following the JSON schema."
        )
        user_msg = (
            f"QUESTIONS:\n{json.dumps(q_desc, indent=2)}\n\n"
            f"INPUT:\n{input_text[:6000]}"
        )
        return [
            {"role": "system", "content": system_msg},
            {"role": "user", "content": user_msg},
        ]

    def _parse_response(
        self,
        raw_content: str,
        questions: dict[str, DecisionQuestionSpec],
    ) -> dict[str, DecisionAnswerItem]:
        payload = json.loads(raw_content)
        raw_answers = payload.get("answers", {})
        parsed: dict[str, DecisionAnswerItem] = {}
        for key, spec in questions.items():
            item = raw_answers.get(key)
            if not isinstance(item, dict):
                continue
            conf = round(min(1.0, max(0.0, float(item.get("confidence", 0.75)))), 4)
            if spec.type == "noul":
                parsed[key] = DecisionAnswerItem(
                    type="noul",
                    noul=_clamp_noul(float(item.get("noul", 0.5))),
                    confidence=conf,
                )
            elif spec.type == "choice":
                probs = item.get("probabilities") or {}
                if not probs and item.get("choice"):
                    probs = {str(item["choice"]): conf}
                parsed[key] = DecisionAnswerItem(
                    type="choice",
                    choice=str(item.get("choice", "")),
                    probabilities=_normalize_probs({str(k): float(v) for k, v in probs.items()}) if probs else {},
                    confidence=conf,
                )
            else:
                probs = item.get("probabilities") or {}
                score_val = float(item.get("score", 3.0))
                parsed[key] = DecisionAnswerItem(
                    type="score",
                    score=round(min(5.0, max(1.0, score_val)), 2),
                    probabilities=_normalize_probs({str(k): float(v) for k, v in probs.items()}) if probs else {},
                    confidence=conf,
                )
        return parsed

    def decide_sync(
        self,
        input_text: str,
        questions: dict[str, DecisionQuestionSpec],
    ) -> tuple[dict[str, DecisionAnswerItem], int]:
        global _OLLAMA_UNAVAILABLE_UNTIL
        if time.monotonic() < _OLLAMA_UNAVAILABLE_UNTIL:
            raise httpx.ConnectError("Ollama circuit breaker open (unreachable)")

        schema = self._build_json_schema(questions)
        try:
            with httpx.Client(timeout=_OLLAMA_TIMEOUT) as client:
                resp = client.post(
                    f"{self.base_url}/api/chat",
                    json={
                        "model": self.model_name,
                        "stream": False,
                        "format": schema,
                        "options": {"temperature": 0.0},
                        "messages": self._build_messages(input_text, questions),
                    },
                )
                resp.raise_for_status()
                data = resp.json()
                raw = data["message"]["content"]
                return self._parse_response(raw, questions), 0
        except (httpx.ConnectError, httpx.ConnectTimeout):
            _OLLAMA_UNAVAILABLE_UNTIL = time.monotonic() + _OLLAMA_BREAKER_TTL_SECONDS
            raise

    async def decide_async(
        self,
        input_text: str,
        questions: dict[str, DecisionQuestionSpec],
    ) -> tuple[dict[str, DecisionAnswerItem], int]:
        global _OLLAMA_UNAVAILABLE_UNTIL
        if time.monotonic() < _OLLAMA_UNAVAILABLE_UNTIL:
            raise httpx.ConnectError("Ollama circuit breaker open (unreachable)")

        schema = self._build_json_schema(questions)
        try:
            async with httpx.AsyncClient(timeout=_OLLAMA_TIMEOUT) as client:
                resp = await client.post(
                    f"{self.base_url}/api/chat",
                    json={
                        "model": self.model_name,
                        "stream": False,
                        "format": schema,
                        "options": {"temperature": 0.0},
                        "messages": self._build_messages(input_text, questions),
                    },
                )
                resp.raise_for_status()
                data = resp.json()
                raw = data["message"]["content"]
                return self._parse_response(raw, questions), 0
        except (httpx.ConnectError, httpx.ConnectTimeout):
            _OLLAMA_UNAVAILABLE_UNTIL = time.monotonic() + _OLLAMA_BREAKER_TTL_SECONDS
            raise


class LocalCalibratedDecisionProvider:
    """Hermetic deterministic calibrated probability and rubric scoring engine."""

    provider_name = "local-calibrated"
    model_name = "local-calibrated-v1"

    def _compute_signals(self, input_text: str, context: dict[str, Any]) -> dict[str, Any]:
        text = input_text or ""
        chars = len(text.strip())
        tokens = text.split()
        num_tokens = sum(1 for t in tokens if any(c.isdigit() for c in t))
        numeric_density = num_tokens / max(1, len(tokens))

        lower = text.lower()
        has_invoice_cue = any(w in lower for w in ("invoice", "inv-", "bill to", "subtotal", "total"))
        has_receipt_cue = any(w in lower for w in ("receipt", "cashier", "pos", "change due", "thank you"))
        has_ledger_cue = ("row:" in lower and "table_headers:" in lower) or ("sheet:" in lower)
        has_currency = bool(re.search(r"(\$|€|£|৳|\bUSD\b|\bEUR\b|\bGBP\b|\bBDT\b)", text, re.I))

        ocr_conf = float(context.get("ocr_confidence", 1.0))
        grounding_ratio = float(context.get("grounding_ratio", 1.0))
        supplier_sim = float(context.get("supplier_similarity", 1.0))
        math_ok = context.get("math_ok", True)
        missing_fields = int(context.get("missing_fields", 0))
        match_status = str(context.get("match_status", ""))

        # Complexity / degradation probability via calibrated logistic transform
        degradation_logit = (
            -2.4
            + (0.72 - ocr_conf) * 5.0
            + (0.45 if chars < 80 else 0.0)
            + (0.55 if not (has_invoice_cue or has_ledger_cue or has_receipt_cue) else -0.4)
            + (0.35 if numeric_density < 0.05 else -0.25)
        )
        degraded_prob = _clamp_noul(1.0 / (1.0 + math.exp(-degradation_logit)))

        return {
            "chars": chars,
            "numeric_density": numeric_density,
            "has_invoice_cue": has_invoice_cue,
            "has_receipt_cue": has_receipt_cue,
            "has_ledger_cue": has_ledger_cue,
            "has_currency": has_currency,
            "ocr_conf": ocr_conf,
            "grounding_ratio": grounding_ratio,
            "supplier_sim": supplier_sim,
            "math_ok": bool(math_ok),
            "missing_fields": missing_fields,
            "match_status": match_status,
            "degraded_prob": degraded_prob,
        }

    def _score_rubric_probs(self, rating_float: float) -> tuple[float, dict[str, float]]:
        clamped = min(5.0, max(1.0, rating_float))
        score_int = int(round(clamped))
        raw = {str(i): math.exp(-1.3 * abs(i - clamped)) for i in range(1, 6)}
        return float(score_int), _normalize_probs(raw)

    def decide_sync(
        self,
        input_text: str,
        questions: dict[str, DecisionQuestionSpec],
        context: dict[str, Any] | None = None,
    ) -> tuple[dict[str, DecisionAnswerItem], int]:
        ctx = context or {}
        sig = self._compute_signals(input_text, ctx)
        answers: dict[str, DecisionAnswerItem] = {}

        for key, spec in questions.items():
            if key == "document_type" and spec.type == "choice":
                raw_scores = {
                    "invoice": 0.65 if sig["has_invoice_cue"] else 0.18,
                    "receipt": 0.55 if sig["has_receipt_cue"] and not sig["has_invoice_cue"] else 0.12,
                    "ledger_table": 0.72 if sig["has_ledger_cue"] else 0.08,
                    "cover_or_blank": 0.60 if sig["chars"] < 60 and sig["ocr_conf"] >= 0.7 else 0.05,
                    "unreadable": 0.78 if sig["ocr_conf"] < 0.45 or sig["chars"] < 15 else 0.04,
                }
                probs = _normalize_probs(raw_scores)
                best = max(probs, key=lambda k: probs[k])
                answers[key] = DecisionAnswerItem(
                    type="choice",
                    choice=best,
                    probabilities=probs,
                    confidence=probs[best],
                )
            elif key == "is_complex_or_degraded" and spec.type == "noul":
                p = sig["degraded_prob"]
                answers[key] = DecisionAnswerItem(
                    type="noul",
                    noul=p,
                    confidence=round(max(p, 1.0 - p), 4),
                )
            elif key == "starts_new_invoice" and spec.type == "noul":
                p = _clamp_noul(0.88 if sig["has_invoice_cue"] else 0.35)
                answers[key] = DecisionAnswerItem(
                    type="noul",
                    noul=p,
                    confidence=round(max(p, 1.0 - p), 4),
                )
            elif key == "quality_score" and spec.type == "score":
                rating = 1.0 + 3.2 * sig["ocr_conf"] + (0.6 if sig["has_currency"] else 0.0) + (0.4 if sig["chars"] > 120 else 0.0)
                score_val, probs = self._score_rubric_probs(rating)
                answers[key] = DecisionAnswerItem(
                    type="score",
                    score=score_val,
                    probabilities=probs,
                    confidence=probs[str(int(score_val))],
                )
            elif key == "requires_manual_review" and spec.type == "noul":
                risk_logit = (
                    -2.1
                    + (1.0 - sig["grounding_ratio"]) * 3.5
                    + (0.75 - sig["ocr_conf"]) * 3.2
                    + (1.8 if not sig["math_ok"] else -0.5)
                    + sig["missing_fields"] * 0.7
                )
                p = _clamp_noul(1.0 / (1.0 + math.exp(-risk_logit)))
                answers[key] = DecisionAnswerItem(
                    type="noul",
                    noul=p,
                    confidence=round(max(p, 1.0 - p), 4),
                )
            elif key == "has_math_or_grounding_risk" and spec.type == "noul":
                risk = 0.10
                if not sig["math_ok"]:
                    risk += 0.65
                risk += (1.0 - sig["grounding_ratio"]) * 0.6
                p = _clamp_noul(risk)
                answers[key] = DecisionAnswerItem(
                    type="noul",
                    noul=p,
                    confidence=round(max(p, 1.0 - p), 4),
                )
            elif key == "extraction_trust_score" and spec.type == "score":
                rating = (
                    1.5
                    + 1.8 * sig["grounding_ratio"]
                    + 1.2 * sig["ocr_conf"]
                    + (0.7 if sig["math_ok"] else -1.2)
                    - sig["missing_fields"] * 0.4
                )
                score_val, probs = self._score_rubric_probs(rating)
                answers[key] = DecisionAnswerItem(
                    type="score",
                    score=score_val,
                    probabilities=probs,
                    confidence=probs[str(int(score_val))],
                )
            elif key == "same_supplier_entity" and spec.type == "noul":
                p = _clamp_noul(sig["supplier_sim"])
                answers[key] = DecisionAnswerItem(
                    type="noul",
                    noul=p,
                    confidence=round(max(p, 1.0 - p), 4),
                )
            elif key == "discrepancy_root_cause" and spec.type == "choice":
                status = sig["match_status"]
                mapping = {
                    "EXACT_MATCH": "exact_or_benign",
                    "TAX_MISMATCH": "tax_or_rounding_delta",
                    "AMOUNT_MISMATCH": "amount_discrepancy",
                    "DATE_MISMATCH": "date_shift",
                    "SUPPLIER_MISMATCH": "supplier_alias_or_mismatch",
                    "LINE_ITEM_MISMATCH": "line_item_mismatch",
                    "DUPLICATE_CONFLICT": "duplicate_or_missing_record",
                    "MISSING_IN_TARGET": "duplicate_or_missing_record",
                    "MISSING_IN_SOURCE": "duplicate_or_missing_record",
                }
                primary = mapping.get(status, "ocr_or_formatting_drift")
                raw = {k: (0.76 if k == primary else 0.04) for k in _DISCREPANCY_CAUSE_CRITERIA}
                probs = _normalize_probs(raw)
                answers[key] = DecisionAnswerItem(
                    type="choice",
                    choice=primary,
                    probabilities=probs,
                    confidence=probs[primary],
                )
            else:
                # Generic calibrated fallback for custom questions
                if spec.type == "noul":
                    k_lower = key.lower()
                    if k_lower == "needs_review" or any(
                        tok in k_lower for tok in ("review", "risk", "escalat", "manual", "corrupt")
                    ):
                        risk_logit = (
                            -2.1
                            + (1.0 - sig["grounding_ratio"]) * 3.5
                            + (0.75 - sig["ocr_conf"]) * 3.2
                            + (1.8 if not sig["math_ok"] else -0.5)
                            + sig["missing_fields"] * 0.7
                            + (0.6 if sig["chars"] < 40 else 0.0)
                            + (0.5 if not (sig["has_invoice_cue"] or sig["has_ledger_cue"] or sig["has_receipt_cue"]) else -0.3)
                        )
                        p = _clamp_noul(1.0 / (1.0 + math.exp(-risk_logit)))
                    else:
                        p = _clamp_noul(0.5 + 0.3 * (sig["ocr_conf"] - 0.5))
                    answers[key] = DecisionAnswerItem(
                        type="noul",
                        noul=p,
                        confidence=round(max(p, 1.0 - p), 4),
                    )
                elif spec.type == "choice":
                    if isinstance(spec.criteria, dict):
                        choices = list(spec.criteria.keys())
                    elif isinstance(spec.criteria, list) and spec.criteria:
                        choices = [str(k) for k in spec.criteria]
                    else:
                        choices = ["yes", "no"]

                    choice_set = {c.lower() for c in choices}
                    if {"auto_approve", "manual_review", "escalate"}.issubset(choice_set):
                        escalate_score = (
                            0.78
                            if (sig["ocr_conf"] < 0.72 or sig["degraded_prob"] >= 0.6 or sig["chars"] < 40)
                            else 0.08
                        )
                        manual_score = (
                            0.74
                            if (
                                escalate_score < 0.5
                                and (
                                    not sig["math_ok"]
                                    or sig["missing_fields"] > 0
                                    or sig["grounding_ratio"] < 0.85
                                    or sig["ocr_conf"] < 0.88
                                    or not (sig["has_invoice_cue"] or sig["has_ledger_cue"] or sig["has_receipt_cue"])
                                )
                            )
                            else 0.14
                        )
                        auto_score = (
                            0.82
                            if (escalate_score < 0.5 and manual_score < 0.5)
                            else 0.06
                        )
                        score_map = {
                            "escalate": escalate_score,
                            "manual_review": manual_score,
                            "auto_approve": auto_score,
                        }
                        raw = {c: score_map.get(c.lower(), 0.05) for c in choices}
                    else:
                        raw = {
                            c: (0.6 if idx == 0 else 0.4 / max(1, len(choices) - 1))
                            for idx, c in enumerate(choices)
                        }
                    probs = _normalize_probs(raw)
                    best = max(probs, key=lambda k: probs[k])
                    answers[key] = DecisionAnswerItem(
                        type="choice",
                        choice=best,
                        probabilities=probs,
                        confidence=probs[best],
                    )
                else:
                    rating = 2.0 + 2.5 * sig["ocr_conf"]
                    score_val, probs = self._score_rubric_probs(rating)
                    answers[key] = DecisionAnswerItem(
                        type="score",
                        score=score_val,
                        probabilities=probs,
                        confidence=probs[str(int(score_val))],
                    )

        return answers, 0


class DecisionRouter:
    """Executes DECISION_FALLBACK_CHAIN (gemini-decision-1 -> ollama -> local-calibrated)."""

    def __init__(self, settings: Settings | None = None) -> None:
        self.cfg = settings or get_settings()
        self.local_provider = LocalCalibratedDecisionProvider()

    def _resolve_questions(self, request: DecideRequest) -> dict[str, DecisionQuestionSpec]:
        if request.questions:
            return request.questions
        preset = build_preset_questions(request.task)
        if preset:
            return preset
        return {
            "decision": DecisionQuestionSpec(
                type="noul",
                instructions="Evaluate whether the input satisfies the requested condition.",
            )
        }

    def decide_sync(self, request: DecideRequest) -> DecideResponse:
        questions = self._resolve_questions(request)
        chain = self.cfg.parsed_chain(self.cfg.decision_fallback_chain)
        if not chain:
            chain = ["gemini-decision-1", "ollama", "local-calibrated"]

        trail: list[str] = []
        for step in chain:
            if step in ("gemini-decision-1", "gemini"):
                if not self.cfg.gemini_api_key:
                    trail.append("gemini-decision-1:skipped(no_api_key)")
                    continue
                try:
                    provider = GeminiDecisionProvider(
                        api_key=self.cfg.gemini_api_key,
                        model_name=self.cfg.gemini_decision_model,
                    )
                    answers, out_tokens = provider.decide_sync(request.input_text, questions)
                    if answers:
                        trail.append("gemini-decision-1:ok")
                        return DecideResponse(
                            task=request.task,
                            provider="gemini-decision-1",
                            model=self.cfg.gemini_decision_model,
                            output_tokens=out_tokens,
                            fallback_trail=trail,
                            answers=answers,
                        )
                    trail.append("gemini-decision-1:empty_answers")
                except Exception as exc:
                    logger.warning("GeminiDecisionProvider failed: %s", exc)
                    trail.append(f"gemini-decision-1:{type(exc).__name__}")

            elif step == "ollama":
                try:
                    provider_ol = OllamaDecisionProvider(
                        base_url=self.cfg.ollama_base_url,
                        model_name=self.cfg.ollama_decision_model,
                    )
                    answers, out_tokens = provider_ol.decide_sync(request.input_text, questions)
                    if answers:
                        trail.append("ollama:ok")
                        return DecideResponse(
                            task=request.task,
                            provider="ollama",
                            model=self.cfg.ollama_decision_model,
                            output_tokens=out_tokens,
                            fallback_trail=trail,
                            answers=answers,
                        )
                    trail.append("ollama:empty_answers")
                except Exception as exc:
                    logger.warning("OllamaDecisionProvider failed: %s", exc)
                    trail.append(f"ollama:{type(exc).__name__}")

            elif step == "local-calibrated":
                answers, out_tokens = self.local_provider.decide_sync(
                    request.input_text,
                    questions,
                    context=request.context,
                )
                trail.append("local-calibrated:ok")
                return DecideResponse(
                    task=request.task,
                    provider="local-calibrated",
                    model=self.local_provider.model_name,
                    output_tokens=out_tokens,
                    fallback_trail=trail,
                    answers=answers,
                )

        # Guaranteed local-calibrated terminal fallback
        answers, out_tokens = self.local_provider.decide_sync(
            request.input_text,
            questions,
            context=request.context,
        )
        trail.append("local-calibrated:ok")
        return DecideResponse(
            task=request.task,
            provider="local-calibrated",
            model=self.local_provider.model_name,
            output_tokens=out_tokens,
            fallback_trail=trail,
            answers=answers,
        )

    async def decide(self, request: DecideRequest) -> DecideResponse:
        questions = self._resolve_questions(request)
        chain = self.cfg.parsed_chain(self.cfg.decision_fallback_chain)
        if not chain:
            chain = ["gemini-decision-1", "ollama", "local-calibrated"]

        trail: list[str] = []
        for step in chain:
            if step in ("gemini-decision-1", "gemini"):
                if not self.cfg.gemini_api_key:
                    trail.append("gemini-decision-1:skipped(no_api_key)")
                    continue
                try:
                    provider = GeminiDecisionProvider(
                        api_key=self.cfg.gemini_api_key,
                        model_name=self.cfg.gemini_decision_model,
                    )
                    answers, out_tokens = await asyncio.to_thread(
                        provider.decide_sync,
                        request.input_text,
                        questions,
                    )
                    if answers:
                        trail.append("gemini-decision-1:ok")
                        return DecideResponse(
                            task=request.task,
                            provider="gemini-decision-1",
                            model=self.cfg.gemini_decision_model,
                            output_tokens=out_tokens,
                            fallback_trail=trail,
                            answers=answers,
                        )
                    trail.append("gemini-decision-1:empty_answers")
                except Exception as exc:
                    logger.warning("GeminiDecisionProvider failed: %s", exc)
                    trail.append(f"gemini-decision-1:{type(exc).__name__}")

            elif step == "ollama":
                try:
                    provider_ol = OllamaDecisionProvider(
                        base_url=self.cfg.ollama_base_url,
                        model_name=self.cfg.ollama_decision_model,
                    )
                    answers, out_tokens = await provider_ol.decide_async(request.input_text, questions)
                    if answers:
                        trail.append("ollama:ok")
                        return DecideResponse(
                            task=request.task,
                            provider="ollama",
                            model=self.cfg.ollama_decision_model,
                            output_tokens=out_tokens,
                            fallback_trail=trail,
                            answers=answers,
                        )
                    trail.append("ollama:empty_answers")
                except Exception as exc:
                    logger.warning("OllamaDecisionProvider failed: %s", exc)
                    trail.append(f"ollama:{type(exc).__name__}")

            elif step == "local-calibrated":
                answers, out_tokens = self.local_provider.decide_sync(
                    request.input_text,
                    questions,
                    context=request.context,
                )
                trail.append("local-calibrated:ok")
                return DecideResponse(
                    task=request.task,
                    provider="local-calibrated",
                    model=self.local_provider.model_name,
                    output_tokens=out_tokens,
                    fallback_trail=trail,
                    answers=answers,
                )

        answers, out_tokens = self.local_provider.decide_sync(
            request.input_text,
            questions,
            context=request.context,
        )
        trail.append("local-calibrated:ok")
        return DecideResponse(
            task=request.task,
            provider="local-calibrated",
            model=self.local_provider.model_name,
            output_tokens=out_tokens,
            fallback_trail=trail,
            answers=answers,
        )

    async def triage_packet(self, pages: list[ExtractPageInput]) -> dict[str, Any]:
        """Stage (a): Document/page triage & escalation decision."""
        combined = "\n\n".join(p.raw_text for p in pages)
        min_ocr = min((p.ocr_confidence for p in pages), default=1.0)
        avg_ocr = sum(p.ocr_confidence for p in pages) / max(1, len(pages))

        resp = await self.decide(
            DecideRequest(
                task="page_triage",
                input_text=combined,
                context={"ocr_confidence": round(min_ocr, 4), "avg_ocr_confidence": round(avg_ocr, 4)},
            )
        )
        complex_ans = resp.answers.get("is_complex_or_degraded")
        complex_prob = float(complex_ans.noul) if complex_ans and complex_ans.noul is not None else 0.0
        escalate = (
            complex_prob >= self.cfg.decision_escalation_threshold
            or min_ocr < self.cfg.ocr_escalation_threshold
        )

        return {
            "provider": resp.provider,
            "model": resp.model,
            "output_tokens": resp.output_tokens,
            "fallback_trail": resp.fallback_trail,
            "escalated": escalate,
            "min_ocr_confidence": round(min_ocr, 4),
            "answers": {k: v.model_dump() for k, v in resp.answers.items()},
        }

    async def audit_extraction(
        self,
        record: ExtractedInvoice,
        pages: list[ExtractPageInput],
    ) -> dict[str, Any]:
        """Stage (b): Post-extraction audit & manual review triage."""
        grounded_count = sum(1 for p in record.field_provenance.values() if p.grounded)
        total_prov = max(1, len(record.field_provenance))
        grounding_ratio = grounded_count / total_prov if record.field_provenance else 1.0

        math_ok = True
        if record.subtotal is not None and record.tax is not None and record.total is not None:
            math_ok = abs((record.subtotal + record.tax) - record.total) <= self.cfg.default_arithmetic_tolerance

        missing_fields = sum(
            1
            for val in (record.invoice_number, record.invoice_date, record.supplier_name, record.total)
            if val is None
        )
        avg_ocr = sum(p.ocr_confidence for p in pages) / max(1, len(pages))
        summary_text = json.dumps(
            {
                "invoice_number": record.invoice_number,
                "invoice_date": record.invoice_date,
                "supplier_name": record.supplier_name,
                "subtotal": record.subtotal,
                "tax": record.tax,
                "total": record.total,
                "grounding_ratio": round(grounding_ratio, 4),
                "math_ok": math_ok,
            }
        )

        resp = await self.decide(
            DecideRequest(
                task="extraction_audit",
                input_text=summary_text,
                context={
                    "ocr_confidence": round(avg_ocr, 4),
                    "grounding_ratio": round(grounding_ratio, 4),
                    "math_ok": math_ok,
                    "missing_fields": missing_fields,
                },
            )
        )
        rev_ans = resp.answers.get("requires_manual_review")
        rev_prob = float(rev_ans.noul) if rev_ans and rev_ans.noul is not None else 0.0
        needs_manual_review = rev_prob >= 0.5 or not math_ok or record.avg_confidence < self.cfg.default_confidence_threshold

        return {
            "provider": resp.provider,
            "model": resp.model,
            "output_tokens": resp.output_tokens,
            "fallback_trail": resp.fallback_trail,
            "needs_manual_review": needs_manual_review,
            "answers": {k: v.model_dump() for k, v in resp.answers.items()},
        }

    def adjudicate_reconciliation(
        self,
        match_status: str,
        src: ReconcileRecordInput | None,
        tgt: ReconcileRecordInput | None,
        details: dict[str, Any],
    ) -> dict[str, Any]:
        """Stage (c): Reconciliation dispute adjudication for non-exact findings."""
        sup_sim = float(details.get("supplier_similarity", 1.0 if src and tgt else 0.0))
        payload_text = json.dumps(
            {
                "match_status": match_status,
                "source": src.model_dump() if src else None,
                "target": tgt.model_dump() if tgt else None,
                "details": details,
            },
            default=str,
        )
        resp = self.decide_sync(
            DecideRequest(
                task="reconciliation_adjudicate",
                input_text=payload_text,
                context={
                    "match_status": match_status,
                    "supplier_similarity": sup_sim,
                },
            )
        )
        same_sup = resp.answers.get("same_supplier_entity")
        root_cause = resp.answers.get("discrepancy_root_cause")
        return {
            "same_supplier_entity": same_sup.noul if same_sup else None,
            "discrepancy_root_cause": root_cause.choice if root_cause else None,
            "confidence": root_cause.confidence if root_cause else (same_sup.confidence if same_sup else 0.0),
            "provider": resp.provider,
            "model": resp.model,
            "output_tokens": resp.output_tokens,
            "fallback_trail": resp.fallback_trail,
        }
