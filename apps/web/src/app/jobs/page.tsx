"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, RefreshCw, RotateCcw } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { StatusBadge } from "@/components/StatusBadge";
import { useAuth } from "@/components/AuthContext";
import { api } from "@/lib/api";
import { formatDateTime, formatDurationMs } from "@/lib/format";
import type { ProcessingJobItem } from "@/lib/types";

export default function JobsConsolePage() {
  const { user } = useAuth();
  const [jobs, setJobs] = useState<ProcessingJobItem[]>([]);
  const [statusFilter, setStatusFilter] = useState("");
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reprocessingKey, setReprocessingKey] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadJobs = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.listJobs({
        status: statusFilter || undefined,
        limit: 50,
      });
      setJobs(res.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load jobs");
    } finally {
      setLoading(false);
    }
  }, [user, statusFilter]);

  useEffect(() => {
    loadJobs();
  }, [loadJobs]);

  async function handleReprocess(
    documentId: string,
    scope: "full" | "failed_only",
  ) {
    const key = `${documentId}:${scope}`;
    setReprocessingKey(key);
    setBanner(null);
    setError(null);
    try {
      await api.reprocessDocument(documentId, scope);
      setBanner(
        `Enqueued ${scope === "full" ? "full" : "failed-pages"} reprocess job.`,
      );
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Reprocess failed");
    } finally {
      setReprocessingKey(null);
    }
  }

  return (
    <AppShell
      title="Jobs & Reprocessing Console"
      subtitle="Monitor BullMQ worker attempts, inspect error stacks, and trigger targeted reprocessing"
      actions={
        <div className="flex items-center gap-2">
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter jobs by status"
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 focus:border-[#0E7490] focus:outline-none"
          >
            <option value="">All statuses</option>
            <option value="queued">Queued</option>
            <option value="active">Active</option>
            <option value="completed">Completed</option>
            <option value="failed">Failed</option>
            <option value="dead_letter">Dead Letter</option>
          </select>
          <button
            type="button"
            onClick={loadJobs}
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

      {banner ? (
        <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {banner}
        </div>
      ) : null}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                <th className="px-4 py-3">Document</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Stage</th>
                <th className="px-4 py-3">Progress</th>
                <th className="px-4 py-3">Duration</th>
                <th className="px-4 py-3">Created</th>
                <th className="px-4 py-3 text-right">Reprocess</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {jobs.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-5 py-10 text-center text-sm text-slate-500"
                  >
                    {loading ? "Loading jobs..." : "No processing jobs found."}
                  </td>
                </tr>
              ) : (
                jobs.map((job) => {
                  const isExpanded = expandedJobId === job.id;
                  return (
                    <React.Fragment key={job.id}>
                      <tr className="hover:bg-slate-50/70">
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            {job.error_stack ? (
                              <button
                                type="button"
                                aria-label="Toggle error diagnostics"
                                onClick={() =>
                                  setExpandedJobId(isExpanded ? null : job.id)
                                }
                                className="rounded p-0.5 text-slate-500 hover:bg-slate-200"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="h-4 w-4" />
                                ) : (
                                  <ChevronRight className="h-4 w-4" />
                                )}
                              </button>
                            ) : null}
                            <div>
                              <Link
                                href={`/documents/${job.document_id}`}
                                className="font-medium text-[#0F2A4A] hover:text-[#0E7490] hover:underline"
                              >
                                {job.filename || job.document_id}
                              </Link>
                              <div className="text-xs text-slate-500 tabular-nums">
                                Attempt #{job.attempt} • {job.job_type}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <StatusBadge value={job.status} />
                        </td>
                        <td className="px-4 py-3">
                          <StatusBadge value={job.stage} tone="teal" />
                        </td>
                        <td className="px-4 py-3 text-xs font-medium text-slate-700 tabular-nums">
                          {job.progress_pct}%
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-600 tabular-nums">
                          {formatDurationMs(job.duration_ms)}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-600 tabular-nums">
                          {formatDateTime(job.created_at)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={
                                reprocessingKey === `${job.document_id}:full`
                              }
                              onClick={() =>
                                handleReprocess(job.document_id, "full")
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-[#0F2A4A] hover:bg-slate-50 disabled:opacity-50"
                            >
                              <RotateCcw className="h-3 w-3" />
                              Reprocess Full
                            </button>
                            <button
                              type="button"
                              disabled={
                                reprocessingKey ===
                                `${job.document_id}:failed_only`
                              }
                              onClick={() =>
                                handleReprocess(job.document_id, "failed_only")
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                            >
                              Failed Pages
                            </button>
                          </div>
                        </td>
                      </tr>
                      {isExpanded && job.error_stack ? (
                        <tr className="bg-red-50/40">
                          <td colSpan={7} className="px-6 py-3">
                            <div className="text-xs font-semibold text-red-800">
                              Error Stack Diagnostics
                            </div>
                            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border border-red-200 bg-white p-3 font-mono text-xs text-red-900">
                              {job.error_stack}
                            </pre>
                          </td>
                        </tr>
                      ) : null}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </AppShell>
  );
}
