"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Cpu,
  FileSearch,
  FileText,
  RefreshCw,
  UploadCloud,
} from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { StatusBadge } from "@/components/StatusBadge";
import { useAuth } from "@/components/AuthContext";
import { api } from "@/lib/api";
import {
  formatDateTime,
  formatDurationMs,
  formatNumber,
  formatPercent,
} from "@/lib/format";
import type { DocumentItem, MetricsOverviewResponse } from "@/lib/types";

export default function MissionControlPage() {
  const { user } = useAuth();
  const [metrics, setMetrics] = useState<MetricsOverviewResponse | null>(null);
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadDashboard = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setError(null);
    try {
      const [overview, docs] = await Promise.all([
        api.getMetricsOverview(),
        api.listDocuments({ limit: 15, offset: 0 }),
      ]);
      setMetrics(overview);
      setDocuments(docs.items);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load mission control",
      );
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  const totalDocs = metrics?.documents.total ?? 0;
  const completedDocs =
    (metrics?.documents.by_status["completed"] ?? 0) +
    (metrics?.documents.by_status["needs_review"] ?? 0);
  const successRate = totalDocs > 0 ? (completedDocs / totalDocs) * 100 : null;

  const extractionModels = Object.entries(
    metrics?.model_routing.by_extraction_model ?? {},
  );
  const decisionProviders = Object.entries(
    metrics?.model_routing.by_decision_provider ?? {},
  );

  return (
    <AppShell
      title="Mission Control"
      subtitle="Live document throughput, validation health, and model routing telemetry"
      actions={
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={loadDashboard}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
          <Link
            href="/search"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50"
          >
            <FileSearch className="h-3.5 w-3.5" />
            Search
          </Link>
          <Link
            href="/upload"
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#0E7490] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#0c627a]"
          >
            <UploadCloud className="h-3.5 w-3.5" />
            Upload Batch
          </Link>
        </div>
      }
    >
      {error ? (
        <div
          role="alert"
          className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          {error}
        </div>
      ) : null}

      {/* KPI Grid */}
      <section aria-label="Key operational metrics">
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex items-center justify-between text-xs font-medium text-slate-600">
              <span>Total Documents</span>
              <FileText className="h-4 w-4 text-[#0E7490]" />
            </div>
            <div className="mt-2 text-2xl font-bold text-[#0F2A4A] tabular-nums">
              {loading && !metrics ? "—" : formatNumber(totalDocs)}
            </div>
            <div className="mt-1 text-xs text-slate-500 tabular-nums">
              {formatNumber(metrics?.records.total ?? 0)} extracted records
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex items-center justify-between text-xs font-medium text-slate-600">
              <span>Extraction Success Rate</span>
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
            </div>
            <div className="mt-2 text-2xl font-bold text-emerald-700 tabular-nums">
              {loading && !metrics
                ? "—"
                : successRate === null
                  ? "0.0%"
                  : formatPercent(successRate)}
            </div>
            <div className="mt-1 text-xs text-slate-500 tabular-nums">
              {formatNumber(completedDocs)} processed of {formatNumber(totalDocs)}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex items-center justify-between text-xs font-medium text-slate-600">
              <span>Pending Manual Review</span>
              <AlertTriangle className="h-4 w-4 text-amber-600" />
            </div>
            <div className="mt-2 text-2xl font-bold text-amber-700 tabular-nums">
              {loading && !metrics
                ? "—"
                : formatNumber(metrics?.records.needs_manual_review ?? 0)}
            </div>
            <div className="mt-1 text-xs text-slate-500 tabular-nums">
              {formatNumber(metrics?.records.duplicates ?? 0)} flagged duplicates
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex items-center justify-between text-xs font-medium text-slate-600">
              <span>Open Validation Errors</span>
              <AlertTriangle className="h-4 w-4 text-red-600" />
            </div>
            <div className="mt-2 text-2xl font-bold text-red-700 tabular-nums">
              {loading && !metrics
                ? "—"
                : formatNumber(metrics?.validation_errors.open ?? 0)}
            </div>
            <div className="mt-1 text-xs text-slate-500 tabular-nums">
              {formatNumber(metrics?.validation_errors.resolved ?? 0)} resolved
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex items-center justify-between text-xs font-medium text-slate-600">
              <span>Avg Processing Latency</span>
              <Clock className="h-4 w-4 text-[#0E7490]" />
            </div>
            <div className="mt-2 text-2xl font-bold text-[#0F2A4A] tabular-nums">
              {loading && !metrics
                ? "—"
                : formatDurationMs(metrics?.jobs.avg_duration_ms)}
            </div>
            <div className="mt-1 text-xs text-slate-500 tabular-nums">
              {formatNumber(metrics?.jobs.completed ?? 0)} completed jobs
            </div>
          </div>
        </div>
      </section>

      {/* Model Routing & Decision Telemetry */}
      <section className="mt-6 grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#0F2A4A]">
              Extraction Model Routing & Escalations
            </h2>
            <Cpu className="h-4 w-4 text-[#0E7490]" />
          </div>
          <p className="mt-1 text-xs text-slate-600">
            Distribution across primary (`gemini-4-hydrogen`), escalated (`gemini-4-neon`), and fallback (`ollama` / `heuristic`) providers.
          </p>

          <div className="mt-4 space-y-3">
            {extractionModels.length === 0 ? (
              <p className="text-sm text-slate-500">
                No extraction records processed yet.
              </p>
            ) : (
              extractionModels.map(([model, count]) => {
                const totalRecs = metrics?.records.total || 1;
                const pct = Math.round((count / totalRecs) * 100);
                return (
                  <div key={model} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-slate-800">{model}</span>
                      <span className="font-semibold text-slate-900 tabular-nums">
                        {formatNumber(count)} ({pct}%)
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                      <div
                        className="h-full rounded-full bg-[#0E7490] transition-[width] duration-200"
                        style={{ width: `${Math.min(100, pct)}%` }}
                      />
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-3 text-xs">
            <span className="text-slate-600">
              Auto-escalated to `gemini-4-neon`
            </span>
            <span className="font-semibold text-amber-700 tabular-nums">
              {formatNumber(metrics?.model_routing.escalations ?? 0)} records
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#0F2A4A]">
              Decision & Triage Provider Telemetry
            </h2>
            <StatusBadge
              value="gemini-decision-1"
              tone="teal"
              label="0 Output Tokens"
            />
          </div>
          <p className="mt-1 text-xs text-slate-600">
            Calibrated Noul / Choice / Score classifications across `gemini-decision-1`, `ollama`, and `local-calibrated`.
          </p>

          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {decisionProviders.length === 0 ? (
              <p className="text-sm text-slate-500 sm:col-span-2">
                No decision triage telemetry recorded yet.
              </p>
            ) : (
              decisionProviders.map(([provider, count]) => (
                <div
                  key={provider}
                  className="rounded-lg border border-slate-200 bg-slate-50/70 p-3"
                >
                  <div className="text-xs font-medium text-slate-600">
                    {provider}
                  </div>
                  <div className="mt-1 text-xl font-bold text-[#0F2A4A] tabular-nums">
                    {formatNumber(count)}
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-3 text-xs">
            <span className="text-slate-600">
              Failed / Dead-letter jobs
            </span>
            <Link
              href="/jobs"
              className="font-semibold text-[#0E7490] hover:underline tabular-nums"
            >
              {formatNumber(
                (metrics?.jobs.failed ?? 0) + (metrics?.jobs.dead_letter ?? 0),
              )}{" "}
              jobs
            </Link>
          </div>
        </div>
      </section>

      {/* Recent Documents Table */}
      <section className="mt-6 rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-[#0F2A4A]">
              Recent Documents
            </h2>
            <p className="text-xs text-slate-600">
              Latest ingested PDFs, scanned images, and spreadsheet workbooks
            </p>
          </div>
          <Link
            href="/upload"
            className="text-xs font-semibold text-[#0E7490] hover:underline"
          >
            Upload new batch
          </Link>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-600">
                <th className="px-5 py-3">Document</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Pages</th>
                <th className="px-4 py-3">Records</th>
                <th className="px-4 py-3">Open Errors</th>
                <th className="px-4 py-3">Uploaded</th>
                <th className="px-5 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {documents.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-5 py-8 text-center text-sm text-slate-500"
                  >
                    {loading
                      ? "Loading documents..."
                      : "No documents ingested yet. Upload a batch to begin."}
                  </td>
                </tr>
              ) : (
                documents.map((doc) => (
                  <tr
                    key={doc.id}
                    className="transition-colors hover:bg-slate-50/70"
                  >
                    <td className="px-5 py-3">
                      <Link
                        href={`/documents/${doc.id}`}
                        className="font-medium text-[#0F2A4A] hover:text-[#0E7490] hover:underline"
                      >
                        {doc.filename}
                      </Link>
                      <div className="text-xs text-slate-500">
                        {doc.file_ext.toUpperCase()}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge value={doc.status} />
                    </td>
                    <td className="px-4 py-3 text-slate-700 tabular-nums">
                      {doc.pages_processed} / {doc.page_count || "—"}
                    </td>
                    <td className="px-4 py-3 text-slate-700 tabular-nums">
                      {formatNumber(doc.record_count ?? 0)}
                    </td>
                    <td className="px-4 py-3 tabular-nums">
                      {(doc.open_error_count ?? 0) > 0 ? (
                        <StatusBadge
                          value="error"
                          label={`${doc.open_error_count} open`}
                        />
                      ) : (
                        <span className="text-xs text-slate-500">0</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600 tabular-nums">
                      {formatDateTime(doc.created_at)}
                    </td>
                    <td className="px-5 py-3 text-right">
                      <Link
                        href={`/documents/${doc.id}`}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-[#0F2A4A] transition-colors hover:border-[#0E7490] hover:text-[#0E7490]"
                      >
                        Inspect
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </Link>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </AppShell>
  );
}
