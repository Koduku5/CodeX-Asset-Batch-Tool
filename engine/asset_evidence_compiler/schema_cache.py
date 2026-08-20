"""Process-local cache for immutable JSON Schema documents and validators."""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator


_ROOT = Path(__file__).resolve().parent


@lru_cache(maxsize=None)
def schema_document(filename: str) -> dict[str, Any]:
    path = (_ROOT / filename).resolve()
    if path.parent != _ROOT or path.is_symlink() or not path.is_file():
        raise ValueError(f"Unsafe JSON Schema path: {filename}")
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON Schema must be an object: {filename}")
    return value


@lru_cache(maxsize=None)
def schema_validator(filename: str) -> Draft202012Validator:
    return Draft202012Validator(schema_document(filename))


__all__ = ["schema_document", "schema_validator"]
