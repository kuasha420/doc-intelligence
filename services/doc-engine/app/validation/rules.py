"""Deterministic invoice validation rules and duplicate detection."""

from __future__ import annotations

import hashlib
import math
from datetime import datetime
from difflib import SequenceMatcher
from typing import Any

from app.extraction.extractor import normalize_supplier_name
from app.schemas import (
    ValidateRecordInput,
    ValidateRequest,
    ValidateResponse,
    ValidationErrorItem,
    ValidationResultItem,
)

_VALID_CURRENCIES = {
    "USD", "EUR", "GBP", "BDT", "JPY", "CAD", "AUD", "INR",
    "CHF", "CNY", "SGD", "HKD", "NZD", "SEK", "NOK", "DKK",
    "AED", "SAR", "MYR", "THB", "KRW", "MXN", "BRL", "ZAR",
}


def _to_float(val: Any) -> tuple[float | None, bool]:
    """Return (parsed_float, is_valid_numeric)."""
    if val is None or val == "":
        return None, True
    if isinstance(val, bool):
        return None, False
    if isinstance(val, (int, float)):
        if math.isnan(val) or math.isinf(val):
            return None, False
        return float(val), True
    try:
        cleaned = str(val).replace(",", "").strip()
        f = float(cleaned)
        if math.isnan(f) or math.isinf(f):
            return None, False
        return f, True
    except ValueError:
        return None, False


def _is_valid_iso_date(val: str) -> bool:
    for fmt in ("%Y-%m-%d", "%Y/%m/%d"):
        try:
            datetime.strptime(val.strip(), fmt)
            return True
        except ValueError:
            continue
    return False


def _record_fingerprint(rec: ValidateRecordInput) -> tuple[str | None, str | None, str]:
    sup = rec.supplier_normalized or normalize_supplier_name(rec.supplier_name) or ""
    inv = (rec.invoice_number or "").strip().upper()
    tot, _ = _to_float(rec.total)
    dt = (rec.invoice_date or "").strip()
    content_str = f"{sup}|{inv}|{dt}|{tot:.2f}" if tot is not None else f"{sup}|{inv}|{dt}|"
    chash = hashlib.sha256(content_str.encode("utf-8")).hexdigest()[:16]
    return (sup or None), (inv or None), chash


