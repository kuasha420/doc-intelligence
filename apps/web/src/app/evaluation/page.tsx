"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Cpu, Database, RefreshCw, Server } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { StatusBadge } from "@/components/StatusBadge";
import { useAuth } from "@/components/AuthContext";
import { api } from "@/lib/api";
import { formatDateTime, formatDurationMs, formatNumber } from "@/lib/format";
import type { HealthResponse, MetricsOverviewResponse } from "@/lib/types";

export default function EvaluationTelemetryPage() {
  const { user } = useAuth();
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [metrics, setMetrics] = useState<MetricsOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadTelemetry = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setError(null);
    try {
      const [h, m] = await Promise.all([
        api.getHealth(),
        api.getMetricsOverview(),
      ]);
      setHealth(h);
      setMetrics(m);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load system telemetry",
      );
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    loadTelemetry();
  }, [loadTelemetry]);

  const activeModels = Object.entries(
    health?.checks.doc_engine.active_models ?? {},
  );
  const fallbackChains = Object.entries(
    health?.checks.doc_engine.fallback_chains ?? {},
  );
  const docStatuses = Object.entries(metrics?.documents.by_status ?? {});

  return (
    <AppShell
      title="Evaluation & System Telemetry"
      subtitle="Live infrastructure health, doc-engine model chains, and processing quality breakdown"
      actions={
        <button
          type="button"
          onClick={loadTelemetry}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </button>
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

      {/* Infrastructure Health */}
      <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-600">
            <span>Overall Platform</span>
            <Server className="h-4 w-4 text-[#0E7490]" />
          </div>
          <div className="mt-2">
            <StatusBadge value={health?.status ?? "unknown"} />
          </div>
          <div className="mt-2 text-xs text-slate-500 tabular-nums">
            {health?.timestamp ? formatDateTime(health.timestamp) : "—"}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-600">
            <span>PostgreSQL + pgvector</span>
            <Database className="h-4 w-4 text-[#0E7490]" />
          </div>
          <div className="mt-2">
            <StatusBadge value={health?.checks.postgres.status ?? "unknown"} />
          </div>
          <div className="mt-2 text-xs text-slate-500">
            Relational + 768-dim vector index
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-600">
            <span>Redis Pub/Sub &amp; BullMQ</span>
            <Server className="h-4 w-4 text-[#0E7490]" />
          </div>
          <div className="mt-2">
            <StatusBadge value={health?.checks.redis.status ?? "unknown"} />
          </div>
          <div className="mt-2 text-xs text-slate-500">
            Job queue &amp; SSE progress bus
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-600">
            <span>Python doc-engine</span>
            <Cpu className="h-4 w-4 text-[#0E7490]" />
          </div>
          <div className="mt-2">
            <StatusBadge
              value={health?.checks.doc_engine.status ?? "unknown"}
            />
          </div>
          <div className="mt-2 text-xs text-slate-500">
            OCR, extraction, triage &amp; embeddings
          </div>
        </div>
      </section>

      {/* Active Models & Fallback Chains */}
      <section className="mt-6 grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <h2 className="text-base font-semibold text-[#0F2A4A]">
            Active AI Models (`doc-engine`)
          </h2>
          <div className="mt-4 divide-y divide-slate-100">
            {activeModels.length === 0 ? (
              <p className="text-sm text-slate-500">
                No model metadata reported.
              </p>
            ) : (
              activeModels.map(([slot, modelName]) => (
                <div
                  key={slot}
                  className="flex items-center justify-between py-2.5 text-sm"
                >
                  <span className="font-medium text-slate-600">
                    {slot.replace(/_/g, " ")}
                  </span>
                  <span className="font-semibold text-[#0F2A4A]">
                    {modelName}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <h2 className="text-base font-semibold text-[#0F2A4A]">
            Resilience Fallback Chains
          </h2>
          <div className="mt-4 space-y-3">
            {fallbackChains.length === 0 ? (
              <p className="text-sm text-slate-500">
                No fallback chain metadata reported.
              </p>
            ) : (
              fallbackChains.map(([capability, chain]) => (
                <div
                  key={capability}
                  className="rounded-lg border border-slate-200 bg-slate-50/70 p-3"
                >
                  <div className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                    {capability}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    {chain.map((step, i) => (
                      <React.Fragment key={step}>
                        <StatusBadge value={step} tone={i === 0 ? "teal" : "slate"} />
                        {i < chain.length - 1 ? (
                          <span className="text-xs text-slate-400">→</span>
                        ) : null}
                      </React.Fragment>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      {/* Corpus & Job Evaluation Summary */}
      <section className="mt-6 grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <h2 className="text-base font-semibold text-[#0F2A4A]">
            Document Status Distribution
          </h2>
          <div className="mt-4 space-y-2.5">
            {docStatuses.length === 0 ? (
              <p className="text-sm text-slate-500">No documents recorded.</p>
            ) : (
              docStatuses.map(([st, cnt]) => (
                <div
                  key={st}
                  className="flex items-center justify-between text-sm"
                >
                  <StatusBadge value={st} />
                  <span className="font-semibold text-[#0F2A4A] tabular-nums">
                    {formatNumber(cnt)}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <h2 className="text-base font-semibold text-[#0F2A4A]">
            Job &amp; Quality Summary
          </h2>
          <dl className="mt-4 grid grid-cols-2 gap-4 text-sm">
            <div>
              <dt className="text-xs text-slate-500">Total Jobs</dt>
              <dd className="mt-0.5 text-lg font-bold text-[#0F2A4A] tabular-nums">
                {formatNumber(metrics?.jobs.total ?? 0)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Avg Duration</dt>
              <dd className="mt-0.5 text-lg font-bold text-[#0F2A4A] tabular-nums">
                {formatDurationMs(metrics?.jobs.avg_duration_ms)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Open Validation Errors</dt>
              <dd className="mt-0.5 text-lg font-bold text-red-700 tabular-nums">
                {formatNumber(metrics?.validation_errors.open ?? 0)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Resolved Errors</dt>
              <dd className="mt-0.5 text-lg font-bold text-emerald-700 tabular-nums">
                {formatNumber(metrics?.validation_errors.resolved ?? 0)}
              </dd>
            </div>
          </dl>
        </div>
      </section>
    </AppShell>
  );
}
