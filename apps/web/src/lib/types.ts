export interface UserProfile {
  id: string;
  email: string;
  role: string;
  created_at?: string;
}

export interface AuthResponse {
  access_token: string;
  user: UserProfile;
}

export type DocumentStatus =
  | "queued"
  | "processing"
  | "completed"
  | "needs_review"
  | "failed"
  | "corrupted";

export interface DocumentItem {
  id: string;
  filename: string;
  original_mime: string | null;
  detected_mime: string | null;
  file_ext: string;
  file_size_bytes: number;
  sha256: string;
  storage_path: string;
  status: DocumentStatus | string;
  page_count: number;
  pages_processed: number;
  is_corrupted: boolean;
  error_code: string | null;
  error_message: string | null;
  uploaded_by: string | null;
  created_at: string;
  updated_at: string;
  record_count?: number;
  open_error_count?: number;
  needs_review_count?: number;
}

export interface DocumentPage {
  id: string;
  document_id: string;
  page_number: number;
  sheet_name: string;
  source_type: string;
  raw_text: string;
  ocr_confidence: number | null;
  preprocessing_applied: string[];
  status: string;
  error_message: string | null;
  processing_ms: number | null;
  created_at: string;
}

export interface LineItem {
  description: string;
  quantity?: number | null;
  unit_price?: number | null;
  amount?: number | null;
  confidence?: number | null;
}

export interface DecisionAnswer {
  type: "choice" | "noul" | "score";
  choice?: string;
  noul?: number;
  score?: number;
  probabilities?: Record<string, number>;
  confidence?: number;
}

export interface DecisionPacket {
  task?: string;
  provider?: string;
  model?: string;
  output_tokens?: number;
  fallback_trail?: string[];
  answers?: Record<string, DecisionAnswer>;
  escalated?: boolean;
  needs_manual_review?: boolean;
  triage_provider?: string;
  audit_provider?: string;
  extraction_fallback_trail?: string[];
  pre_triage?: Record<string, unknown>;
  post_audit?: Record<string, unknown>;
}

export interface ExtractedRecord {
  id: string;
  document_id: string;
  record_index: number;
  page_start: number | null;
  page_end: number | null;
  sheet_name: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  supplier_name: string | null;
  supplier_normalized: string | null;
  customer_name: string | null;
  currency: string | null;
  subtotal: number | string | null;
  tax: number | string | null;
  total: number | string | null;
  line_items: LineItem[];
  field_confidences?: Record<string, number>;
  raw_extraction: Record<string, unknown> | null;
  extraction_provider: string | null;
  extraction_model: string | null;
  prompt_version: string | null;
  avg_confidence: number | null;
  needs_manual_review: boolean;
  review_status: string;
  is_duplicate: boolean;
  duplicate_of_record_id: string | null;
  decision_triage: DecisionPacket | null;
  created_at: string;
  updated_at: string;
}

export interface ValidationErrorItem {
  id: string;
  document_id: string;
  record_id: string;
  rule_code: string;
  severity: "error" | "warning" | "info" | string;
  field_name: string;
  message: string;
  expected_value: string | null;
  actual_value: string | null;
  resolved: boolean;
  created_at: string;
}

export interface ManualCorrectionItem {
  id: string;
  document_id: string;
  record_id: string;
  field_name: string;
  old_value: string | null;
  new_value: string | null;
  reason: string | null;
  corrected_by: string | null;
  created_at: string;
}

