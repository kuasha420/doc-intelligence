"""Cross-verification reconciliation engine for PDF_VS_PDF and PDF_VS_EXCEL."""

from __future__ import annotations

from collections import Counter
from datetime import datetime
from difflib import SequenceMatcher
from typing import Any

from app.config import Settings
from app.decisions import DecisionRouter
from app.extraction.extractor import normalize_supplier_name
from app.schemas import (
    ReconcileFinding,
    ReconcileRecordInput,
    ReconcileRequest,
    ReconcileResponse,
    ReconcileSummary,
    ReconcileTolerances,
)


def _norm_inv(val: str | None) -> str:
    if not val:
        return ""
    return "".join(ch for ch in val.strip().upper() if ch.isalnum() or ch in "-/")


def _norm_sup(rec: ReconcileRecordInput) -> str:
    if rec.supplier_normalized:
        return rec.supplier_normalized.strip().lower()
    return normalize_supplier_name(rec.supplier_name) or ""


def _parse_date(val: str | None) -> datetime | None:
    if not val:
        return None
    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%d/%m/%Y", "%m/%d/%Y"):
        try:
            return datetime.strptime(val.strip(), fmt)
        except ValueError:
            continue
    return None


def _supplier_similarity(a: str, b: str) -> float:
    if not a and not b:
        return 1.0
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    return SequenceMatcher(None, a, b).ratio()


def _compare_line_items(
    src_items: list[dict[str, Any]],
    tgt_items: list[dict[str, Any]],
    amount_tol: float,
) -> dict[str, Any] | None:
    if not src_items or not tgt_items:
        return None
    if len(src_items) != len(tgt_items):
        return {
            "line_item_count_source": len(src_items),
            "line_item_count_target": len(tgt_items),
        }

    diffs = []
    for idx, (s_it, t_it) in enumerate(zip(src_items, tgt_items)):
        s_amt = s_it.get("amount")
        t_amt = t_it.get("amount")
        if s_amt is not None and t_amt is not None:
            if abs(float(s_amt) - float(t_amt)) > amount_tol:
                diffs.append(
                    {
                        "index": idx,
                        "source_amount": float(s_amt),
                        "target_amount": float(t_amt),
                    }
                )
    if diffs:
        return {"line_item_diffs": diffs}
    return None


def _evaluate_pair(
    src: ReconcileRecordInput,
    tgt: ReconcileRecordInput,
    tol: ReconcileTolerances,
) -> tuple[str, float, dict[str, Any]]:
    details: dict[str, Any] = {}

    # Supplier check
    s_sup = _norm_sup(src)
    t_sup = _norm_sup(tgt)
    sup_sim = _supplier_similarity(s_sup, t_sup)
    if s_sup and t_sup and sup_sim < tol.supplier_fuzzy_threshold:
        details["supplier_source"] = s_sup
        details["supplier_target"] = t_sup
        details["supplier_similarity"] = round(sup_sim, 4)
        return "SUPPLIER_MISMATCH", round(sup_sim, 4), details

    # Tax check
    if src.tax is not None and tgt.tax is not None:
        tax_delta = abs(src.tax - tgt.tax)
        if tax_delta > tol.amount_abs:
            details["tax_source"] = src.tax
            details["tax_target"] = tgt.tax
            details["tax_delta"] = round(tax_delta, 4)
            return "TAX_MISMATCH", 0.7, details

    # Total / Subtotal amount check
    if src.total is not None and tgt.total is not None:
        tot_delta = abs(src.total - tgt.total)
        if tot_delta > tol.amount_abs:
            details["total_source"] = src.total
            details["total_target"] = tgt.total
            details["total_delta"] = round(tot_delta, 4)
            return "AMOUNT_MISMATCH", 0.65, details
    elif src.subtotal is not None and tgt.subtotal is not None:
        sub_delta = abs(src.subtotal - tgt.subtotal)
        if sub_delta > tol.amount_abs:
            details["subtotal_source"] = src.subtotal
            details["subtotal_target"] = tgt.subtotal
            details["subtotal_delta"] = round(sub_delta, 4)
            return "AMOUNT_MISMATCH", 0.65, details

    # Date check
    s_dt = _parse_date(src.invoice_date)
    t_dt = _parse_date(tgt.invoice_date)
    if s_dt and t_dt:
        days_diff = abs((s_dt - t_dt).days)
        if days_diff > tol.date_days:
            details["date_source"] = src.invoice_date
            details["date_target"] = tgt.invoice_date
            details["date_delta_days"] = days_diff
            return "DATE_MISMATCH", 0.75, details

    # Line item check
    li_diff = _compare_line_items(src.line_items, tgt.line_items, tol.amount_abs)
    if li_diff is not None:
        details.update(li_diff)
        return "LINE_ITEM_MISMATCH", 0.8, details

    conf = round(min(1.0, 0.85 + 0.15 * sup_sim), 4)
    return "EXACT_MATCH", conf, details


