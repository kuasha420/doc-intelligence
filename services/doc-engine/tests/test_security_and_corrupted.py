"""Tests for file_guard security checks, magic bytes, zip-bombs, pixel-bombs, and path traversal."""

from __future__ import annotations

import zipfile
from pathlib import Path

import pytest
from PIL import Image

from app.config import Settings
from app.security import CorruptedFileError, inspect_and_guard_file


def test_path_traversal_rejected(tmp_path: Path) -> None:
    with pytest.raises(CorruptedFileError) as exc:
        inspect_and_guard_file("../etc/passwd", "passwd.pdf")
    assert exc.value.error_code == "PATH_TRAVERSAL"


def test_allowed_upload_root_enforced(tmp_path: Path) -> None:
    outside = tmp_path / "outside.txt"
    outside.write_text("hello", encoding="utf-8")
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir()
    cfg = Settings(allowed_upload_root=str(upload_dir))

    with pytest.raises(CorruptedFileError) as exc:
        inspect_and_guard_file(str(outside), "outside.txt", settings=cfg)
    assert exc.value.error_code == "PATH_TRAVERSAL"


def test_empty_file_rejected(tmp_path: Path) -> None:
    f = tmp_path / "empty.pdf"
    f.write_bytes(b"")
    with pytest.raises(CorruptedFileError) as exc:
        inspect_and_guard_file(str(f), "empty.pdf")
    assert exc.value.error_code == "EMPTY_FILE"
    assert exc.value.is_corrupted is True


def test_spoofed_extension_rejected(tmp_path: Path) -> None:
    # Write PNG magic bytes into a .pdf file
    png_path = tmp_path / "fake.pdf"
    Image.new("RGB", (20, 20), color="white").save(png_path, format="PNG")

    with pytest.raises(CorruptedFileError) as exc:
        inspect_and_guard_file(str(png_path), "fake.pdf")
    assert exc.value.error_code == "MIME_SPOOF_DETECTED"
    assert exc.value.is_corrupted is True


def test_max_file_size_rejected(tmp_path: Path) -> None:
    f = tmp_path / "big.csv"
    f.write_text("a,b\n1,2\n" * 200, encoding="utf-8")
    cfg = Settings(max_file_size_bytes=100)
    with pytest.raises(CorruptedFileError) as exc:
        inspect_and_guard_file(str(f), "big.csv", settings=cfg)
    assert exc.value.error_code == "FILE_TOO_LARGE"


def test_xlsx_zip_bomb_rejected(tmp_path: Path) -> None:
    bomb = tmp_path / "bomb.xlsx"
    # Highly compressible repetitive payload exceeding ratio limit
    with zipfile.ZipFile(bomb, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", "<Types/>")
        zf.writestr("xl/sheet1.xml", "A" * 500_000)

    cfg = Settings(max_xlsx_compression_ratio=10.0)
    with pytest.raises(CorruptedFileError) as exc:
        inspect_and_guard_file(str(bomb), "bomb.xlsx", settings=cfg)
    assert exc.value.error_code == "ZIP_BOMB_DETECTED"
    assert exc.value.is_corrupted is True


def test_image_pixel_bomb_rejected(tmp_path: Path) -> None:
    img_path = tmp_path / "large.png"
    Image.new("RGB", (400, 400), color="white").save(img_path, format="PNG")
    cfg = Settings(max_image_pixels=10_000)

    with pytest.raises(CorruptedFileError) as exc:
        inspect_and_guard_file(str(img_path), "large.png", settings=cfg)
    assert exc.value.error_code == "IMAGE_PIXEL_BOMB"
    assert exc.value.is_corrupted is True
