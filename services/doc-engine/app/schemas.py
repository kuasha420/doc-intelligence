"""Pydantic v2 request and response schemas aligned with docs/API_CONTRACTS.md."""

from typing import Any, Literal

from pydantic import BaseModel, Field


class HealthResponse(BaseModel):
    status: str = "ok"
    service: str = "doc-engine"
    version: str = "0.1.0"
    providers: dict[str, str]
    models: dict[str, str] = Field(default_factory=dict)
    fallback_chains: dict[str, list[str]] = Field(default_factory=dict)


class ErrorResponse(BaseModel):
    error_code: str
    message: str
    is_corrupted: bool = True


# --- /v1/process-file ---


class ProcessFileOptions(BaseModel):
    ocr_enabled: bool = True
    deskew: bool = True
    denoise: bool = True
    max_pages: int = Field(default=200, ge=1, le=5000)
    page_numbers: list[int] | None = None


class ProcessFileRequest(BaseModel):
    document_id: str
    storage_path: str
    filename: str
    original_mime: str | None = None
    options: ProcessFileOptions = Field(default_factory=ProcessFileOptions)


class ProcessedPage(BaseModel):
    page_number: int
    sheet_name: str = ""
    source_type: str
    raw_text: str
    ocr_confidence: float = Field(ge=0.0, le=1.0)
    preprocessing_applied: list[str] = Field(default_factory=list)
    status: Literal["completed", "failed"] = "completed"
    error_message: str | None = None
    processing_ms: int = 0


class ProcessFileResponse(BaseModel):
    document_id: str
    detected_mime: str
    file_ext: str
    is_corrupted: bool = False
    page_count: int
    pages: list[ProcessedPage]


# --- /v1/extract ---


class ExtractPageInput(BaseModel):
    page_number: int
    sheet_name: str = ""
    raw_text: str
    ocr_confidence: float = Field(default=1.0, ge=0.0, le=1.0)
    image_base64: str | None = None


class ExtractRequest(BaseModel):
    document_id: str
    pages: list[ExtractPageInput]
    schema_type: str = "invoice"
    prompt_version: str = "v1"
    strict_grounding: bool = False


class LineItem(BaseModel):
    description: str
    quantity: float | None = None
    unit_price: float | None = None
    amount: float | None = None
    confidence: float = Field(default=0.9, ge=0.0, le=1.0)


class FieldProvenance(BaseModel):
    field_name: str
    grounded: bool
    source_snippet: str | None = None
    page_number: int | None = None


class ExtractedInvoice(BaseModel):
    record_index: int
    page_start: int
    page_end: int
    sheet_name: str = ""
    invoice_number: str | None = None
    invoice_date: str | None = None
    supplier_name: str | None = None
    supplier_normalized: str | None = None
    customer_name: str | None = None
    currency: str | None = None
    subtotal: float | None = None
    tax: float | None = None
    total: float | None = None
    line_items: list[LineItem] = Field(default_factory=list)
    field_confidences: dict[str, float] = Field(default_factory=dict)
    field_provenance: dict[str, FieldProvenance] = Field(default_factory=dict)
    avg_confidence: float = Field(default=0.0, ge=0.0, le=1.0)
    needs_manual_review: bool = False
    decision_triage: dict[str, Any] = Field(default_factory=dict)
    raw_extraction: dict[str, Any] = Field(default_factory=dict)


class ExtractResponse(BaseModel):
    document_id: str
    extraction_provider: str
    extraction_model: str
    prompt_version: str
    escalated: bool = False
    decision_triage: dict[str, Any] = Field(default_factory=dict)
    records: list[ExtractedInvoice]


# --- /v1/validate ---


class ValidateRecordInput(BaseModel):
    record_index: int = 0
    invoice_number: str | None = None
    invoice_date: str | None = None
    supplier_name: str | None = None
    supplier_normalized: str | None = None
    customer_name: str | None = None
    currency: str | None = None
    subtotal: float | int | str | None = None
    tax: float | int | str | None = None
    total: float | int | str | None = None
    line_items: list[dict[str, Any]] = Field(default_factory=list)
    avg_confidence: float | None = None
    raw_extraction: dict[str, Any] = Field(default_factory=dict)


