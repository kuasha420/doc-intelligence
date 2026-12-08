-- Document Intelligence Schema (PostgreSQL 16 + pgvector + pg_trgm + uuid-ossp)

CREATE EXTENSION IF NOT EXISTS "vector";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 1. Users
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'operator',
    api_key_hash TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Documents
CREATE TABLE IF NOT EXISTS documents (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    filename TEXT NOT NULL,
    original_mime TEXT,
    detected_mime TEXT,
    file_ext TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size_bytes BIGINT NOT NULL,
    storage_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    page_count INT NOT NULL DEFAULT 0,
    pages_processed INT NOT NULL DEFAULT 0,
    is_corrupted BOOLEAN NOT NULL DEFAULT FALSE,
    error_code TEXT,
    error_message TEXT,
    uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Document Pages
CREATE TABLE IF NOT EXISTS document_pages (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    page_number INT NOT NULL,
    sheet_name TEXT NOT NULL DEFAULT '',
    source_type TEXT NOT NULL,
    raw_text TEXT NOT NULL DEFAULT '',
    ocr_confidence DOUBLE PRECISION,
    preprocessing_applied JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'completed',
    error_message TEXT,
    processing_ms INT NOT NULL DEFAULT 0,
    search_tsv TSVECTOR,
    embedding vector(768),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (document_id, page_number, sheet_name)
);

-- 4. Extracted Records
CREATE TABLE IF NOT EXISTS extracted_records (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    record_index INT NOT NULL DEFAULT 0,
    page_start INT NOT NULL DEFAULT 1,
    page_end INT NOT NULL DEFAULT 1,
    sheet_name TEXT NOT NULL DEFAULT '',
    invoice_number TEXT,
    invoice_date DATE,
    supplier_name TEXT,
    supplier_normalized TEXT,
    customer_name TEXT,
    currency TEXT,
    subtotal NUMERIC(18,4),
    tax NUMERIC(18,4),
    total NUMERIC(18,4),
    line_items JSONB NOT NULL DEFAULT '[]'::jsonb,
    raw_extraction JSONB NOT NULL DEFAULT '{}'::jsonb,
    extraction_provider TEXT,
    extraction_model TEXT,
    prompt_version TEXT,
    avg_confidence DOUBLE PRECISION,
    needs_manual_review BOOLEAN NOT NULL DEFAULT FALSE,
    review_status TEXT NOT NULL DEFAULT 'pending',
    is_duplicate BOOLEAN NOT NULL DEFAULT FALSE,
    duplicate_of_record_id UUID REFERENCES extracted_records(id) ON DELETE SET NULL,
    search_tsv TSVECTOR,
    embedding vector(768),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Validation Errors
CREATE TABLE IF NOT EXISTS validation_errors (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    record_id UUID REFERENCES extracted_records(id) ON DELETE CASCADE,
    rule_code TEXT NOT NULL,
    severity TEXT NOT NULL,
    field_name TEXT,
    message TEXT NOT NULL,
    expected_value TEXT,
    actual_value TEXT,
    resolved BOOLEAN NOT NULL DEFAULT FALSE,
    resolved_at TIMESTAMPTZ,
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Manual Corrections
CREATE TABLE IF NOT EXISTS manual_corrections (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    record_id UUID NOT NULL REFERENCES extracted_records(id) ON DELETE CASCADE,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    corrected_by UUID REFERENCES users(id) ON DELETE SET NULL,
    field_path TEXT NOT NULL,
    old_value JSONB,
    new_value JSONB,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Processing Jobs
CREATE TABLE IF NOT EXISTS processing_jobs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    bullmq_job_id TEXT,
    document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    job_type TEXT NOT NULL DEFAULT 'process',
    attempt INT NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'queued',
    progress_pct INT NOT NULL DEFAULT 0,
    stage TEXT NOT NULL DEFAULT 'queued',
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    duration_ms INT,
    error_stack TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Reconciliation Runs
CREATE TABLE IF NOT EXISTS reconciliation_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    mode TEXT NOT NULL,
    source_document_ids UUID[] NOT NULL,
    target_document_ids UUID[] NOT NULL,
    total_checked INT NOT NULL DEFAULT 0,
    matched_count INT NOT NULL DEFAULT 0,
    mismatch_count INT NOT NULL DEFAULT 0,
    missing_in_target_count INT NOT NULL DEFAULT 0,
    missing_in_source_count INT NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'completed',
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. Reconciliation Findings
CREATE TABLE IF NOT EXISTS reconciliation_findings (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    run_id UUID NOT NULL REFERENCES reconciliation_runs(id) ON DELETE CASCADE,
    source_record_id UUID REFERENCES extracted_records(id) ON DELETE SET NULL,
    target_record_id UUID REFERENCES extracted_records(id) ON DELETE SET NULL,
    match_status TEXT NOT NULL,
    match_confidence DOUBLE PRECISION NOT NULL DEFAULT 0,
    discrepancy_details JSONB NOT NULL DEFAULT '{}'::jsonb,
    resolved BOOLEAN NOT NULL DEFAULT FALSE,
    resolution_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_document_pages_search_tsv
    ON document_pages USING GIN (search_tsv);

CREATE INDEX IF NOT EXISTS idx_extracted_records_search_tsv
    ON extracted_records USING GIN (search_tsv);

CREATE INDEX IF NOT EXISTS idx_extracted_records_supplier_trgm
    ON extracted_records USING GIN (supplier_normalized gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_document_pages_embedding_hnsw
    ON document_pages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_extracted_records_embedding_hnsw
    ON extracted_records USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_extracted_records_supplier_invoice
    ON extracted_records (supplier_normalized, invoice_number);

CREATE INDEX IF NOT EXISTS idx_documents_status_created_at
    ON documents (status, created_at);

CREATE INDEX IF NOT EXISTS idx_extracted_records_review_created_at
    ON extracted_records (needs_manual_review, created_at);

CREATE INDEX IF NOT EXISTS idx_documents_sha256
    ON documents (sha256);