def reconcile_records(
    request: ReconcileRequest,
    settings: Settings | None = None,
    decision_router: DecisionRouter | None = None,
) -> ReconcileResponse:
    """Reconcile source records against target records across PDF_VS_PDF / PDF_VS_EXCEL."""
    tol = request.tolerances
    router = decision_router or DecisionRouter(settings=settings)
    findings: list[ReconcileFinding] = []

    src_inv_counts = Counter(_norm_inv(r.invoice_number) for r in request.source_records if _norm_inv(r.invoice_number))
    tgt_inv_counts = Counter(_norm_inv(r.invoice_number) for r in request.target_records if _norm_inv(r.invoice_number))

    matched_target_ids: set[str] = set()

    for src in request.source_records:
        s_inv = _norm_inv(src.invoice_number)
        s_sup = _norm_sup(src)

        if s_inv and (src_inv_counts[s_inv] > 1 or tgt_inv_counts[s_inv] > 1):
            # Check if duplicate invoice numbers exist for the same supplier or conflicting targets
            tgt_cands = [t for t in request.target_records if _norm_inv(t.invoice_number) == s_inv]
            for t in tgt_cands:
                matched_target_ids.add(t.id)
            dup_details: dict[str, Any] = {
                "invoice_number": src.invoice_number,
                "source_occurrences": src_inv_counts[s_inv],
                "target_occurrences": tgt_inv_counts[s_inv],
            }
            dup_details["decision_adjudication"] = router.adjudicate_reconciliation(
                "DUPLICATE_CONFLICT",
                src,
                tgt_cands[0] if tgt_cands else None,
                dup_details,
            )
            findings.append(
                ReconcileFinding(
                    source_record_id=src.id,
                    target_record_id=tgt_cands[0].id if tgt_cands else None,
                    match_status="DUPLICATE_CONFLICT",
                    match_confidence=0.5,
                    discrepancy_details=dup_details,
                )
            )
            continue

        # 1. Exact invoice_number match
        best_target: ReconcileRecordInput | None = None
        if s_inv:
            for tgt in request.target_records:
                if tgt.id in matched_target_ids:
                    continue
                if _norm_inv(tgt.invoice_number) == s_inv:
                    best_target = tgt
                    break

        # 2. Fallback: fuzzy supplier + matching total within tolerance
        if best_target is None and s_sup and src.total is not None:
            best_score = 0.0
            for tgt in request.target_records:
                if tgt.id in matched_target_ids:
                    continue
                if tgt.total is not None and abs(src.total - tgt.total) <= tol.amount_abs:
                    sim = _supplier_similarity(s_sup, _norm_sup(tgt))
                    if sim >= tol.supplier_fuzzy_threshold and sim > best_score:
                        best_score = sim
                        best_target = tgt

        if best_target is None:
            miss_tgt_details: dict[str, Any] = {"invoice_number": src.invoice_number}
            miss_tgt_details["decision_adjudication"] = router.adjudicate_reconciliation(
                "MISSING_IN_TARGET",
                src,
                None,
                miss_tgt_details,
            )
            findings.append(
                ReconcileFinding(
                    source_record_id=src.id,
                    target_record_id=None,
                    match_status="MISSING_IN_TARGET",
                    match_confidence=0.0,
                    discrepancy_details=miss_tgt_details,
                )
            )
            continue

        matched_target_ids.add(best_target.id)
        status, conf, details = _evaluate_pair(src, best_target, tol)
        if status != "EXACT_MATCH":
            details["decision_adjudication"] = router.adjudicate_reconciliation(
                status,
                src,
                best_target,
                details,
            )
        findings.append(
            ReconcileFinding(
                source_record_id=src.id,
                target_record_id=best_target.id,
                match_status=status,
                match_confidence=conf,
                discrepancy_details=details,
            )
        )

    for tgt in request.target_records:
        if tgt.id not in matched_target_ids:
            miss_src_details: dict[str, Any] = {"invoice_number": tgt.invoice_number}
            miss_src_details["decision_adjudication"] = router.adjudicate_reconciliation(
                "MISSING_IN_SOURCE",
                None,
                tgt,
                miss_src_details,
            )
            findings.append(
                ReconcileFinding(
                    source_record_id=None,
                    target_record_id=tgt.id,
                    match_status="MISSING_IN_SOURCE",
                    match_confidence=0.0,
                    discrepancy_details=miss_src_details,
                )
            )

    matched_count = sum(1 for f in findings if f.match_status == "EXACT_MATCH")
    missing_target = sum(1 for f in findings if f.match_status == "MISSING_IN_TARGET")
    missing_source = sum(1 for f in findings if f.match_status == "MISSING_IN_SOURCE")
    mismatch_count = len(findings) - matched_count - missing_target - missing_source

    return ReconcileResponse(
        summary=ReconcileSummary(
            total_checked=len(findings),
            matched_count=matched_count,
            mismatch_count=mismatch_count,
            missing_in_target_count=missing_target,
            missing_in_source_count=missing_source,
        ),
        findings=findings,
    )
