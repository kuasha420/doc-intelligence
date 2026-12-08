"""Image preprocessing (OpenCV + Pillow), multi-page TIFF iteration, and dual OCR engine."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Literal

import cv2
import numpy as np
import pytesseract
from PIL import Image, ImageSequence

from app.config import get_settings
from app.schemas import ProcessedPage
from app.security.file_guard import CorruptedFileError

logger = logging.getLogger(__name__)

OcrEngineType = Literal["auto", "rapidocr", "tesseract"]


@dataclass
class OcrPageResult:
    text: str
    confidence: float
    preprocessing_applied: list[str] = field(default_factory=list)
    engine_used: str = "tesseract"
    word_boxes: list[dict] = field(default_factory=list)


@lru_cache(maxsize=1)
def _get_rapidocr():
    from rapidocr_onnxruntime import RapidOCR

    return RapidOCR()


def _estimate_skew_angle(gray: np.ndarray) -> float:
    """Estimate skew angle in degrees using minAreaRect on inverted Otsu threshold."""
    # Invert so dark text becomes white foreground
    _, thresh = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    coords = np.column_stack(np.where(thresh > 0))
    if len(coords) < 50:
        return 0.0

    # minAreaRect expects (x, y)
    pts = coords[:, ::-1].astype(np.float32)
    rect = cv2.minAreaRect(pts)
    angle = rect[-1]
    if angle < -45:
        angle = -(90 + angle)
    elif angle > 45:
        angle = 90 - angle
    else:
        angle = -angle
    return float(angle)


def _rotate_image(img: np.ndarray, angle_deg: float) -> np.ndarray:
    h, w = img.shape[:2]
    center = (w // 2, h // 2)
    mat = cv2.getRotationMatrix2D(center, angle_deg, 1.0)
    return cv2.warpAffine(
        img,
        mat,
        (w, h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )


def preprocess_image_for_ocr(
    pil_img: Image.Image,
    deskew: bool = True,
    denoise: bool = True,
) -> tuple[np.ndarray, list[str]]:
    """Apply grayscale, DPI/dimension upscale, deskew, denoise, and CLAHE."""
    applied: list[str] = []

    dpi_info = pil_img.info.get("dpi")
    dpi_x = float(dpi_info[0]) if isinstance(dpi_info, tuple) and len(dpi_info) >= 1 and dpi_info[0] else 0.0

    rgb = pil_img.convert("RGB")
    arr = np.array(rgb)
    gray = cv2.cvtColor(arr, cv2.COLOR_RGB2GRAY)
    applied.append("grayscale")

    h, w = gray.shape[:2]
    needs_upscale = (0 < dpi_x < 200) or (w < 1000 and h < 1000)
    if needs_upscale and max(w, h) < 3000:
        scale = 2.0 if max(w, h) < 1200 else 1.5
        gray = cv2.resize(
            gray,
            (int(w * scale), int(h * scale)),
            interpolation=cv2.INTER_CUBIC,
        )
        applied.append("upscale")

    if deskew:
        angle = _estimate_skew_angle(gray)
        if 0.3 < abs(angle) < 15.0:
            gray = _rotate_image(gray, angle)
            applied.append(f"deskew({angle:.2f}deg)")

    if denoise:
        gray = cv2.fastNlMeansDenoising(gray, None, h=10, templateWindowSize=7, searchWindowSize=21)
        applied.append("denoise")

    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    gray = clahe.apply(gray)
    applied.append("clahe")

    return gray, applied


def _run_tesseract(gray: np.ndarray) -> OcrPageResult:
    data = pytesseract.image_to_data(gray, output_type=pytesseract.Output.DICT)
    words: list[str] = []
    confs: list[float] = []
    boxes: list[dict] = []

    n = len(data.get("text", []))
    for i in range(n):
        word = (data["text"][i] or "").strip()
        if not word:
            continue
        raw_conf = data["conf"][i]
        try:
            conf_val = float(raw_conf)
        except (TypeError, ValueError):
            conf_val = -1.0
        if conf_val >= 0:
            confs.append(conf_val / 100.0)
        words.append(word)
        boxes.append(
            {
                "text": word,
                "left": int(data["left"][i]),
                "top": int(data["top"][i]),
                "width": int(data["width"][i]),
                "height": int(data["height"][i]),
                "conf": max(0.0, conf_val / 100.0),
            }
        )

    # Use image_to_string for cleaner line-preserving layout when words exist
    if words:
        text = pytesseract.image_to_string(gray).strip()
        if not text:
            text = " ".join(words)
    else:
        text = ""

    avg_conf = sum(confs) / len(confs) if confs else (0.5 if text else 0.0)
    return OcrPageResult(
        text=text,
        confidence=round(min(1.0, max(0.0, avg_conf)), 4),
        engine_used="tesseract",
        word_boxes=boxes,
    )


def _run_rapidocr(gray: np.ndarray) -> OcrPageResult:
    engine = _get_rapidocr()
    result, _ = engine(gray)
    if not result:
        return OcrPageResult(text="", confidence=0.0, engine_used="rapidocr")

    lines: list[str] = []
    confs: list[float] = []
    boxes: list[dict] = []
    for item in result:
        bbox, text, score = item[0], str(item[1]).strip(), float(item[2])
        if text:
            lines.append(text)
            confs.append(score)
            boxes.append({"text": text, "bbox": bbox, "conf": score})

    avg_conf = sum(confs) / len(confs) if confs else 0.0
    return OcrPageResult(
        text="\n".join(lines).strip(),
        confidence=round(min(1.0, max(0.0, avg_conf)), 4),
        engine_used="rapidocr",
        word_boxes=boxes,
    )


def ocr_pil_image(
    pil_img: Image.Image,
    deskew: bool = True,
    denoise: bool = True,
    engine: OcrEngineType | None = None,
) -> OcrPageResult:
    """Preprocess a single PIL image and run configured OCR engine."""
    cfg = get_settings()
    selected = engine or cfg.ocr_engine

    gray, applied = preprocess_image_for_ocr(pil_img, deskew=deskew, denoise=denoise)

    if selected == "tesseract":
        res = _run_tesseract(gray)
        res.preprocessing_applied = applied
        return res

    if selected == "rapidocr":
        res = _run_rapidocr(gray)
        res.preprocessing_applied = applied
        return res

    # auto: try rapidocr first, fall back to tesseract if empty or error
    try:
        res = _run_rapidocr(gray)
        if res.text.strip():
            res.preprocessing_applied = applied
            return res
    except Exception as exc:
        logger.warning("RapidOCR failed, falling back to Tesseract: %s", exc)

    res = _run_tesseract(gray)
    res.preprocessing_applied = applied
    return res


def process_image_file(
    file_path: str | Path,
    deskew: bool = True,
    denoise: bool = True,
    ocr_enabled: bool = True,
    max_pages: int = 200,
    page_numbers: list[int] | None = None,
    engine: OcrEngineType | None = None,
) -> list[ProcessedPage]:
    """Process PNG, JPEG, or multi-page TIFF file into ProcessedPage records."""
    path = Path(file_path)
    pages: list[ProcessedPage] = []
    target_set = set(page_numbers) if page_numbers else None

    try:
        with Image.open(path) as img:
            for idx, frame in enumerate(ImageSequence.Iterator(img), start=1):
                if idx > max_pages:
                    break
                if target_set is not None and idx not in target_set:
                    continue

                t0 = time.perf_counter()
                if not ocr_enabled:
                    pages.append(
                        ProcessedPage(
                            page_number=idx,
                            sheet_name="",
                            source_type="image_ocr",
                            raw_text="",
                            ocr_confidence=0.0,
                            preprocessing_applied=[],
                            status="completed",
                            processing_ms=int((time.perf_counter() - t0) * 1000),
                        )
                    )
                    continue

                frame_copy = frame.copy()
                try:
                    ocr_res = ocr_pil_image(
                        frame_copy,
                        deskew=deskew,
                        denoise=denoise,
                        engine=engine,
                    )
                    pages.append(
                        ProcessedPage(
                            page_number=idx,
                            sheet_name="",
                            source_type="image_ocr",
                            raw_text=ocr_res.text,
                            ocr_confidence=ocr_res.confidence,
                            preprocessing_applied=ocr_res.preprocessing_applied,
                            status="completed",
                            processing_ms=int((time.perf_counter() - t0) * 1000),
                        )
                    )
                except Exception as exc:
                    pages.append(
                        ProcessedPage(
                            page_number=idx,
                            sheet_name="",
                            source_type="image_ocr",
                            raw_text="",
                            ocr_confidence=0.0,
                            preprocessing_applied=[],
                            status="failed",
                            error_message=str(exc),
                            processing_ms=int((time.perf_counter() - t0) * 1000),
                        )
                    )
                finally:
                    frame_copy.close()
    except CorruptedFileError:
        raise
    except Exception as exc:
        raise CorruptedFileError(
            f"Failed to read image file '{path.name}': {exc}",
            error_code="CORRUPTED_IMAGE",
            is_corrupted=True,
        ) from exc

    return pages
