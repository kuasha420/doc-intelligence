#!/usr/bin/env python3
"""Deterministic labeled financial document dataset generator for doc-intelligence benchmarks.

Generates:
- ~40+ labeled digital PDFs, degraded/skewed images (PNG/JPG/multi-page TIFF),
  spreadsheets (.xlsx, legacy .xls, UTF-8/Latin-1 .csv), and hostile/corrupted fixtures
- 5 PDF<->PDF and 5 PDF<->Excel cross-verification pairs
- 1,000-page mixed digital/rasterized stress PDF (stress_1000_pages.pdf)
- Ground-truth manifest at benchmarks/dataset/ground_truth.jsonl
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import random
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import openpyxl
import pymupdf
import xlwt
from PIL import Image, ImageDraw, ImageFilter, ImageFont

SEED = 42

SUPPLIERS = [
    "Apex Precision Supplies Ltd",
    "Nordic Cloud Logistics GmbH",
    "Dhaka Textile Exports PLC",
    "Thames Industrial Components",
    "Pacific Freight & Customs Co",
    "Vanguard Office Systems Inc",
    "Alpine Precision Instruments AG",
    "Bengal Packaging Solutions Ltd",
]

CUSTOMERS = [
    "Meridian Retail Group",
    "Horizon Manufacturing Corp",
    "Atlas Healthcare Partners",
    "Crestline Energy Services",
    "Zenith Financial Holdings",
    "Metro Infrastructure Ltd",
]

ITEM_CATALOG = [
    ("Industrial Servo Motor", 240.00),
    ("Precision Bearing Assembly", 45.50),
    ("Thermal Transfer Labels (Roll)", 18.75),
    ("Cloud Telemetry License", 150.00),
    ("Freight Handling Surcharge", 85.00),
    ("Stainless Fastener Kit", 32.00),
    ("Calibration Certificate Fee", 120.00),
    ("Corrugated Export Cartons", 12.50),
    ("Network Rack Enclosure", 410.00),
    ("Optical Sensor Module", 95.00),
]

CURRENCIES = ["USD", "EUR", "GBP", "BDT"]


@dataclass
class LineItemGT:
    description: str
    quantity: float
    unit_price: float
    amount: float


@dataclass
class InvoiceGT:
    invoice_number: str
    invoice_date: str
    supplier_name: str
    customer_name: str | None
    currency: str
    subtotal: float
    tax: float | None
    total: float
    line_items: list[LineItemGT] = field(default_factory=list)


def _get_font(size: int = 18) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/TTF/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    ]
    for path in candidates:
        if Path(path).exists():
            return ImageFont.truetype(path, size=size)
    return ImageFont.load_default()


def _get_bold_font(size: int = 22) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    ]
    for path in candidates:
        if Path(path).exists():
            return ImageFont.truetype(path, size=size)
    return _get_font(size)


def make_invoice(
    rng: random.Random,
    idx: int,
    *,
    currency: str | None = None,
    missing_tax: bool = False,
    missing_customer: bool = False,
    math_error: bool = False,
    num_items: int | None = None,
) -> InvoiceGT:
    inv_num = f"INV-2026-{idx:04d}"
    month = rng.randint(1, 12)
    day = rng.randint(1, 28)
    inv_date = f"2026-{month:02d}-{day:02d}"
    supplier = rng.choice(SUPPLIERS)
    customer = None if missing_customer else rng.choice(CUSTOMERS)
    curr = currency or rng.choice(CURRENCIES)

    k = num_items if num_items is not None else rng.randint(2, 6)
    chosen = rng.sample(ITEM_CATALOG, k=min(k, len(ITEM_CATALOG)))
    items: list[LineItemGT] = []
    for desc, base_price in chosen:
        qty = float(rng.randint(1, 10))
        price = round(base_price * (1.0 if curr != "BDT" else 110.0), 2)
        amt = round(qty * price, 2)
        items.append(LineItemGT(description=desc, quantity=qty, unit_price=price, amount=amt))

    subtotal = round(sum(it.amount for it in items), 2)
    if missing_tax:
        tax = None
        total = subtotal
    else:
        tax = round(subtotal * 0.10, 2)
        total = round(subtotal + tax, 2)

    if math_error:
        total = round(total + 47.50, 2)

    return InvoiceGT(
        invoice_number=inv_num,
        invoice_date=inv_date,
        supplier_name=supplier,
        customer_name=customer,
        currency=curr,
        subtotal=subtotal,
        tax=tax,
        total=total,
        line_items=items,
    )


def render_invoice_pdf_bytes(
    inv: InvoiceGT,
    *,
    pages: int = 2,
    layout_variant: int = 0,
) -> bytes:
    """Render a realistic multi-page digital PDF invoice."""
    doc = pymupdf.open()
    items = inv.line_items
    per_page = max(1, (len(items) + pages - 1) // pages)

    for p in range(pages):
        page = doc.new_page(width=595, height=842)
        y = 50
        if layout_variant % 2 == 0:
            page.insert_text((50, y), f"{inv.supplier_name}", fontsize=16, fontname="helv")
            page.insert_text((430, y), "INVOICE", fontsize=18, fontname="helv")
        else:
            page.insert_text((50, y), "TAX INVOICE", fontsize=18, fontname="helv")
            page.insert_text((320, y), f"Vendor: {inv.supplier_name}", fontsize=12, fontname="helv")
        y += 28

        page.insert_text((50, y), f"Invoice Number: {inv.invoice_number}", fontsize=11, fontname="helv")
        page.insert_text((320, y), f"Invoice Date: {inv.invoice_date}", fontsize=11, fontname="helv")
        y += 18
        page.insert_text((50, y), f"Supplier: {inv.supplier_name}", fontsize=11, fontname="helv")
        page.insert_text((320, y), f"Currency: {inv.currency}", fontsize=11, fontname="helv")
        y += 18
        if inv.customer_name:
            page.insert_text((50, y), f"Bill To: {inv.customer_name}", fontsize=11, fontname="helv")
            y += 18
        page.insert_text((50, y), f"Page {p + 1} of {pages}", fontsize=9, fontname="helv")
        y += 24

        # Table header
        page.insert_text((50, y), "Description", fontsize=10, fontname="helv")
        page.insert_text((310, y), "Qty", fontsize=10, fontname="helv")
        page.insert_text((380, y), "Unit Price", fontsize=10, fontname="helv")
        page.insert_text((480, y), "Amount", fontsize=10, fontname="helv")
        y += 12
        page.draw_line((50, y), (545, y))
        y += 16

        chunk = items[p * per_page : (p + 1) * per_page]
        for item in chunk:
            page.insert_text((50, y), item.description[:42], fontsize=10, fontname="helv")
            page.insert_text((310, y), f"{item.quantity:.2f}", fontsize=10, fontname="helv")
            page.insert_text((380, y), f"{item.unit_price:.2f}", fontsize=10, fontname="helv")
            page.insert_text((480, y), f"{item.amount:.2f}", fontsize=10, fontname="helv")
            y += 18

        if p == pages - 1:
            y += 16
            page.draw_line((320, y), (545, y))
            y += 18
            page.insert_text((340, y), f"Subtotal: {inv.currency} {inv.subtotal:.2f}", fontsize=11, fontname="helv")
            y += 18
            if inv.tax is not None:
                page.insert_text((340, y), f"Tax: {inv.currency} {inv.tax:.2f}", fontsize=11, fontname="helv")
                y += 18
            page.insert_text((340, y), f"Total: {inv.currency} {inv.total:.2f}", fontsize=12, fontname="helv")

    data = doc.tobytes()
    doc.close()
    return data


def render_invoice_image(
    inv: InvoiceGT,
    rng: random.Random,
    *,
    skew_deg: float | None = None,
    add_noise: bool = True,
    low_contrast: bool = False,
    blur: bool = False,
    size: tuple[int, int] = (1240, 1754),
) -> Image.Image:
    """Render an invoice as a synthetic scanned image with optional skew, noise, blur, low contrast."""
    bg = 235 if low_contrast else 252
    fg = 65 if low_contrast else 15
    img = Image.new("RGB", size, color=(bg, bg, bg))
    draw = ImageDraw.Draw(img)
    font_bold = _get_bold_font(28)
    font_reg = _get_font(20)
    font_sm = _get_font(17)

    y = 70
    draw.text((70, y), "INVOICE", fill=(fg, fg, fg), font=font_bold)
    draw.text((450, y), inv.supplier_name, fill=(fg, fg, fg), font=font_bold)
    y += 55
    draw.text((70, y), f"Invoice Number: {inv.invoice_number}", fill=(fg, fg, fg), font=font_reg)
    draw.text((620, y), f"Invoice Date: {inv.invoice_date}", fill=(fg, fg, fg), font=font_reg)
    y += 35
    draw.text((70, y), f"Supplier: {inv.supplier_name}", fill=(fg, fg, fg), font=font_reg)
    draw.text((620, y), f"Currency: {inv.currency}", fill=(fg, fg, fg), font=font_reg)
    y += 35
    if inv.customer_name:
        draw.text((70, y), f"Bill To: {inv.customer_name}", fill=(fg, fg, fg), font=font_reg)
        y += 40
    else:
        y += 20

    draw.line([(70, y), (size[0] - 70, y)], fill=(fg, fg, fg), width=2)
    y += 20
    draw.text((70, y), "Description", fill=(fg, fg, fg), font=font_sm)
    draw.text((650, y), "Qty", fill=(fg, fg, fg), font=font_sm)
    draw.text((790, y), "Unit Price", fill=(fg, fg, fg), font=font_sm)
    draw.text((980, y), "Amount", fill=(fg, fg, fg), font=font_sm)
    y += 30
    draw.line([(70, y), (size[0] - 70, y)], fill=(fg, fg, fg), width=1)
    y += 20

    for item in inv.line_items:
        draw.text((70, y), item.description[:38], fill=(fg, fg, fg), font=font_sm)
        draw.text((650, y), f"{item.quantity:.2f}", fill=(fg, fg, fg), font=font_sm)
        draw.text((790, y), f"{item.unit_price:.2f}", fill=(fg, fg, fg), font=font_sm)
        draw.text((980, y), f"{item.amount:.2f}", fill=(fg, fg, fg), font=font_sm)
        y += 34

    y += 30
    draw.line([(620, y), (size[0] - 70, y)], fill=(fg, fg, fg), width=2)
    y += 25
    draw.text((650, y), f"Subtotal: {inv.currency} {inv.subtotal:.2f}", fill=(fg, fg, fg), font=font_reg)
    y += 34
    if inv.tax is not None:
        draw.text((650, y), f"Tax: {inv.currency} {inv.tax:.2f}", fill=(fg, fg, fg), font=font_reg)
        y += 34
    draw.text((650, y), f"Total: {inv.currency} {inv.total:.2f}", fill=(fg, fg, fg), font=font_bold)

    if blur:
        img = img.filter(ImageFilter.GaussianBlur(radius=0.8))

    angle = skew_deg if skew_deg is not None else rng.uniform(3.0, 8.0) * rng.choice([-1, 1])
    img = img.rotate(angle, resample=Image.BICUBIC, expand=False, fillcolor=(bg, bg, bg))

    if add_noise:
        arr = np.array(img, dtype=np.int16)
        noise = rng.randint(4, 10)
        np_rng = np.random.default_rng(rng.randint(0, 10_000_000))
        gauss = np_rng.normal(0, noise, arr.shape).astype(np.int16)
        arr = np.clip(arr + gauss, 0, 255).astype(np.uint8)
        img = Image.fromarray(arr)

    return img


def write_xlsx(path: Path, sheets: dict[str, list[InvoiceGT]]) -> None:
    wb = openpyxl.Workbook()
    first = True
    for sheet_name, invoices in sheets.items():
        ws = wb.active if first else wb.create_sheet(title=sheet_name)
        ws.title = sheet_name
        first = False
        ws.append([
            "invoice_number",
            "invoice_date",
            "supplier_name",
            "customer_name",
            "currency",
            "subtotal",
            "tax",
            "total",
        ])
        for inv in invoices:
            ws.append([
                inv.invoice_number,
                inv.invoice_date,
                inv.supplier_name,
                inv.customer_name or "",
                inv.currency,
                inv.subtotal,
                inv.tax if inv.tax is not None else "",
                inv.total,
            ])
    wb.save(path)


def write_xls(path: Path, sheets: dict[str, list[InvoiceGT]]) -> None:
    wb = xlwt.Workbook()
    for sheet_name, invoices in sheets.items():
        ws = wb.add_sheet(sheet_name)
        headers = [
            "invoice_number",
            "invoice_date",
            "supplier_name",
            "customer_name",
            "currency",
            "subtotal",
            "tax",
            "total",
        ]
        for col, h in enumerate(headers):
            ws.write(0, col, h)
        for row_idx, inv in enumerate(invoices, start=1):
            vals = [
                inv.invoice_number,
                inv.invoice_date,
                inv.supplier_name,
                inv.customer_name or "",
                inv.currency,
                inv.subtotal,
                inv.tax if inv.tax is not None else "",
                inv.total,
            ]
            for col, v in enumerate(vals):
                ws.write(row_idx, col, v)
    wb.save(str(path))


def write_csv(path: Path, invoices: list[InvoiceGT], encoding: str = "utf-8") -> None:
    with path.open("w", encoding=encoding, newline="") as f:
        writer = csv.writer(f)
        writer.writerow([
            "invoice_number",
            "invoice_date",
            "supplier_name",
            "customer_name",
            "currency",
            "subtotal",
            "tax",
            "total",
        ])
        for inv in invoices:
            writer.writerow([
                inv.invoice_number,
                inv.invoice_date,
                inv.supplier_name,
                inv.customer_name or "",
                inv.currency,
                f"{inv.subtotal:.2f}",
                f"{inv.tax:.2f}" if inv.tax is not None else "",
                f"{inv.total:.2f}",
            ])


def generate_stress_1000_pdf(out_path: Path, rng: random.Random) -> dict[str, Any]:
    """Generate a 1,000-page PDF containing 333 multi-page invoices (mix of digital + rasterized pages)."""
    doc = pymupdf.open()
    total_invoices = 333
    total_pages = 1000
    # 332 invoices * 3 pages + 1 invoice * 4 pages = 1000 pages
    page_counter = 0
    for inv_idx in range(1, total_invoices + 1):
        pages_for_inv = 4 if inv_idx == total_invoices else 3
        inv = make_invoice(rng, 5000 + inv_idx, num_items=3)
        # Every 6th invoice has a rasterized scanned page to simulate mixed digital+scanned PDF
        for p in range(pages_for_inv):
            page_counter += 1
            is_scanned = (inv_idx % 6 == 0) and (p == 0)
            if is_scanned:
                img = render_invoice_image(
                    inv,
                    rng,
                    skew_deg=2.5,
                    add_noise=False,
                    size=(620, 877),
                )
                buf = io.BytesIO()
                img.save(buf, format="JPEG", quality=75)
                page = doc.new_page(width=595, height=842)
                page.insert_image(pymupdf.Rect(0, 0, 595, 842), stream=buf.getvalue())
            else:
                page = doc.new_page(width=595, height=842)
                y = 60
                if p == 0:
                    page.insert_text((50, y), "INVOICE", fontsize=16, fontname="helv")
                    page.insert_text((320, y), f"Supplier: {inv.supplier_name}", fontsize=11, fontname="helv")
                    y += 24
                    page.insert_text((50, y), f"Invoice Number: {inv.invoice_number}", fontsize=11, fontname="helv")
                    page.insert_text((320, y), f"Invoice Date: {inv.invoice_date}", fontsize=11, fontname="helv")
                    y += 20
                    if inv.customer_name:
                        page.insert_text((50, y), f"Bill To: {inv.customer_name}", fontsize=10, fontname="helv")
                    y += 24
                else:
                    page.insert_text((50, y), f"Continuation - {inv.invoice_number} (Page {p + 1})", fontsize=10, fontname="helv")
                    y += 24

                item = inv.line_items[p % len(inv.line_items)]
                page.insert_text(
                    (50, y),
                    f"{item.description} | Qty: {item.quantity:.2f} | Unit: {item.unit_price:.2f} | Amount: {item.amount:.2f}",
                    fontsize=10,
                    fontname="helv",
                )
                y += 24
                if p == pages_for_inv - 1:
                    page.insert_text((320, y), f"Subtotal: {inv.currency} {inv.subtotal:.2f}", fontsize=10, fontname="helv")
                    y += 16
                    if inv.tax is not None:
                        page.insert_text((320, y), f"Tax: {inv.currency} {inv.tax:.2f}", fontsize=10, fontname="helv")
                        y += 16
                    page.insert_text((320, y), f"Total: {inv.currency} {inv.total:.2f}", fontsize=11, fontname="helv")

    assert page_counter == total_pages, f"Expected 1000 pages, got {page_counter}"
    doc.save(out_path, deflate=True)
    doc.close()
    return {
        "id": "stress_1000_pages",
        "filename": out_path.name,
        "relative_path": str(out_path.name),
        "category": "stress_pdf",
        "expected_corrupted": False,
        "page_count": total_pages,
        "expected_invoice_count": total_invoices,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate labeled benchmark dataset")
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path(__file__).resolve().parent / "dataset",
        help="Output dataset directory",
    )
    parser.add_argument(
        "--skip-stress",
        action="store_true",
        help="Skip generating the 1,000-page stress PDF",
    )
    args = parser.parse_args()

    out_dir: Path = args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    for sub in ("pdfs", "images", "spreadsheets", "corrupted", "pairs"):
        (out_dir / sub).mkdir(parents=True, exist_ok=True)

    rng = random.Random(SEED)
    gt_records: list[dict[str, Any]] = []
    idx = 1

    # 1. Clean digital multi-page invoice PDFs (12)
    for i in range(12):
        inv = make_invoice(rng, idx, currency=CURRENCIES[i % len(CURRENCIES)])
        idx += 1
        pages = 2 if i % 2 == 0 else 3
        rel = f"pdfs/clean_invoice_{i + 1:02d}.pdf"
        (out_dir / rel).write_bytes(render_invoice_pdf_bytes(inv, pages=pages, layout_variant=i))
        gt_records.append({
            "id": f"clean_pdf_{i + 1:02d}",
            "relative_path": rel,
            "category": "digital_pdf",
            "expected_corrupted": False,
            "expected_valid": True,
            "expected_errors": [],
            "null_fields": [],
            "records": [asdict(inv)],
        })

    # 2. Anti-hallucination digital PDFs with intentionally missing tax or customer_name (4)
    for i in range(4):
        missing_tax = i < 2
        missing_customer = i >= 2
        inv = make_invoice(rng, idx, missing_tax=missing_tax, missing_customer=missing_customer)
        idx += 1
        rel = f"pdfs/missing_field_{i + 1:02d}.pdf"
        (out_dir / rel).write_bytes(render_invoice_pdf_bytes(inv, pages=2, layout_variant=i))
        null_fields = ["tax"] if missing_tax else ["customer_name"]
        gt_records.append({
            "id": f"missing_pdf_{i + 1:02d}",
            "relative_path": rel,
            "category": "digital_pdf_missing_fields",
            "expected_corrupted": False,
            "expected_valid": True,
            "expected_errors": [],
            "null_fields": null_fields,
            "records": [asdict(inv)],
        })

    # 3. Digital PDFs with intentional math errors (3)
    for i in range(3):
        inv = make_invoice(rng, idx, math_error=True)
        idx += 1
        rel = f"pdfs/math_error_{i + 1:02d}.pdf"
        (out_dir / rel).write_bytes(render_invoice_pdf_bytes(inv, pages=2, layout_variant=i))
        gt_records.append({
            "id": f"math_error_pdf_{i + 1:02d}",
            "relative_path": rel,
            "category": "digital_pdf_math_error",
            "expected_corrupted": False,
            "expected_valid": False,
            "expected_errors": ["TOTAL_MISMATCH"],
            "null_fields": [],
            "records": [asdict(inv)],
        })

    # 4. Scanned/degraded invoice images: 4 PNG, 4 JPG, 3 multi-page TIFF
    for i in range(4):
        inv = make_invoice(rng, idx, num_items=3)
        idx += 1
        img = render_invoice_image(
            inv,
            rng,
            low_contrast=(i % 2 == 1),
            blur=(i == 3),
        )
        rel = f"images/scanned_{i + 1:02d}.png"
        img.save(out_dir / rel, format="PNG")
        gt_records.append({
            "id": f"scanned_png_{i + 1:02d}",
            "relative_path": rel,
            "category": "scanned_png",
            "expected_corrupted": False,
            "expected_valid": True,
            "expected_errors": [],
            "null_fields": [],
            "records": [asdict(inv)],
        })

    for i in range(4):
        inv = make_invoice(rng, idx, num_items=3)
        idx += 1
        img = render_invoice_image(
            inv,
            rng,
            low_contrast=(i == 2),
            blur=(i == 1),
        )
        rel = f"images/scanned_{i + 1:02d}.jpg"
        img.save(out_dir / rel, format="JPEG", quality=82)
        gt_records.append({
            "id": f"scanned_jpg_{i + 1:02d}",
            "relative_path": rel,
            "category": "scanned_jpg",
            "expected_corrupted": False,
            "expected_valid": True,
            "expected_errors": [],
            "null_fields": [],
            "records": [asdict(inv)],
        })

    for i in range(3):
        inv1 = make_invoice(rng, idx, num_items=3)
        idx += 1
        inv2 = make_invoice(rng, idx, num_items=3)
        idx += 1
        img1 = render_invoice_image(inv1, rng)
        img2 = render_invoice_image(inv2, rng)
        rel = f"images/multipage_{i + 1:02d}.tiff"
        img1.save(
            out_dir / rel,
            format="TIFF",
            save_all=True,
            append_images=[img2],
            compression="tiff_deflate",
        )
        gt_records.append({
            "id": f"scanned_tiff_{i + 1:02d}",
            "relative_path": rel,
            "category": "scanned_tiff",
            "expected_corrupted": False,
            "expected_valid": True,
            "expected_errors": [],
            "null_fields": [],
            "records": [asdict(inv1), asdict(inv2)],
        })

    # 5. Spreadsheets: 3 multi-sheet .xlsx, 2 legacy .xls, 3 .csv (UTF-8 & Latin-1)
    for i in range(3):
        s1 = [make_invoice(rng, idx + j) for j in range(2)]
        idx += 2
        s2 = [make_invoice(rng, idx + j) for j in range(2)]
        idx += 2
        rel = f"spreadsheets/ledger_{i + 1:02d}.xlsx"
        write_xlsx(out_dir / rel, {"Invoices_Q1": s1, "Invoices_Q2": s2})
        gt_records.append({
            "id": f"xlsx_{i + 1:02d}",
            "relative_path": rel,
            "category": "spreadsheet_xlsx",
            "expected_corrupted": False,
            "expected_valid": True,
            "expected_errors": [],
            "null_fields": [],
            "records": [asdict(x) for x in (s1 + s2)],
        })

    for i in range(2):
        s1 = [make_invoice(rng, idx + j) for j in range(2)]
        idx += 2
        s2 = [make_invoice(rng, idx)]
        idx += 1
        rel = f"spreadsheets/legacy_{i + 1:02d}.xls"
        write_xls(out_dir / rel, {"Sheet1": s1, "Sheet2": s2})
        gt_records.append({
            "id": f"xls_{i + 1:02d}",
            "relative_path": rel,
            "category": "spreadsheet_xls",
            "expected_corrupted": False,
            "expected_valid": True,
            "expected_errors": [],
            "null_fields": [],
            "records": [asdict(x) for x in (s1 + s2)],
        })

    for i in range(3):
        enc = "latin-1" if i == 2 else "utf-8"
        rows = [make_invoice(rng, idx + j) for j in range(3)]
        if enc == "latin-1":
            rows[0].supplier_name = "Café Nordic Logistics S.A."
            rows[1].customer_name = "Müller Precision GmbH"
        idx += 3
        rel = f"spreadsheets/export_{i + 1:02d}_{enc}.csv"
        write_csv(out_dir / rel, rows, encoding=enc)
        gt_records.append({
            "id": f"csv_{i + 1:02d}",
            "relative_path": rel,
            "category": "spreadsheet_csv",
            "expected_corrupted": False,
            "expected_valid": True,
            "expected_errors": [],
            "null_fields": [],
            "records": [asdict(x) for x in rows],
        })

    # 6. Hostile/corrupted fixtures (5)
    corrupted_specs = [
        ("corrupt_truncated.pdf", b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\n"),
        ("corrupt_zero_byte.pdf", b""),
        ("corrupt_spoofed.pdf", b"This is plain text pretending to be a PDF file.\nInvoice: 123\n"),
        ("corrupt_malformed.csv", b"\x00\xff\xfe\xfd\x00\x00\x89PNG\r\n"),
        ("corrupt_broken.png", b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR_CORRUPT_DATA"),
    ]
    for fname, payload in corrupted_specs:
        rel = f"corrupted/{fname}"
        (out_dir / rel).write_bytes(payload)
        gt_records.append({
            "id": fname.replace(".", "_"),
            "relative_path": rel,
            "category": "corrupted",
            "expected_corrupted": True,
            "expected_valid": False,
            "expected_errors": [],
            "null_fields": [],
            "records": [],
        })

    # 7. Cross-verification pairs: 5 PDF<->PDF + 5 PDF<->Excel
    pdf_pair_scenarios = [
        ("exact_dup", "matched"),
        ("amended_total", "mismatch"),
        ("altered_tax", "mismatch"),
        ("supplier_alias_dup", "matched"),
        ("date_and_amount_mismatch", "mismatch"),
    ]
    for i, (scenario, expected_status) in enumerate(pdf_pair_scenarios, start=1):
        src = make_invoice(rng, idx)
        idx += 1
        tgt = InvoiceGT(
            invoice_number=src.invoice_number,
            invoice_date=src.invoice_date,
            supplier_name=src.supplier_name,
            customer_name=src.customer_name,
            currency=src.currency,
            subtotal=src.subtotal,
            tax=src.tax,
            total=src.total,
            line_items=list(src.line_items),
        )
        if scenario == "amended_total":
            tgt.total = round(tgt.total + 55.00, 2)
        elif scenario == "altered_tax":
            tgt.tax = round((tgt.tax or 0.0) + 12.00, 2)
            tgt.total = round(tgt.subtotal + tgt.tax, 2)
        elif scenario == "supplier_alias_dup":
            tgt.supplier_name = tgt.supplier_name.replace(" Ltd", " Limited")
        elif scenario == "date_and_amount_mismatch":
            tgt.invoice_date = "2026-12-28"
            tgt.total = round(tgt.total + 19.99, 2)

        src_rel = f"pairs/pdf_pair_{i:02d}_src.pdf"
        tgt_rel = f"pairs/pdf_pair_{i:02d}_tgt.pdf"
        (out_dir / src_rel).write_bytes(render_invoice_pdf_bytes(src, pages=1))
        (out_dir / tgt_rel).write_bytes(render_invoice_pdf_bytes(tgt, pages=1))
        gt_records.append({
            "id": f"pair_pdf_pdf_{i:02d}",
            "category": "pair_pdf_pdf",
            "scenario": scenario,
            "expected_status": expected_status,
            "source_path": src_rel,
            "target_path": tgt_rel,
            "source_record": asdict(src),
            "target_record": asdict(tgt),
        })

    excel_pair_scenarios = [
        ("matched", "matched"),
        ("amount_mismatch", "mismatch"),
        ("tax_mismatch", "mismatch"),
        ("missing_in_excel", "missing_in_target"),
        ("missing_in_pdf", "missing_in_source"),
    ]
    for i, (scenario, expected_status) in enumerate(excel_pair_scenarios, start=1):
        src = make_invoice(rng, idx)
        idx += 1
        tgt = InvoiceGT(
            invoice_number=src.invoice_number,
            invoice_date=src.invoice_date,
            supplier_name=src.supplier_name,
            customer_name=src.customer_name,
            currency=src.currency,
            subtotal=src.subtotal,
            tax=src.tax,
            total=src.total,
            line_items=list(src.line_items),
        )
        if scenario == "amount_mismatch":
            tgt.total = round(tgt.total + 75.00, 2)
        elif scenario == "tax_mismatch":
            tgt.tax = round((tgt.tax or 0.0) + 15.00, 2)
            tgt.total = round(tgt.subtotal + tgt.tax, 2)

        src_rel = f"pairs/excel_pair_{i:02d}_src.pdf"
        tgt_rel = f"pairs/excel_pair_{i:02d}_tgt.xlsx"

        if scenario == "missing_in_pdf":
            # PDF has a different invoice, Excel has tgt
            other_pdf = make_invoice(rng, idx)
            idx += 1
            (out_dir / src_rel).write_bytes(render_invoice_pdf_bytes(other_pdf, pages=1))
            write_xlsx(out_dir / tgt_rel, {"Ledger": [tgt]})
            src_rec_gt = asdict(other_pdf)
            tgt_rec_gt = asdict(tgt)
        elif scenario == "missing_in_excel":
            # PDF has src, Excel has a different invoice
            other_xl = make_invoice(rng, idx)
            idx += 1
            (out_dir / src_rel).write_bytes(render_invoice_pdf_bytes(src, pages=1))
            write_xlsx(out_dir / tgt_rel, {"Ledger": [other_xl]})
            src_rec_gt = asdict(src)
            tgt_rec_gt = asdict(other_xl)
        else:
            (out_dir / src_rel).write_bytes(render_invoice_pdf_bytes(src, pages=1))
            write_xlsx(out_dir / tgt_rel, {"Ledger": [tgt]})
            src_rec_gt = asdict(src)
            tgt_rec_gt = asdict(tgt)

        gt_records.append({
            "id": f"pair_pdf_excel_{i:02d}",
            "category": "pair_pdf_excel",
            "scenario": scenario,
            "expected_status": expected_status,
            "source_path": src_rel,
            "target_path": tgt_rel,
            "source_record": src_rec_gt,
            "target_record": tgt_rec_gt,
        })

    # 8. 1,000-page stress PDF
    if not args.skip_stress:
        stress_meta = generate_stress_1000_pdf(out_dir / "stress_1000_pages.pdf", rng)
        gt_records.append(stress_meta)

    gt_path = out_dir / "ground_truth.jsonl"
    with gt_path.open("w", encoding="utf-8") as f:
        for rec in gt_records:
            f.write(json.dumps(rec) + "\n")

    print(f"Generated {len(gt_records)} ground truth entries in {gt_path}")


if __name__ == "__main__":
    main()
