"""Externalized prompt and static asset loaders (PSL-INV-008)."""

from importlib import resources


def load_prompt(name: str, version: str = "v1") -> str:
    """Load a versioned prompt template from app.assets.prompts."""
    filename = f"{name}_{version}.txt"
    pkg = resources.files("app.assets.prompts")
    return (pkg / filename).read_text(encoding="utf-8")
