"""File magic-byte verification, path traversal, zip-bomb, and pixel-bomb guards."""

from __future__ import annotations

import os
import zipfile
from dataclasses import dataclass
from pathlib import Path

from PIL import Image

from app.config import Settings, get_settings

# Magic byte signatures
PDF_MAGIC = b"%PDF-"
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
JPEG_MAGIC = b"\xff\xd8\xff"
TIFF_LE_MAGIC = b"II*\x00"
TIFF_BE_MAGIC = b"MM\x00*"
ZIP_MAGIC = b"PK\x03\x04"
OLE2_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
OLE2_SHORT_MAGIC = b"\xd0\xcf\x11\xe0"


class CorruptedFileError(Exception):
    """Structured exception raised when a file fails security or integrity checks."""

    def __init__(
        self,
        message: str,
        error_code: str = "CORRUPTED_FILE",
        is_corrupted: bool = True,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.error_code = error_code
        self.is_corrupted = is_corrupted


@dataclass(frozen=True)
class FileInspectionResult:
    resolved_path: Path
    detected_mime: str
    file_ext: str
    file_size: int


def _validate_path(storage_path: str, settings: Settings) -> Path:
    if not storage_path or "\x00" in storage_path:
        raise CorruptedFileError("Invalid file path", error_code="INVALID_PATH", is_corrupted=False)

    # Check raw path segments for traversal before resolving
    raw_parts = Path(storage_path).parts
    if ".." in raw_parts:
        raise CorruptedFileError(
            "Path traversal detected in storage_path",
            error_code="PATH_TRAVERSAL",
            is_corrupted=False,
        )

    resolved = Path(storage_path).resolve()

    if settings.allowed_upload_root:
        allowed_root = Path(settings.allowed_upload_root).resolve()
        try:
            resolved.relative_to(allowed_root)
        except ValueError as exc:
            raise CorruptedFileError(
                f"Path {resolved} is outside allowed upload root",
                error_code="PATH_TRAVERSAL",
                is_corrupted=False,
            ) from exc

    if not resolved.exists() or not resolved.is_file():
        raise CorruptedFileError(
            f"File not found: {storage_path}",
            error_code="FILE_NOT_FOUND",
            is_corrupted=False,
        )

    return resolved


def _is_probable_text(sample: bytes) -> bool:
    if not sample:
        return False
    if b"\x00" in sample:
        return False
    try:
        sample.decode("utf-8")
        return True
    except UnicodeDecodeError:
        # Check Latin-1 / CP1252 printable ratio
        printable = sum(
            1 for b in sample if b in (9, 10, 13) or 32 <= b <= 126 or b >= 128
        )
        return (printable / len(sample)) >= 0.85


def _detect_magic(header: bytes, ext: str) -> tuple[str, str]:
    if header.startswith(PDF_MAGIC):
        return "application/pdf", ".pdf"
    if header.startswith(PNG_MAGIC):
        return "image/png", ".png"
    if header.startswith(JPEG_MAGIC):
        return "image/jpeg", ".jpg"
    if header.startswith(TIFF_LE_MAGIC) or header.startswith(TIFF_BE_MAGIC):
        return "image/tiff", ".tiff"
    if header.startswith(ZIP_MAGIC):
        if ext in (".xlsx", ".xlsm", ""):
            return (
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                ".xlsx",
            )
        return "application/zip", ext or ".zip"
    if header.startswith(OLE2_MAGIC) or header.startswith(OLE2_SHORT_MAGIC):
        return "application/vnd.ms-excel", ".xls"

    if ext in (".csv", ".tsv", ".txt") and _is_probable_text(header):
        mime = "text/csv" if ext in (".csv", ".tsv") else "text/plain"
        return mime, ext

    raise CorruptedFileError(
        f"Unrecognized or spoofed file signature for extension '{ext}'",
        error_code="INVALID_MAGIC_BYTES",
        is_corrupted=True,
    )


def _check_xlsx_zip_bomb(path: Path, file_size: int, settings: Settings) -> None:
    try:
        with zipfile.ZipFile(path, "r") as zf:
            infos = zf.infolist()
            if len(infos) > settings.max_xlsx_entries:
                raise CorruptedFileError(
                    f"XLSX archive exceeds max entry count ({len(infos)} > {settings.max_xlsx_entries})",
                    error_code="ZIP_BOMB_DETECTED",
                    is_corrupted=True,
                )

            total_uncompressed = 0
            has_content_types = False
            for info in infos:
                if ".." in Path(info.filename).parts:
                    raise CorruptedFileError(
                        f"Zip slip path traversal entry detected: {info.filename}",
                        error_code="ZIP_SLIP_DETECTED",
                        is_corrupted=True,
                    )
                if info.filename == "[Content_Types].xml" or info.filename.startswith("xl/"):
                    has_content_types = True
                total_uncompressed += max(0, info.file_size)
                if total_uncompressed > settings.max_xlsx_uncompressed_bytes:
                    raise CorruptedFileError(
                        "XLSX archive exceeds max uncompressed size limit (zip bomb)",
                        error_code="ZIP_BOMB_DETECTED",
                        is_corrupted=True,
                    )

            if file_size > 0:
                ratio = total_uncompressed / file_size
                if ratio > settings.max_xlsx_compression_ratio:
                    raise CorruptedFileError(
                        f"XLSX compression ratio ({ratio:.1f}x) exceeds safety limit",
                        error_code="ZIP_BOMB_DETECTED",
                        is_corrupted=True,
                    )

            if not has_content_types:
                raise CorruptedFileError(
                    "ZIP archive is missing XLSX workbook structure ([Content_Types].xml / xl/)",
                    error_code="CORRUPTED_XLSX",
                    is_corrupted=True,
                )
    except zipfile.BadZipFile as exc:
        raise CorruptedFileError(
            f"Corrupted XLSX zip container: {exc}",
            error_code="CORRUPTED_XLSX",
            is_corrupted=True,
        ) from exc


def _check_image_pixel_bomb(path: Path, settings: Settings) -> None:
    prev_max = Image.MAX_IMAGE_PIXELS
    Image.MAX_IMAGE_PIXELS = settings.max_image_pixels
    try:
        with Image.open(path) as img:
            w, h = img.size
            if w <= 0 or h <= 0:
                raise CorruptedFileError("Image has invalid zero dimensions", error_code="CORRUPTED_IMAGE")
            if w * h > settings.max_image_pixels:
                raise CorruptedFileError(
                    f"Image dimensions ({w}x{h}) exceed MAX_IMAGE_PIXELS ({settings.max_image_pixels})",
                    error_code="IMAGE_PIXEL_BOMB",
                    is_corrupted=True,
                )
    except Image.DecompressionBombError as exc:
        raise CorruptedFileError(
            f"Image decompression bomb detected: {exc}",
            error_code="IMAGE_PIXEL_BOMB",
            is_corrupted=True,
        ) from exc
    except CorruptedFileError:
        raise
    except Exception as exc:
        raise CorruptedFileError(
            f"Unable to decode image header: {exc}",
            error_code="CORRUPTED_IMAGE",
            is_corrupted=True,
        ) from exc
    finally:
        Image.MAX_IMAGE_PIXELS = prev_max


def inspect_and_guard_file(
    storage_path: str,
    filename: str = "",
    settings: Settings | None = None,
) -> FileInspectionResult:
    """Validate path, file size, magic bytes, zip-bomb, and pixel-bomb limits."""
    cfg = settings or get_settings()
    resolved = _validate_path(storage_path, cfg)

    file_size = os.path.getsize(resolved)
    if file_size == 0:
        raise CorruptedFileError("File is empty (0 bytes)", error_code="EMPTY_FILE", is_corrupted=True)
    if file_size > cfg.max_file_size_bytes:
        raise CorruptedFileError(
            f"File size ({file_size} bytes) exceeds max allowed ({cfg.max_file_size_bytes} bytes)",
            error_code="FILE_TOO_LARGE",
            is_corrupted=False,
        )

    ext = Path(filename or resolved.name).suffix.lower()
    with open(resolved, "rb") as fh:
        header = fh.read(4096)

    detected_mime, normalized_ext = _detect_magic(header, ext)

    # Reject obvious extension spoofing (e.g. a PNG renamed to .pdf, or PDF renamed to .xlsx)
    if ext and ext != normalized_ext:
        allowed_aliases = {
            ".jpg": {".jpg", ".jpeg"},
            ".jpeg": {".jpg", ".jpeg"},
            ".tif": {".tif", ".tiff"},
            ".tiff": {".tif", ".tiff"},
            ".xlsx": {".xlsx", ".xlsm"},
            ".csv": {".csv", ".tsv", ".txt"},
            ".txt": {".csv", ".tsv", ".txt"},
        }
        valid_set = allowed_aliases.get(normalized_ext, {normalized_ext})
        if ext not in valid_set:
            raise CorruptedFileError(
                f"Extension '{ext}' does not match detected content '{detected_mime}'",
                error_code="MIME_SPOOF_DETECTED",
                is_corrupted=True,
            )

    if detected_mime == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
        _check_xlsx_zip_bomb(resolved, file_size, cfg)
    elif detected_mime.startswith("image/"):
        _check_image_pixel_bomb(resolved, cfg)

    return FileInspectionResult(
        resolved_path=resolved,
        detected_mime=detected_mime,
        file_ext=ext or normalized_ext,
        file_size=file_size,
    )
