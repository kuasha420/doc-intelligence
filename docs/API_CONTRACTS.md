# Document Intelligence API Contracts

This document defines the internal HTTP contracts between `apps/api` (NestJS) and `services/doc-engine` (Python FastAPI), the public `/api/v1/*` endpoints exposed by `apps/api`, and the Redis Pub/Sub real-time progress event schema.

---

## 1. Internal Service Contract: `apps/api` ↔ `services/doc-engine`

Base URL inside Docker network: `http://doc-engine:8000` (host dev: `http://localhost:8000`).

### 1.1 `GET /health`

Health and capability probe for `doc-engine`.

**Response `200 OK`:**
```json
{
  "status": "ok",
  "service": "doc-engine",
  "version": "0.1.0",
  "providers": {
    "llm": "gemini",
    "decision": "gemini-decision-1",
    "embedding": "auto",
    "ocr": "auto"
  },
  "models": {
    "gemini_extraction": "gemini-4-hydrogen",
    "gemini_escalation": "gemini-4-neon",
    "gemini_decision": "gemini-decision-1",
    "gemini_embedding": "gemini-embedding-2",
    "ollama_extraction": "qwen2.5vl:7b",
    "ollama_decision": "gemma3:4b"
  },
  "fallback_chains": {
    "llm": ["gemini", "ollama", "heuristic"],
    "decision": ["gemini-decision-1", "ollama", "local-calibrated"],
    "embedding": ["gemini-embedding-2", "fastembed"]
  }
}
```

---

### 1.2 `POST /v1/process-file`

Parses an uploaded file (PDF, image, DOCX, XLSX, CSV, TXT) into normalized page/sheet text, OCR confidence, and image preprocessing metadata.

**Request:**
```json
{
  "document_id": "550e8400-e29b-41d4-a716-446655440000",
  "storage_path": "/data/uploads/550e8400-e29b-41d4-a716-446655440000/invoice.pdf",
  "filename": "invoice.pdf",
  "original_mime": "application/pdf",
  "options": {
    "ocr_enabled": true,
    "deskew": true,
    "denoise": true,
    "max_pages": 200
  }
}
```

**Response `200 OK`:**
```json
{
  "document_id": "550e8400-e29b-41d4-a716-446655440000",
  "detected_mime": "application/pdf",
  "file_ext": ".pdf",
  "is_corrupted": false,
  "page_count": 2,
  "pages": [
    {
      "page_number": 1,
      "sheet_name": "",
      "source_type": "pdf_text",
      "raw_text": "INVOICE #INV-1001 ...",
      "ocr_confidence": 0.99,
      "preprocessing_applied": [],
      "status": "completed",
      "error_message": null,
      "processing_ms": 145
    }
  ]
}
```

**Error Response `422 Unprocessable Entity` / `500 Internal Server Error`:**
```json
{
  "error_code": "CORRUPTED_FILE",
  "message": "Unable to open PDF stream: EOF marker not found",
  "is_corrupted": true
}
```

---

### 1.3 `POST /v1/extract`

Extracts structured financial/invoice records from parsed pages using the configured LLM provider.

**Request:**
```json
{
  "document_id": "550e8400-e29b-41d4-a716-446655440000",
  "pages": [
    {
      "page_number": 1,
      "sheet_name": "",
      "raw_text": "INVOICE #INV-1001 ...",
      "ocr_confidence": 0.99
    }
  ],
  "schema_type": "invoice",
  "prompt_version": "v1"
}
```

**Response `200 OK`:**
```json
{
  "document_id": "550e8400-e29b-41d4-a716-446655440000",
  "extraction_provider": "gemini",
  "extraction_model": "gemini-4-hydrogen",
  "prompt_version": "v1",
  "escalated": false,
  "decision_triage": {
    "escalated": false,
    "packet_count": 1,
    "packets": [
      {
        "record_index": 0,
        "escalated": false,
        "needs_manual_review": false,
        "triage_provider": "gemini-decision-1",
        "audit_provider": "gemini-decision-1",
        "extraction_fallback_trail": ["gemini(gemini-4-hydrogen):ok"]
      }
    ]
  },
  "records": [
    {
      "record_index": 0,
      "page_start": 1,
      "page_end": 1,
      "sheet_name": "",
      "invoice_number": "INV-1001",
      "invoice_date": "2026-11-15",
      "supplier_name": "Acme Supplies Ltd.",
      "supplier_normalized": "acme supplies",
      "customer_name": "Purrfect Software Limited",
      "currency": "USD",
      "subtotal": 1000.00,
      "tax": 100.00,
      "total": 1100.00,
      "line_items": [
        {
          "description": "Cloud Compute Credits",
          "quantity": 10,
          "unit_price": 100.00,
          "amount": 1000.00,
          "confidence": 0.97
        }
      ],
      "field_confidences": {
        "invoice_number": 0.99,
        "invoice_date": 0.96,
        "supplier_name": 0.98,
        "total": 0.99
      },
      "avg_confidence": 0.98,
      "needs_manual_review": false,
      "decision_triage": {
        "pre_triage": {},
        "post_audit": {},
        "extraction_fallback_trail": ["gemini(gemini-4-hydrogen):ok"],
        "escalated": false
      },
      "raw_extraction": {}
    }
  ]
}
```
Note: If pre-extraction triage yields `is_complex_or_degraded >= 0.65` or `ocr_confidence < 0.72`, `extraction_model` automatically escalates from `gemini-4-hydrogen` to `gemini-4-neon` (`escalated: true`).

