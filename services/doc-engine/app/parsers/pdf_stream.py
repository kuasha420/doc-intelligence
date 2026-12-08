"""Streaming PDF parser with per-page digital/scanned classification and invoice boundary segmentation."""

from __future__ import annotations

import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

import fitz
from PIL import Image

from app.config import get_settings
from app.parsers.image_ocr import ocr_pil_image
from app.schemas import ExtractPageInput, ProcessedPage
from app.security.file_guard import CorruptedFileError

# Signals for invoice boundary detection across multi-invoice batch PDFs
_INVOICE_NUM_RE = re.compile(
    r"(?:invoice\s*(?:#|no\.?|number|id)\s*[:#-]?\s*)([A-Z0-9][A-Z0-9\-/]{2,})",
    re.IGNORECASE,
)
_PAGE_ONE_RE = re.compile(r"\bpage\s+1\s+(?:of|/)\s+\d+\b", re.IGNORECASE)
_INVOICE_HEADER_RE = re.compile(r"^\s*(?:tax\s+)?invoice\b", re.IGNORECASE | re.MULTILINE)


@dataclass
class InvoicePagePacket:
    """A contiguous range of pages belonging to one logical invoice."""

    page_start: int
    page_end: int
    sheet_name: str
    pages: list[ExtractPageInput]


def stream_pdf_pages(
    file_path: str | Path,
    ocr_enabled: bool = True,
    deskew: bool = True,
    denoise: bool = True,
    max_pages: int = 200,
    page_numbers: list[int] | None = None,
) -> Iterator[ProcessedPage]:
    """Stream PDF pages one at a time without retaining pixmaps in memory."""
    cfg = get_settings()
    path = Path(file_path)
    target_set = set(page_numbers) if page_numbers else None

    try:
        doc = fitz.open(str(path))
    except Exception as exc:
        raise CorruptedFileError(
            f"Unable to open PDF stream: {exc}",
            error_code="CORRUPTED_FILE",
            is_corrupted=True,
        ) from exc

    try:
        total_pages = len(doc)
        if total_pages == 0:
            raise CorruptedFileError(
                "PDF contains 0 pages",
                error_code="EMPTY_PDF",
                is_corrupted=True,
            )

        zoom = cfg.pdf_render_dpi / 72.0
        matrix = fitz.Matrix(zoom, zoom)

        processed_count = 0
        for page_idx in range(total_pages):
            page_num = page_idx + 1
            if target_set is not None and page_num not in target_set:
                continue
            if processed_count >= max_pages:
                break
            processed_count += 1

            t0 = time.perf_counter()
            try:
                page = doc.load_page(page_idx)
                text = page.get_text("text") or ""

                if len(text.strip()) >= cfg.min_digital_text_chars:
                    yield ProcessedPage(
                        page_number=page_num,
                        sheet_name="",
                        source_type="pdf_text",
                        raw_text=text.strip(),
                        ocr_confidence=0.99,
                        preprocessing_applied=[],
                        status="completed",
                        processing_ms=int((time.perf_counter() - t0) * 1000),
                    )
                    continue

                if not ocr_enabled:
                    yield ProcessedPage(
                        page_number=page_num,
                        sheet_name="",
                        source_type="pdf_ocr",
                        raw_text=text.strip(),
                        ocr_confidence=0.0 if not text.strip() else 0.5,
                        preprocessing_applied=[],
                        status="completed",
                        processing_ms=int((time.perf_counter() - t0) * 1000),
                    )
                    continue

                # Scanned page: render one pixmap at 250 DPI, OCR, and release immediately
                pix = None
                pil_img = None
                try:
                    pix = page.get_pixmap(matrix=matrix, alpha=False)
                    pil_img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
                    ocr_res = ocr_pil_image(pil_img, deskew=deskew, denoise=denoise)
                    yield ProcessedPage(
                        page_number=page_num,
                        sheet_name="",
                        source_type="pdf_ocr",
                        raw_text=ocr_res.text,
                        ocr_confidence=ocr_res.confidence,
                        preprocessing_applied=ocr_res.preprocessing_applied,
                        status="completed",
                        processing_ms=int((time.perf_counter() - t0) * 1000),
                    )
                finally:
                    if pil_img is not None:
                        pil_img.close()
                    if pix is not None:
                        pix = None
            except Exception as exc:
                yield ProcessedPage(
                    page_number=page_num,
                    sheet_name="",
                    source_type="pdf_ocr",
                    raw_text="",
                    ocr_confidence=0.0,
                    preprocessing_applied=[],
                    status="failed",
                    error_message=str(exc),
                    processing_ms=int((time.perf_counter() - t0) * 1000),
                )
    finally:
        doc.close()


def process_pdf_file(
    file_path: str | Path,
    ocr_enabled: bool = True,
    deskew: bool = True,
    denoise: bool = True,
    max_pages: int = 200,
    page_numbers: list[int] | None = None,
) -> tuple[int, list[ProcessedPage]]:
    """Process a PDF file via streaming and return (total_pdf_page_count, processed_pages)."""
    path = Path(file_path)
    try:
        with fitz.open(str(path)) as doc:
            total_pages = len(doc)
    except Exception as exc:
        raise CorruptedFileError(
            f"Unable to open PDF stream: {exc}",
            error_code="CORRUPTED_FILE",
            is_corrupted=True,
        ) from exc

    pages = list(
        stream_pdf_pages(
            file_path=path,
            ocr_enabled=ocr_enabled,
            deskew=deskew,
            denoise=denoise,
            max_pages=max_pages,
            page_numbers=page_numbers,
        )
    )
    return total_pages, pages


