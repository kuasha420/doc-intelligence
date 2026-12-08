"""Tests for validation rules and cross-verification reconciliation engine."""

from __future__ import annotations

from app.schemas import (
    ReconcileRecordInput,
    ReconcileRequest,
    ReconcileTolerances,
    ValidateRecordInput,
    ValidateRequest,
)
from app.validation import reconcile_records, validate_records


def test_validation_valid_invoice() -> None:
    req = ValidateRequest(
        document_id="doc-1",
        records=[
            ValidateRecordInput(
                record_index=0,
                invoice_number="INV-1001",
                invoice_date="2026-11-15",
                supplier_name="Acme Supplies Ltd.",
                currency="USD",
                subtotal=1000.0,
                tax=100.0,
                total=1100.0,
                line_items=[{"description": "Compute", "quantity": 10, "unit_price": 100.0, "amount": 1000.0}],
                avg_confidence=0.98,
            )
        ],
    )
    res = validate_records(req)
    assert res.results[0].is_valid is True
    assert res.results[0].needs_manual_review is False
    assert res.results[0].errors == []


def test_validation_catches_arithmetic_missing_and_duplicates() -> None:
    req = ValidateRequest(
        document_id="doc-2",
        confidence_threshold=0.80,
        existing_records=[
            ValidateRecordInput(
                invoice_number="INV-1001",
                invoice_date="2026-11-15",
                supplier_name="Acme Supplies Ltd.",
                total=1100.0,
            )
        ],
        records=[
            ValidateRecordInput(
                record_index=0,
                invoice_number="INV-1001",
                invoice_date="bad-date",
                supplier_name="Acme Supplies Inc.",
                currency="XYZ",
                subtotal=900.0,
                tax=-10.0,
                total=1200.0,
                line_items=[{"description": "Item", "quantity": 2, "unit_price": 100.0, "amount": 250.0}],
                avg_confidence=0.60,
            )
        ],
    )
    res = validate_records(req)
    r = res.results[0]
    assert r.is_valid is False
    assert r.needs_manual_review is True
    codes = {e.rule_code for e in r.errors}
    assert "INVALID_DATE" in codes
    assert "INVALID_CURRENCY" in codes
    assert "NEGATIVE_VALUE" in codes
    assert "LINE_ITEM_ARITHMETIC_MISMATCH" in codes
    assert "SUBTOTAL_MISMATCH" in codes
    assert "TOTAL_MISMATCH" in codes
    assert "DUPLICATE_INVOICE" in codes
    assert "LOW_CONFIDENCE" in codes


def test_reconciliation_all_statuses() -> None:
    req = ReconcileRequest(
        mode="PDF_VS_EXCEL",
        tolerances=ReconcileTolerances(amount_abs=0.02, date_days=5, supplier_fuzzy_threshold=0.75),
        source_records=[
            ReconcileRecordInput(
                id="s1",
                invoice_number="INV-1",
                invoice_date="2026-11-15",
                supplier_name="Acme Supplies Ltd.",
                total=100.0,
                tax=10.0,
            ),
            ReconcileRecordInput(
                id="s2",
                invoice_number="INV-2",
                invoice_date="2026-11-15",
                supplier_name="Beta Corp",
                total=200.0,
                tax=20.0,
            ),
            ReconcileRecordInput(
                id="s3",
                invoice_number="INV-3",
                invoice_date="2026-11-15",
                supplier_name="Gamma LLC",
                total=300.0,
                tax=30.0,
            ),
            ReconcileRecordInput(
                id="s4",
                invoice_number="INV-4",
                invoice_date="2026-11-01",
                supplier_name="Delta Co",
                total=400.0,
            ),
            ReconcileRecordInput(
                id="s5",
                invoice_number="INV-5",
                invoice_date="2026-11-15",
                supplier_name="Epsilon Ltd",
                total=500.0,
            ),
            ReconcileRecordInput(
                id="s6",
                invoice_number="INV-6",
                invoice_date="2026-11-15",
                supplier_name="Zeta Ltd",
                total=600.0,
                line_items=[{"description": "A", "amount": 600.0}],
            ),
            ReconcileRecordInput(
                id="s7",
                invoice_number="INV-7",
                invoice_date="2026-11-15",
                supplier_name="Only Source",
                total=700.0,
            ),
            ReconcileRecordInput(
                id="s8a",
                invoice_number="INV-DUP",
                supplier_name="Dup Co",
                total=50.0,
            ),
            ReconcileRecordInput(
                id="s8b",
                invoice_number="INV-DUP",
                supplier_name="Dup Co",
                total=50.0,
            ),
        ],
        target_records=[
            ReconcileRecordInput(
                id="t1",
                invoice_number="INV-1",
                invoice_date="2026-11-16",
                supplier_normalized="acme supplies",
                total=100.0,
                tax=10.0,
            ),
            ReconcileRecordInput(
                id="t2",
                invoice_number="INV-2",
                invoice_date="2026-11-15",
                supplier_normalized="beta",
                total=250.0,
                tax=20.0,
            ),
            ReconcileRecordInput(
                id="t3",
                invoice_number="INV-3",
                invoice_date="2026-11-15",
                supplier_normalized="gamma",
                total=300.0,
                tax=45.0,
            ),
            ReconcileRecordInput(
                id="t4",
                invoice_number="INV-4",
                invoice_date="2026-11-25",
                supplier_normalized="delta",
                total=400.0,
            ),
            ReconcileRecordInput(
                id="t5",
                invoice_number="INV-5",
                invoice_date="2026-11-15",
                supplier_normalized="completely different vendor",
                total=500.0,
            ),
            ReconcileRecordInput(
                id="t6",
                invoice_number="INV-6",
                invoice_date="2026-11-15",
                supplier_normalized="zeta",
                total=600.0,
                line_items=[{"description": "A", "amount": 550.0}],
            ),
            ReconcileRecordInput(
                id="t9",
                invoice_number="INV-9",
                invoice_date="2026-11-15",
                supplier_normalized="only target",
                total=900.0,
            ),
        ],
    )

    resp = reconcile_records(req)
    statuses = {f.match_status for f in resp.findings}
    assert "EXACT_MATCH" in statuses
    assert "AMOUNT_MISMATCH" in statuses
    assert "TAX_MISMATCH" in statuses
    assert "DATE_MISMATCH" in statuses
    assert "SUPPLIER_MISMATCH" in statuses
    assert "LINE_ITEM_MISMATCH" in statuses
    assert "MISSING_IN_TARGET" in statuses
    assert "MISSING_IN_SOURCE" in statuses
    assert "DUPLICATE_CONFLICT" in statuses
    assert resp.summary.matched_count == 1
    assert resp.summary.missing_in_target_count == 1
    assert resp.summary.missing_in_source_count == 1