---

### 1.4 `POST /v1/validate`

Runs deterministic arithmetic, schema, date, currency, and confidence threshold rules against extracted records.

**Request:**
```json
{
  "document_id": "550e8400-e29b-41d4-a716-446655440000",
  "records": [
    {
      "record_index": 0,
      "invoice_number": "INV-1001",
      "invoice_date": "2026-11-15",
      "supplier_name": "Acme Supplies Ltd.",
      "currency": "USD",
      "subtotal": 1000.00,
      "tax": 100.00,
      "total": 1100.00,
      "line_items": [
        {
          "description": "Cloud Compute Credits",
          "quantity": 10,
          "unit_price": 100.00,
          "amount": 1000.00
        }
      ],
      "avg_confidence": 0.98
    }
  ],
  "confidence_threshold": 0.75
}
```

**Response `200 OK`:**
```json
{
  "document_id": "550e8400-e29b-41d4-a716-446655440000",
  "results": [
    {
      "record_index": 0,
      "is_valid": true,
      "needs_manual_review": false,
      "errors": []
    }
  ]
}
```

When validation rules fail, each entry in `errors` follows:
```json
{
  "rule_code": "TOTAL_MISMATCH",
  "severity": "error",
  "field_name": "total",
  "message": "subtotal (1000.00) + tax (100.00) != total (1200.00)",
  "expected_value": "1100.00",
  "actual_value": "1200.00"
}
```

---

### 1.5 `POST /v1/reconcile`

Compares source records (e.g., invoices) against target records (e.g., bank statements or purchase orders).

**Request:**
```json
{
  "mode": "invoice_vs_statement",
  "source_records": [
    {
      "id": "rec-src-1",
      "invoice_number": "INV-1001",
      "invoice_date": "2026-11-15",
      "supplier_normalized": "acme supplies",
      "currency": "USD",
      "total": 1100.00
    }
  ],
  "target_records": [
    {
      "id": "rec-tgt-1",
      "invoice_number": "INV-1001",
      "invoice_date": "2026-11-18",
      "supplier_normalized": "acme supplies",
      "currency": "USD",
      "total": 1100.00
    }
  ],
  "tolerances": {
    "amount_abs": 0.01,
    "date_days": 7
  }
}
```

**Response `200 OK`:**
```json
{
  "summary": {
    "total_checked": 1,
    "matched_count": 1,
    "mismatch_count": 0,
    "missing_in_target_count": 0,
    "missing_in_source_count": 0
  },
  "findings": [
    {
      "source_record_id": "rec-src-1",
      "target_record_id": "rec-tgt-1",
      "match_status": "matched",
      "match_confidence": 0.98,
      "discrepancy_details": {}
    }
  ]
}
```
For non-exact findings (`match_status != "EXACT_MATCH"`), `discrepancy_details` includes `decision_adjudication`:
```json
{
  "same_supplier_entity": 0.91,
  "discrepancy_root_cause": "amount_discrepancy",
  "confidence": 0.88,
  "provider": "gemini-decision-1",
  "model": "gemini-decision-1",
  "output_tokens": 0,
  "fallback_trail": ["gemini-decision-1:ok"]
}
```

---

### 1.6 `POST /v1/embed`

Generates 768-dimensional dense vectors for semantic search and pgvector indexing.

**Request:**
```json
{
  "texts": [
    "Acme Supplies Ltd. INV-1001 USD 1100.00 Cloud Compute Credits"
  ],
  "task_type": "retrieval_document"
}
```

**Response `200 OK`:**
```json
{
  "provider": "gemini",
  "model": "gemini-embedding-2",
  "dimensions": 768,
  "embeddings": [
    [0.0123, -0.0456]
  ]
}
```

---

### 1.7 `POST /v1/decide`

