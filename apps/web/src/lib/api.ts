import { clearAuthStorage, getToken } from "./auth";
import type {
  AuthResponse,
  DocumentDetailResponse,
  DocumentItem,
  DocumentPagesResponse,
  ExtractedRecord,
  HealthResponse,
  MetricsOverviewResponse,
  PaginatedResponse,
  ProcessingJobItem,
  ReconciliationFinding,
  ReconciliationRun,
  ReconciliationRunDetail,
  SearchResponse,
  TriageResponse,
  UploadResponse,
  UserProfile,
} from "./types";

export function getApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  return "http://localhost:4000";
}

export class ApiError extends Error {
  status: number;
  details: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
  }
}

async function apiFetch<T>(
  path: string,
  options: RequestInit = {},
  requireAuth = true,
): Promise<T> {
  const baseUrl = getApiBaseUrl();
  const headers = new Headers(options.headers);

  if (requireAuth) {
    const token = getToken();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
  }

  if (
    options.body &&
    !(options.body instanceof FormData) &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    ...options,
    headers,
    cache: "no-store",
  });

  if (response.status === 401 && requireAuth) {
    clearAuthStorage();
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!response.ok) {
    const msg =
      typeof parsed === "object" &&
      parsed !== null &&
      "message" in parsed &&
      typeof (parsed as { message: unknown }).message === "string"
        ? (parsed as { message: string }).message
        : `Request failed with status ${response.status}`;
    throw new ApiError(msg, response.status, parsed);
  }

  return parsed as T;
}

