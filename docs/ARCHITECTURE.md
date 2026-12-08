# System Architecture & Pipeline Design

This document details the runtime topology, asynchronous processing flow, streaming PDF segmentation, AI model routing cascades, cross-verification architecture, and security controls of **DocIntel**.

---

## 1. High-Level System Architecture

```mermaid
flowchart LR
    U["Operator / External Client"] -->|HTTP / SSE / JWT| WEB["Next.js 16.5.1 + React 19.3.1 (apps/web :3000)"]
    U -->|REST / API Key| API["NestJS 11 API + Swagger (apps/api :4000)"]
    WEB -->|REST + EventSource SSE| API

    API -->|Enqueue Jobs| REDIS[("Redis 7 + BullMQ :6379")]
    REDIS -->|Consume Jobs| WORKER["BullMQ DocProcessingProcessor"]
    WORKER -->|HTTP /v1/*| ENGINE["Python 3.12 FastAPI Doc-Engine (:8000)"]
    WORKER -->|Publish Progress| REDIS
    REDIS -->|SSE Fanout| API

    API -->|Parameterized SQL| PG[("PostgreSQL 16 + pgvector + pg_trgm :5432")]
    API <-->|Shared Volume /data/uploads| VOL[("uploads_data Volume")]
    ENGINE <-->|Shared Volume /data/uploads| VOL

    ENGINE -->|v1beta Decisions / GenAI| GEMINI["Gemini 4 Hydrogen / Neon / Decision-1 / Embedding-2"]
    ENGINE -->|Local Fallback| OLLAMA["Ollama qwen2.5vl:7b / gemma3:4b"]
    ENGINE -->|Offline Fallback| LOCAL["Heuristic + RapidOCR/Tesseract + FastEmbed"]
```

---

## 2. Async Upload-to-SSE Processing Sequence

```mermaid
sequenceDiagram
    autonumber
    actor Operator
    participant Web as Next.js Web (:3000)
    participant API as NestJS API (:4000)
    participant Redis as Redis 7 / BullMQ
    participant PG as PostgreSQL 16
    participant Engine as FastAPI Doc-Engine (:8000)

    Operator->>Web: Select batch files & click Start Processing
    Web->>API: POST /api/documents/upload (multipart)
    API->>API: Magic-byte & MIME validation + SHA-256 hash
    alt Corrupted / Spoofed File
        API-->>Web: 400 Bad Request (alert shown immediately)
    else Valid File
        API->>PG: INSERT documents (status='queued') & processing_jobs
        API->>Redis: Enqueue BullMQ job
        API-->>Web: 201 Created { document_ids, job_ids }
        Web->>API: GET /api/documents/events (SSE)
        Redis->>API: Job picked up -> stage='ingesting'
        API-->>Web: SSE event { status: 'processing', progress_pct: 10 }
        API->>Engine: POST /v1/ingest + /v1/decide + /v1/extract
        Engine-->>API: Pages, ExtractedInvoice[], ValidationErrors[], Embeddings
        API->>PG: Persist document_pages, extracted_records, validation_errors
        API->>PG: UPDATE documents (status='completed'|'needs_review')
        API-->>Web: SSE event { status: 'completed'|'needs_review', progress_pct: 100 }
    end
```

---

## 3. 1,000-Page Streaming PDF & Invoice Segmentation

To process large multi-invoice PDFs (verified on a 1,000-page, 333-invoice bundle in `76.823s` with `1,720.23 MB` peak RSS) without exhausting worker memory:

```mermaid
flowchart TD
    A["Open PDF via PyMuPDF stream"] --> B["Iterate page N = 1..total_pages"]
    B --> C{"Native text density >= threshold?"}
    C -->|Yes| D["Extract native text & spans"]
    C -->|No| E["Render page image -> OpenCV deskew/CLAHE/threshold"]
    E --> F["RapidOCR / Tesseract 5.5"]
    D --> G["Page-level triage & boundary signals"]
    F --> G
    G --> H{"New invoice boundary? (new invoice_number, Page 1 of X, new letterhead)"}
    H -->|Yes| I["Close previous invoice segment & start new segment"]
    H -->|No| J["Append page N to current invoice segment"]
    I --> K["Flush completed segment for extraction & validation"]
    J --> L{"More pages?"}
    K --> L
    L -->|Yes| B
    L -->|No| M["Flush final segment & emit page_count/pages_processed"]
```

