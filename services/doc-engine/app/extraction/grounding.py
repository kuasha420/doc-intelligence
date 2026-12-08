"""Anti-hallucination grounding verifier for extracted invoice fields."""

from __future__ import annotations

import re
from datetime import datetime

from app.schemas import ExtractedInvoice, ExtractPageInput, FieldProvenance

_CURRENCY_SYMBOLS: dict[str, tuple[str, ...]] = {
    "USD": ("usd", "$", "us$"),
    "EUR": ("eur", "€"),
    "GBP": ("gbp", "£"),
    "BDT": ("bdt", "৳", "tk"),
    "JPY": ("jpy", "¥"),
    "CAD": ("cad", "c$"),
    "AUD": ("aud", "a$"),
    "INR": ("inr", "₹", "rs"),
}


def _find_text_snippet(needle: str, pages: list[ExtractPageInput]) -> tuple[bool, str | None, int | None]:
    if not needle or not needle.strip():
        return False, None, None
    clean = needle.strip()
    lower_needle = clean.lower()

    for page in pages:
        idx = page.raw_text.lower().find(lower_needle)
        if idx != -1:
            start = max(0, idx - 25)
            end = min(len(page.raw_text), idx + len(clean) + 25)
            snippet = page.raw_text[start:end].replace("\n", " ").strip()
            return True, snippet, page.page_number

    # Token-level fallback for names with minor punctuation/whitespace differences
    tokens = [t for t in re.split(r"[\s,.;:]+", lower_needle) if len(t) >= 3]
    if tokens:
        for page in pages:
            low_page = page.raw_text.lower()
            matched = sum(1 for t in tokens if t in low_page)
            if matched == len(tokens) or (len(tokens) >= 2 and matched >= len(tokens) - 1):
                first_idx = low_page.find(tokens[0])
                start = max(0, first_idx - 20)
                end = min(len(page.raw_text), first_idx + 60)
                snippet = page.raw_text[start:end].replace("\n", " ").strip()
                return True, snippet, page.page_number

    return False, None, None


def _find_numeric_snippet(value: float, pages: list[ExtractPageInput]) -> tuple[bool, str | None, int | None]:
    candidates = {
        f"{value:.2f}",
        f"{value:,.2f}",
        f"{value:.4f}".rstrip("0").rstrip("."),
        f"{value:,.4f}".rstrip("0").rstrip("."),
    }
    if float(value).is_integer():
        iv = int(value)
        candidates.add(str(iv))
        candidates.add(f"{iv:,}")

    for page in pages:
        for cand in candidates:
            idx = page.raw_text.find(cand)
            if idx != -1:
                start = max(0, idx - 20)
                end = min(len(page.raw_text), idx + len(cand) + 20)
                return True, page.raw_text[start:end].replace("\n", " ").strip(), page.page_number
    return False, None, None


def _find_date_snippet(iso_date: str, pages: list[ExtractPageInput]) -> tuple[bool, str | None, int | None]:
    ok, snippet, pnum = _find_text_snippet(iso_date, pages)
    if ok:
        return ok, snippet, pnum

    try:
        dt = datetime.strptime(iso_date, "%Y-%m-%d")
    except ValueError:
        return False, None, None

    variants = [
        dt.strftime("%d/%m/%Y"),
        dt.strftime("%m/%d/%Y"),
        dt.strftime("%d-%m-%Y"),
        dt.strftime("%m-%d-%Y"),
        dt.strftime("%b %d, %Y"),
        dt.strftime("%B %d, %Y"),
        dt.strftime("%d %b %Y"),
        dt.strftime("%d %B %Y"),
        f"{dt.day}/{dt.month}/{dt.year}",
        f"{dt.month}/{dt.day}/{dt.year}",
    ]
    for var in variants:
        ok, snippet, pnum = _find_text_snippet(var, pages)
        if ok:
            return ok, snippet, pnum

    return False, None, None


def _find_currency_snippet(currency: str, pages: list[ExtractPageInput]) -> tuple[bool, str | None, int | None]:
    code = currency.upper().strip()
    tokens = _CURRENCY_SYMBOLS.get(code, (code.lower(),))
    for page in pages:
        low = page.raw_text.lower()
        for tok in tokens:
            idx = low.find(tok)
            if idx != -1:
                start = max(0, idx - 15)
                end = min(len(page.raw_text), idx + len(tok) + 15)
                return True, page.raw_text[start:end].replace("\n", " ").strip(), page.page_number
    return False, None, None


def verify_grounding(
    record: ExtractedInvoice,
    pages: list[ExtractPageInput],
    strict: bool = False,
) -> ExtractedInvoice:
    """Verify extracted fields against verbatim source text; flag or null ungrounded fields."""
    provenance: dict[str, FieldProvenance] = {}
    ungrounded: list[str] = []

    scalar_checks: list[tuple[str, object, str]] = [
        ("invoice_number", record.invoice_number, "text"),
        ("invoice_date", record.invoice_date, "date"),
        ("supplier_name", record.supplier_name, "text"),
        ("customer_name", record.customer_name, "text"),
        ("currency", record.currency, "currency"),
        ("subtotal", record.subtotal, "numeric"),
        ("tax", record.tax, "numeric"),
        ("total", record.total, "numeric"),
    ]

    for field_name, val, kind in scalar_checks:
        if val is None:
            continue
        if kind == "text":
            ok, snippet, pnum = _find_text_snippet(str(val), pages)
        elif kind == "date":
            ok, snippet, pnum = _find_date_snippet(str(val), pages)
        elif kind == "currency":
            ok, snippet, pnum = _find_currency_snippet(str(val), pages)
        else:
            ok, snippet, pnum = _find_numeric_snippet(float(val), pages)

        provenance[field_name] = FieldProvenance(
            field_name=field_name,
            grounded=ok,
            source_snippet=snippet,
            page_number=pnum,
        )
        if not ok:
            ungrounded.append(field_name)
            if strict:
                setattr(record, field_name, None)

    # Verify line items
    grounded_items = []
    for idx, item in enumerate(record.line_items):
        desc_ok, _, _ = _find_text_snippet(item.description, pages)
        amt_ok = True
        if item.amount is not None:
            amt_ok, _, _ = _find_numeric_snippet(float(item.amount), pages)
        item_ok = desc_ok and amt_ok
        if not item_ok:
            ungrounded.append(f"line_items[{idx}]")
            if strict:
                continue
        grounded_items.append(item)

    if strict:
        record.line_items = grounded_items

    record.field_provenance = provenance
    raw = dict(record.raw_extraction or {})
    if ungrounded:
        raw["grounding_flags"] = ["UNGROUNDED_FIELD" for _ in ungrounded]
        raw["ungrounded_fields"] = ungrounded
    else:
        raw["grounding_flags"] = []
        raw["ungrounded_fields"] = []
    record.raw_extraction = raw
    return record
