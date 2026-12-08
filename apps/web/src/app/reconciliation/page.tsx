"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  Cpu,
  GitCompareArrows,
  Loader2,
  Play,
} from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { StatusBadge } from "@/components/StatusBadge";
import { useAuth } from "@/components/AuthContext";
import { api } from "@/lib/api";
import { formatCurrency, formatDateTime, formatPercent } from "@/lib/format";
import type {
  DocumentItem,
  ReconciliationFinding,
  ReconciliationRun,
  ReconciliationRunDetail,
} from "@/lib/types";

export default function ReconciliationWorkbenchPage() {
  const { user } = useAuth();
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [runs, setRuns] = useState<ReconciliationRun[]>([]);
  const [activeRun, setActiveRun] = useState<ReconciliationRunDetail | null>(
    null,
  );

  const [mode, setMode] = useState<"PDF_VS_EXCEL" | "PDF_VS_PDF">(
    "PDF_VS_EXCEL",
  );
  const [sourceDocId, setSourceDocId] = useState("");
  const [targetDocId, setTargetDocId] = useState("");
  const [running, setRunning] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    if (!user) return;
    try {
      const [docsRes, runsRes] = await Promise.all([
        api.listDocuments({ limit: 100 }),
        api.listReconciliationRuns(20, 0),
      ]);
      setDocuments(docsRes.items);
      setRuns(runsRes.items);
      if (docsRes.items.length >= 2 && !sourceDocId && !targetDocId) {
        setSourceDocId(docsRes.items[0].id);
        setTargetDocId(docsRes.items[1].id);
      }
      if (runsRes.items.length > 0 && !activeRun) {
        const detail = await api.getReconciliationRun(runsRes.items[0].id);
        setActiveRun(detail);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load reconciliation data",
      );
    }
  }, [user, sourceDocId, targetDocId, activeRun]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  async function handleRun(e: React.FormEvent) {
    e.preventDefault();
    if (!sourceDocId || !targetDocId) return;
    setRunning(true);
    setError(null);
    try {
      const detail = await api.runReconciliation({
        mode,
        source_document_ids: [sourceDocId],
        target_document_ids: [targetDocId],
        tolerances: { amount_abs: 0.01, date_days: 7 },
      });
      setActiveRun(detail);
      const runsRes = await api.listReconciliationRuns(20, 0);
      setRuns(runsRes.items);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Reconciliation run failed",
      );
    } finally {
      setRunning(false);
    }
  }

  async function handleSelectRun(runId: string) {
    setError(null);
    try {
      const detail = await api.getReconciliationRun(runId);
      setActiveRun(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load run");
    }
  }

  async function handleResolve(finding: ReconciliationFinding) {
    setResolvingId(finding.id);
    setError(null);
    try {
      await api.resolveReconciliationFinding(finding.id, {
        resolved: true,
        resolution_note: notes[finding.id] || "Reviewed and resolved by operator",
      });
      if (activeRun) {
        const refreshed = await api.getReconciliationRun(activeRun.run.id);
        setActiveRun(refreshed);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to resolve finding",
      );
    } finally {
      setResolvingId(null);
    }
  }

  const summary = activeRun?.run.summary ?? {};

  return (
    <AppShell
      title="Cross-Verification Workbench"
      subtitle="Compare PDF invoices against bank statements or Excel ledgers with gemini-decision-1 dispute adjudication"
    >
      {error ? (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          {error}
        </div>
      ) : null}

      {/* Run Builder */}
      <form
        onSubmit={handleRun}
        className="rounded-xl border border-slate-200 bg-white p-5"
      >
        <div className="grid gap-4 md:grid-cols-4">
          <div>
            <label className="block text-xs font-medium text-slate-700">
              Verification Mode
            </label>
            <select
              value={mode}
              onChange={(e) =>
                setMode(e.target.value as "PDF_VS_EXCEL" | "PDF_VS_PDF")
              }
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-[#0E7490] focus:outline-none"
            >
              <option value="PDF_VS_EXCEL">PDF_VS_EXCEL</option>
              <option value="PDF_VS_PDF">PDF_VS_PDF</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Source Document
            </label>
            <select
              value={sourceDocId}
              onChange={(e) => setSourceDocId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-[#0E7490] focus:outline-none"
            >
              <option value="">Select source...</option>
              {documents.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.filename} ({d.file_ext})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Target Document
            </label>
            <select
              value={targetDocId}
              onChange={(e) => setTargetDocId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-[#0E7490] focus:outline-none"
            >
              <option value="">Select target...</option>
              {documents.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.filename} ({d.file_ext})
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-end">
            <button
              type="submit"
              disabled={running || !sourceDocId || !targetDocId}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#0E7490] px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#0c627a] disabled:opacity-50"
            >
              {running ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Play className="h-4 w-4" />
              )}
              Run Cross-Verification
            </button>
          </div>
        </div>
      </form>

      <div className="mt-6 grid gap-6 lg:grid-cols-12">
        {/* Recent Runs */}
        <aside className="rounded-xl border border-slate-200 bg-white p-4 lg:col-span-3">
          <h2 className="text-sm font-semibold text-[#0F2A4A]">
            Recent Runs ({runs.length})
          </h2>
          <div className="mt-3 space-y-2">
            {runs.length === 0 ? (
              <p className="text-xs text-slate-500">
                No reconciliation runs yet.
              </p>
            ) : (
              runs.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => handleSelectRun(r.id)}
                  className={`w-full rounded-lg border p-3 text-left text-xs transition-colors ${
                    activeRun?.run.id === r.id
                      ? "border-[#0E7490] bg-cyan-50/70"
                      : "border-slate-200 bg-white hover:bg-slate-50"
                  }`}
                >
                  <div className="font-semibold text-[#0F2A4A]">{r.mode}</div>
                  <div className="mt-1 text-slate-500 tabular-nums">
                    {formatDateTime(r.created_at)}
                  </div>
                  <div className="mt-1.5 flex gap-2 tabular-nums">
                    <span className="text-emerald-700">
                      {r.summary?.matched_count ?? 0} matched
                    </span>
                    <span className="text-amber-700">
                      {r.summary?.mismatch_count ?? 0} mismatch
                    </span>
                  </div>
                </button>
              ))
            )}
          </div>
        </aside>

        {/* Active Run Summary & Findings Matrix */}
        <section className="space-y-4 lg:col-span-9">
          {activeRun ? (
            <>
              <div className="grid gap-3 sm:grid-cols-4">
                <div className="rounded-xl border border-slate-200 bg-white p-4">
                  <div className="text-xs text-slate-600">Matched</div>
                  <div className="mt-1 text-2xl font-bold text-emerald-700 tabular-nums">
                    {summary.matched_count ?? 0}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-white p-4">
                  <div className="text-xs text-slate-600">Mismatch</div>
                  <div className="mt-1 text-2xl font-bold text-amber-700 tabular-nums">
                    {summary.mismatch_count ?? 0}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-white p-4">
                  <div className="text-xs text-slate-600">
                    Missing in Target
                  </div>
                  <div className="mt-1 text-2xl font-bold text-red-700 tabular-nums">
                    {summary.missing_in_target_count ?? 0}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-white p-4">
                  <div className="text-xs text-slate-600">
                    Missing in Source
                  </div>
                  <div className="mt-1 text-2xl font-bold text-red-700 tabular-nums">
                    {summary.missing_in_source_count ?? 0}
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 bg-white">
                <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
                  <h2 className="text-sm font-semibold text-[#0F2A4A]">
                    Discrepancy Matrix ({activeRun.findings.length} findings)
                  </h2>
                  <GitCompareArrows className="h-4 w-4 text-[#0E7490]" />
                </div>

                <div className="divide-y divide-slate-100">
                  {activeRun.findings.map((finding) => {
                    const adjudication =
                      finding.discrepancy_details?.decision_adjudication;
                    return (
                      <div key={finding.id} className="p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <StatusBadge value={finding.match_status} />
                            {finding.resolved ? (
                              <StatusBadge value="resolved" />
                            ) : null}
                            {finding.match_confidence !== null ? (
                              <span className="text-xs text-slate-600 tabular-nums">
                                Confidence:{" "}
                                {formatPercent(finding.match_confidence)}
                              </span>
                            ) : null}
                          </div>

                          {adjudication ? (
                            <div className="inline-flex items-center gap-1.5 rounded-md border border-cyan-200 bg-cyan-50 px-2.5 py-1 text-xs font-medium text-[#0F2A4A]">
                              <Cpu className="h-3.5 w-3.5 text-[#0E7490]" />
                              <span>
                                {adjudication.provider || "gemini-decision-1"}:
                              </span>
                              <span className="tabular-nums">
                                same_supplier{" "}
                                {adjudication.same_supplier_entity !== undefined
                                  ? formatPercent(
                                      adjudication.same_supplier_entity,
                                    )
                                  : "—"}
                              </span>
                              {adjudication.discrepancy_root_cause ? (
                                <span>
                                  • {adjudication.discrepancy_root_cause}
                                </span>
                              ) : null}
                            </div>
                          ) : null}
                        </div>

                        <div className="mt-3 grid gap-3 sm:grid-cols-2">
                          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 text-xs">
                            <div className="font-semibold text-slate-700">
                              Source Record
                            </div>
                            <div className="mt-1 text-slate-900">
                              {finding.source_invoice_number || "—"} •{" "}
                              {finding.source_supplier_name || "—"}
                            </div>
                            <div className="mt-0.5 font-semibold text-[#0F2A4A] tabular-nums">
                              {formatCurrency(finding.source_total)}
                            </div>
                          </div>

                          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 text-xs">
                            <div className="font-semibold text-slate-700">
                              Target Record
                            </div>
                            <div className="mt-1 text-slate-900">
                              {finding.target_invoice_number || "—"} •{" "}
                              {finding.target_supplier_name || "—"}
                            </div>
                            <div className="mt-0.5 font-semibold text-[#0F2A4A] tabular-nums">
                              {formatCurrency(finding.target_total)}
                            </div>
                          </div>
                        </div>

                        {!finding.resolved ? (
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <input
                              type="text"
                              value={notes[finding.id] ?? ""}
                              onChange={(e) =>
                                setNotes((n) => ({
                                  ...n,
                                  [finding.id]: e.target.value,
                                }))
                              }
                              placeholder="Resolution note..."
                              className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs text-slate-900 focus:border-[#0E7490] focus:outline-none"
                            />
                            <button
                              type="button"
                              disabled={resolvingId === finding.id}
                              onClick={() => handleResolve(finding)}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F2A4A] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#173a63] disabled:opacity-50"
                            >
                              {resolvingId === finding.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <CheckCircle2 className="h-3.5 w-3.5" />
                              )}
                              Resolve Finding
                            </button>
                          </div>
                        ) : finding.resolution_note ? (
                          <p className="mt-2 text-xs text-emerald-700">
                            Resolution note: {finding.resolution_note}
                          </p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          ) : (
            <div className="rounded-xl border border-slate-200 bg-white p-12 text-center text-sm text-slate-500">
              Select a source and target document above to run cross-verification.
            </div>
          )}
        </section>
      </div>
    </AppShell>
  );
}
