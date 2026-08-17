"""Private provenance ledger for many-to-many entity names and aliases."""

from __future__ import annotations

from collections import defaultdict
from typing import Iterable, Mapping

from asset_coreference_contracts import fail, normalized_text, stable_id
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


def _strict_strings(value: object, label: str) -> list[str]:
    if not isinstance(value, list) or not value or any(not clean_text(item) for item in value):
        fail(f"{label} 必须是非空字符串数组")
    result = [clean_text(item) for item in value]
    if len(result) != len(set(result)):
        fail(f"{label} 不得重复")
    return result


def validate_alias_ledger(value: object) -> dict[str, object]:
    if not isinstance(value, dict) or set(value) != {"version", "claims"}:
        fail("实体别名称呼账本必须且只能包含 version、claims")
    claims = value.get("claims")
    if value.get("version") != ALIAS_LEDGER_VERSION or not isinstance(claims, list):
        fail("实体别名称呼账本版本或 claims 无效")
    normalized, claim_ids = [], set()
    for index, claim in enumerate(claims, start=1):
        label = f"实体别名称呼账本.claims[{index}]"
        if not isinstance(claim, dict) or set(claim) != CLAIM_FIELDS:
            fail(f"{label} 字段无效")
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
            fail(f"{label}.claimId 无效或重复")
        if not candidate_id or not normalized_text(alias) or not context:
            fail(f"{label} 候选、称呼或语境无效")
        if bool(entity_id) == bool(pending_id):
            fail(f"{label} 必须且只能归属 entityId 或 pendingId")
        if entity_id and not valid_entity_id(entity_id):
            fail(f"{label}.entityId 无效")
        if pending_id and not pending_id.startswith("PENDING-"):
            fail(f"{label}.pendingId 无效")
        if role not in ALIAS_ROLES or source not in ALIAS_SOURCES \
                or claim_type not in ALIAS_CLAIM_TYPES:
            fail(f"{label} role、source 或 claimType 无效")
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
        normalized_text(claim["alias"]), normalized_text(claim["context"]),
        claim["claimId"],
    ))
    return {"version": ALIAS_LEDGER_VERSION, "claims": normalized}


def _pending_by_candidate(
    candidates: Iterable[dict[str, object]], pending_records: Iterable[dict[str, object]],
) -> dict[str, str]:
    pending_by_key = {
        (
            clean_text(item.get("proposedCategory")), item.get("episode"),
            item.get("firstRequiredOrder"), normalized_text(item.get("candidate")),
        ): clean_text(item.get("pendingId"))
        for item in pending_records if isinstance(item, dict)
    }
    result = {}
    for candidate in candidates:
        key = (
            clean_text(candidate.get("category")), candidate.get("episode"),
            candidate.get("firstRequiredOrder"), normalized_text(candidate.get("proposedName")),
        )
        pending_id = pending_by_key.get(key)
        if pending_id:
            result[clean_text(candidate.get("candidateId"))] = pending_id
    return result


def build_initial_alias_ledger(
    candidates: Iterable[dict[str, object]],
    semantic_claims: Iterable[dict[str, object]],
    candidate_to_entity: Mapping[str, str],
    uncertain: Iterable[str],
    pending_records: Iterable[dict[str, object]],
) -> dict[str, object]:
    records = list(candidates)
    by_id = {clean_text(item.get("candidateId")): item for item in records}
    uncertain_ids = set(uncertain)
    pending_mapping = _pending_by_candidate(records, pending_records)
    claims = []

    def owner(candidate_id: str) -> tuple[str | None, str | None]:
        entity_id = clean_text(candidate_to_entity.get(candidate_id))
        pending_id = clean_text(pending_mapping.get(candidate_id))
        if candidate_id in uncertain_ids:
            if entity_id or not pending_id:
                fail(f"不确定候选 {candidate_id} 缺少唯一 pending 别名归属")
            return None, pending_id
        if not valid_entity_id(entity_id) or pending_id:
            fail(f"已解析候选 {candidate_id} 缺少唯一 entityId 别名归属")
        return entity_id, None

    for candidate_id, candidate in sorted(by_id.items()):
        entity_id, pending_id = owner(candidate_id)
        for name_claim in candidate.get("nameClaims", []):
            alias = clean_text(name_claim.get("text"))
            role = clean_text(name_claim.get("role"))
            evidence_refs = list(name_claim.get("evidenceBlockIds", []))
            context = f"第{candidate['episode']}集原文直接称呼"
            claims.append({
                "claimId": stable_id(
                    "ALIAS", "episode", candidate_id, role,
                    normalized_text(alias), normalized_text(context),
                ),
                "candidateId": candidate_id,
                "entityId": entity_id,
                "pendingId": pending_id,
                "alias": alias,
                "role": role,
                "source": "episode",
                "claimType": "attested",
                "context": context,
                "evidenceRefs": evidence_refs,
            })

    seen_semantic = set()
    for semantic in semantic_claims:
        candidate_id = clean_text(semantic.get("targetCandidateId"))
        if candidate_id not in by_id:
            fail("跨集别名声明引用未知候选")
        alias = clean_text(semantic.get("alias"))
        claim_type = clean_text(semantic.get("claimType"))
        context = clean_text(semantic.get("context"))
        key = (candidate_id, normalized_text(alias), claim_type, normalized_text(context))
        if key in seen_semantic:
            continue
        seen_semantic.add(key)
        entity_id, pending_id = owner(candidate_id)
        claims.append({
            "claimId": clean_text(semantic.get("aliasClaimId")) or stable_id("ALIAS", *key),
            "candidateId": candidate_id,
            "entityId": entity_id,
            "pendingId": pending_id,
            "alias": alias,
            "role": "alias",
            "source": "semantic_scout",
            "claimType": claim_type,
            "context": context,
            "evidenceRefs": list(semantic.get("evidenceRefs", [])),
        })
    return validate_alias_ledger({"version": ALIAS_LEDGER_VERSION, "claims": claims})


def resolve_pending_aliases(
    ledger: object,
    assignments: Mapping[str, str],
    excluded_pending_ids: Iterable[str],
) -> dict[str, object]:
    normalized = validate_alias_ledger(ledger)
    mapping = {clean_text(key): clean_text(value) for key, value in assignments.items()}
    if any(not key or not valid_entity_id(value) for key, value in mapping.items()):
        fail("pending 别名归属包含无效 pendingId/entityId")
    excluded = {clean_text(value) for value in excluded_pending_ids}
    if "" in excluded or excluded.intersection(mapping):
        fail("pending 别名排除项无效或同时被分配实体")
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
        key = normalized_text(claim.get("alias"))
        if not entity_id or not key or key in seen_by_entity[entity_id]:
            continue
        seen_by_entity[entity_id].add(key)
        aliases_by_entity[entity_id].append(clean_text(claim.get("alias")))
    for records in assets.values():
        for record in records:
            entity_id = clean_text(record.get("entityId"))
            aliases = record.get("aliases", [])
            values = list(aliases) if isinstance(aliases, list) else []
            seen = {normalized_text(record.get("assetName"))}
            result = []
            for value in [*values, *aliases_by_entity.get(entity_id, [])]:
                key = normalized_text(value)
                if key and key not in seen:
                    seen.add(key)
                    result.append(clean_text(value))
            record["aliases"] = result


__all__ = [
    "ALIAS_LEDGER_VERSION", "apply_alias_ledger_to_assets",
    "build_initial_alias_ledger", "resolve_pending_aliases", "validate_alias_ledger",
]
