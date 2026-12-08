# Database Schema & Hybrid Search Index Design

**DocIntel** uses **PostgreSQL 16** with `pgvector`, `pg_trgm`, and `uuid-ossp` extensions (`infra/postgres/init.sql`). All 9 core tables use UUID primary keys (`uuid_generate_v4()`), strict foreign-key referential integrity, `TIMESTAMPTZ` audit timestamps, and `NUMERIC(18,4)` financial precision.

---

## 1. Entity-Relationship Diagram (9 Tables)

```mermaid
erDiagram
    users ||--o{ documents : "uploaded_by"
    users ||--o{ validation_errors : "resolved_by"
    users ||--o{ manual_corrections : "corrected_by"
    users ||--o{ reconciliation_runs : "created_by"

    documents ||--o{ document_pages : "contains"
    documents ||--o{ extracted_records : "yields"
    documents ||--o{ validation_errors : "flags"
    documents ||--o{ manual_corrections : "tracks"
    documents ||--o{ processing_jobs : "executes"

    extracted_records ||--o{ validation_errors : "triggers"
    extracted_records ||--o{ manual_corrections : "corrects"
    extracted_records ||--o| extracted_records : "duplicate_of_record_id"
    extracted_records ||--o{ reconciliation_findings : "source_record_id"
    extracted_records ||--o{ reconciliation_findings : "target_record_id"

    reconciliation_runs ||--o{ reconciliation_findings : "produces"
```

---

## 2. Table & Column Dictionary

### `users`
| Column | Type | Constraints / Default | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT uuid_generate_v4()` | User identifier |
| `email` | `TEXT` | `UNIQUE NOT NULL` | Operator or admin email |
| `password_hash` | `TEXT` | `NOT NULL` | `bcryptjs` password hash |
| `role` | `TEXT` | `NOT NULL DEFAULT 'operator'` | RBAC role (`operator`, `admin`) |
| `api_key_hash` | `TEXT` | Nullable | SHA-256 hashed API key (`x-api-key`) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Account creation time |

### `documents`
| Column | Type | Constraints / Default | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT uuid_generate_v4()` | Document identifier |
| `filename` | `TEXT` | `NOT NULL` | Original uploaded filename |
| `original_mime` | `TEXT` | Nullable | Client-declared MIME type |
| `detected_mime` | `TEXT` | Nullable | Magic-byte detected MIME type |
| `file_ext` | `TEXT` | `NOT NULL` | Normalized file extension |
| `sha256` | `TEXT` | `NOT NULL` | Content SHA-256 digest |
| `size_bytes` | `BIGINT` | `NOT NULL` | Payload size in bytes |
| `storage_path` | `TEXT` | `NOT NULL` | Path inside shared `/data/uploads` volume |
| `status` | `TEXT` | `NOT NULL DEFAULT 'queued'` | `queued`, `processing`, `completed`, `needs_review`, `failed` |
| `page_count` | `INT` | `NOT NULL DEFAULT 0` | Total pages/sheets detected |
| `pages_processed` | `INT` | `NOT NULL DEFAULT 0` | Pages completed so far |
| `is_corrupted` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Flagged on corrupted/spoofed input |
| `error_code` | `TEXT` | Nullable | Machine-readable failure code |
| `error_message` | `TEXT` | Nullable | Human-readable failure summary |
| `uploaded_by` | `UUID` | `REFERENCES users(id) ON DELETE SET NULL` | Uploading user |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Audit timestamps |

