"""FastAPI application entrypoint for services/doc-engine."""

from __future__ import annotations

import time
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from app.config import get_settings
from app.decisions import DecisionRouter
from app.embeddings import generate_embeddings
from app.extraction import extract_invoices, resolve_llm_provider
from app.parsers import process_image_file, process_pdf_file, process_spreadsheet_file
from app.schemas import (
    DecideRequest,
    DecideResponse,
    EmbedRequest,
    EmbedResponse,
    ExtractRequest,
    ExtractResponse,
    HealthResponse,
    ProcessedPage,
    ProcessFileRequest,
    ProcessFileResponse,
    ReconcileRequest,
    ReconcileResponse,
    ValidateRequest,
    ValidateResponse,
)
from app.security import CorruptedFileError, inspect_and_guard_file
from app.validation import reconcile_records, validate_records

app = FastAPI(
    title="Document Intelligence Engine",
    version="0.1.0",
    description="OCR, Streaming PDF, Spreadsheet, AI Extraction, Validation, Reconciliation, and Embeddings service",
)


@app.exception_handler(CorruptedFileError)
async def corrupted_file_exception_handler(
    _request: Request,
    exc: CorruptedFileError,
) -> JSONResponse:
    return JSONResponse(
        status_code=422,
        content={
            "error_code": exc.error_code,
            "message": exc.message,
            "is_corrupted": exc.is_corrupted,
        },
    )


@app.get("/health", response_model=HealthResponse)
async def health() -> HealthResponse:
    cfg = get_settings()
    llm_provider = resolve_llm_provider(cfg)
    return HealthResponse(
        status="ok",
        service=cfg.service_name,
        version=cfg.service_version,
        providers={
            "llm": llm_provider.provider_name,
            "decision": cfg.parsed_chain(cfg.decision_fallback_chain)[0]
            if cfg.parsed_chain(cfg.decision_fallback_chain)
            else "local-calibrated",
            "embedding": cfg.embedding_provider,
            "ocr": cfg.ocr_engine,
        },
        models={
            "gemini_extraction": cfg.gemini_extraction_model,
            "gemini_escalation": cfg.gemini_escalation_model,
            "gemini_decision": cfg.gemini_decision_model,
            "gemini_embedding": cfg.gemini_embedding_model,
            "ollama_extraction": cfg.ollama_extraction_model,
            "ollama_decision": cfg.ollama_decision_model,
        },
        fallback_chains={
            "llm": cfg.parsed_chain(cfg.llm_fallback_chain),
            "decision": cfg.parsed_chain(cfg.decision_fallback_chain),
            "embedding": cfg.parsed_chain(cfg.embedding_fallback_chain),
        },
    )


@app.post("/v1/process-file", response_model=ProcessFileResponse)
async def process_file(request: ProcessFileRequest) -> ProcessFileResponse:
    cfg = get_settings()
    inspected = inspect_and_guard_file(
        storage_path=request.storage_path,
        filename=request.filename,
        settings=cfg,
    )

    opts = request.options
    mime = inspected.detected_mime
    ext = inspected.file_ext
    path = inspected.resolved_path

    if mime == "application/pdf":
        total_pages, pages = process_pdf_file(
            file_path=path,
            ocr_enabled=opts.ocr_enabled,
            deskew=opts.deskew,
            denoise=opts.denoise,
            max_pages=opts.max_pages,
            page_numbers=opts.page_numbers,
        )
    elif mime.startswith("image/"):
        pages = process_image_file(
            file_path=path,
            deskew=opts.deskew,
            denoise=opts.denoise,
            ocr_enabled=opts.ocr_enabled,
            max_pages=opts.max_pages,
            page_numbers=opts.page_numbers,
        )
        total_pages = len(pages)
    elif ext in (".xlsx", ".xlsm", ".xls", ".csv", ".tsv"):
        pages = process_spreadsheet_file(
            file_path=path,
            file_ext=ext,
            max_pages=opts.max_pages,
            page_numbers=opts.page_numbers,
        )
        total_pages = len(pages)
    elif mime == "text/plain":
        t0 = time.perf_counter()
        raw_text = Path(path).read_text(encoding="utf-8", errors="replace")
        pages = [
            ProcessedPage(
                page_number=1,
                sheet_name="",
                source_type="text",
                raw_text=raw_text.strip(),
                ocr_confidence=1.0,
                preprocessing_applied=[],
                status="completed",
                processing_ms=int((time.perf_counter() - t0) * 1000),
            )
        ]
        total_pages = 1
    else:
        raise CorruptedFileError(
            f"Unsupported document type: {mime} ({ext})",
            error_code="UNSUPPORTED_FILE_TYPE",
            is_corrupted=False,
        )

    return ProcessFileResponse(
        document_id=request.document_id,
        detected_mime=mime,
        file_ext=ext,
        is_corrupted=False,
        page_count=total_pages,
        pages=pages,
    )


@app.post("/v1/extract", response_model=ExtractResponse)
async def extract(request: ExtractRequest) -> ExtractResponse:
    return await extract_invoices(request)


@app.post("/v1/validate", response_model=ValidateResponse)
async def validate(request: ValidateRequest) -> ValidateResponse:
    return validate_records(request)


@app.post("/v1/reconcile", response_model=ReconcileResponse)
async def reconcile(request: ReconcileRequest) -> ReconcileResponse:
    return reconcile_records(request)


@app.post("/v1/embed", response_model=EmbedResponse)
async def embed(request: EmbedRequest) -> EmbedResponse:
    return generate_embeddings(request)


@app.post("/v1/decide", response_model=DecideResponse)
async def decide(request: DecideRequest) -> DecideResponse:
    router = DecisionRouter()
    return await router.decide(request)
