"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Cpu,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { ConfidenceMeter } from "@/components/ConfidenceMeter";
import { StatusBadge } from "@/components/StatusBadge";
import { useAuth } from "@/components/AuthContext";
import { api } from "@/lib/api";
import {
  formatCurrency,
  formatDateTime,
  formatDurationMs,
  formatPercent,
} from "@/lib/format";
import type {
  DecisionAnswer,
  DocumentDetailResponse,
  DocumentPage,
  ExtractedRecord,
  TriageResponse,
} from "@/lib/types";

const PAGES_LIMIT = 5;

export default function DocumentInspectorPage() {
  const params = useParams<{ id: string }>();
  const documentId = params?.id ?? "";
  const { user } = useAuth();

  const [detail, setDetail] = useState<DocumentDetailResponse | null>(null);
  const [selectedRecordIdx, setSelectedRecordIdx] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Left pane viewer state
  const [viewerMode, setViewerMode] = useState<"file" | "pages">("file");
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [blobMime, setBlobMime] = useState<string>("");
  const [fileLoading, setFileLoading] = useState(false);
  const [zoom, setZoom] = useState(1);

  // Paginated pages / sheets state
  const [pages, setPages] = useState<DocumentPage[]>([]);
  const [pagesTotal, setPagesTotal] = useState(0);
  const [pagesOffset, setPagesOffset] = useState(0);
  const [pagesLoading, setPagesLoading] = useState(false);

  // Triage state
  const [triageResult, setTriageResult] = useState<TriageResponse | null>(null);
  const [triageLoading, setTriageLoading] = useState(false);

  // Manual correction form state
  const [formState, setFormState] = useState({
    invoice_number: "",
    invoice_date: "",
    supplier_name: "",
    customer_name: "",
    currency: "",
    subtotal: "",
    tax: "",
    total: "",
    reason: "",
  });
  const [saving, setSaving] = useState(false);
  const [approving, setApproving] = useState(false);
  const [actionBanner, setActionBanner] = useState<string | null>(null);
  const [historyTab, setHistoryTab] = useState<"none" | "corrections" | "jobs">(
    "none",
  );

  const loadDetail = useCallback(async () => {
    if (!user || !documentId) return;
    setLoading(true);
    setError(null);
    try {
      const data = await api.getDocumentDetail(documentId);
      setDetail(data);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load document detail",
      );
    } finally {
      setLoading(false);
    }
  }, [user, documentId]);

  const loadPages = useCallback(
    async (offset: number) => {
      if (!user || !documentId) return;
      setPagesLoading(true);
      try {
        const res = await api.getDocumentPages(documentId, {
          limit: PAGES_LIMIT,
          offset,
        });
        setPages(res.items);
        setPagesTotal(res.total);
        setPagesOffset(offset);
      } catch {
        // Keep existing pages on transient error
      } finally {
        setPagesLoading(false);
      }
    },
    [user, documentId],
  );

  useEffect(() => {
    loadDetail();
    loadPages(0);
  }, [loadDetail, loadPages]);

  useEffect(() => {
    if (!user || !documentId) return;
    let active = true;
    let createdUrl: string | null = null;
    setFileLoading(true);

    api
      .fetchDocumentBlobUrl(documentId)
      .then((res) => {
        if (!active) {
          URL.revokeObjectURL(res.url);
          return;
        }
        createdUrl = res.url;
        setBlobUrl(res.url);
        setBlobMime(res.mimeType);
      })
      .catch(() => {
        if (active) setBlobUrl(null);
      })
      .finally(() => {
        if (active) setFileLoading(false);
      });

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [user, documentId]);

  const activeRecord: ExtractedRecord | null =
    detail?.records[selectedRecordIdx] ?? detail?.records[0] ?? null;

  useEffect(() => {
    if (!activeRecord) return;
    setFormState({
      invoice_number: activeRecord.invoice_number ?? "",
      invoice_date: activeRecord.invoice_date ?? "",
      supplier_name: activeRecord.supplier_name ?? "",
      customer_name: activeRecord.customer_name ?? "",
      currency: activeRecord.currency ?? "USD",
      subtotal:
        activeRecord.subtotal !== null && activeRecord.subtotal !== undefined
          ? String(activeRecord.subtotal)
          : "",
      tax:
        activeRecord.tax !== null && activeRecord.tax !== undefined
          ? String(activeRecord.tax)
          : "",
      total:
        activeRecord.total !== null && activeRecord.total !== undefined
          ? String(activeRecord.total)
          : "",
      reason: "",
    });
  }, [activeRecord]);

  async function handleRunTriage() {
    if (!documentId) return;
    setTriageLoading(true);
    setActionBanner(null);
    try {
      const res = await api.triageDocument(documentId, { task: "page_triage" });
      setTriageResult(res);
      setActionBanner("Completed calibrated gemini-decision-1 triage.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Triage failed");
    } finally {
      setTriageLoading(false);
    }
  }

  async function handleSaveCorrection(e: React.FormEvent) {
    e.preventDefault();
    if (!activeRecord) return;
    setSaving(true);
    setActionBanner(null);
    setError(null);
    try {
      await api.correctRecord(activeRecord.id, {
        invoice_number: formState.invoice_number || undefined,
        invoice_date: formState.invoice_date || undefined,
        supplier_name: formState.supplier_name || undefined,
        customer_name: formState.customer_name || undefined,
        currency: formState.currency || undefined,
        subtotal:
          formState.subtotal !== "" ? Number(formState.subtotal) : undefined,
        tax: formState.tax !== "" ? Number(formState.tax) : undefined,
        total: formState.total !== "" ? Number(formState.total) : undefined,
        reason: formState.reason || "Manual operator correction",
      });
      await loadDetail();
      setActionBanner("Correction saved and validation re-evaluated.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save correction");
    } finally {
      setSaving(false);
    }
  }

  async function handleApproveRecord() {
    if (!activeRecord) return;
    setApproving(true);
    setActionBanner(null);
    setError(null);
    try {
      await api.approveRecord(activeRecord.id);
      await loadDetail();
      setActionBanner("Record approved and review flag cleared.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Approval failed");
    } finally {
      setApproving(false);
    }
  }

  const doc = detail?.document;
  const isPdf =
    blobMime.includes("pdf") || doc?.file_ext?.toLowerCase() === ".pdf";
  const isImage =
    blobMime.startsWith("image/") ||
    [".png", ".jpg", ".jpeg", ".tiff", ".tif"].includes(
      doc?.file_ext?.toLowerCase() ?? "",
    );

  const recordErrors = (detail?.validation_errors ?? []).filter(
    (ve) => !activeRecord || ve.record_id === activeRecord.id,
  );
  const openErrorsCount = recordErrors.filter((ve) => !ve.resolved).length;

  const triageAnswers = triageResult?.answers
    ? Object.entries(triageResult.answers)
    : activeRecord?.decision_triage?.answers
      ? Object.entries(activeRecord.decision_triage.answers)
      : [];

  const fieldConfidences = activeRecord?.field_confidences ?? {};

  return (
    <AppShell
      title={doc?.filename ?? "Document Inspector"}
      subtitle={
        doc
          ? `${doc.file_ext.toUpperCase()} • ${doc.page_count} page(s) • Uploaded ${formatDateTime(doc.created_at)}`
          : "Loading document metadata..."
      }
      actions={
        <div className="flex items-center gap-2">
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back
          </Link>
          {doc ? <StatusBadge value={doc.status} /> : null}
          <button
            type="button"
            onClick={() => loadDetail()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      }
    >
      {error ? (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          {error}
        </div>
      ) : null}

      {actionBanner ? (
        <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {actionBanner}
        </div>
      ) : null}

      <div className="grid gap-6 xl:grid-cols-12">
        {/* LEFT PANE: Authentic Document & Paginated Pages Viewer */}
        <section className="flex flex-col rounded-xl border border-slate-200 bg-white xl:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs font-medium">
              <button
                type="button"
                onClick={() => setViewerMode("file")}
                className={`rounded-md px-3 py-1.5 transition-colors ${
                  viewerMode === "file"
                    ? "bg-white text-[#0F2A4A] shadow-xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                Original File
              </button>
              <button
                type="button"
                onClick={() => setViewerMode("pages")}
                className={`rounded-md px-3 py-1.5 transition-colors ${
                  viewerMode === "pages"
                    ? "bg-white text-[#0F2A4A] shadow-xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                Pages / Sheets ({pagesTotal})
              </button>
            </div>

            {viewerMode === "file" && isImage ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label="Zoom out"
                  onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))}
                  className="rounded-md border border-slate-200 p-1.5 text-slate-700 hover:bg-slate-50"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <span className="px-2 text-xs font-medium text-slate-600 tabular-nums">
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  type="button"
                  aria-label="Zoom in"
                  onClick={() => setZoom((z) => Math.min(3, z + 0.25))}
                  className="rounded-md border border-slate-200 p-1.5 text-slate-700 hover:bg-slate-50"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Reset zoom"
                  onClick={() => setZoom(1)}
                  className="rounded-md border border-slate-200 p-1.5 text-slate-700 hover:bg-slate-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : null}
          </div>

          <div className="min-h-[540px] flex-1 p-4">
            {viewerMode === "file" ? (
              fileLoading ? (
                <div className="flex h-[520px] items-center justify-center text-sm text-slate-500">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Loading document stream...
                </div>
              ) : blobUrl && isPdf ? (
                <iframe
                  src={blobUrl}
                  title={doc?.filename ?? "PDF Viewer"}
                  className="h-[680px] w-full rounded-lg border border-slate-200"
                />
              ) : blobUrl && isImage ? (
                <div className="flex h-[680px] items-center justify-center overflow-auto rounded-lg border border-slate-200 bg-slate-100 p-4">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={blobUrl}
                    alt={doc?.filename ?? "Uploaded image"}
                    style={{
                      transform: `scale(${zoom})`,
                      transformOrigin: "center center",
                    }}
                    className="max-h-full max-w-full rounded shadow-sm transition-transform duration-150"
                  />
                </div>
              ) : (
                <div className="flex h-[520px] flex-col items-center justify-center rounded-lg border border-dashed border-slate-300 bg-slate-50 p-6 text-center">
                  <p className="text-sm font-medium text-slate-700">
                    Binary preview is best inspected in the Pages / Sheets tab for{" "}
                    {doc?.file_ext?.toUpperCase() || "this format"}.
                  </p>
                  <button
                    type="button"
                    onClick={() => setViewerMode("pages")}
                    className="mt-3 rounded-lg bg-[#0E7490] px-4 py-2 text-xs font-semibold text-white hover:bg-[#0c627a]"
                  >
                    Open Pages / Sheets Viewer
                  </button>
                </div>
              )
            ) : (
              <div className="flex h-full flex-col">
                <div className="mb-3 flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-600 tabular-nums">
                    Showing {pages.length} of {pagesTotal} parsed pages/sheets
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={pagesOffset === 0 || pagesLoading}
                      onClick={() =>
                        loadPages(Math.max(0, pagesOffset - PAGES_LIMIT))
                      }
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                      Prev
                    </button>
                    <button
                      type="button"
                      disabled={
                        pagesOffset + PAGES_LIMIT >= pagesTotal || pagesLoading
                      }
                      onClick={() => loadPages(pagesOffset + PAGES_LIMIT)}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                    >
                      Next
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <div className="space-y-3 overflow-y-auto">
                  {pagesLoading ? (
                    <div className="py-12 text-center text-sm text-slate-500">
                      Loading pages...
                    </div>
                  ) : pages.length === 0 ? (
                    <div className="py-12 text-center text-sm text-slate-500">
                      No parsed pages recorded yet.
                    </div>
                  ) : (
                    pages.map((p) => (
                      <div
                        key={p.id}
                        className="rounded-lg border border-slate-200 bg-slate-50 p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2 text-xs">
                          <span className="font-semibold text-[#0F2A4A] tabular-nums">
                            Page {p.page_number}
                            {p.sheet_name ? ` — Sheet: ${p.sheet_name}` : ""}
                          </span>
                          <div className="flex items-center gap-2">
                            <StatusBadge value={p.status} />
                            <span className="text-slate-600 tabular-nums">
                              OCR:{" "}
                              {p.ocr_confidence !== null
                                ? formatPercent(p.ocr_confidence)
                                : "—"}
                            </span>
                          </div>
                        </div>
                        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap font-sans text-xs leading-relaxed text-slate-700">
                          {p.raw_text || "(Empty page text)"}
                        </pre>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </section>

        {/* RIGHT PANE: Structured Records, Triage, Validation & Corrections */}
        <section className="space-y-5 xl:col-span-6">
          {/* Record Selector */}
          {detail && detail.records.length > 1 ? (
            <div className="flex items-center gap-2 overflow-x-auto rounded-xl border border-slate-200 bg-white p-3">
              <span className="text-xs font-semibold text-slate-600">
                Records:
              </span>
              {detail.records.map((rec, idx) => (
                <button
                  key={rec.id}
                  type="button"
                  onClick={() => setSelectedRecordIdx(idx)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    idx === selectedRecordIdx
                      ? "bg-[#0F2A4A] text-white"
                      : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                  }`}
                >
                  #{idx + 1} {rec.invoice_number || "Record"}
                </button>
              ))}
            </div>
          ) : null}

          {/* gemini-decision-1 Triage & Risk Card */}
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-[#0E7490]" />
                <h2 className="text-sm font-semibold text-[#0F2A4A]">
                  gemini-decision-1 Triage &amp; Risk Assessment
                </h2>
              </div>
              <div className="flex items-center gap-2">
                <StatusBadge
                  value="zero-tokens"
                  tone="teal"
                  label={`${triageResult?.output_tokens ?? 0} output tokens`}
                />
                <button
                  type="button"
                  onClick={handleRunTriage}
                  disabled={triageLoading}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-[#0F2A4A] hover:bg-slate-50 disabled:opacity-50"
                >
                  {triageLoading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5 text-[#0E7490]" />
                  )}
                  Re-run Triage
                </button>
              </div>
            </div>

            {triageResult?.provider || activeRecord?.extraction_model ? (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-600">
                <span>
                  Extraction:{" "}
                  <strong className="text-slate-900">
                    {activeRecord?.extraction_model ?? "—"}
                  </strong>
                </span>
                <span>•</span>
                <span>
                  Decision Provider:{" "}
                  <strong className="text-slate-900">
                    {triageResult?.provider ??
                      activeRecord?.decision_triage?.triage_provider ??
                      "gemini-decision-1"}
                  </strong>
                </span>
              </div>
            ) : null}

            {triageAnswers.length > 0 ? (
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                {triageAnswers.map(([key, ans]: [string, DecisionAnswer]) => {
                  const scoreVal =
                    ans.type === "noul"
                      ? ans.noul ?? ans.confidence ?? 0
                      : ans.type === "score"
                        ? ans.score ?? ans.confidence ?? 0
                        : ans.confidence ?? 0;
                  return (
                    <div
                      key={key}
                      className="rounded-lg border border-slate-200 bg-slate-50/70 p-3"
                    >
                      <ConfidenceMeter
                        label={key.replace(/_/g, " ")}
                        value={scoreVal}
                        sublabel={ans.choice ? `(${ans.choice})` : `(${ans.type})`}
                      />
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="mt-3 text-xs text-slate-500">
                Click &ldquo;Re-run Triage&rdquo; to evaluate calibrated Noul / Choice / Score probabilities via `gemini-decision-1`.
              </p>
            )}
          </div>

          {/* Validation Errors */}
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[#0F2A4A]">
                Validation Checks
              </h2>
              {openErrorsCount > 0 ? (
                <StatusBadge
                  value="error"
                  label={`${openErrorsCount} open issue(s)`}
                />
              ) : (
                <StatusBadge value="completed" label="All rules passing" />
              )}
            </div>

            {recordErrors.length === 0 ? (
              <p className="mt-2 text-xs text-slate-500">
                No validation discrepancies detected on this record.
              </p>
            ) : (
              <ul className="mt-3 space-y-2">
                {recordErrors.map((errItem) => (
                  <li
                    key={errItem.id}
                    className={`rounded-lg border p-3 text-xs ${
                      errItem.resolved
                        ? "border-emerald-200 bg-emerald-50/60"
                        : "border-red-200 bg-red-50/60"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900">
                        {errItem.rule_code} ({errItem.field_name})
                      </span>
                      <StatusBadge
                        value={errItem.resolved ? "resolved" : errItem.severity}
                      />
                    </div>
                    <p className="mt-1 text-slate-700">{errItem.message}</p>
                    {errItem.expected_value || errItem.actual_value ? (
                      <div className="mt-1 text-slate-600 tabular-nums">
                        Expected: <strong>{errItem.expected_value ?? "—"}</strong>{" "}
                        | Actual: <strong>{errItem.actual_value ?? "—"}</strong>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Structured Fields & Manual Correction Form */}
          {activeRecord ? (
            <form
              onSubmit={handleSaveCorrection}
              className="rounded-xl border border-slate-200 bg-white p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                <div>
                  <h2 className="text-sm font-semibold text-[#0F2A4A]">
                    Extracted Invoice Fields
                  </h2>
                  <p className="text-xs text-slate-500">
                    Provenance: Pages {activeRecord.page_start ?? 1}–
                    {activeRecord.page_end ?? 1}
                    {activeRecord.sheet_name
                      ? ` • Sheet: ${activeRecord.sheet_name}`
                      : ""}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <StatusBadge value={activeRecord.review_status} />
                  {activeRecord.needs_manual_review ? (
                    <StatusBadge value="needs_review" label="Needs review" />
                  ) : null}
                </div>
              </div>

              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Invoice Number
                  </label>
                  <input
                    type="text"
                    value={formState.invoice_number}
                    onChange={(e) =>
                      setFormState((s) => ({
                        ...s,
                        invoice_number: e.target.value,
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 focus:border-[#0E7490] focus:outline-none"
                  />
                  {fieldConfidences.invoice_number !== undefined ? (
                    <div className="mt-1.5">
                      <ConfidenceMeter
                        label="Confidence"
                        value={fieldConfidences.invoice_number}
                      />
                    </div>
                  ) : null}
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Invoice Date
                  </label>
                  <input
                    type="text"
                    value={formState.invoice_date}
                    onChange={(e) =>
                      setFormState((s) => ({
                        ...s,
                        invoice_date: e.target.value,
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 tabular-nums focus:border-[#0E7490] focus:outline-none"
                  />
                  {fieldConfidences.invoice_date !== undefined ? (
                    <div className="mt-1.5">
                      <ConfidenceMeter
                        label="Confidence"
                        value={fieldConfidences.invoice_date}
                      />
                    </div>
                  ) : null}
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Supplier Name
                  </label>
                  <input
                    type="text"
                    value={formState.supplier_name}
                    onChange={(e) =>
                      setFormState((s) => ({
                        ...s,
                        supplier_name: e.target.value,
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 focus:border-[#0E7490] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Customer Name
                  </label>
                  <input
                    type="text"
                    value={formState.customer_name}
                    onChange={(e) =>
                      setFormState((s) => ({
                        ...s,
                        customer_name: e.target.value,
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 focus:border-[#0E7490] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Currency
                  </label>
                  <input
                    type="text"
                    value={formState.currency}
                    onChange={(e) =>
                      setFormState((s) => ({ ...s, currency: e.target.value }))
                    }
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 focus:border-[#0E7490] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Subtotal
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={formState.subtotal}
                    onChange={(e) =>
                      setFormState((s) => ({ ...s, subtotal: e.target.value }))
                    }
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 tabular-nums focus:border-[#0E7490] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Tax
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={formState.tax}
                    onChange={(e) =>
                      setFormState((s) => ({ ...s, tax: e.target.value }))
                    }
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 tabular-nums focus:border-[#0E7490] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Total
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={formState.total}
                    onChange={(e) =>
                      setFormState((s) => ({ ...s, total: e.target.value }))
                    }
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-semibold text-[#0F2A4A] tabular-nums focus:border-[#0E7490] focus:outline-none"
                  />
                </div>
              </div>

              {/* Line Items Table */}
              {activeRecord.line_items && activeRecord.line_items.length > 0 ? (
                <div className="mt-5">
                  <h3 className="text-xs font-semibold text-slate-700">
                    Line Items ({activeRecord.line_items.length})
                  </h3>
                  <div className="mt-2 overflow-x-auto rounded-lg border border-slate-200">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="bg-slate-50 text-slate-600">
                        <tr>
                          <th className="px-3 py-2">Description</th>
                          <th className="px-3 py-2 text-right">Qty</th>
                          <th className="px-3 py-2 text-right">Unit Price</th>
                          <th className="px-3 py-2 text-right">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {activeRecord.line_items.map((li, idx) => (
                          <tr key={`${li.description}-${idx}`}>
                            <td className="px-3 py-2 text-slate-900">
                              {li.description}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {li.quantity ?? "—"}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {formatCurrency(li.unit_price, formState.currency)}
                            </td>
                            <td className="px-3 py-2 text-right font-medium tabular-nums">
                              {formatCurrency(li.amount, formState.currency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : null}

              <div className="mt-4">
                <label className="block text-xs font-medium text-slate-700">
                  Correction Reason (for immutable audit trail)
                </label>
                <input
                  type="text"
                  value={formState.reason}
                  onChange={(e) =>
                    setFormState((s) => ({ ...s, reason: e.target.value }))
                  }
                  placeholder="e.g. Fixed OCR digit misread on total"
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 focus:border-[#0E7490] focus:outline-none"
                />
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#0E7490] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#0c627a] disabled:opacity-50"
                >
                  {saving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  Save Correction &amp; Re-validate
                </button>

                <button
                  type="button"
                  onClick={handleApproveRecord}
                  disabled={
                    approving || activeRecord.review_status === "approved"
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50"
                >
                  {approving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  )}
                  {activeRecord.review_status === "approved"
                    ? "Approved"
                    : "Approve Record"}
                </button>
              </div>
            </form>
          ) : (
            <div className="rounded-xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
              <AlertCircle className="mx-auto mb-2 h-5 w-5 text-slate-400" />
              No extracted records available for this document yet.
            </div>
          )}

          {/* Collapsible Audit & Processing History */}
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap items-center gap-2">
              <History className="h-4 w-4 text-slate-500" />
              <button
                type="button"
                onClick={() =>
                  setHistoryTab((t) =>
                    t === "corrections" ? "none" : "corrections",
                  )
                }
                className={`rounded-md px-3 py-1 text-xs font-semibold ${
                  historyTab === "corrections"
                    ? "bg-[#0F2A4A] text-white"
                    : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                }`}
              >
                Correction History ({detail?.corrections.length ?? 0})
              </button>
              <button
                type="button"
                onClick={() =>
                  setHistoryTab((t) => (t === "jobs" ? "none" : "jobs"))
                }
                className={`rounded-md px-3 py-1 text-xs font-semibold ${
                  historyTab === "jobs"
                    ? "bg-[#0F2A4A] text-white"
                    : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                }`}
              >
                Processing History ({detail?.jobs.length ?? 0})
              </button>
            </div>

            {historyTab === "corrections" ? (
              <div className="mt-3 space-y-2">
                {(detail?.corrections ?? []).length === 0 ? (
                  <p className="text-xs text-slate-500">
                    No manual corrections recorded.
                  </p>
                ) : (
                  detail?.corrections.map((c) => (
                    <div
                      key={c.id}
                      className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs"
                    >
                      <div className="flex justify-between font-medium text-slate-900">
                        <span>{c.field_name}</span>
                        <span className="text-slate-500 tabular-nums">
                          {formatDateTime(c.created_at)}
                        </span>
                      </div>
                      <div className="mt-1 text-slate-600">
                        {c.old_value ?? "—"} →{" "}
                        <strong className="text-slate-900">
                          {c.new_value ?? "—"}
                        </strong>
                      </div>
                      {c.reason ? (
                        <div className="mt-1 text-slate-500">
                          Reason: {c.reason}
                        </div>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            ) : null}

            {historyTab === "jobs" ? (
              <div className="mt-3 space-y-2">
                {(detail?.jobs ?? []).map((job) => (
                  <div
                    key={job.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs"
                  >
                    <div>
                      <span className="font-semibold text-slate-900">
                        {job.job_type} (attempt #{job.attempt})
                      </span>
                      <div className="text-slate-500 tabular-nums">
                        {formatDateTime(job.created_at)} •{" "}
                        {formatDurationMs(job.duration_ms)}
                      </div>
                    </div>
                    <StatusBadge value={job.status} />
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </section>
      </div>
    </AppShell>
  );
}