Runs calibrated Noul/Choice/Score classification via `DECISION_FALLBACK_CHAIN` (`gemini-decision-1` -> `ollama` -> `local-calibrated`) with zero generated output tokens on `gemini-decision-1`.

**Request:**
```json
{
  "task": "page_triage",
  "input_text": "INVOICE #INV-1001 Supplier: Acme Supplies Ltd. Total: $1100.00",
  "questions": {},
  "context": {
    "ocr_confidence": 0.98
  }
}
```

**Response `200 OK`:**
```json
{
  "task": "page_triage",
  "provider": "gemini-decision-1",
  "model": "gemini-decision-1",
  "output_tokens": 0,
  "fallback_trail": ["gemini-decision-1:ok"],
  "answers": {
    "document_type": {
      "type": "choice",
      "choice": "invoice",
      "probabilities": {
        "invoice": 0.92,
        "receipt": 0.05,
        "ledger_table": 0.02,
        "cover_or_blank": 0.01,
        "unreadable": 0.0
      },
      "confidence": 0.92
    },
    "is_complex_or_degraded": {
      "type": "noul",
      "noul": 0.08,
      "probabilities": {},
      "confidence": 0.92
    }
  }
}
```

---

## 2. Public NestJS API (`/api/v1/*`)

Base URL: `http://localhost:4000/api/v1`

### Authentication & Health
- `GET /api/v1/health` — API health check (DB, Redis, `doc-engine` status)
- `POST /api/v1/auth/register` — Register user (`email`, `password`) -> `{ access_token, user }`
- `POST /api/v1/auth/login` — Login (`email`, `password`) -> `{ access_token, user }`
- `GET /api/v1/auth/me` — Current authenticated user profile

### Documents & Processing
- `POST /api/v1/documents/upload` — Multipart upload (`file` or `files[]`), computes SHA-256, stores file, enqueues BullMQ job -> `202 Accepted` with `{ document, job }`
- `GET /api/v1/documents` — Paginated list with filters (`status`, `needs_manual_review`, `q`, `limit`, `offset`)
- `GET /api/v1/documents/:id` — Document metadata, pages, extracted records, validation errors, latest job
- `GET /api/v1/documents/:id/file` — Streams original uploaded file
- `POST /api/v1/documents/:id/reprocess` — Enqueues a new processing job for an existing document
- `DELETE /api/v1/documents/:id` — Deletes document and associated records/files

### Records, Review & Corrections
- `GET /api/v1/records` — Filterable list of extracted records (`supplier`, `invoice_number`, `needs_manual_review`, `review_status`, `date_from`, `date_to`)
- `GET /api/v1/records/:id` — Single record with validation errors and correction history
- `PATCH /api/v1/records/:id` — Apply manual correction(s) (`updates`, `reason`), writes `manual_corrections` audit rows, re-runs validation
- `POST /api/v1/records/:id/approve` — Mark record as `approved` and resolve review flag

### Search
- `GET /api/v1/search` — Hybrid full-text (`tsvector`) + trigram (`pg_trgm`) + semantic (`pgvector`) search (`q`, `mode=hybrid|keyword|semantic`, `limit`)

### Reconciliation
- `POST /api/v1/reconcile` — Trigger reconciliation run (`mode`, `source_document_ids`, `target_document_ids`, `tolerances`)
- `GET /api/v1/reconcile/runs` — List reconciliation runs
- `GET /api/v1/reconcile/runs/:id` — Get reconciliation run with findings
- `PATCH /api/v1/reconcile/findings/:id` — Resolve/annotate a finding (`resolved`, `resolution_note`)

### Export & Jobs
- `GET /api/v1/export` — Export extracted records as `csv` or `json` (`format=csv|json`, `document_id`, `review_status`)
- `GET /api/v1/jobs/:id` — Poll processing job status

---

## 3. Redis Pub/Sub Progress Events

Channel pattern: `doc:progress:<documentId>`

`apps/api` subscribes to `doc:progress:*` (and/or publishes from BullMQ workers) and relays events over WebSocket/SSE to `apps/web`.

**Payload Schema:**
```json
{
  "document_id": "550e8400-e29b-41d4-a716-446655440000",
  "job_id": "7b9c1234-0000-4000-8000-000000000001",
  "status": "processing",
  "stage": "extracting",
  "progress_pct": 65,
  "pages_processed": 2,
  "page_count": 2,
  "message": "Extracting structured records from 2 pages",
  "timestamp": "2026-12-08T12:35:00.000Z"
}
```

Valid `status` values: `queued`, `processing`, `completed`, `needs_review`, `failed`.  
Valid `stage` values: `queued`, `parsing`, `ocr`, `extracting`, `validating`, `embedding`, `completed`, `failed`.
