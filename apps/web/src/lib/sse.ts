import { getApiBaseUrl } from "./api";
import type { SSEProgressEvent } from "./types";

export function buildDocumentEventsUrl(
  documentId: string,
  token: string | null,
): string {
  const base = getApiBaseUrl();
  const url = `${base}/api/v1/documents/${encodeURIComponent(documentId)}/events`;
  if (!token) return url;
  return `${url}?token=${encodeURIComponent(token)}`;
}

export function parseProgressEvent(raw: string): SSEProgressEvent | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SSEProgressEvent>;
    if (!parsed || typeof parsed !== "object" || !parsed.document_id) {
      return null;
    }
    return {
      document_id: String(parsed.document_id),
      job_id: String(parsed.job_id ?? ""),
      status: String(parsed.status ?? "queued"),
      stage: String(parsed.stage ?? "queued"),
      progress_pct: Number(parsed.progress_pct ?? 0),
      pages_processed: Number(parsed.pages_processed ?? 0),
      page_count: Number(parsed.page_count ?? 0),
      message: String(parsed.message ?? ""),
      timestamp: String(parsed.timestamp ?? new Date().toISOString()),
      extraction_model: parsed.extraction_model,
      escalated: parsed.escalated,
      decision_provider: parsed.decision_provider,
    };
  } catch {
    return null;
  }
}

export interface ProgressSubscriptionHandlers {
  onProgress: (event: SSEProgressEvent) => void;
  onError?: (err: Event) => void;
}

export function subscribeDocumentProgress(
  documentId: string,
  token: string | null,
  handlers: ProgressSubscriptionHandlers,
): () => void {
  if (typeof EventSource === "undefined") {
    return () => {};
  }

  const url = buildDocumentEventsUrl(documentId, token);
  const source = new EventSource(url);

  const handlePayload = (evt: MessageEvent<string>) => {
    const parsed = parseProgressEvent(evt.data);
    if (parsed) {
      handlers.onProgress(parsed);
    }
  };

  source.addEventListener("progress", handlePayload as EventListener);
  source.onmessage = handlePayload;
  if (handlers.onError) {
    source.onerror = handlers.onError;
  }

  return () => {
    source.removeEventListener("progress", handlePayload as EventListener);
    source.close();
  };
}
