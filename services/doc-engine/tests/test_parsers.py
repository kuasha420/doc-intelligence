"""Tests for streaming PDF, OCR preprocessing, multi-page TIFF, XLSX, XLS, and CSV parsers."""

from __future__ import annotations

from pathlib import Path

import fitz
import numpy as np
import openpyxl
import xlwt
from PIL import Image, ImageDraw

from app.parsers import (
    process_image_file,
    process_pdf_file,
    process_spreadsheet_file,
    segment_invoice_pages,
)
from app.schemas import ExtractPageInput


def _make_text_image(lines: list[str], size=(1000, 350), angle: float = 0.0, noise: bool = False) -> Image.Image:
    img = Image.new("RGB", size, color="white")
    draw = ImageDraw.Draw(img)
    y = 40
    for line in lines:
        draw.text((40, y), line, fill="black")
        y += 45
    if angle != 0.0:
        img = img.rotate(angle, expand=True, fillcolor="white")
    if noise:
        rng = np.random.default_rng(42)
        arr = np.array(img, dtype=np.int16)
        arr = np.clip(arr + rng.integers(-12, 13, size=arr.shape), 0, 255).astype(np.uint8)
        img = Image.fromarray(arr)
    return img


def test_digital_pdf_and_page_subset(tmp_path: Path) -> None:
    pdf_path = tmp_path / "digital.pdf"
    doc = fitz.open()
    p1 = doc.new_page()
    p1.insert_text((72, 72), "INVOICE #INV-1001\nSupplier: Acme Supplies Ltd.\nDate: 2026-11-15\nTotal: 1100.00 USD")
    p2 = doc.new_page()
    p2.insert_text((72, 72), "INVOICE #INV-1002\nSupplier: Beta Corp.\nDate: 2026-11-16\nTotal: 550.00 USD")
    doc.save(str(pdf_path))
    doc.close()

    total_pages, pages = process_pdf_file(pdf_path)
    assert total_pages == 2
    assert len(pages) == 2
    assert pages[0].source_type == "pdf_text"
    assert pages[0].ocr_confidence == 0.99
    assert "INV-1001" in pages[0].raw_text

    # Reprocess only page 2
    total_sub, sub_pages = process_pdf_file(pdf_path, page_numbers=[2])
    assert total_sub == 2
    assert len(sub_pages) == 1
    assert sub_pages[0].page_number == 2
    assert "INV-1002" in sub_pages[0].raw_text


def test_scanned_pdf_ocr(tmp_path: Path) -> None:
    img_path = tmp_path / "scan_page.png"
    img = _make_text_image(["INVOICE #INV-2026", "TOTAL 250.00 USD"])
    img.save(img_path)

    pdf_path = tmp_path / "scanned.pdf"
    doc = fitz.open()
    page = doc.new_page(width=600, height=300)
    page.insert_image(fitz.Rect(0, 0, 600, 300), filename=str(img_path))
    doc.save(str(pdf_path))
    doc.close()

    total_pages, pages = process_pdf_file(pdf_path, ocr_enabled=True)
    assert total_pages == 1
    assert len(pages) == 1
    assert pages[0].source_type == "pdf_ocr"
    assert pages[0].status == "completed"
    assert len(pages[0].preprocessing_applied) > 0


def test_noisy_skewed_image_ocr(tmp_path: Path) -> None:
    img_path = tmp_path / "noisy_skewed.png"
    img = _make_text_image(["INVOICE #INV-909", "AMOUNT 500.00"], angle=3.0, noise=True)
    img.save(img_path, dpi=(120, 120))

    pages = process_image_file(img_path, deskew=True, denoise=True, engine="tesseract")
    assert len(pages) == 1
    assert pages[0].source_type == "image_ocr"
    assert "grayscale" in pages[0].preprocessing_applied
    assert "denoise" in pages[0].preprocessing_applied
    assert "clahe" in pages[0].preprocessing_applied
    assert pages[0].ocr_confidence >= 0.0


def test_multipage_tiff_all_frames(tmp_path: Path) -> None:
    tiff_path = tmp_path / "multi.tiff"
    frames = [
        _make_text_image([f"INVOICE #INV-T{i}", "TOTAL 100.00"])
        for i in range(1, 4)
    ]
    frames[0].save(
        tiff_path,
        format="TIFF",
        save_all=True,
        append_images=frames[1:],
    )

    pages = process_image_file(tiff_path, engine="tesseract")
    assert len(pages) == 3
    assert [p.page_number for p in pages] == [1, 2, 3]


def test_multi_invoice_pdf_segmentation() -> None:
    pages = [
        ExtractPageInput(page_number=1, raw_text="INVOICE #INV-1001\nPage 1 of 2\nAcme Supplies"),
        ExtractPageInput(page_number=2, raw_text="Continuation of INV-1001\nSubtotal: 1000.00"),
        ExtractPageInput(page_number=3, raw_text="INVOICE #INV-1002\nPage 1 of 1\nBeta LLC\nTotal: 200.00"),
        ExtractPageInput(page_number=4, raw_text="INVOICE #INV-1003\nGamma Corp\nTotal: 300.00"),
    ]
    packets = segment_invoice_pages(pages)
    assert len(packets) == 3
    assert (packets[0].page_start, packets[0].page_end) == (1, 2)
    assert (packets[1].page_start, packets[1].page_end) == (3, 3)
    assert (packets[2].page_start, packets[2].page_end) == (4, 4)


def test_xlsx_multisheet_parser(tmp_path: Path) -> None:
    xlsx_path = tmp_path / "invoices.xlsx"
    wb = openpyxl.Workbook()
    ws1 = wb.active
    ws1.title = "Invoice_1"
    ws1.append(["Invoice Number", "INV-5001"])
    ws1.append(["Supplier", "Acme Supplies Ltd."])
    ws1.append(["Description", "Qty", "Unit Price", "Amount"])
    ws1.append(["Cloud Credits", 10, 100.0, 1000.0])

    ws2 = wb.create_sheet("Summary")
    ws2.append(["Total Invoices", "Grand Total"])
    ws2.append([1, 1000.0])
    wb.save(xlsx_path)

    pages = process_spreadsheet_file(xlsx_path, ".xlsx")
    assert len(pages) == 2
    assert pages[0].sheet_name == "Invoice_1"
    assert "Cloud Credits" in pages[0].raw_text
    assert pages[1].sheet_name == "Summary"


def test_legacy_xls_parser(tmp_path: Path) -> None:
    xls_path = tmp_path / "legacy.xls"
    wb = xlwt.Workbook()
    ws = wb.add_sheet("LegacySheet")
    ws.write(0, 0, "Description")
    ws.write(0, 1, "Qty")
    ws.write(0, 2, "Amount")
    ws.write(1, 0, "Consulting")
    ws.write(1, 1, 5)
    ws.write(1, 2, 500.0)
    wb.save(str(xls_path))

    pages = process_spreadsheet_file(xls_path, ".xls")
    assert len(pages) == 1
    assert pages[0].sheet_name == "LegacySheet"
    assert "Consulting" in pages[0].raw_text


def test_csv_encoding_and_delimiter_sniff(tmp_path: Path) -> None:
    csv_path = tmp_path / "semicolon.csv"
    csv_path.write_bytes("Description;Qty;Unit Price;Amount\nCafé Beans;2;15.50;31.00\n".encode("cp1252"))

    pages = process_spreadsheet_file(csv_path, ".csv")
    assert len(pages) == 1
    assert "Café Beans" in pages[0].raw_text
    assert "Amount=31.00" in pages[0].raw_text
