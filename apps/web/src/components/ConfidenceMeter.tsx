import React from "react";

interface ConfidenceMeterProps {
  label: string;
  value: number | null | undefined;
  sublabel?: string;
}

export function ConfidenceMeter({
  label,
  value,
  sublabel,
}: ConfidenceMeterProps) {
  const normalized =
    value === null || value === undefined || Number.isNaN(value)
      ? 0
      : value <= 1
        ? Math.max(0, Math.min(100, value * 100))
        : Math.max(0, Math.min(100, value));

  const barColor =
    normalized >= 85
      ? "bg-emerald-600"
      : normalized >= 65
        ? "bg-amber-500"
        : "bg-red-600";

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-slate-700">{label}</span>
        <span className="font-semibold text-slate-900 tabular-nums">
          {value === null || value === undefined
            ? "—"
            : `${normalized.toFixed(1)}%`}
          {sublabel ? (
            <span className="ml-1.5 font-normal text-slate-500">{sublabel}</span>
          ) : null}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
        <div
          className={`h-full rounded-full transition-[width] duration-200 ${barColor}`}
          style={{ width: `${normalized}%` }}
        />
      </div>
    </div>
  );
}
