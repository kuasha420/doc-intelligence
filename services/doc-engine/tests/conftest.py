"""Shared pytest fixtures for hermetic test isolation."""

from __future__ import annotations

import pytest

import app.decisions.engine as decision_engine
import app.extraction.providers as extraction_providers


@pytest.fixture(autouse=True)
def _reset_ollama_circuit_breakers() -> None:
    """Ensure each test starts with closed Ollama circuit breakers."""
    extraction_providers._OLLAMA_UNAVAILABLE_UNTIL = 0.0
    decision_engine._OLLAMA_UNAVAILABLE_UNTIL = 0.0
