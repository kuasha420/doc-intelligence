#!/usr/bin/env python3
"""End-to-end benchmark & evaluation runner for doc-engine.

Evaluates:
- Field-level exact & normalized accuracy
- Line-item precision / recall / F1
- Hallucination rate on intentionally null ground-truth fields
- Decision triage accuracy, output_tokens (0), and latency
- Validation rule precision & recall
- Cross-verification (PDF<->PDF & PDF<->Excel) discrepancy detection F1
- Processing latency (p50, p95, mean per doc category)
- 1,000-page PDF stress benchmark (total time, pages/sec, peak RSS MB, segmented invoice count)
- Overall document success rate & corrupted-document graceful failure rate
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import statistics
import sys
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

# Ensure services/doc-engine is importable when run via `uv run --project services/doc-engine`
REPO_ROOT = Path(__file__).resolve().parent.parent
DOC_ENGINE_DIR = REPO_ROOT / "services" / "doc-engine"
if str(DOC_ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(DOC_ENGINE_DIR))

from fastapi.testclient import TestClient  # noqa: E402
from app.config import get_settings  # noqa: E402
from app.main import app  # noqa: E402

FIELDS = [
    "invoice_number",
    "invoice_date",
    "supplier_name",
    "customer_name",
    "subtotal",
    "tax",
    "total",
    "currency",
]

NUMERIC_FIELDS = {"subtotal", "tax", "total"}


def _get_peak_rss_mb() -> float:
    """Read VmHWM (peak resident set size) from /proc/self/status in MB."""
    status_path = Path("/proc/self/status")
    if status_path.exists():
        for line in status_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.startswith("VmHWM:"):
                parts = line.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    return round(int(parts[1]) / 1024.0, 2)
    return 0.0


def _norm_str(val: Any) -> str:
    if val is None:
        return ""
    s = str(val).strip().lower()
    s = re.sub(r"\s+", " ", s)
    s = re.sub(r"[^a-z0-9.\- ]", "", s)
    return s.strip()


def _field_match(field: str, pred: Any, gt: Any) -> tuple[bool, bool]:
    """Return (exact_match, normalized_match)."""
    if gt is None and pred is None:
        return True, True
    if gt is None or pred is None:
        return False, False
    if field in NUMERIC_FIELDS:
        try:
            p_num = float(pred)
            g_num = float(gt)
            exact = abs(p_num - g_num) < 1e-4
            norm = abs(p_num - g_num) <= 0.05
            return exact, norm
        except (TypeError, ValueError):
            return False, False
    exact = str(pred).strip() == str(gt).strip()
    norm = _norm_str(pred) == _norm_str(gt)
    return exact, norm


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    k = (len(ordered) - 1) * (pct / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return round(ordered[int(k)], 2)
    return round(ordered[f] * (c - k) + ordered[c] * (k - f), 2)


def _match_line_items(pred_items: list[dict[str, Any]], gt_items: list[dict[str, Any]]) -> tuple[int, int, int]:
    """Return (tp, fp, fn) for line items using normalized description or amount match."""
    used_gt: set[int] = set()
    tp = 0
    for p in pred_items:
        p_desc = _norm_str(p.get("description"))
        p_amt = p.get("amount")
        matched_idx = None
        for idx, g in enumerate(gt_items):
            if idx in used_gt:
                continue
            g_desc = _norm_str(g.get("description"))
            g_amt = g.get("amount")
            desc_ok = bool(p_desc and g_desc and (p_desc in g_desc or g_desc in p_desc))
            amt_ok = False
            if p_amt is not None and g_amt is not None:
                try:
                    amt_ok = abs(float(p_amt) - float(g_amt)) <= 0.05
                except (TypeError, ValueError):
                    amt_ok = False
            if desc_ok and (amt_ok or p_amt is None):
                matched_idx = idx
                break
        if matched_idx is not None:
            used_gt.add(matched_idx)
            tp += 1
    fp = max(0, len(pred_items) - tp)
    fn = max(0, len(gt_items) - len(used_gt))
    return tp, fp, fn


def _load_gemini_key_from_env(env_path: Path) -> None:
    """Load GEMINI_API_KEY from .env into os.environ without logging or printing it."""
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        if key.strip() == "GEMINI_API_KEY":
            cleaned = value.strip().strip('"').strip("'")
            if cleaned:
                os.environ["GEMINI_API_KEY"] = cleaned
            break


def _configure_mode_env(mode: str) -> None:
    """Set provider environment variables for the selected benchmark mode and clear settings cache."""
    if mode == "local":
        os.environ["LLM_PROVIDER"] = "heuristic"
        os.environ["DECISION_FALLBACK_CHAIN"] = "local-calibrated"
        os.environ["EMBEDDING_PROVIDER"] = "mock"
    elif mode == "gemini":
        _load_gemini_key_from_env(REPO_ROOT / ".env")
        os.environ["LLM_PROVIDER"] = "gemini"
        os.environ["LLM_FALLBACK_CHAIN"] = "gemini,heuristic"
        os.environ["DECISION_FALLBACK_CHAIN"] = "gemini-decision-1,local-calibrated"
        os.environ["EMBEDDING_PROVIDER"] = "gemini"
    else:
        raise ValueError(f"Unsupported benchmark mode: {mode}")
    get_settings.cache_clear()


def run_evaluation(
    dataset_dir: Path,
    out_path: Path,
    skip_stress: bool = False,
    eval_mode: str = "local",
) -> dict[str, Any]:
    _configure_mode_env(eval_mode)
    gt_path = dataset_dir / "ground_truth.jsonl"
    if not gt_path.exists():
        raise FileNotFoundError(f"Ground truth manifest not found: {gt_path}")

    entries = [json.loads(line) for line in gt_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    client = TestClient(app)

    # Counters
    field_stats: dict[str, dict[str, int]] = {f: {"exact": 0, "norm": 0, "total": 0} for f in FIELDS}
    li_tp = li_fp = li_fn = 0
    null_total = null_hallucinated = 0

    val_tp = val_fp = val_fn = 0
    dec_correct = dec_total = 0
    dec_latencies_ms: list[float] = []
    dec_output_tokens: list[int] = []

    latencies_by_cat: dict[str, list[float]] = defaultdict(list)
    non_corrupt_total = 0
    non_corrupt_ok = 0
    corrupt_total = 0
    corrupt_graceful = 0

    pair_tp = pair_fp = pair_fn = 0
    pair_details: list[dict[str, Any]] = []
    model_routing_counts: dict[str, int] = defaultdict(int)

    stress_result: dict[str, Any] = {}

    for idx, entry in enumerate(entries, start=1):
        cat = entry["category"]
        print(f"[{idx}/{len(entries)}] {entry['id']} ({cat})", flush=True)

        # 1. Stress 1,000-page PDF (full in local mode; 15-page /v1/decide sample in gemini mode)
        if cat == "stress_pdf":
            if skip_stress:
                continue
            fpath = dataset_dir / entry["relative_path"]
            if eval_mode == "gemini":
                t0 = time.perf_counter()
                proc_resp = client.post(
                    "/v1/process-file",
                    json={
                        "document_id": entry["id"],
                        "storage_path": str(fpath),
                        "filename": fpath.name,
                        "options": {
                            "ocr_enabled": True,
                            "deskew": False,
                            "denoise": False,
                            "max_pages": 15,
                        },
                    },
                )
                if proc_resp.status_code != 200:
                    stress_result = {
                        "status": "failed",
                        "mode": "gemini_15_page_decide_sample",
                        "http_status": proc_resp.status_code,
                        "detail": proc_resp.text[:300],
                    }
                    continue
                sampled_pages = proc_resp.json().get("pages", [])[:15]
                sample_latencies_ms: list[float] = []
                sample_output_tokens: list[int] = []
                sample_providers: list[str] = []
                sample_models: list[str] = []
                for pg in sampled_pages:
                    t_pg = time.perf_counter()
                    d_pg = client.post(
                        "/v1/decide",
                        json={
                            "task": "page_triage",
                            "input_text": pg["raw_text"][:2000],
                            "questions": {
                                "is_invoice_start": {
                                    "type": "noul",
                                    "instructions": "Does this page start a new invoice?",
                                },
                                "page_quality": {
                                    "type": "choice",
                                    "instructions": "Select page quality",
                                    "criteria": {
                                        "clean": "Clear digital text",
                                        "degraded": "Noisy or low-confidence scan",
                                    },
                                },
                            },
                            "context": {
                                "page_number": pg["page_number"],
                                "ocr_confidence": pg["ocr_confidence"],
                            },
                        },
                    )
                    sample_latencies_ms.append((time.perf_counter() - t_pg) * 1000.0)
                    if d_pg.status_code == 200:
                        d_pg_data = d_pg.json()
                        sample_output_tokens.append(d_pg_data.get("output_tokens", 0))
                        sample_providers.append(d_pg_data.get("provider", ""))
                        sample_models.append(d_pg_data.get("model", ""))
                elapsed_s = round(time.perf_counter() - t0, 3)
                stress_result = {
                    "status": "ok" if sampled_pages else "empty",
                    "mode": "gemini_15_page_decide_sample",
                    "pages_sampled": len(sampled_pages),
                    "total_time_s": elapsed_s,
                    "pages_per_sec": round(len(sampled_pages) / elapsed_s, 2) if elapsed_s > 0 else 0.0,
                    "mean_latency_ms": round(statistics.mean(sample_latencies_ms), 2) if sample_latencies_ms else 0.0,
                    "p50_ms": _percentile(sample_latencies_ms, 50),
                    "p95_ms": _percentile(sample_latencies_ms, 95),
                    "output_tokens_max": max(sample_output_tokens) if sample_output_tokens else 0,
                    "provider": sample_providers[0] if sample_providers else "",
                    "model": sample_models[0] if sample_models else "",
                }
                continue

            assert eval_mode != "gemini", "stress_pdf in gemini eval_mode must only run 15-page /v1/decide sample"
            t0 = time.perf_counter()
            proc_resp = client.post(
                "/v1/process-file",
                json={
                    "document_id": entry["id"],
                    "storage_path": str(fpath),
                    "filename": fpath.name,
                    "options": {
                        "ocr_enabled": True,
                        "deskew": False,
                        "denoise": False,
                        "max_pages": 1200,
                    },
                },
            )
            if proc_resp.status_code != 200:
                stress_result = {
                    "status": "failed",
                    "http_status": proc_resp.status_code,
                    "detail": proc_resp.text[:300],
                }
                continue
            proc_data = proc_resp.json()
            pages_payload = [
                {
                    "page_number": p["page_number"],
                    "sheet_name": p.get("sheet_name", ""),
                    "raw_text": p["raw_text"],
                    "ocr_confidence": p["ocr_confidence"],
                }
                for p in proc_data["pages"]
            ]
            ext_resp = client.post(
                "/v1/extract",
                json={
                    "document_id": entry["id"],
                    "pages": pages_payload,
                    "schema_type": "invoice",
                    "strict_grounding": True,
                },
            )
            elapsed_s = round(time.perf_counter() - t0, 3)
            ext_data = ext_resp.json() if ext_resp.status_code == 200 else {"records": []}
            page_count = proc_data.get("page_count", 0)
            stress_result = {
                "status": "ok" if ext_resp.status_code == 200 else "extract_failed",
                "total_time_s": elapsed_s,
                "pages_per_sec": round(page_count / elapsed_s, 2) if elapsed_s > 0 else 0.0,
                "peak_rss_mb": _get_peak_rss_mb(),
                "page_count": page_count,
                "expected_invoice_count": entry.get("expected_invoice_count"),
                "segmented_invoice_count": len(ext_data.get("records", [])),
            }
            continue

        # 2. Cross-verification pairs
        if cat in ("pair_pdf_pdf", "pair_pdf_excel"):
            src_path = dataset_dir / entry["source_path"]
            tgt_path = dataset_dir / entry["target_path"]
            reconcile_mode = "PDF_VS_PDF" if cat == "pair_pdf_pdf" else "PDF_VS_EXCEL"

            def _extract_for_pair(p: Path, doc_id: str) -> list[dict[str, Any]]:
                pr = client.post(
                    "/v1/process-file",
                    json={"document_id": doc_id, "storage_path": str(p), "filename": p.name},
                )
                if pr.status_code != 200:
                    return []
                pages = [
                    {
                        "page_number": pg["page_number"],
                        "sheet_name": pg.get("sheet_name", ""),
                        "raw_text": pg["raw_text"],
                        "ocr_confidence": pg["ocr_confidence"],
                    }
                    for pg in pr.json()["pages"]
                ]
                er = client.post(
                    "/v1/extract",
                    json={"document_id": doc_id, "pages": pages, "schema_type": "invoice"},
                )
                if er.status_code != 200:
                    return []
                return er.json().get("records", [])

            src_recs = _extract_for_pair(src_path, f"{entry['id']}_src")
            tgt_recs = _extract_for_pair(tgt_path, f"{entry['id']}_tgt")

            def _to_rec_input(recs: list[dict[str, Any]], prefix: str) -> list[dict[str, Any]]:
                out = []
                for idx, r in enumerate(recs):
                    out.append({
                        "id": f"{prefix}_{idx}",
                        "invoice_number": r.get("invoice_number"),
                        "invoice_date": r.get("invoice_date"),
                        "supplier_name": r.get("supplier_name"),
                        "supplier_normalized": r.get("supplier_normalized"),
                        "currency": r.get("currency"),
                        "subtotal": r.get("subtotal"),
                        "tax": r.get("tax"),
                        "total": r.get("total"),
                        "line_items": r.get("line_items", []),
                    })
                return out

            rec_resp = client.post(
                "/v1/reconcile",
                json={
                    "mode": reconcile_mode,
                    "source_records": _to_rec_input(src_recs, "src"),
                    "target_records": _to_rec_input(tgt_recs, "tgt"),
                },
            )
            expected_status = entry["expected_status"]
            expected_discrepancy = expected_status != "matched"
            pred_discrepancy = False
            pred_statuses: list[str] = []
            if rec_resp.status_code == 200:
                rdata = rec_resp.json()
                findings = rdata.get("findings", [])
                pred_statuses = [f.get("match_status", "") for f in findings]
                pred_discrepancy = any(
                    s.lower() not in ("matched", "exact_match") for s in pred_statuses
                ) or (
                    rdata.get("summary", {}).get("mismatch_count", 0) > 0
                    or rdata.get("summary", {}).get("missing_in_target_count", 0) > 0
                    or rdata.get("summary", {}).get("missing_in_source_count", 0) > 0
                )

            if expected_discrepancy and pred_discrepancy:
                pair_tp += 1
            elif not expected_discrepancy and pred_discrepancy:
                pair_fp += 1
            elif expected_discrepancy and not pred_discrepancy:
                pair_fn += 1

            pair_details.append({
                "id": entry["id"],
                "mode": reconcile_mode,
                "scenario": entry.get("scenario"),
                "expected_status": expected_status,
                "predicted_statuses": pred_statuses,
            })
            continue

        # 3. Hostile / corrupted fixtures
        fpath = dataset_dir / entry["relative_path"]
        if entry.get("expected_corrupted"):
            corrupt_total += 1
            t0 = time.perf_counter()
            resp = client.post(
                "/v1/process-file",
                json={"document_id": entry["id"], "storage_path": str(fpath), "filename": fpath.name},
            )
            latencies_by_cat[cat].append((time.perf_counter() - t0) * 1000.0)
            if resp.status_code in (400, 422) and resp.json().get("is_corrupted", True):
                corrupt_graceful += 1
            continue

        # 4. Standard single-file evaluation
        non_corrupt_total += 1
        t0 = time.perf_counter()
        proc_resp = client.post(
            "/v1/process-file",
            json={"document_id": entry["id"], "storage_path": str(fpath), "filename": fpath.name},
        )
        if proc_resp.status_code != 200:
            latencies_by_cat[cat].append((time.perf_counter() - t0) * 1000.0)
            continue

        proc_data = proc_resp.json()
        pages_payload = [
            {
                "page_number": p["page_number"],
                "sheet_name": p.get("sheet_name", ""),
                "raw_text": p["raw_text"],
                "ocr_confidence": p["ocr_confidence"],
            }
            for p in proc_data["pages"]
        ]
        ext_resp = client.post(
            "/v1/extract",
            json={
                "document_id": entry["id"],
                "pages": pages_payload,
                "schema_type": "invoice",
                "strict_grounding": True,
            },
        )
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        latencies_by_cat[cat].append(elapsed_ms)

        if ext_resp.status_code != 200:
            continue
        ext_data = ext_resp.json()
        route_key = (
            "heuristic"
            if ext_data.get("extraction_provider") == "heuristic"
            else (ext_data.get("extraction_model") or ext_data.get("extraction_provider") or "unknown")
        )
        model_routing_counts[route_key] += 1
        pred_records = ext_data.get("records", [])
        if pred_records:
            non_corrupt_ok += 1

        gt_records = entry.get("records", [])
        null_fields = set(entry.get("null_fields", []))

        # Compare predicted records against ground truth records (by index or invoice_number)
        for idx_rec, gt_rec in enumerate(gt_records):
            pred_rec = None
            gt_inv = gt_rec.get("invoice_number")
            for cand in pred_records:
                if gt_inv and cand.get("invoice_number") == gt_inv:
                    pred_rec = cand
                    break
            if pred_rec is None and idx_rec < len(pred_records):
                pred_rec = pred_records[idx_rec]
            if pred_rec is None:
                pred_rec = {}

            for f in FIELDS:
                field_stats[f]["total"] += 1
                ex, nm = _field_match(f, pred_rec.get(f), gt_rec.get(f))
                if ex:
                    field_stats[f]["exact"] += 1
                if nm:
                    field_stats[f]["norm"] += 1

            for nf in null_fields:
                null_total += 1
                if pred_rec.get(nf) is not None and str(pred_rec.get(nf)).strip() != "":
                    null_hallucinated += 1

            if gt_rec.get("line_items") and cat in ("digital_pdf", "digital_pdf_missing_fields", "scanned_png", "scanned_jpg", "scanned_tiff"):
                tp, fp, fn = _match_line_items(pred_rec.get("line_items", []), gt_rec["line_items"])
                li_tp += tp
                li_fp += fp
                li_fn += fn

        # Validation evaluation
        val_resp = client.post(
            "/v1/validate",
            json={
                "document_id": entry["id"],
                "records": pred_records,
            },
        )
        if val_resp.status_code == 200:
            v_results = val_resp.json().get("results", [])
            expected_valid = entry.get("expected_valid", True)
            pred_has_error = any(not r.get("is_valid", True) for r in v_results)
            expected_has_error = not expected_valid
            if expected_has_error and pred_has_error:
                val_tp += 1
            elif not expected_has_error and pred_has_error:
                val_fp += 1
            elif expected_has_error and not pred_has_error:
                val_fn += 1

        # Decision triage evaluation on first 15 docs (without expected_valid leakage)
        if dec_total < 15 and pages_payload:
            t_dec = time.perf_counter()
            d_resp = client.post(
                "/v1/decide",
                json={
                    "task": "extraction_audit",
                    "input_text": pages_payload[0]["raw_text"][:2000],
                    "questions": {
                        "needs_review": {
                            "type": "noul",
                            "instructions": "Does this invoice require manual review due to missing fields or math mismatch?",
                        },
                        "doc_route": {
                            "type": "choice",
                            "instructions": "Select processing route",
                            "criteria": {
                                "auto_approve": "Clean document, high confidence, valid math",
                                "manual_review": "Missing fields, math mismatch, or low confidence",
                                "escalate": "Heavily degraded or complex multi-page scan",
                            },
                        },
                    },
                    "context": {
                        "ocr_confidence": pages_payload[0]["ocr_confidence"],
                    },
                },
            )
            dec_latencies_ms.append((time.perf_counter() - t_dec) * 1000.0)
            if d_resp.status_code == 200:
                d_data = d_resp.json()
                dec_output_tokens.append(d_data.get("output_tokens", 0))
                dec_total += 1
                expected_valid = entry.get("expected_valid", True)
                expected_needs_review = (not expected_valid) or cat.startswith("scanned_")
                noul_val = d_data.get("answers", {}).get("needs_review", {}).get("noul")
                ans_choice = d_data.get("answers", {}).get("doc_route", {}).get("choice")
                noul_ok = (noul_val is not None) and ((noul_val >= 0.5) == expected_needs_review)
                choice_ok = ans_choice in ("auto_approve", "manual_review", "escalate")
                if noul_ok and choice_ok:
                    dec_correct += 1

    # Aggregate metrics
    field_accuracy = {}
    for f, st in field_stats.items():
        tot = st["total"] or 1
        field_accuracy[f] = {
            "exact_accuracy": round(st["exact"] / tot, 4),
            "normalized_accuracy": round(st["norm"] / tot, 4),
            "total": st["total"],
        }

    li_prec = li_tp / (li_tp + li_fp) if (li_tp + li_fp) > 0 else 0.0
    li_rec = li_tp / (li_tp + li_fn) if (li_tp + li_fn) > 0 else 0.0
    li_f1 = (2 * li_prec * li_rec / (li_prec + li_rec)) if (li_prec + li_rec) > 0 else 0.0

    val_prec = val_tp / (val_tp + val_fp) if (val_tp + val_fp) > 0 else 1.0
    val_rec = val_tp / (val_tp + val_fn) if (val_tp + val_fn) > 0 else 1.0

    pair_prec = pair_tp / (pair_tp + pair_fp) if (pair_tp + pair_fp) > 0 else 0.0
    pair_rec = pair_tp / (pair_tp + pair_fn) if (pair_tp + pair_fn) > 0 else 0.0
    pair_f1 = (2 * pair_prec * pair_rec / (pair_prec + pair_rec)) if (pair_prec + pair_rec) > 0 else 0.0

    latency_summary = {
        cat: {
            "count": len(vals),
            "mean_ms": round(statistics.mean(vals), 2) if vals else 0.0,
            "p50_ms": _percentile(vals, 50),
            "p95_ms": _percentile(vals, 95),
        }
        for cat, vals in sorted(latencies_by_cat.items())
    }

    embedding_check: dict[str, Any] = {}
    if eval_mode == "gemini":
        t_emb = time.perf_counter()
        emb_resp = client.post(
            "/v1/embed",
            json={
                "texts": [
                    "Invoice INV-1001 Total 1250.00 USD from Acme Corp",
                    "Purchase order PO-992 for cloud infrastructure services",
                ],
                "task_type": "retrieval_document",
            },
        )
        emb_latency_ms = round((time.perf_counter() - t_emb) * 1000.0, 2)
        if emb_resp.status_code == 200:
            emb_data = emb_resp.json()
            vectors = emb_data.get("embeddings", [])
            actual_dim = len(vectors[0]) if vectors else 0
            embedding_check = {
                "status": "ok",
                "provider": emb_data.get("provider", ""),
                "model": emb_data.get("model", ""),
                "reported_dimensions": emb_data.get("dimensions", 0),
                "actual_dimensions": actual_dim,
                "dimensions_ok": actual_dim == 768,
                "vector_count": len(vectors),
                "latency_ms": emb_latency_ms,
            }
        else:
            embedding_check = {
                "status": "failed",
                "http_status": emb_resp.status_code,
                "latency_ms": emb_latency_ms,
                "detail": emb_resp.text[:300],
            }

    report = {
        "mode": eval_mode,
        "overall_document_success_rate": round(non_corrupt_ok / non_corrupt_total, 4) if non_corrupt_total else 0.0,
        "non_corrupt_total": non_corrupt_total,
        "non_corrupt_ok": non_corrupt_ok,
        "corrupted_graceful_failure_rate": round(corrupt_graceful / corrupt_total, 4) if corrupt_total else 0.0,
        "corrupted_total": corrupt_total,
        "corrupted_graceful": corrupt_graceful,
        "field_accuracy": field_accuracy,
        "line_items": {
            "precision": round(li_prec, 4),
            "recall": round(li_rec, 4),
            "f1": round(li_f1, 4),
            "tp": li_tp,
            "fp": li_fp,
            "fn": li_fn,
        },
        "hallucination_rate": round(null_hallucinated / null_total, 4) if null_total else 0.0,
        "null_fields_checked": null_total,
        "null_fields_hallucinated": null_hallucinated,
        "decision_triage": {
            "accuracy": round(dec_correct / dec_total, 4) if dec_total else 0.0,
            "samples": dec_total,
            "output_tokens_max": max(dec_output_tokens) if dec_output_tokens else 0,
            "mean_latency_ms": round(statistics.mean(dec_latencies_ms), 2) if dec_latencies_ms else 0.0,
        },
        "validation": {
            "precision": round(val_prec, 4),
            "recall": round(val_rec, 4),
            "tp": val_tp,
            "fp": val_fp,
            "fn": val_fn,
        },
        "reconciliation": {
            "precision": round(pair_prec, 4),
            "recall": round(pair_rec, 4),
            "f1": round(pair_f1, 4),
            "tp": pair_tp,
            "fp": pair_fp,
            "fn": pair_fn,
            "details": pair_details,
        },
        "model_routing_counts": dict(sorted(model_routing_counts.items())),
        "embedding_check": embedding_check,
        "latency_ms": latency_summary,
        "stress_1000_pages": stress_result,
    }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def _summary_dict(report: dict[str, Any]) -> dict[str, Any]:
    return {
        "mode": report.get("mode"),
        "overall_document_success_rate": report["overall_document_success_rate"],
        "corrupted_graceful_failure_rate": report["corrupted_graceful_failure_rate"],
        "hallucination_rate": report["hallucination_rate"],
        "line_items_f1": report["line_items"]["f1"],
        "decision_triage": report["decision_triage"],
        "reconciliation_f1": report["reconciliation"]["f1"],
        "model_routing_counts": report.get("model_routing_counts", {}),
        "embedding_check": report.get("embedding_check", {}),
        "stress_1000_pages": report["stress_1000_pages"],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Run doc-intelligence benchmark evaluation")
    parser.add_argument(
        "--dataset-dir",
        type=Path,
        default=Path(__file__).resolve().parent / "dataset",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path(__file__).resolve().parent / "results" / "eval_report.json",
    )
    parser.add_argument(
        "--mode",
        choices=["local", "gemini", "both"],
        default="local",
        help="Evaluation provider mode: local (heuristic), gemini (live API), or both",
    )
    parser.add_argument("--skip-stress", action="store_true")
    args = parser.parse_args()

    results_dir = args.out.parent
    results_dir.mkdir(parents=True, exist_ok=True)

    if args.mode == "local":
        local_out = results_dir / "eval_local.json"
        report = run_evaluation(args.dataset_dir, local_out, skip_stress=args.skip_stress, eval_mode="local")
        if args.out.resolve() != local_out.resolve():
            args.out.write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps(_summary_dict(report), indent=2))
    elif args.mode == "gemini":
        gemini_out = results_dir / "eval_gemini.json"
        report = run_evaluation(args.dataset_dir, gemini_out, skip_stress=args.skip_stress, eval_mode="gemini")
        print(json.dumps(_summary_dict(report), indent=2))
    else:
        local_out = results_dir / "eval_local.json"
        gemini_out = results_dir / "eval_gemini.json"
        local_report = run_evaluation(args.dataset_dir, local_out, skip_stress=args.skip_stress, eval_mode="local")
        gemini_report = run_evaluation(args.dataset_dir, gemini_out, skip_stress=args.skip_stress, eval_mode="gemini")
        merged = {
            "mode": "both",
            "local": local_report,
            "gemini": gemini_report,
        }
        args.out.write_text(json.dumps(merged, indent=2), encoding="utf-8")
        print(json.dumps({
            "mode": "both",
            "local": _summary_dict(local_report),
            "gemini": _summary_dict(gemini_report),
        }, indent=2))


if __name__ == "__main__":
    main()
