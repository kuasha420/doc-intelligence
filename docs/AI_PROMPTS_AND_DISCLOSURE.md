# AI Prompts, Decision Rubrics & Engineering Disclosure

This document records the exact production prompts, `gemini-decision-1` question rubrics, anti-hallucination grounding controls, and AI-assisted engineering disclosure for **DocIntel**.

---

## 1. Production Extraction & Boundary Prompts

### `invoice_extraction_v1.txt` (`services/doc-engine/app/assets/prompts/invoice_extraction_v1.txt`)

```text
You are a strict financial document extraction engine.
Extract structured invoice data ONLY from the provided verbatim document text.
Rules:
1. NEVER invent, guess, or extrapolate values that do not appear in the source text.
2. If a field is missing or ambiguous, return null.
3. Normalize dates to ISO-8601 (YYYY-MM-DD) when unambiguously present.
4. Normalize currency to 3-letter ISO-4217 code (e.g. USD, EUR, GBP, BDT) when symbol or code is present.
5. Extract all line items with description, quantity, unit_price, and amount.
6. Return valid JSON matching the ExtractedInvoice schema.
```

### `boundary_detection_v1.txt` (`services/doc-engine/app/assets/prompts/boundary_detection_v1.txt`)

```text
You are a document boundary detector for multi-invoice PDF bundles.
Given consecutive page summaries, determine whether page N+1 starts a new invoice or continues the current invoice.
Signals for a new invoice boundary:
- A new invoice number that differs from the previous page's invoice number
- Explicit "Page 1 of X" header
- A new supplier letterhead accompanied by an invoice title
Return JSON: {"starts_new_invoice": boolean, "reason": string}.
```

---

## 2. `gemini-decision-1` Zero-Output-Token Question Rubrics

Defined in `services/doc-engine/app/decisions/engine.py` (`build_preset_questions`), executed via Google GenAI `v1beta` `client.decisions.create` (`output_tokens = 0`) with automatic fallback to `Ollama gemma3:4b` (JSON Schema) and `local-calibrated`.

### Task 1: `page_triage`

| Question Key | Type | Instructions / Criteria |
|---|---|---|
| `document_type` | `choice` | Classify the primary document page type: `invoice` (Commercial invoice or bill requesting payment with line items or totals), `receipt` (Point-of-sale or payment confirmation receipt), `ledger_table` (Spreadsheet or tabular accounting ledger), `cover_or_blank` (Cover sheet, terms page, or mostly blank page), `unreadable` (Corrupted, garbled, or unreadable OCR output). |
| `is_complex_or_degraded` | `noul` | Is this page visually degraded, noisy, dense, or complex enough to require escalation? |
| `starts_new_invoice` | `noul` | Does this packet/page start a new invoice document? |
| `quality_score` | `score` | Rate document readability and structural clarity from 1 to 5: `1: Unreadable or garbled OCR`, `2: Heavy noise or missing structure`, `3: Moderate quality, partial structure`, `4: Clean text with clear fields`, `5: Crisp digital text or structured table`. |

### Task 2: `extraction_audit`

| Question Key | Type | Instructions / Criteria |
|---|---|---|
| `requires_manual_review` | `noul` | Does the extracted invoice require human manual review before approval? |
| `has_math_or_grounding_risk` | `noul` | Is there arithmetic inconsistency or ungrounded field risk? |
| `extraction_trust_score` | `score` | Rate overall trustworthiness of the extracted invoice from 1 to 5: `1: Critical missing fields or math failure`, `2: Low grounding or low OCR confidence`, `3: Acceptable with minor gaps`, `4: Well-grounded and consistent`, `5: Fully grounded, math-verified, high confidence`. |

### Task 3: `reconciliation_adjudicate`

| Question Key | Type | Instructions / Criteria |
|---|---|---|
| `same_supplier_entity` | `noul` | Do the source and target records refer to the same underlying supplier entity? |
| `discrepancy_root_cause` | `choice` | Identify the most likely root cause: `exact_or_benign`, `ocr_or_formatting_drift`, `tax_or_rounding_delta`, `amount_discrepancy`, `date_shift`, `supplier_alias_or_mismatch`, `line_item_mismatch`, `duplicate_or_missing_record`. |

---

## 3. Anti-Hallucination Grounding Verification

Every extracted invoice passes through deterministic grounding verification against the verbatim page/sheet text before persistence:
- String fields (`invoice_number`, `supplier_name`, `customer_name`) are checked for substring/token presence in the source text (case- and whitespace-normalized).
- Numeric fields (`subtotal`, `tax`, `total`) are verified against numeric tokens extracted from the source text, accounting for formatting differences (commas, currency symbols, decimal precision).
- Missing or ungrounded fields are nulled or flagged for manual review rather than silently accepted, yielding a `0.0%` (`0/4`) hallucination rate on the missing-field benchmark suite.

---

## 4. AI-Assisted Engineering Disclosure

- **Architecture & Implementation**: System architecture, database schema, API contracts, Python extraction/OCR/decision pipelines, NestJS queue orchestration, and Next.js operator UI were designed and implemented using AI-assisted engineering workflows with strict role separation (architectural planning, focused implementation, independent read-only code review, and automated verification).
- **Verification Discipline**: Every runtime capability, benchmark metric, and UI workflow was verified empirically against the live 5-container Docker Compose stack (`pytest`, Jest, Vitest, `tsc --noEmit`, Playwright E2E, and `benchmarks/run_eval.py`).
- **Safety & Hygiene**: Zero secrets, API keys, or private host paths are committed to the repository; all LLM outputs are schema-validated and deterministically grounded before storage.
