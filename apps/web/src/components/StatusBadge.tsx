import React from "react";

type BadgeTone = "emerald" | "amber" | "crimson" | "teal" | "navy" | "slate";

const TONE_CLASSES: Record<BadgeTone, string> = {
  emerald: "bg-emerald-50 text-emerald-800 border-emerald-200",
  amber: "bg-amber-50 text-amber-800 border-amber-200",
  crimson: "bg-red-50 text-red-800 border-red-200",
  teal: "bg-cyan-50 text-cyan-800 border-cyan-200",
  navy: "bg-slate-900 text-white border-slate-800",
  slate: "bg-slate-100 text-slate-700 border-slate-200",
};

const STATUS_TONE_MAP: Record<string, BadgeTone> = {
  completed: "emerald",
  approved: "emerald",
  matched: "emerald",
  EXACT_MATCH: "emerald",
  ok: "emerald",
  up: "emerald",
  resolved: "emerald",
  processing: "teal",
  active: "teal",
  queued: "slate",
  pending: "slate",
  needs_review: "amber",
  warning: "amber",
  mismatch: "amber",
  MISSING_IN_TARGET: "amber",
  MISSING_IN_SOURCE: "amber",
  missing_in_target: "amber",
  missing_in_source: "amber",
  AMOUNT_MISMATCH: "amber",
  escalated: "amber",
  failed: "crimson",
  dead_letter: "crimson",
  corrupted: "crimson",
  error: "crimson",
  down: "crimson",
  degraded: "crimson",
};

export interface StatusBadgeProps {
  value: string;
  tone?: BadgeTone;
  label?: string;
  className?: string;
}

export function StatusBadge({
  value,
  tone,
  label,
  className = "",
}: StatusBadgeProps) {
  const resolvedTone = tone ?? STATUS_TONE_MAP[value] ?? "slate";
  const display =
    label ??
    value
      .replace(/_/g, " ")
      .replace(/\b\w/g, (ch) => ch.toUpperCase());

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium leading-tight tabular-nums ${TONE_CLASSES[resolvedTone]} ${className}`}
    >
      {display}
    </span>
  );
}