- **Page-Level Reprocessing**: Each page is persisted in `document_pages` with its own `status`, `ocr_confidence`, `preprocessing_applied`, and `error_message`. Calling `POST /api/documents/:id/reprocess` with `mode: "failed_only"` re-runs only failed pages, preserving already-completed pages.

---

## 4. `gemini-decision-1` Triage, Escalation & Fallback Cascade

```mermaid
flowchart TD
    P["Ingested Page / Extraction / Finding"] --> D1{"gemini-decision-1 (v1beta, output_tokens=0)"}
    D1 -->|Available| T["Return structured noul / choice / score probabilities"]
    D1 -->|Unavailable / Error| D2{"Ollama gemma3:4b (JSON Schema)"}
    D2 -->|Available| T
    D2 -->|Unavailable| D3["local-calibrated deterministic scorer"] --> T

    T --> R{"is_complex_or_degraded OR low quality_score?"}
    R -->|No - Clean Digital| H["Primary: gemini-4-hydrogen"]
    R -->|Yes - Degraded / Complex| N["Escalation: gemini-4-neon"]
    H -->|429 / 503 Failover| N
    H -->|API Unavailable| O["Ollama qwen2.5vl:7b"]
    N -->|API Unavailable| O
    O -->|Unavailable| HE["Deterministic Heuristic Extractor"]
```

### Embedding Cascade

- Primary: `gemini-embedding-2` (`768` dimensions, `639.06 ms` observed).
- Fallback: Local `fastembed` (`BAAI/bge-base-en-v1.5`, `768` dimensions) so hybrid search remains operational offline.

---

## 5. Cross-Verification (`PDF ↔ PDF` & `PDF ↔ Excel/CSV`) Architecture

1. **Normalization**: Both PDF-extracted invoices and spreadsheet rows (`openpyxl` / `xlrd` / `csv`) are normalized into canonical `ReconcileRecordInput` objects (normalized supplier name, ISO-8601 date, 3-letter ISO-4217 currency, `NUMERIC(18,4)` subtotal/tax/total).
2. **Matching & Discrepancy Classification**:
   - Exact/fuzzy match on `(supplier_normalized, invoice_number)` and amount tolerances.
   - Emits deterministic findings: `EXACT_MATCH`, `AMOUNT_MISMATCH`, `TAX_MISMATCH`, `DATE_MISMATCH`, `MISSING_IN_TARGET`, `MISSING_IN_SOURCE`.
3. **Dispute Adjudication**: Non-exact findings can be evaluated by `reconciliation_adjudicate` (`gemini-decision-1` / fallback) to score `same_supplier_entity` (`noul`) and classify `discrepancy_root_cause` (`exact_or_benign`, `ocr_or_formatting_drift`, `tax_or_rounding_delta`, `amount_discrepancy`, `date_shift`, `supplier_alias_or_mismatch`, `line_item_mismatch`, `duplicate_or_missing_record`).
4. **Resolution Audit**: Operators resolve findings via `PATCH /api/reconciliation/findings/:id/resolve`, recording `resolved = true` and `resolution_note`.

---

## 6. Security Threat Model & Controls

| Threat Vector | Control Implemented | Location |
|---|---|---|
| **Spoofed File Extensions / Malicious Uploads** | Magic-byte signature inspection before queuing; rejects mismatched PDF/image/spreadsheet headers | `apps/api/src/common/utils/magic-bytes.ts`, `services/doc-engine` |
| **Pixel Bombs / Decompression Bombs** | Bounded `PIL.Image.MAX_IMAGE_PIXELS` and ZIP/XML ratio checks on `.xlsx` | `services/doc-engine` ingestion pipeline |
| **SQL Injection** | 100% parameterized queries (`$1, $2, ...`) via `pg` pool; zero string-interpolated SQL | `apps/api/src/**/*.service.ts` |
| **Unauthorized Access / Brute Force** | JWT Bearer (`bcryptjs`), SHA-256 API keys, `@nestjs/throttler` rate limiting, `helmet` headers | `apps/api/src/auth/`, `apps/api/src/main.ts` |
| **Prompt Injection / Hallucination** | Strict verbatim-only extraction prompt + deterministic substring/numeric grounding check | `services/doc-engine/app/assets/prompts/`, `services/doc-engine` |
| **Secret Leakage** | `.env` excluded from VCS; API keys never logged or returned in API/SSE responses | `.gitignore`, `.env.example` |
