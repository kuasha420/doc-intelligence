"""Configuration settings for doc-engine."""

from functools import lru_cache
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime configuration loaded from environment variables."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    service_name: str = "doc-engine"
    service_version: str = "0.1.0"
    log_level: str = "INFO"

    # Security & limits
    max_file_size_bytes: int = 100 * 1024 * 1024  # 100 MB
    max_xlsx_uncompressed_bytes: int = 200 * 1024 * 1024  # 200 MB
    max_xlsx_compression_ratio: float = 100.0
    max_xlsx_entries: int = 5000
    max_image_pixels: int = 50_000_000
    allowed_upload_root: str | None = None

    # OCR
    ocr_engine: Literal["auto", "rapidocr", "tesseract"] = "auto"
    pdf_render_dpi: int = 250
    min_digital_text_chars: int = 40

    # LLM Extraction
    llm_provider: Literal["auto", "gemini", "openai", "ollama", "heuristic"] = "auto"
    gemini_extraction_model: str = "gemini-4-hydrogen"
    gemini_escalation_model: str = "gemini-4-neon"
    gemini_decision_model: str = "gemini-decision-1"
    gemini_api_key: str | None = None
    openai_api_key: str | None = None
    openai_model: str = "gpt-4o-mini"
    ollama_base_url: str = "http://host.docker.internal:11434"
    ollama_extraction_model: str = "qwen2.5vl:7b"
    ollama_decision_model: str = "gemma3:4b"
    llm_fallback_chain: str = "gemini,ollama,heuristic"

    # Decisions & Triage
    decision_fallback_chain: str = "gemini-decision-1,ollama,local-calibrated"
    decision_escalation_threshold: float = 0.65
    ocr_escalation_threshold: float = 0.72

    # Embeddings
    embedding_provider: Literal["auto", "gemini", "fastembed", "mock"] = "auto"
    gemini_embedding_model: str = "gemini-embedding-2"
    embedding_fallback_chain: str = "gemini-embedding-2,fastembed"
    embedding_dimensions: int = 768

    @property
    def llm_model(self) -> str:
        """Backwards-compatible alias for gemini_extraction_model."""
        return self.gemini_extraction_model

    @property
    def ollama_model(self) -> str:
        """Backwards-compatible alias for ollama_extraction_model."""
        return self.ollama_extraction_model

    @property
    def embedding_model(self) -> str:
        """Backwards-compatible alias for gemini_embedding_model."""
        return self.gemini_embedding_model

    def parsed_chain(self, chain: str) -> list[str]:
        """Split a comma-separated fallback chain into normalized non-empty tokens."""
        return [item.strip() for item in chain.split(",") if item.strip()]

    # Validation
    default_confidence_threshold: float = 0.75
    default_arithmetic_tolerance: float = 0.02


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached Settings instance."""
    return Settings()
