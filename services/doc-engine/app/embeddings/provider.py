"""768-dimensional embedding provider with Gemini Embedding-2, FastEmbed, and deterministic mock fallback."""

from __future__ import annotations

import hashlib
import logging
from functools import lru_cache

import numpy as np

from app.config import Settings, get_settings
from app.schemas import EmbedRequest, EmbedResponse

logger = logging.getLogger(__name__)


@lru_cache(maxsize=1)
def _get_fastembed_model():
    from fastembed import TextEmbedding

    return TextEmbedding(model_name="BAAI/bge-base-en-v1.5")


def _deterministic_hash_vector(text: str, dims: int = 768) -> list[float]:
    """Generate a deterministic L2-normalized vector from text for offline/mock testing."""
    seed = int.from_bytes(hashlib.sha256(text.encode("utf-8")).digest()[:8], "big")
    rng = np.random.default_rng(seed)
    vec = rng.normal(0.0, 1.0, size=dims).astype(np.float32)
    norm = float(np.linalg.norm(vec))
    if norm > 0:
        vec = vec / norm
    return [round(float(x), 6) for x in vec]


def _embed_with_gemini(texts: list[str], task_type: str, api_key: str, model: str, dims: int) -> list[list[float]]:
    from google import genai
    from google.genai import types

    client = genai.Client(api_key=api_key)
    resp = client.models.embed_content(
        model=model,
        contents=texts,
        config=types.EmbedContentConfig(
            task_type=task_type.upper(),
            output_dimensionality=dims,
        ),
    )
    return [list(e.values) for e in resp.embeddings]


def _embed_with_fastembed(texts: list[str]) -> list[list[float]]:
    model = _get_fastembed_model()
    return [[float(x) for x in vec] for vec in model.embed(texts)]


def generate_embeddings(request: EmbedRequest, settings: Settings | None = None) -> EmbedResponse:
    """Generate 768-dim embeddings following EMBEDDING_FALLBACK_CHAIN (gemini-embedding-2 -> fastembed -> mock)."""
    cfg = settings or get_settings()
    dims = cfg.embedding_dimensions
    texts = request.texts

    if not texts:
        return EmbedResponse(
            provider=cfg.embedding_provider,
            model=cfg.gemini_embedding_model,
            dimensions=dims,
            embeddings=[],
        )

    choice = cfg.embedding_provider

    if choice == "mock":
        return EmbedResponse(
            provider="mock",
            model="deterministic-hash-768",
            dimensions=dims,
            embeddings=[_deterministic_hash_vector(t, dims=dims) for t in texts],
        )

    if choice == "fastembed":
        vecs = _embed_with_fastembed(texts)
        return EmbedResponse(
            provider="fastembed",
            model="BAAI/bge-base-en-v1.5",
            dimensions=len(vecs[0]) if vecs else dims,
            embeddings=vecs,
        )

    chain = cfg.parsed_chain(cfg.embedding_fallback_chain)
    if not chain:
        chain = ["gemini-embedding-2", "fastembed"]

    for step in chain:
        if step in ("gemini", "gemini-embedding-2"):
            if not cfg.gemini_api_key:
                if choice == "gemini":
                    logger.warning("GEMINI_API_KEY missing; falling back from gemini-embedding-2")
                continue
            try:
                vecs = _embed_with_gemini(
                    texts=texts,
                    task_type=request.task_type,
                    api_key=cfg.gemini_api_key,
                    model=cfg.gemini_embedding_model,
                    dims=dims,
                )
                return EmbedResponse(
                    provider="gemini",
                    model=cfg.gemini_embedding_model,
                    dimensions=dims,
                    embeddings=vecs,
                )
            except Exception as exc:
                logger.warning("Gemini embedding (%s) failed: %s", cfg.gemini_embedding_model, exc)
                if choice == "gemini":
                    raise

        elif step == "fastembed":
            try:
                vecs = _embed_with_fastembed(texts)
                return EmbedResponse(
                    provider="fastembed",
                    model="BAAI/bge-base-en-v1.5",
                    dimensions=len(vecs[0]) if vecs else dims,
                    embeddings=vecs,
                )
            except Exception as exc:
                logger.warning("FastEmbed embedding failed: %s", exc)

    return EmbedResponse(
        provider="mock",
        model="deterministic-hash-768",
        dimensions=dims,
        embeddings=[_deterministic_hash_vector(t, dims=dims) for t in texts],
    )
