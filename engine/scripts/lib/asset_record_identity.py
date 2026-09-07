"""Stable subject identity and form-family comparison for asset records."""
from __future__ import annotations
import re
from delivery_validation_support import clean_text


ENTITY_ID_RE = re.compile(r"^ENTITY-(\d{6,})$")


SHAPE_SUFFIX_RE = re.compile(r"\s*[（(][^）)]*[）)]\s*$")


def normalize(value: str) -> str:
    return re.sub(r"\s+", "", value).casefold()


def subject_name(asset_name: str) -> str:
    return SHAPE_SUFFIX_RE.sub("", clean_text(asset_name)).strip()


def valid_entity_id(value: object) -> bool:
    match = ENTITY_ID_RE.fullmatch(clean_text(value))
    return bool(match and int(match.group(1)) > 0)


def same_subject_form_family(
    left: dict[str, object], right: dict[str, object]
) -> bool:
    left_entity = clean_text(left.get("entityId"))
    right_entity = clean_text(right.get("entityId"))
    if left_entity and right_entity:
        left_asset = clean_text(left.get("assetId"))
        right_asset = clean_text(right.get("assetId"))
        return (
            left_entity == right_entity
            and bool(left_asset)
            and bool(right_asset)
            and left_asset != right_asset
        )
    left_name = clean_text(left.get("assetName"))
    right_name = clean_text(right.get("assetName"))
    if not left_name or not right_name or normalize(left_name) == normalize(right_name):
        return False
    left_subject = subject_name(left_name)
    right_subject = subject_name(right_name)
    if not left_subject or normalize(left_subject) != normalize(right_subject):
        return False
    return left_subject != left_name or right_subject != right_name