def validate_records(request: ValidateRequest) -> ValidateResponse:
    """Validate all extracted records against deterministic business and arithmetic rules."""
    results: list[ValidationResultItem] = []
    tol = request.tolerance

    # Build seen index from existing_records
    seen_exact: set[tuple[str, str]] = set()
    seen_hashes: set[str] = set()
    seen_meta: list[tuple[str, str, float | None]] = []

    for ex in request.existing_records:
        sup, inv, chash = _record_fingerprint(ex)
        if sup and inv:
            seen_exact.add((sup, inv))
        seen_hashes.add(chash)
        tot, _ = _to_float(ex.total)
        if sup and ex.invoice_date:
            seen_meta.append((sup, ex.invoice_date, tot))

    for rec in request.records:
        errors: list[ValidationErrorItem] = []

        # 1. Required fields
        required_map = {
            "invoice_number": rec.invoice_number,
            "invoice_date": rec.invoice_date,
            "supplier_name": rec.supplier_name,
            "total": rec.total,
            "currency": rec.currency,
        }
        for fname, fval in required_map.items():
            if fval is None or (isinstance(fval, str) and not fval.strip()):
                errors.append(
                    ValidationErrorItem(
                        rule_code="MISSING_REQUIRED_FIELD",
                        severity="error",
                        field_name=fname,
                        message=f"Required field '{fname}' is missing",
                    )
                )

        # 2. Date validation
        if rec.invoice_date is not None and rec.invoice_date.strip():
            if not _is_valid_iso_date(rec.invoice_date):
                errors.append(
                    ValidationErrorItem(
                        rule_code="INVALID_DATE",
                        severity="error",
                        field_name="invoice_date",
                        message=f"Invalid invoice_date format: '{rec.invoice_date}' (expected YYYY-MM-DD)",
                        expected_value="YYYY-MM-DD",
                        actual_value=rec.invoice_date,
                    )
                )

        # 3. Currency validation
        if rec.currency is not None and rec.currency.strip():
            cur = rec.currency.strip().upper()
            if len(cur) != 3 or cur not in _VALID_CURRENCIES:
                errors.append(
                    ValidationErrorItem(
                        rule_code="INVALID_CURRENCY",
                        severity="error",
                        field_name="currency",
                        message=f"Unrecognized ISO-4217 currency code: '{rec.currency}'",
                        actual_value=rec.currency,
                    )
                )

        # 4. Numeric & negative checks
        subtotal, sub_ok = _to_float(rec.subtotal)
        tax, tax_ok = _to_float(rec.tax)
        total, tot_ok = _to_float(rec.total)

        for fname, raw_v, parsed_v, ok in [
            ("subtotal", rec.subtotal, subtotal, sub_ok),
            ("tax", rec.tax, tax, tax_ok),
            ("total", rec.total, total, tot_ok),
        ]:
            if not ok:
                errors.append(
                    ValidationErrorItem(
                        rule_code="INVALID_NUMERIC",
                        severity="error",
                        field_name=fname,
                        message=f"Field '{fname}' is not a valid number: '{raw_v}'",
                        actual_value=str(raw_v),
                    )
                )
            elif parsed_v is not None and parsed_v < 0:
                errors.append(
                    ValidationErrorItem(
                        rule_code="NEGATIVE_VALUE",
                        severity="error",
                        field_name=fname,
                        message=f"Field '{fname}' has negative value ({parsed_v})",
                        expected_value=">= 0",
                        actual_value=f"{parsed_v:.2f}",
                    )
                )

        # 5. Line item arithmetic: qty * unit_price == amount
        line_sum = 0.0
        has_line_amounts = False
        for idx, item in enumerate(rec.line_items):
            qty, qty_ok = _to_float(item.get("quantity"))
            up, up_ok = _to_float(item.get("unit_price"))
            amt, amt_ok = _to_float(item.get("amount"))

            if not (qty_ok and up_ok and amt_ok):
                errors.append(
                    ValidationErrorItem(
                        rule_code="INVALID_NUMERIC",
                        severity="error",
                        field_name=f"line_items[{idx}]",
                        message=f"Line item {idx} contains non-numeric quantity/unit_price/amount",
                    )
                )
                continue

            if any(v is not None and v < 0 for v in (qty, up, amt)):
                errors.append(
                    ValidationErrorItem(
                        rule_code="NEGATIVE_VALUE",
                        severity="error",
                        field_name=f"line_items[{idx}]",
                        message=f"Line item {idx} contains negative value",
                    )
                )

            if amt is not None:
                has_line_amounts = True
                line_sum += amt

            if qty is not None and up is not None and amt is not None:
                expected_amt = round(qty * up, 2)
                if abs(expected_amt - amt) > tol:
                    errors.append(
                        ValidationErrorItem(
                            rule_code="LINE_ITEM_ARITHMETIC_MISMATCH",
                            severity="error",
                            field_name=f"line_items[{idx}].amount",
                            message=f"quantity ({qty}) * unit_price ({up:.2f}) != amount ({amt:.2f})",
                            expected_value=f"{expected_amt:.2f}",
                            actual_value=f"{amt:.2f}",
                        )
                    )

        # 6. sum(line_items) == subtotal
        if has_line_amounts and subtotal is not None:
            if abs(line_sum - subtotal) > tol:
                errors.append(
                    ValidationErrorItem(
                        rule_code="SUBTOTAL_MISMATCH",
                        severity="error",
                        field_name="subtotal",
                        message=f"sum(line_items) ({line_sum:.2f}) != subtotal ({subtotal:.2f})",
                        expected_value=f"{line_sum:.2f}",
                        actual_value=f"{subtotal:.2f}",
                    )
                )

        # 7. subtotal + tax == total
        if subtotal is not None and total is not None:
            effective_tax = tax if tax is not None else 0.0
            expected_total = round(subtotal + effective_tax, 2)
            if abs(expected_total - total) > tol:
                errors.append(
                    ValidationErrorItem(
                        rule_code="TOTAL_MISMATCH",
                        severity="error",
                        field_name="total",
                        message=f"subtotal ({subtotal:.2f}) + tax ({effective_tax:.2f}) != total ({total:.2f})",
                        expected_value=f"{expected_total:.2f}",
                        actual_value=f"{total:.2f}",
                    )
                )

        # 8. Duplicate detection (exact + fuzzy/content-hash)
        sup, inv, chash = _record_fingerprint(rec)
        if sup and inv and (sup, inv) in seen_exact:
            errors.append(
                ValidationErrorItem(
                    rule_code="DUPLICATE_INVOICE",
                    severity="error",
                    field_name="invoice_number",
                    message=f"Duplicate invoice detected for supplier '{sup}' and invoice '{inv}'",
                    actual_value=inv,
                )
            )
        elif chash in seen_hashes and (sup or inv):
            errors.append(
                ValidationErrorItem(
                    rule_code="DUPLICATE_INVOICE",
                    severity="warning",
                    field_name="invoice_number",
                    message="Potential duplicate invoice detected via content hash",
                )
            )
        elif sup and rec.invoice_date and total is not None:
            for prev_sup, prev_dt, prev_tot in seen_meta:
                if (
                    prev_dt == rec.invoice_date
                    and prev_tot is not None
                    and abs(prev_tot - total) <= tol
                    and SequenceMatcher(None, sup, prev_sup).ratio() >= 0.85
                ):
                    errors.append(
                        ValidationErrorItem(
                            rule_code="DUPLICATE_INVOICE",
                            severity="warning",
                            field_name="supplier_name",
                            message=f"Fuzzy duplicate detected: supplier '{sup}' matches '{prev_sup}' on {prev_dt} for {total:.2f}",
                        )
                    )
                    break

        if sup and inv:
            seen_exact.add((sup, inv))
        seen_hashes.add(chash)
        if sup and rec.invoice_date:
            seen_meta.append((sup, rec.invoice_date, total))

        # 9. Confidence threshold check
        if rec.avg_confidence is not None and rec.avg_confidence < request.confidence_threshold:
            errors.append(
                ValidationErrorItem(
                    rule_code="LOW_CONFIDENCE",
                    severity="warning",
                    field_name="avg_confidence",
                    message=f"Extraction confidence ({rec.avg_confidence:.2f}) is below threshold ({request.confidence_threshold:.2f})",
                    expected_value=f">= {request.confidence_threshold:.2f}",
                    actual_value=f"{rec.avg_confidence:.2f}",
                )
            )

        has_error = any(e.severity == "error" for e in errors)
        needs_review = len(errors) > 0
        results.append(
            ValidationResultItem(
                record_index=rec.record_index,
                is_valid=not has_error,
                needs_manual_review=needs_review,
                errors=errors,
            )
        )

    return ValidateResponse(document_id=request.document_id, results=results)