class ValidateRequest(BaseModel):
    document_id: str
    records: list[ValidateRecordInput]
    confidence_threshold: float = Field(default=0.75, ge=0.0, le=1.0)
    tolerance: float = Field(default=0.02, ge=0.0)
    existing_records: list[ValidateRecordInput] = Field(default_factory=list)


class ValidationErrorItem(BaseModel):
    rule_code: str
    severity: Literal["error", "warning"]
    field_name: str
    message: str
    expected_value: str | None = None
    actual_value: str | None = None


class ValidationResultItem(BaseModel):
    record_index: int
    is_valid: bool
    needs_manual_review: bool
    errors: list[ValidationErrorItem] = Field(default_factory=list)


class ValidateResponse(BaseModel):
    document_id: str
    results: list[ValidationResultItem]


# --- /v1/reconcile ---


class ReconcileRecordInput(BaseModel):
    id: str
    invoice_number: str | None = None
    invoice_date: str | None = None
    supplier_name: str | None = None
    supplier_normalized: str | None = None
    currency: str | None = None
    subtotal: float | None = None
    tax: float | None = None
    total: float | None = None
    line_items: list[dict[str, Any]] = Field(default_factory=list)


class ReconcileTolerances(BaseModel):
    amount_abs: float = Field(default=0.02, ge=0.0)
    date_days: int = Field(default=7, ge=0)
    supplier_fuzzy_threshold: float = Field(default=0.75, ge=0.0, le=1.0)


class ReconcileRequest(BaseModel):
    mode: str = "PDF_VS_PDF"
    source_records: list[ReconcileRecordInput]
    target_records: list[ReconcileRecordInput]
    tolerances: ReconcileTolerances = Field(default_factory=ReconcileTolerances)


class ReconcileSummary(BaseModel):
    total_checked: int
    matched_count: int
    mismatch_count: int
    missing_in_target_count: int
    missing_in_source_count: int


class ReconcileFinding(BaseModel):
    source_record_id: str | None = None
    target_record_id: str | None = None
    match_status: str
    match_confidence: float = Field(ge=0.0, le=1.0)
    discrepancy_details: dict[str, Any] = Field(default_factory=dict)


class ReconcileResponse(BaseModel):
    summary: ReconcileSummary
    findings: list[ReconcileFinding]


# --- /v1/embed ---


class EmbedRequest(BaseModel):
    texts: list[str]
    task_type: str = "retrieval_document"


class EmbedResponse(BaseModel):
    provider: str
    model: str
    dimensions: int = 768
    embeddings: list[list[float]]


# --- /v1/decide ---


class DecisionQuestionSpec(BaseModel):
    type: Literal["noul", "choice", "score"]
    instructions: str
    criteria: dict[str, str] | list[str] | None = None


class DecisionAnswerItem(BaseModel):
    type: Literal["noul", "choice", "score"]
    noul: float | None = Field(default=None, ge=0.0, le=1.0)
    choice: str | None = None
    score: float | None = None
    probabilities: dict[str, float] = Field(default_factory=dict)
    confidence: float = Field(default=0.0, ge=0.0, le=1.0)


class DecideRequest(BaseModel):
    task: Literal["page_triage", "extraction_audit", "reconciliation_adjudicate", "custom"] = "custom"
    input_text: str
    questions: dict[str, DecisionQuestionSpec] = Field(default_factory=dict)
    context: dict[str, Any] = Field(default_factory=dict)


class DecideResponse(BaseModel):
    task: str
    provider: str
    model: str
    output_tokens: int = 0
    fallback_trail: list[str] = Field(default_factory=list)
    answers: dict[str, DecisionAnswerItem] = Field(default_factory=dict)