export interface ProcessingJobItem {
  id: string;
  document_id: string;
  filename?: string;
  job_type: string;
  bullmq_job_id: string | null;
  attempt: number;
  status: "queued" | "active" | "completed" | "failed" | "dead_letter" | string;
  progress_pct: number;
  stage: string;
  error_stack: string | null;
  duration_ms: number | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export interface DocumentDetailResponse {
  document: DocumentItem;
  records: ExtractedRecord[];
  validation_errors: ValidationErrorItem[];
  corrections: ManualCorrectionItem[];
  jobs: ProcessingJobItem[];
}

export interface PaginatedResponse<T> {
  total: number;
  limit: number;
  offset: number;
  items: T[];
}

export interface DocumentPagesResponse extends PaginatedResponse<DocumentPage> {
  document_id: string;
}

export interface UploadResponse {
  document?: DocumentItem;
  job?: ProcessingJobItem;
  items: Array<{
    document: DocumentItem;
    job: ProcessingJobItem;
  }>;
}

export interface TriageResponse extends DecisionPacket {
  document_id: string;
}

export interface MetricsOverviewResponse {
  documents: {
    total: number;
    by_status: Record<string, number>;
  };
  records: {
    total: number;
    needs_manual_review: number;
    duplicates: number;
  };
  validation_errors: {
    open: number;
    resolved: number;
  };
  jobs: {
    total: number;
    completed: number;
    failed: number;
    dead_letter: number;
    avg_duration_ms: number | null;
  };
  model_routing: {
    by_extraction_model: Record<string, number>;
    escalations: number;
    by_decision_provider: Record<string, number>;
  };
}

export interface HealthResponse {
  status: "ok" | "degraded" | string;
  timestamp: string;
  checks: {
    postgres: { status: string };
    redis: { status: string };
    doc_engine: {
      status: string;
      active_models: Record<string, string> | null;
      fallback_chains: Record<string, string[]> | null;
      details: Record<string, unknown> | null;
    };
  };
}

export interface SearchHit {
  record_id: string;
  document_id: string;
  filename: string;
  file_ext: string;
  document_status: string;
  invoice_number: string | null;
  invoice_date: string | null;
  supplier_name: string | null;
  supplier_normalized: string | null;
  currency: string | null;
  total: number | string | null;
  needs_manual_review: boolean;
  review_status: string;
  keyword_score: number;
  semantic_score: number;
  rrf_score: number;
  snippet?: string;
}

export interface SearchResponse {
  mode: "hybrid" | "keyword" | "semantic" | string;
  total: number;
  limit: number;
  offset: number;
  items: SearchHit[];
}

export interface DecisionAdjudication {
  same_supplier_entity?: number;
  discrepancy_root_cause?: string;
  confidence?: number;
  provider?: string;
  model?: string;
  output_tokens?: number;
  fallback_trail?: string[];
}

export interface ReconciliationFinding {
  id: string;
  run_id: string;
  source_record_id: string | null;
  target_record_id: string | null;
  source_invoice_number?: string | null;
  source_supplier_name?: string | null;
  source_total?: number | string | null;
  target_invoice_number?: string | null;
  target_supplier_name?: string | null;
  target_total?: number | string | null;
  match_status: string;
  match_confidence: number | null;
  discrepancy_details: {
    decision_adjudication?: DecisionAdjudication;
    amount_delta?: number;
    date_delta_days?: number;
    currency_mismatch?: boolean;
    [key: string]: unknown;
  } | null;
  resolved: boolean;
  resolution_note: string | null;
  created_at: string;
}

export interface ReconciliationRun {
  id: string;
  mode: string;
  source_document_ids: string[];
  target_document_ids: string[];
  summary: {
    total_checked?: number;
    matched_count?: number;
    mismatch_count?: number;
    missing_in_target_count?: number;
    missing_in_source_count?: number;
    [key: string]: number | undefined;
  };
  created_by: string | null;
  created_at: string;
}

export interface ReconciliationRunDetail {
  run: ReconciliationRun;
  findings: ReconciliationFinding[];
}

export interface SSEProgressEvent {
  document_id: string;
  job_id: string;
  status: string;
  stage: string;
  progress_pct: number;
  pages_processed: number;
  page_count: number;
  message: string;
  timestamp: string;
  extraction_model?: string;
  escalated?: boolean;
  decision_provider?: string;
}
