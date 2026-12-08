"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowUpRight,
  CheckCircle2,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Loader2,
  Trash2,
  UploadCloud,
} from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { StatusBadge } from "@/components/StatusBadge";
import { useAuth } from "@/components/AuthContext";
import { api } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import { subscribeDocumentProgress } from "@/lib/sse";
import type { SSEProgressEvent } from "@/lib/types";

interface TrackedUpload {
  documentId: string;
  filename: string;
  status: string;
  stage: string;
  progressPct: number;
  pagesProcessed: number;
  pageCount: number;
  message: string;
  extractionModel?: string;
  escalated?: boolean;
  decisionProvider?: string;
}

const ACCEPTED_EXTENSIONS = ".pdf,.jpg,.jpeg,.png,.tiff,.tif,.xlsx,.xls,.csv";

function fileIcon(name: string) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".xlsx") || lower.endsWith(".xls") || lower.endsWith(".csv")) {
    return <FileSpreadsheet className="h-4 w-4 text-emerald-700" />;
  }
  if (
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".tiff") ||
    lower.endsWith(".tif")
  ) {
    return <ImageIcon className="h-4 w-4 text-cyan-700" />;
  }
  return <FileText className="h-4 w-4 text-[#0F2A4A]" />;
}

export default function UploadPage() {
  const { token } = useAuth();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const unsubMapRef = useRef<Map<string, () => void>>(new Map());

  const [queuedFiles, setQueuedFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tracked, setTracked] = useState<Record<string, TrackedUpload>>({});

  useEffect(() => {
    const map = unsubMapRef.current;
    return () => {
      for (const unsub of map.values()) {
        unsub();
      }
      map.clear();
    };
  }, []);

  const addFiles = useCallback((incoming: FileList | File[]) => {
    const arr = Array.from(incoming);
    if (arr.length === 0) return;
    setQueuedFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}:${f.size}`));
      const merged = [...prev];
      for (const file of arr) {
        const key = `${file.name}:${file.size}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(file);
        }
      }
      return merged;
    });
  }, []);

  const attachSse = useCallback(
    (docId: string, filename: string) => {
      if (unsubMapRef.current.has(docId)) {
        return;
      }
      const unsub = subscribeDocumentProgress(docId, token, {
        onProgress: (evt: SSEProgressEvent) => {
          setTracked((prev) => ({
            ...prev,
            [docId]: {
              documentId: docId,
              filename: prev[docId]?.filename || filename,
              status: evt.status,
              stage: evt.stage,
              progressPct: evt.progress_pct,
              pagesProcessed: evt.pages_processed,
              pageCount: evt.page_count,
              message: evt.message,
              extractionModel:
                evt.extraction_model ?? prev[docId]?.extractionModel,
              escalated: evt.escalated ?? prev[docId]?.escalated,
              decisionProvider:
                evt.decision_provider ?? prev[docId]?.decisionProvider,
            },
          }));
          if (
            evt.status === "completed" ||
            evt.status === "needs_review" ||
            evt.status === "failed"
          ) {
            const close = unsubMapRef.current.get(docId);
            if (close) {
              close();
              unsubMapRef.current.delete(docId);
            }
          }
        },
      });
      unsubMapRef.current.set(docId, unsub);
    },
    [token],
  );

  async function handleUpload() {
    if (queuedFiles.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const res = await api.uploadDocuments(queuedFiles);
      const items = res.items ?? [];
      setTracked((prev) => {
        const next = { ...prev };
        for (const item of items) {
          next[item.document.id] = {
            documentId: item.document.id,
            filename: item.document.filename,
            status: item.document.status,
            stage: item.job.stage,
            progressPct: item.job.progress_pct,
            pagesProcessed: item.document.pages_processed,
            pageCount: item.document.page_count,
            message: "Queued for processing",
          };
        }
        return next;
      });

      for (const item of items) {
        attachSse(item.document.id, item.document.filename);
      }
      setQueuedFiles([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  }

  const trackedList = Object.values(tracked);

  return (
    <AppShell
      title="Batch Upload & Live Progress"
      subtitle="Upload multi-page PDFs, scanned images, and Excel/CSV workbooks with real-time SSE telemetry"
    >
      <div className="grid gap-6 lg:grid-cols-12">
        {/* Dropzone & Queue */}
        <section className="space-y-4 lg:col-span-5">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              addFiles(e.dataTransfer.files);
            }}
            className={`rounded-xl border-2 border-dashed p-8 text-center transition-colors ${
              dragging
                ? "border-[#0E7490] bg-cyan-50/60"
                : "border-slate-300 bg-white hover:border-slate-400"
            }`}
          >
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-cyan-50 text-[#0E7490]">
              <UploadCloud className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-[#0F2A4A]">
              Drop documents here
            </h2>
            <p className="mt-1 text-xs text-slate-600">
              Supports PDF, JPG, PNG, TIFF, XLSX, XLS, and CSV up to 100 MB per file.
            </p>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ACCEPTED_EXTENSIONS}
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = "";
              }}
              className="sr-only"
              id="batch-file-input"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="mt-4 inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-[#0F2A4A] transition-colors hover:bg-slate-50"
            >
              Browse files
            </button>
          </div>

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
            >
              {error}
            </div>
          ) : null}

          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[#0F2A4A]">
                Upload Queue ({queuedFiles.length})
              </h2>
              {queuedFiles.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setQueuedFiles([])}
                  className="text-xs font-medium text-slate-500 hover:text-slate-800"
                >
                  Clear all
                </button>
              ) : null}
            </div>

            {queuedFiles.length === 0 ? (
              <p className="mt-3 text-xs text-slate-500">
                Select or drop one or more files to start ingestion.
              </p>
            ) : (
              <ul className="mt-3 divide-y divide-slate-100">
                {queuedFiles.map((file, idx) => (
                  <li
                    key={`${file.name}-${file.size}`}
                    className="flex items-center justify-between gap-2 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      {fileIcon(file.name)}
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-slate-900">
                          {file.name}
                        </div>
                        <div className="text-xs text-slate-500 tabular-nums">
                          {formatBytes(file.size)}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={`Remove ${file.name}`}
                      onClick={() =>
                        setQueuedFiles((prev) =>
                          prev.filter((_, i) => i !== idx),
                        )
                      }
                      className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-red-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <button
              type="button"
              onClick={handleUpload}
              disabled={queuedFiles.length === 0 || uploading}
              className="mt-4 flex w-full items-center justify-center gap-2 rounded-lg bg-[#0E7490] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#0c627a] disabled:opacity-50"
            >
              {uploading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Uploading batch...
                </>
              ) : (
                <>
                  <UploadCloud className="h-4 w-4" />
                  Start Processing ({queuedFiles.length})
                </>
              )}
            </button>
          </div>
        </section>

        {/* Live SSE Progress Stream */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-7">
          <div className="flex items-center justify-between border-b border-slate-100 pb-4">
            <div>
              <h2 className="text-base font-semibold text-[#0F2A4A]">
                Live Pipeline Progress
              </h2>
              <p className="text-xs text-slate-600">
                Real-time stage updates via EventSource SSE (`doc:progress:&lt;id&gt;`)
              </p>
            </div>
            <span className="text-xs font-medium text-slate-500 tabular-nums">
              {trackedList.length} active
            </span>
          </div>

          {trackedList.length === 0 ? (
            <div className="py-16 text-center text-sm text-slate-500">
              Uploaded documents will stream live parsing, OCR, extraction, and validation progress here.
            </div>
          ) : (
            <div className="mt-4 space-y-4">
              {trackedList.map((item) => {
                const isDone =
                  item.status === "completed" || item.status === "needs_review";
                const isFailed = item.status === "failed";
                return (
                  <div
                    key={item.documentId}
                    className="rounded-lg border border-slate-200 bg-slate-50/60 p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        {isDone ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                        ) : isFailed ? (
                          <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-red-600" />
                        ) : (
                          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#0E7490]" />
                        )}
                        <span className="truncate text-sm font-semibold text-[#0F2A4A]">
                          {item.filename}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <StatusBadge value={item.stage} tone="teal" />
                        <StatusBadge value={item.status} />
                        {item.extractionModel ? (
                          <StatusBadge
                            value={item.extractionModel}
                            tone={item.escalated ? "amber" : "slate"}
                            label={
                              item.escalated
                                ? `${item.extractionModel} (Escalated)`
                                : item.extractionModel
                            }
                          />
                        ) : null}
                      </div>
                    </div>

                    <div className="mt-3">
                      <div className="mb-1 flex items-center justify-between text-xs text-slate-600">
                        <span>{item.message || "Processing..."}</span>
                        <span className="font-semibold text-slate-900 tabular-nums">
                          {item.progressPct}% ({item.pagesProcessed} /{" "}
                          {item.pageCount || "?"} pages)
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                        <div
                          className={`h-full rounded-full transition-[width] duration-200 ${
                            isFailed
                              ? "bg-red-600"
                              : isDone
                                ? "bg-emerald-600"
                                : "bg-[#0E7490]"
                          }`}
                          style={{
                            width: `${Math.min(100, Math.max(4, item.progressPct))}%`,
                          }}
                        />
                      </div>
                    </div>

                    {(isDone || isFailed) ? (
                      <div className="mt-3 flex justify-end">
                        <Link
                          href={`/documents/${item.documentId}`}
                          className="inline-flex items-center gap-1 rounded-md bg-[#0F2A4A] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#173a63]"
                        >
                          Inspect Document
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        </Link>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </AppShell>
  );
}