export const api = {
  login(email: string, password: string): Promise<AuthResponse> {
    return apiFetch<AuthResponse>(
      "/auth/login",
      {
        method: "POST",
        body: JSON.stringify({ email, password }),
      },
      false,
    );
  },

  register(email: string, password: string): Promise<AuthResponse> {
    return apiFetch<AuthResponse>(
      "/auth/register",
      {
        method: "POST",
        body: JSON.stringify({ email, password }),
      },
      false,
    );
  },

  getMe(): Promise<UserProfile> {
    return apiFetch<UserProfile>("/auth/me");
  },

  getHealth(): Promise<HealthResponse> {
    return apiFetch<HealthResponse>("/health", {}, false);
  },

  getMetricsOverview(): Promise<MetricsOverviewResponse> {
    return apiFetch<MetricsOverviewResponse>("/metrics/overview");
  },

  listDocuments(params?: {
    status?: string;
    format?: string;
    search?: string;
    needs_manual_review?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<PaginatedResponse<DocumentItem>> {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.format) qs.set("format", params.format);
    if (params?.search) qs.set("search", params.search);
    if (typeof params?.needs_manual_review === "boolean") {
      qs.set("needs_manual_review", String(params.needs_manual_review));
    }
    if (params?.limit) qs.set("limit", String(params.limit));
    if (typeof params?.offset === "number") {
      qs.set("offset", String(params.offset));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<PaginatedResponse<DocumentItem>>(`/documents${suffix}`);
  },

  getDocumentDetail(id: string): Promise<DocumentDetailResponse> {
    return apiFetch<DocumentDetailResponse>(`/documents/${encodeURIComponent(id)}`);
  },

  getDocumentPages(
    id: string,
    params?: { limit?: number; offset?: number; page?: number },
  ): Promise<DocumentPagesResponse> {
    const limit = params?.limit ?? 10;
    const offset =
      typeof params?.offset === "number"
        ? params.offset
        : params?.page && params.page > 0
          ? (params.page - 1) * limit
          : 0;
    const qs = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
    });
    return apiFetch<DocumentPagesResponse>(
      `/documents/${encodeURIComponent(id)}/pages?${qs.toString()}`,
    );
  },

  async fetchDocumentBlobUrl(id: string): Promise<{ url: string; mimeType: string }> {
    const baseUrl = getApiBaseUrl();
    const token = getToken();
    const headers = new Headers();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    const res = await fetch(
      `${baseUrl}/api/v1/documents/${encodeURIComponent(id)}/file`,
      { headers },
    );
    if (!res.ok) {
      throw new ApiError(`Failed to load document file (${res.status})`, res.status);
    }
    const blob = await res.blob();
    return {
      url: URL.createObjectURL(blob),
      mimeType: res.headers.get("Content-Type") || blob.type || "application/octet-stream",
    };
  },

  uploadDocuments(files: File[]): Promise<UploadResponse> {
    const formData = new FormData();
    for (const file of files) {
      formData.append("files", file);
    }
    return apiFetch<UploadResponse>("/documents/upload", {
      method: "POST",
      body: formData,
    });
  },

  reprocessDocument(
    id: string,
    scope: "full" | "failed_only" = "full",
  ): Promise<{ document_id: string; job: ProcessingJobItem; scope: string }> {
    return apiFetch(`/documents/${encodeURIComponent(id)}/reprocess`, {
      method: "POST",
      body: JSON.stringify({ scope }),
    });
  },

  triageDocument(
    id: string,
    payload?: { task?: string; context?: Record<string, unknown> },
  ): Promise<TriageResponse> {
    return apiFetch<TriageResponse>(
      `/documents/${encodeURIComponent(id)}/triage`,
      {
        method: "POST",
        body: JSON.stringify(payload ?? { task: "page_triage" }),
      },
    );
  },

  deleteDocument(id: string): Promise<{ deleted: true; id: string }> {
    return apiFetch(`/documents/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  correctRecord(
    recordId: string,
    payload: {
      invoice_number?: string;
      invoice_date?: string;
      supplier_name?: string;
      customer_name?: string;
      currency?: string;
      subtotal?: number;
      tax?: number;
      total?: number;
      line_items?: ExtractedRecord["line_items"];
      reason?: string;
    },
  ): Promise<{
    record: ExtractedRecord;
    validation_errors: DocumentDetailResponse["validation_errors"];
    corrections: DocumentDetailResponse["corrections"];
  }> {
    return apiFetch(`/records/${encodeURIComponent(recordId)}/correct`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
  },

  approveRecord(recordId: string): Promise<{ record: ExtractedRecord }> {
    return apiFetch(`/records/${encodeURIComponent(recordId)}/approve`, {
      method: "POST",
    });
  },

  searchRecords(params: {
    q?: string;
    mode?: "hybrid" | "keyword" | "semantic";
    supplier?: string;
    currency?: string;
    status?: string;
    needs_review?: boolean;
    file_ext?: string;
    date_from?: string;
    date_to?: string;
    min_total?: number;
    max_total?: number;
    limit?: number;
    offset?: number;
  }): Promise<SearchResponse> {
    const qs = new URLSearchParams();
    if (params.q) qs.set("q", params.q);
    if (params.mode) qs.set("mode", params.mode);
    if (params.supplier) qs.set("supplier", params.supplier);
    if (params.currency) qs.set("currency", params.currency);
    if (params.status) qs.set("status", params.status);
    if (typeof params.needs_review === "boolean") {
      qs.set("needs_review", String(params.needs_review));
    }
    if (params.file_ext) qs.set("file_ext", params.file_ext);
    if (params.date_from) qs.set("date_from", params.date_from);
    if (params.date_to) qs.set("date_to", params.date_to);
    if (typeof params.min_total === "number" && !Number.isNaN(params.min_total)) {
      qs.set("min_total", String(params.min_total));
    }
    if (typeof params.max_total === "number" && !Number.isNaN(params.max_total)) {
      qs.set("max_total", String(params.max_total));
    }
    if (params.limit) qs.set("limit", String(params.limit));
    if (typeof params.offset === "number") qs.set("offset", String(params.offset));
    return apiFetch<SearchResponse>(`/search?${qs.toString()}`);
  },

  runReconciliation(payload: {
    mode: "PDF_VS_PDF" | "PDF_VS_EXCEL" | "invoice_vs_statement";
    source_document_ids: string[];
    target_document_ids: string[];
    tolerances?: { amount_abs?: number; date_days?: number };
  }): Promise<ReconciliationRunDetail> {
    return apiFetch<ReconciliationRunDetail>("/reconciliation/run", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  listReconciliationRuns(
    limit = 20,
    offset = 0,
  ): Promise<PaginatedResponse<ReconciliationRun>> {
    return apiFetch<PaginatedResponse<ReconciliationRun>>(
      `/reconciliation/runs?limit=${limit}&offset=${offset}`,
    );
  },

  getReconciliationRun(runId: string): Promise<ReconciliationRunDetail> {
    return apiFetch<ReconciliationRunDetail>(
      `/reconciliation/runs/${encodeURIComponent(runId)}`,
    );
  },

  resolveReconciliationFinding(
    findingId: string,
    payload: { resolved?: boolean; resolution_note?: string },
  ): Promise<{ finding: ReconciliationFinding }> {
    return apiFetch(`/reconciliation/findings/${encodeURIComponent(findingId)}/resolve`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
  },

  listJobs(params?: {
    status?: string;
    document_id?: string;
    limit?: number;
    offset?: number;
  }): Promise<PaginatedResponse<ProcessingJobItem>> {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.document_id) qs.set("document_id", params.document_id);
    if (params?.limit) qs.set("limit", String(params.limit));
    if (typeof params?.offset === "number") {
      qs.set("offset", String(params.offset));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<PaginatedResponse<ProcessingJobItem>>(`/jobs${suffix}`);
  },
};
