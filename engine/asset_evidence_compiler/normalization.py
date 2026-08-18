from __future__ import annotations

import re
import unicodedata


_SPACE_AND_PUNCTUATION = re.compile(r"[\s\W_]+", re.UNICODE)


def normalize_surface(value: str) -> str:
    """Normalize for comparison while retaining the original surface elsewhere."""

    normalized = unicodedata.normalize("NFKC", value).casefold().strip()
    return _SPACE_AND_PUNCTUATION.sub("", normalized)


def normalize_set(values: tuple[str, ...] | list[str]) -> frozenset[str]:
    return frozenset(filter(None, (normalize_surface(value) for value in values)))