### `document_pages`
| Column | Type | Constraints / Default | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT uuid_generate_v4()` | Page identifier |
| `document_id` | `UUID` | `NOT NULL REFERENCES documents(id) ON DELETE CASCADE` | Parent document |
| `page_number` | `INT` | `NOT NULL` | 1-indexed page or sheet index |
| `sheet_name` | `TEXT` | `NOT NULL DEFAULT ''` | Worksheet name (spreadsheets) |
| `source_type` | `TEXT` | `NOT NULL` | `native_pdf`, `ocr_image`, `spreadsheet`, etc. |
| `raw_text` | `TEXT` | `NOT NULL DEFAULT ''` | Verbatim extracted/OCR text |
| `ocr_confidence` | `DOUBLE PRECISION` | Nullable | Mean OCR confidence (`0.0`–`1.0`) |
| `preprocessing_applied` | `JSONB` | `NOT NULL DEFAULT '[]'::jsonb` | Applied OpenCV transforms |
| `status` | `TEXT` | `NOT NULL DEFAULT 'completed'` | `completed` or `failed` (supports `failed_only` reprocess) |
| `error_message` | `TEXT` | Nullable | Page-level error if failed |
| `processing_ms` | `INT` | `NOT NULL DEFAULT 0` | Per-page processing latency |
| `search_tsv` | `TSVECTOR` | Nullable | Full-text search vector |
| `embedding` | `vector(768)` | Nullable | `gemini-embedding-2` / `fastembed` 768d vector |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Creation timestamp |
| *Unique* | `(document_id, page_number, sheet_name)` | `UNIQUE` | Idempotent page upsert key |

### `extracted_records`
| Column | Type | Constraints / Default | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT uuid_generate_v4()` | Extracted invoice record ID |
| `document_id` | `UUID` | `NOT NULL REFERENCES documents(id) ON DELETE CASCADE` | Parent document |
| `record_index` | `INT` | `NOT NULL DEFAULT 0` | 0-based index within multi-invoice bundle |
| `page_start` / `page_end` | `INT` | `NOT NULL DEFAULT 1` | Segmented page span |
| `sheet_name` | `TEXT` | `NOT NULL DEFAULT ''` | Source sheet name |
| `invoice_number` | `TEXT` | Nullable | Extracted invoice number |
| `invoice_date` | `DATE` | Nullable | Normalized ISO-8601 date |
| `supplier_name` | `TEXT` | Nullable | Verbatim supplier name |
| `supplier_normalized` | `TEXT` | Nullable | Canonicalized supplier key for matching |
| `customer_name` | `TEXT` | Nullable | Verbatim customer/buyer name |
| `currency` | `TEXT` | Nullable | 3-letter ISO-4217 code |
| `subtotal` / `tax` / `total` | `NUMERIC(18,4)` | Nullable | High-precision monetary amounts |
| `line_items` | `JSONB` | `NOT NULL DEFAULT '[]'::jsonb` | Array of `{description, quantity, unit_price, amount}` |
| `raw_extraction` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Full model payload & triage metadata |
| `extraction_provider` | `TEXT` | Nullable | `gemini`, `ollama`, or `heuristic` |
| `extraction_model` | `TEXT` | Nullable | e.g. `gemini-4-hydrogen`, `gemini-4-neon` |
| `prompt_version` | `TEXT` | Nullable | e.g. `invoice_extraction_v1` |
| `avg_confidence` | `DOUBLE PRECISION` | Nullable | Mean extraction confidence |
| `needs_manual_review` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Escalation flag |
| `review_status` | `TEXT` | `NOT NULL DEFAULT 'pending'` | `pending`, `approved`, `rejected` |
| `is_duplicate` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Duplicate invoice flag |
| `duplicate_of_record_id` | `UUID` | `REFERENCES extracted_records(id) ON DELETE SET NULL` | Original record pointer |
| `search_tsv` | `TSVECTOR` | Nullable | Full-text search vector |
| `embedding` | `vector(768)` | Nullable | 768d semantic vector |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Audit timestamps |

### `validation_errors`
| Column | Type | Constraints / Default | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT uuid_generate_v4()` | Finding ID |
| `document_id` | `UUID` | `NOT NULL REFERENCES documents(id) ON DELETE CASCADE` | Parent document |
| `record_id` | `UUID` | `REFERENCES extracted_records(id) ON DELETE CASCADE` | Target record |
| `rule_code` | `TEXT` | `NOT NULL` | Validation rule identifier |
| `severity` | `TEXT` | `NOT NULL` | `error` or `warning` |
| `field_name` | `TEXT` | Nullable | Field that failed validation |
| `message` | `TEXT` | `NOT NULL` | Diagnostic message |
| `expected_value` / `actual_value` | `TEXT` | Nullable | Expected vs observed values |
| `resolved` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Resolution status |
| `resolved_at` / `resolved_by` | `TIMESTAMPTZ` / `UUID` | Nullable | Resolution audit |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Creation timestamp |

### `manual_corrections`
| Column | Type | Constraints / Default | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT uuid_generate_v4()` | Correction audit ID |
| `record_id` | `UUID` | `NOT NULL REFERENCES extracted_records(id) ON DELETE CASCADE` | Corrected record |
| `document_id` | `UUID` | `NOT NULL REFERENCES documents(id) ON DELETE CASCADE` | Parent document |
| `corrected_by` | `UUID` | `REFERENCES users(id) ON DELETE SET NULL` | Operator ID |
| `field_path` | `TEXT` | `NOT NULL` | JSON/column path corrected |
| `old_value` / `new_value` | `JSONB` | Nullable | Before/after values |
| `reason` | `TEXT` | Nullable | Operator justification |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Audit timestamp |

