import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface DocEngineHealthResponse {
  status: string;
  service: string;
  version: string;
  providers?: Record<string, string>;
  models?: Record<string, string>;
  active_models?: Record<string, unknown>;
  fallback_chains?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ProcessFileRequest {
  document_id: string;
  storage_path: string;
  filename: string;
  original_mime: string;
  options?: {
    ocr_enabled?: boolean;
    deskew?: boolean;
    denoise?: boolean;
    max_pages?: number;
  };
}

export interface ProcessedPage {
  page_number: number;
  sheet_name: string;
  source_type: string;
  raw_text: string;
  ocr_confidence: number | null;
  preprocessing_applied: string[];
  status: string;
  error_message: string | null;
  processing_ms: number;
}

export interface ProcessFileResponse {
  document_id: string;
  detected_mime: string;
  file_ext: string;
  is_corrupted: boolean;
  page_count: number;
  pages: ProcessedPage[];
}

export interface ExtractRequest {
  document_id: string;
  pages: Array<{
    page_number: number;
    sheet_name: string;
    raw_text: string;
    ocr_confidence: number | null;
  }>;
  schema_type?: string;
  prompt_version?: string;
}

export interface ExtractedLineItem {
  description: string;
  quantity?: number | null;
  unit_price?: number | null;
  amount?: number | null;
  confidence?: number | null;
}

export interface ExtractedRecordPayload {
  record_index: number;
  page_start: number;
  page_end: number;
  sheet_name: string;
  invoice_number?: string | null;
  invoice_date?: string | null;
  supplier_name?: string | null;
  supplier_normalized?: string | null;
  customer_name?: string | null;
  currency?: string | null;
  subtotal?: number | null;
  tax?: number | null;
  total?: number | null;
  line_items: ExtractedLineItem[];
  field_confidences?: Record<string, number>;
  avg_confidence?: number | null;
  raw_extraction?: Record<string, unknown>;
}

export interface ExtractResponse {
  document_id: string;
  extraction_provider: string;
  extraction_model: string;
  prompt_version: string;
  records: ExtractedRecordPayload[];
  escalated?: boolean;
  decision_provider?: string;
  decision_triage?: Record<string, unknown> | null;
}

export interface ValidateRecordInput {
  record_index: number;
  invoice_number?: string | null;
  invoice_date?: string | null;
  supplier_name?: string | null;
  currency?: string | null;
  subtotal?: number | null;
  tax?: number | null;
  total?: number | null;
  line_items?: ExtractedLineItem[];
  avg_confidence?: number | null;
}

export interface ValidationErrorItem {
  rule_code: string;
  severity: string;
  field_name?: string | null;
  message: string;
  expected_value?: string | null;
  actual_value?: string | null;
}

export interface ValidateResponse {
  document_id: string;
  results: Array<{
    record_index: number;
    is_valid: boolean;
    needs_manual_review: boolean;
    errors: ValidationErrorItem[];
  }>;
}

export interface ReconcileRequest {
  mode: string;
  source_records: Array<Record<string, unknown>>;
  target_records: Array<Record<string, unknown>>;
  tolerances?: {
    amount_abs?: number;
    date_days?: number;
  };
}

export interface ReconcileResponse {
  summary: {
    total_checked: number;
    matched_count: number;
    mismatch_count: number;
    missing_in_target_count: number;
    missing_in_source_count: number;
  };
  findings: Array<{
    source_record_id: string | null;
    target_record_id: string | null;
    match_status: string;
    match_confidence: number;
    discrepancy_details: Record<string, unknown>;
  }>;
}

export interface EmbedResponse {
  provider: string;
  model: string;
  dimensions: number;
  embeddings: number[][];
}

export interface DecideRequest {
  task: string;
  input_text: string;
  questions?: Record<string, unknown>;
  context?: Record<string, unknown>;
}

export interface DecideResponse {
  task?: string;
  provider: string;
  model: string;
  output_tokens: number;
  latency_ms: number;
  answers: Record<string, unknown>;
  recommended_extraction_tier?: string;
  escalated?: boolean;
  fallback_trail?: string[];
  [key: string]: unknown;
}

@Injectable()
export class DocEngineService {
  private readonly logger = new Logger(DocEngineService.name);
  private readonly baseUrl: string;

  constructor(private readonly configService: ConfigService) {
    this.baseUrl = this.configService
      .get<string>('DOC_ENGINE_URL', 'http://localhost:8000')
      .replace(/\/+$/, '');
  }

  async health(): Promise<DocEngineHealthResponse | null> {
    try {
      const res = await fetch(`${this.baseUrl}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        return null;
      }
      return (await res.json()) as DocEngineHealthResponse;
    } catch {
      return null;
    }
  }

  async processFile(payload: ProcessFileRequest): Promise<ProcessFileResponse> {
    return this.post<ProcessFileResponse>('/v1/process-file', payload, 180000);
  }

  async extract(payload: ExtractRequest): Promise<ExtractResponse> {
    return this.post<ExtractResponse>('/v1/extract', payload, 120000);
  }

  async validate(payload: {
    document_id: string;
    records: ValidateRecordInput[];
    confidence_threshold?: number;
  }): Promise<ValidateResponse> {
    return this.post<ValidateResponse>('/v1/validate', payload, 30000);
  }

  async reconcile(payload: ReconcileRequest): Promise<ReconcileResponse> {
    return this.post<ReconcileResponse>('/v1/reconcile', payload, 60000);
  }

  async embed(
    texts: string[],
    taskType: 'retrieval_document' | 'retrieval_query' = 'retrieval_document',
  ): Promise<EmbedResponse> {
    return this.post<EmbedResponse>(
      '/v1/embed',
      { texts, task_type: taskType },
      30000,
    );
  }

  async decide(payload: DecideRequest): Promise<DecideResponse> {
    return this.post<DecideResponse>('/v1/decide', payload, 30000);
  }

  private async post<T>(
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      this.logger.warn(`doc-engine ${path} failed (${res.status}): ${text}`);
      throw new Error(
        `doc-engine ${path} returned HTTP ${res.status}: ${text.slice(0, 300)}`,
      );
    }

    return (await res.json()) as T;
  }
}