def _extract_invoice_signal(text: str) -> tuple[str | None, bool]:
    """Return (detected_invoice_number, has_new_page_one_signal)."""
    inv_match = _INVOICE_NUM_RE.search(text)
    inv_num = inv_match.group(1).strip().upper() if inv_match else None
    is_page_one = bool(_PAGE_ONE_RE.search(text))
    has_header = bool(_INVOICE_HEADER_RE.search(text[:400]))
    return inv_num, (is_page_one or (has_header and inv_num is not None))


def _split_spreadsheet_ledger_page(page: ExtractPageInput) -> list[InvoicePagePacket] | None:
    """Split a spreadsheet page into one packet per ROW if it has >=2 distinct invoice ledger rows."""
    lines = page.raw_text.splitlines()
    if not any(ln.startswith("SHEET:") for ln in lines):
        return None

    header_lines = [ln for ln in lines if ln.startswith(("SHEET:", "TABLE_HEADERS:"))]
    header_prefix = "\n".join(header_lines)
    row_lines = [ln for ln in lines if ln.startswith("ROW: ")]
    if len(row_lines) < 2:
        return None

    ledger_rows: list[str] = []
    distinct_invs: set[str] = set()
    for rline in row_lines:
        kv: dict[str, str] = {}
        for part in rline[5:].split(" | "):
            if "=" in part:
                k, v = part.split("=", 1)
                kv[k.strip().lower()] = v.strip()
        inv_num = kv.get("invoice_number", "").strip()
        has_amt = bool(kv.get("total") or kv.get("amount"))
        if inv_num and has_amt:
            ledger_rows.append(rline)
            distinct_invs.add(inv_num.upper())

    if len(ledger_rows) >= 2 and len(distinct_invs) >= 2:
        packets: list[InvoicePagePacket] = []
        for rline in ledger_rows:
            row_text = f"{header_prefix}\n{rline}" if header_prefix else rline
            packets.append(
                InvoicePagePacket(
                    page_start=page.page_number,
                    page_end=page.page_number,
                    sheet_name=page.sheet_name,
                    pages=[
                        ExtractPageInput(
                            page_number=page.page_number,
                            sheet_name=page.sheet_name,
                            raw_text=row_text,
                            ocr_confidence=page.ocr_confidence,
                            image_base64=page.image_base64,
                        )
                    ],
                )
            )
        return packets
    return None


def segment_invoice_pages(pages: list[ExtractPageInput]) -> list[InvoicePagePacket]:
    """Segment multi-page / multi-invoice bundles into contiguous invoice packets.

    Spreadsheet sheets (non-empty sheet_name) are each treated as their own packet
    unless they share the same sheet_name or contain >=2 distinct invoice ledger rows.
    """
    if not pages:
        return []

    packets: list[InvoicePagePacket] = []
    current_pages: list[ExtractPageInput] = []
    current_inv_num: str | None = None
    current_sheet: str = pages[0].sheet_name

    for page in pages:
        ledger_packets = _split_spreadsheet_ledger_page(page)
        if ledger_packets is not None:
            if current_pages:
                packets.append(
                    InvoicePagePacket(
                        page_start=current_pages[0].page_number,
                        page_end=current_pages[-1].page_number,
                        sheet_name=current_sheet,
                        pages=current_pages,
                    )
                )
                current_pages = []
                current_inv_num = None
            packets.extend(ledger_packets)
            current_sheet = page.sheet_name
            continue

        if page.sheet_name and page.sheet_name != current_sheet and current_pages:
            packets.append(
                InvoicePagePacket(
                    page_start=current_pages[0].page_number,
                    page_end=current_pages[-1].page_number,
                    sheet_name=current_sheet,
                    pages=current_pages,
                )
            )
            current_pages = [page]
            current_sheet = page.sheet_name
            current_inv_num, _ = _extract_invoice_signal(page.raw_text)
            continue

        inv_num, starts_new = _extract_invoice_signal(page.raw_text)

        if not current_pages:
            current_pages = [page]
            current_inv_num = inv_num
            current_sheet = page.sheet_name
            continue

        # Boundary condition:
        # 1. Explicit "Page 1 of N" signal on a new page
        # 2. A new invoice number that differs from the current packet's invoice number
        is_new_boundary = False
        if inv_num and current_inv_num and inv_num != current_inv_num:
            is_new_boundary = True
        elif _PAGE_ONE_RE.search(page.raw_text):
            is_new_boundary = True
        elif starts_new and current_inv_num is None and inv_num is not None:
            # Previous pages had no invoice number, this one starts a clear invoice
            is_new_boundary = False
            current_inv_num = inv_num

        if is_new_boundary:
            packets.append(
                InvoicePagePacket(
                    page_start=current_pages[0].page_number,
                    page_end=current_pages[-1].page_number,
                    sheet_name=current_sheet,
                    pages=current_pages,
                )
            )
            current_pages = [page]
            current_inv_num = inv_num
            current_sheet = page.sheet_name
        else:
            current_pages.append(page)
            if current_inv_num is None and inv_num is not None:
                current_inv_num = inv_num

    if current_pages:
        packets.append(
            InvoicePagePacket(
                page_start=current_pages[0].page_number,
                page_end=current_pages[-1].page_number,
                sheet_name=current_sheet,
                pages=current_pages,
            )
        )

    return packets
