"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Loader2, Search as SearchIcon } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { StatusBadge } from "@/components/StatusBadge";
import { useAuth } from "@/components/AuthContext";
import { api } from "@/lib/api";
import { formatCurrency } from "@/lib/format";
import type { SearchHit } from "@/lib/types";

export default function SearchExplorerPage() {
  const { user } = useAuth();
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"hybrid" | "keyword" | "semantic">("hybrid");
  const [supplier, setSupplier] = useState("");
  const [currency, setCurrency] = useState("");
  const [status, setStatus] = useState("");
  const [fileExt, setFileExt] = useState("");
  const [needsReview, setNeedsReview] = useState<"" | "true" | "false">("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [minTotal, setMinTotal] = useState("");
  const [maxTotal, setMaxTotal] = useState("");

  const [results, setResults] = useState<SearchHit[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const executeSearch = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.searchRecords({
        q: query.trim() || undefined,
        mode,
        supplier: supplier.trim() || undefined,
        currency: currency.trim() || undefined,
        status: status || undefined,
        file_ext: fileExt || undefined,
        needs_review:
          needsReview === "" ? undefined : needsReview === "true",
        date_from: dateFrom || undefined,
        date_to: dateTo || undefined,
        min_total: minTotal !== "" ? Number(minTotal) : undefined,
        max_total: maxTotal !== "" ? Number(maxTotal) : undefined,
        limit: 30,
      });
      setResults(res.items);
      setTotal(res.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search failed");
    } finally {
      setLoading(false);
    }
  }, [
    user,
    query,
    mode,
    supplier,
    currency,
    status,
    fileExt,
    needsReview,
    dateFrom,
    dateTo,
    minTotal,
    maxTotal,
  ]);

  useEffect(() => {
    const timer = setTimeout(() => {
      executeSearch();
    }, 220);
    return () => clearTimeout(timer);
  }, [executeSearch]);

  return (
    <AppShell
      title="Hybrid Search Explorer"
      subtitle="Full-text tsvector + pg_trgm + pgvector semantic search with Reciprocal Rank Fusion (RRF k=60)"
    >
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <div className="relative flex-1">
            <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search invoice numbers, suppliers, line items, or semantic concepts..."
              aria-label="Search extracted records"
              className="w-full rounded-lg border border-slate-300 bg-white py-2.5 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0E7490] focus:outline-none focus:ring-2 focus:ring-[#0E7490]/20"
            />
          </div>

          <div
            role="group"
            aria-label="Search mode"
            className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs font-medium"
          >
            {(["hybrid", "keyword", "semantic"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={`rounded-md px-3 py-2 transition-colors ${
                  mode === m
                    ? "bg-[#0F2A4A] text-white"
                    : "text-slate-700 hover:text-slate-900"
                }`}
              >
                {m === "hybrid"
                  ? "Hybrid (RRF)"
                  : m === "keyword"
                    ? "Keyword"
                    : "Semantic"}
              </button>
            ))}
          </div>
        </div>

        {/* Facet Filters */}
        <div className="mt-4 grid gap-3 border-t border-slate-100 pt-4 sm:grid-cols-2 md:grid-cols-4 lg:grid-cols-8">
          <input
            type="text"
            value={supplier}
            onChange={(e) => setSupplier(e.target.value)}
            placeholder="Supplier"
            aria-label="Filter by supplier"
            className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:border-[#0E7490] focus:outline-none"
          />
          <input
            type="text"
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
            placeholder="Currency (USD)"
            aria-label="Filter by currency"
            className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:border-[#0E7490] focus:outline-none"
          />
          <select
            value={needsReview}
            onChange={(e) =>
              setNeedsReview(e.target.value as "" | "true" | "false")
            }
            aria-label="Filter by manual review flag"
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-[#0E7490] focus:outline-none"
          >
            <option value="">Review: Any</option>
            <option value="true">Needs Review</option>
            <option value="false">Verified</option>
          </select>
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            aria-label="Filter by document status"
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-[#0E7490] focus:outline-none"
          >
            <option value="">Status: Any</option>
            <option value="completed">Completed</option>
            <option value="needs_review">Needs Review</option>
            <option value="processing">Processing</option>
            <option value="failed">Failed</option>
          </select>
          <select
            value={fileExt}
            onChange={(e) => setFileExt(e.target.value)}
            aria-label="Filter by file extension"
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-[#0E7490] focus:outline-none"
          >
            <option value="">Format: Any</option>
            <option value=".pdf">PDF</option>
            <option value=".xlsx">XLSX</option>
            <option value=".csv">CSV</option>
            <option value=".png">PNG</option>
            <option value=".jpg">JPG</option>
          </select>
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            aria-label="Date from"
            className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:border-[#0E7490] focus:outline-none"
          />
          <input
            type="date"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            aria-label="Date to"
            className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:border-[#0E7490] focus:outline-none"
          />
          <div className="flex gap-1.5">
            <input
              type="number"
              value={minTotal}
              onChange={(e) => setMinTotal(e.target.value)}
              placeholder="Min $"
              aria-label="Minimum total"
              className="w-1/2 rounded-lg border border-slate-300 px-2 py-1.5 text-xs text-slate-900 tabular-nums focus:border-[#0E7490] focus:outline-none"
            />
            <input
              type="number"
              value={maxTotal}
              onChange={(e) => setMaxTotal(e.target.value)}
              placeholder="Max $"
              aria-label="Maximum total"
              className="w-1/2 rounded-lg border border-slate-300 px-2 py-1.5 text-xs text-slate-900 tabular-nums focus:border-[#0E7490] focus:outline-none"
            />
          </div>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          {error}
        </div>
      ) : null}

      <div className="mt-6 rounded-xl border border-slate-200 bg-white">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5 text-xs font-medium text-slate-600">
          <span className="tabular-nums">
            {loading ? "Searching..." : `${total} matching record(s)`}
          </span>
          {loading ? <Loader2 className="h-4 w-4 animate-spin text-[#0E7490]" /> : null}
        </div>

        <div className="divide-y divide-slate-100">
          {results.length === 0 ? (
            <div className="px-5 py-12 text-center text-sm text-slate-500">
              {loading
                ? "Running query..."
                : "No records match the current search and facet filters."}
            </div>
          ) : (
            results.map((hit) => (
              <div
                key={hit.record_id}
                className="flex flex-col justify-between gap-3 px-5 py-4 transition-colors hover:bg-slate-50/70 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      href={`/documents/${hit.document_id}`}
                      className="text-sm font-semibold text-[#0F2A4A] hover:text-[#0E7490] hover:underline"
                    >
                      {hit.invoice_number || "Unnumbered Record"} —{" "}
                      {hit.supplier_name || "Unknown Supplier"}
                    </Link>
                    <StatusBadge value={hit.review_status} />
                    {hit.needs_manual_review ? (
                      <StatusBadge value="needs_review" label="Needs review" />
                    ) : null}
                  </div>

                  <div className="text-xs text-slate-600">
                    <span>{hit.filename}</span>
                    <span className="mx-1.5">•</span>
                    <span className="tabular-nums">
                      Date: {hit.invoice_date ?? "—"}
                    </span>
                    <span className="mx-1.5">•</span>
                    <span className="font-semibold text-slate-900 tabular-nums">
                      {formatCurrency(hit.total, hit.currency)}
                    </span>
                  </div>

                  {hit.snippet ? (
                    <p className="text-xs text-slate-500">{hit.snippet}</p>
                  ) : null}
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <StatusBadge
                    value="rrf"
                    tone="teal"
                    label={`RRF ${Number(hit.rrf_score || 0).toFixed(4)}`}
                  />
                  <StatusBadge
                    value="kw"
                    tone="slate"
                    label={`KW ${Number(hit.keyword_score || 0).toFixed(3)}`}
                  />
                  <StatusBadge
                    value="sem"
                    tone="slate"
                    label={`SEM ${Number(hit.semantic_score || 0).toFixed(3)}`}
                  />
                  <Link
                    href={`/documents/${hit.document_id}`}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-[#0F2A4A] hover:border-[#0E7490] hover:text-[#0E7490]"
                  >
                    Inspect
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </Link>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </AppShell>
  );
}