### `processing_jobs`
| Column | Type | Constraints / Default | Notes |
|---|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT uuid_generate_v4()` | Job record ID |
| `bullmq_job_id` | `TEXT` | Nullable | BullMQ queue job ID |
| `document_id` | `UUID` | `NOT NULL REFERENCES documents(id) ON DELETE CASCADE` | Target document |
| `job_type` | `TEXT` | `NOT NULL DEFAULT 'process'` | `process`, `reprocess_full`, `reprocess_failed_only` |
| `attempt` | `INT` | `NOT NULL DEFAULT 1` | Retry attempt counter |
| `status` | `TEXT` | `NOT NULL DEFAULT 'queued'` | `queued`, `active`, `completed`, `failed` |
| `progress_pct` | `INT` | `NOT NULL DEFAULT 0` | `0`–`100` completion |
| `stage` | `TEXT` | `NOT NULL DEFAULT 'queued'` | Pipeline stage |
| `started_at` / `finished_at` | `TIMESTAMPTZ` | Nullable | Execution window |
| `duration_ms` | `INT` | Nullable | Total execution duration |
| `error_stack` | `TEXT` | Nullable | Failure traceback if errored |
| `metadata` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Extra job telemetry |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Enqueue timestamp |

### `reconciliation_runs` & `reconciliation_findings`
- `reconciliation_runs`: stores `id`, `mode` (`PDF_VS_PDF`, `PDF_VS_EXCEL`), `source_document_ids UUID[]`, `target_document_ids UUID[]`, `total_checked`, `matched_count`, `mismatch_count`, `missing_in_target_count`, `missing_in_source_count`, `status`, `created_by`, `created_at`.
- `reconciliation_findings`: stores `id`, `run_id` (`CASCADE`), `source_record_id`, `target_record_id`, `match_status`, `match_confidence`, `discrepancy_details JSONB`, `resolved`, `resolution_note`, `created_at`.

---

## 3. Index Design & Hybrid RRF (`k=60`) Search

| Index Name | Table | Type & Definition | Purpose |
|---|---|---|---|
| `idx_document_pages_search_tsv` | `document_pages` | `GIN (search_tsv)` | Full-text keyword search across OCR/native page text |
| `idx_extracted_records_search_tsv` | `extracted_records` | `GIN (search_tsv)` | Full-text keyword search across structured invoice fields |
| `idx_extracted_records_supplier_trgm` | `extracted_records` | `GIN (supplier_normalized gin_trgm_ops)` | Fuzzy trigram matching for supplier aliases |
| `idx_document_pages_embedding_hnsw` | `document_pages` | `HNSW (embedding vector_cosine_ops)` | Approximate nearest-neighbor cosine search on 768d page vectors |
| `idx_extracted_records_embedding_hnsw` | `extracted_records` | `HNSW (embedding vector_cosine_ops)` | Approximate nearest-neighbor cosine search on 768d record vectors |
| `idx_extracted_records_supplier_invoice` | `extracted_records` | `B-tree (supplier_normalized, invoice_number)` | Fast duplicate detection & cross-verification joins |
| `idx_documents_status_created_at` | `documents` | `B-tree (status, created_at)` | Dashboard filtering & queue status queries |
| `idx_extracted_records_review_created_at` | `extracted_records` | `B-tree (needs_manual_review, created_at)` | Review queue sorting |
| `idx_documents_sha256` | `documents` | `B-tree (sha256)` | Fast SHA-256 upload deduplication lookup |

### Hybrid Reciprocal Rank Fusion (`k=60`)

Search queries in `apps/api/src/search/search.service.ts` compute:
$$\text{RRF}(d) = \frac{1}{60 + \text{rank}_{\text{keyword}}(d)} + \frac{1}{60 + \text{rank}_{\text{semantic}}(d)}$$
If the query embedding service is offline, the API gracefully degrades to keyword + trigram ranking while preserving deterministic ordering.
