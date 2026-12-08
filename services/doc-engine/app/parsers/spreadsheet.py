"""Multi-sheet XLSX, legacy XLS, and encoding-sniffed CSV parser."""

from __future__ import annotations

import csv
import io
import time
from pathlib import Path
from typing import Any

import openpyxl
import xlrd
from charset_normalizer import from_bytes

from app.schemas import ProcessedPage
from app.security.file_guard import CorruptedFileError

_HEADER_KEYWORDS = {
    "invoice",
    "invoice_number",
    "invoice no",
    "inv",
    "date",
    "invoice_date",
    "supplier",
    "vendor",
    "description",
    "item",
    "qty",
    "quantity",
    "unit_price",
    "unit price",
    "price",
    "amount",
    "subtotal",
    "tax",
    "total",
    "currency",
}


def _clean_cell(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, float):
        if val.is_integer():
            return str(int(val))
        return f"{val:.4f}".rstrip("0").rstrip(".")
    return str(val).strip()


def _detect_header_row(rows: list[list[str]]) -> int:
    """Return 0-based index of the most likely tabular header row."""
    best_idx = 0
    best_score = -1

    for idx, row in enumerate(rows[:25]):
        non_empty = [c for c in row if c]
        if len(non_empty) < 2:
            continue
        score = len(non_empty)
        lowered = [c.lower() for c in non_empty]
        for cell in lowered:
            if any(kw in cell for kw in _HEADER_KEYWORDS):
                score += 3
        if score > best_score:
            best_score = score
            best_idx = idx

    return best_idx


def _format_sheet_rows(sheet_name: str, raw_rows: list[list[Any]]) -> str:
    """Normalize a 2D sheet into structured text with metadata & header-aligned rows."""
    cleaned_rows: list[list[str]] = []
    for row in raw_rows:
        cleaned = [_clean_cell(c) for c in row]
        if any(cleaned):
            cleaned_rows.append(cleaned)

    if not cleaned_rows:
        return ""

    header_idx = _detect_header_row(cleaned_rows)
    lines: list[str] = [f"SHEET: {sheet_name}" if sheet_name else "SHEET: default"]

    # Metadata rows above the detected table header
    for meta_row in cleaned_rows[:header_idx]:
        non_empty = [c for c in meta_row if c]
        if len(non_empty) == 2:
            lines.append(f"{non_empty[0]}: {non_empty[1]}")
        elif non_empty:
            lines.append(" | ".join(non_empty))

    headers = cleaned_rows[header_idx]
    lines.append("TABLE_HEADERS: " + " | ".join(headers))

    for data_row in cleaned_rows[header_idx + 1 :]:
        # Pad or trim to header length
        padded = data_row + [""] * max(0, len(headers) - len(data_row))
        pairs = [
            f"{headers[i]}={padded[i]}" if i < len(headers) and headers[i] else padded[i]
            for i in range(len(padded))
            if padded[i]
        ]
        if pairs:
            lines.append("ROW: " + " | ".join(pairs))

    return "\n".join(lines)


def _parse_xlsx(path: Path, max_pages: int, page_numbers: list[int] | None) -> list[ProcessedPage]:
    pages: list[ProcessedPage] = []
    target_set = set(page_numbers) if page_numbers else None

    try:
        wb = openpyxl.load_workbook(filename=str(path), read_only=True, data_only=True)
    except Exception as exc:
        raise CorruptedFileError(
            f"Unable to open XLSX workbook: {exc}",
            error_code="CORRUPTED_XLSX",
            is_corrupted=True,
        ) from exc

    try:
        for idx, sheet_name in enumerate(wb.sheetnames, start=1):
            if idx > max_pages:
                break
            if target_set is not None and idx not in target_set:
                continue

            t0 = time.perf_counter()
            ws = wb[sheet_name]
            rows = [list(r) for r in ws.iter_rows(values_only=True)]
            text = _format_sheet_rows(sheet_name, rows)
            pages.append(
                ProcessedPage(
                    page_number=idx,
                    sheet_name=sheet_name,
                    source_type="spreadsheet",
                    raw_text=text,
                    ocr_confidence=1.0,
                    preprocessing_applied=["openpyxl_readonly"],
                    status="completed",
                    processing_ms=int((time.perf_counter() - t0) * 1000),
                )
            )
    finally:
        wb.close()

    return pages


def _parse_xls(path: Path, max_pages: int, page_numbers: list[int] | None) -> list[ProcessedPage]:
    pages: list[ProcessedPage] = []
    target_set = set(page_numbers) if page_numbers else None

    try:
        wb = xlrd.open_workbook(filename=str(path))
    except Exception as exc:
        raise CorruptedFileError(
            f"Unable to open legacy XLS workbook: {exc}",
            error_code="CORRUPTED_XLS",
            is_corrupted=True,
        ) from exc

    for idx in range(wb.nsheets):
        page_num = idx + 1
        if page_num > max_pages:
            break
        if target_set is not None and page_num not in target_set:
            continue

        t0 = time.perf_counter()
        sheet = wb.sheet_by_index(idx)
        rows = [
            [sheet.cell_value(r, c) for c in range(sheet.ncols)]
            for r in range(sheet.nrows)
        ]
        text = _format_sheet_rows(sheet.name, rows)
        pages.append(
            ProcessedPage(
                page_number=page_num,
                sheet_name=sheet.name,
                source_type="spreadsheet",
                raw_text=text,
                ocr_confidence=1.0,
                preprocessing_applied=["xlrd"],
                status="completed",
                processing_ms=int((time.perf_counter() - t0) * 1000),
            )
        )

    return pages


def _parse_csv(path: Path, page_numbers: list[int] | None) -> list[ProcessedPage]:
    if page_numbers is not None and 1 not in page_numbers:
        return []

    t0 = time.perf_counter()
    raw_bytes = path.read_bytes()
    best = from_bytes(raw_bytes).best()
    encoding = best.encoding if best else "utf-8"
    decoded = str(best) if best else raw_bytes.decode("utf-8", errors="replace")

    sample = decoded[:4096]
    delimiter = ","
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
        delimiter = dialect.delimiter
    except csv.Error:
        delimiter = ","

    reader = csv.reader(io.StringIO(decoded), delimiter=delimiter)
    rows = [row for row in reader]
    text = _format_sheet_rows(path.stem, rows)

    return [
        ProcessedPage(
            page_number=1,
            sheet_name=path.stem,
            source_type="spreadsheet",
            raw_text=text,
            ocr_confidence=1.0,
            preprocessing_applied=[f"encoding:{encoding}", f"delimiter:{repr(delimiter)}"],
            status="completed",
            processing_ms=int((time.perf_counter() - t0) * 1000),
        )
    ]


def process_spreadsheet_file(
    file_path: str | Path,
    file_ext: str,
    max_pages: int = 200,
    page_numbers: list[int] | None = None,
) -> list[ProcessedPage]:
    """Dispatch XLSX, XLS, or CSV parsing into normalized ProcessedPage records."""
    path = Path(file_path)
    ext = file_ext.lower()
    if ext in (".xlsx", ".xlsm"):
        return _parse_xlsx(path, max_pages=max_pages, page_numbers=page_numbers)
    if ext == ".xls":
        return _parse_xls(path, max_pages=max_pages, page_numbers=page_numbers)
    if ext in (".csv", ".tsv"):
        return _parse_csv(path, page_numbers=page_numbers)

    raise CorruptedFileError(
        f"Unsupported spreadsheet extension: {ext}",
        error_code="UNSUPPORTED_SPREADSHEET",
        is_corrupted=False,
    )
