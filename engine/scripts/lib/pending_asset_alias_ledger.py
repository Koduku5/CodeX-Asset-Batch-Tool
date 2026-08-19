"""Legacy alias-ledger contract retained only for old pending-review records.

The replacement asset engine publishes its own entity ledger.  Old projects can
still finish decisions that were created by the removed candidate/coreference
engine, so this module keeps only the deterministic validation and reassignment
operations needed by that compatibility path.
"""

from __future__ import annotations

import re
import unicodedata
from collections import defaultdict
from typing import Iterable, Mapping

from asset_record_validation import valid_entity_id
from delivery_validation_support import clean_text


ALIAS_LEDGER_VERSION = 1
ALIAS_ROLES = frozenset({"primary", "alias"})
ALIAS_SOURCES = frozenset({"episode", "semantic_scout"})
ALIAS_CLAIM_TYPES = frozenset({"attested", "derived"})
CLAIM_FIELDS = {
    "claimId", "candidateId", "entityId", "pendingId", "alias", "role",
    "source", "claimType", "context", "evidenceRefs",
}


class PendingAliasLedgerError(ValueError):
    pass


def _fail(message: str) -> None:
    raise PendingAliasLedgerError(message)


def _normalized_text(value: object) -> str:
    text = unicodedata.normalize("NFKC", clean_text(value))
    return re.sub(
        r"[\s\u3000\-—_·•,，。.!！?？:：;；'\"“”‘’（）()【】\[\]《》<>]+",
        "",
        text,
    ).casefold()


def _strict_strings(value: object, label: str) -> list[str]:
    if not isinstance(value, list) or not value or any(not clean_text(item) for item in value):
        _fail(f"{label} 必须是非空字符串数组")
    result = [clean_text(item) for item in value]
    if len(result) != len(set(result)):
        _fail(f"{label} 不得重复")
    return result


def validate_alias_ledger(value: object) -> dict[str, object]:
    if not isinstance(value, dict) or set(value) != {"version", "claims"}:
        _fail("实体别名称呼账本必须且只能包含 version、claims")
    claims = value.get("claims")
    if value.get("version") != ALIAS_LEDGER_VERSION or not isinstance(claims, list):
        _fail("实体别名称呼账本版本或 claims 无效")
    normalized: list[dict[str, object]] = []
    claim_ids: set[str] = set()
    for index, claim in enumerate(claims, start=1):
        label = f"实体别名称呼账本.claims[{index}]"
        if not isinstance(claim, dict) or set(claim) != CLAIM_FIELDS:
            _fail(f"{label} 字段无效")
        claim_id = clean_text(claim.get("claimId"))
        candidate_id = clean_text(claim.get("candidateId"))
        entity_id = clean_text(claim.get("entityId"))
        pending_id = clean_text(claim.get("pendingId"))
        alias = clean_text(claim.get("alias"))
        role = clean_text(claim.get("role"))
        source = clean_text(claim.get("source"))
        claim_type = clean_text(claim.get("claimType"))
        context = clean_text(claim.get("context"))
        if not claim_id.startswith("ALIAS-") or claim_id in claim_ids:
            _fail(f"{label}.claimId 无效或重复")
        if not candidate_id or not _normalized_text(alias) or not context:
            _fail(f"{label} 候选、称呼或语境无效")
        if bool(entity_id) == bool(pending_id):
            _fail(f"{label} 必须且只能归属 entityId 或 pendingId")
        if entity_id and not valid_entity_id(entity_id):
            _fail(f"{label}.entityId 无效")
        if pending_id and not pending_id.startswith("PENDING-"):
            _fail(f"{label}.pendingId 无效")
        if role not in ALIAS_ROLES or source not in ALIAS_SOURCES \
                or claim_type not in ALIAS_CLAIM_TYPES:
            _fail(f"{label} role、source 或 claimType 无效")
        evidence_refs = _strict_strings(claim.get("evidenceRefs"), f"{label}.evidenceRefs")
        claim_ids.add(claim_id)
        normalized.append({
            "claimId": claim_id,
            "candidateId": candidate_id,
            "entityId": entity_id or None,
            "pendingId": pending_id or None,
            "alias": alias,
            "role": role,
            "source": source,
            "claimType": claim_type,
            "context": context,
            "evidenceRefs": evidence_refs,
        })
    normalized.sort(key=lambda claim: (
        claim["candidateId"], claim["source"], claim["role"],
        _normalized_text(claim["alias"]), _normalized_text(claim["context"]),
        claim["claimId"],
    ))
    return {"version": ALIAS_LEDGER_VERSION, "claims": normalized}


def resolve_pending_aliases(
    ledger: object,
    assignments: Mapping[str, str],
    excluded_pending_ids: Iterable[str],
) -> dict[str, object]:
    normalized = validate_alias_ledger(ledger)
    mapping = {clean_text(key): clean_text(value) for key, value in assignments.items()}
    if any(not key or not valid_entity_id(value) for key, value in mapping.items()):
        _fail("pending 别名归属包含无效 pendingId/entityId")
    excluded = {clean_text(value) for value in excluded_pending_ids}
    if "" in excluded or excluded.intersection(mapping):
        _fail("pending 别名排除项无效或同时被分配实体")
    claims = []
    for claim in normalized["claims"]:
        pending_id = clean_text(claim.get("pendingId"))
        if pending_id in excluded:
            continue
        if pending_id in mapping:
            claim["pendingId"] = None
            claim["entityId"] = mapping[pending_id]
        claims.append(claim)
    return validate_alias_ledger({"version": ALIAS_LEDGER_VERSION, "claims": claims})


def apply_alias_ledger_to_assets(
    assets: dict[str, list[dict[str, object]]], ledger: object,
) -> None:
    normalized = validate_alias_ledger(ledger)
    aliases_by_entity: dict[str, list[str]] = defaultdict(list)
    seen_by_entity: dict[str, set[str]] = defaultdict(set)
    for claim in normalized["claims"]:
        entity_id = clean_text(claim.get("entityId"))
        key = _normalized_text(claim.get("alias"))
        if not entity_id or not key or key in seen_by_entity[entity_id]:
            continue
        seen_by_entity[entity_id].add(key)
        aliases_by_entity[entity_id].append(clean_text(claim.get("alias")))
    for records in assets.values():
        for record in records:
            entity_id = clean_text(record.get("entityId"))
            aliases = record.get("aliases", [])
            values = list(aliases) if isinstance(aliases, list) else []
            seen = {_normalized_text(record.get("assetName"))}
            result = []
            for value in [*values, *aliases_by_entity.get(entity_id, [])]:
                key = _normalized_text(value)
                if key and key not in seen:
                    seen.add(key)
                    result.append(clean_text(value))
            record["aliases"] = result


__all__ = [
    "ALIAS_LEDGER_VERSION", "PendingAliasLedgerError",
    "apply_alias_ledger_to_assets", "resolve_pending_aliases", "validate_alias_ledger",
]
