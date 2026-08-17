"""Materialize formal per-episode analyses, pending drafts and cumulative records."""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timezone
from typing import Iterable

from asset_coreference_contracts import (
    COREF_CATEGORIES, FACTION_CATEGORIES, fail, normalized_text, stable_id,
)
from delivery_validation_support import clean_text


def now_text() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _candidate_draft(
    candidate: dict[str, object], extra_aliases: Iterable[object] = (),
) -> dict[str, object]:
    category = candidate["category"]
    aliases, seen = [], {normalized_text(candidate["proposedName"])}
    for value in [*candidate.get("aliases", []), *extra_aliases]:
        text, key = clean_text(value), normalized_text(value)
        if text and key and key not in seen:
            seen.add(key)
            aliases.append(text)
    return {
        "assetName": candidate["proposedName"],
        "productionNotes": None,
        "scriptSetting": candidate["scriptSetting"],
        "inferenceBasis": None,
        "aliases": aliases,
        **({"faction": candidate.get("faction") or "未明确｜未明确"}
           if category in FACTION_CATEGORIES else {}),
        "firstRequiredEpisode": candidate["episode"],
        "firstRequiredOrder": candidate["firstRequiredOrder"],
    }


def _match_label(match: object) -> str:
    if isinstance(match, dict):
        values = [
            clean_text(match.get(field))
            for field in ("targetText", "rawValue", "normalizedValue", "relation", "location")
        ]
        return " / ".join(value for value in values if value)
    if isinstance(match, list):
        return " / ".join(clean_text(value) for value in match if clean_text(value))
    return clean_text(match)


def _append_unique(target: list[object], value: object) -> None:
    if value not in target:
        target.append(value)


def world_facts(analyses: Iterable[dict[str, object]]) -> dict[str, list[dict[str, str]]]:
    positions, records = {}, []
    for analysis in sorted(analyses, key=lambda value: int(value["episode"])):
        for item in analysis["scriptAnalysis"]:
            key = "".join(clean_text(item["item"]).split()).casefold()
            if key in positions:
                records[positions[key]] = dict(item)
            else:
                positions[key] = len(records)
                records.append(dict(item))
    return {"records": records}


def formal_analyses(
    analyses: Iterable[dict[str, object]],
    formal_assets: dict[str, list[dict[str, object]]],
    candidate_to_asset: dict[str, str],
    uncertain: set[str],
) -> dict[int, dict[str, object]]:
    assets_by_id = {
        record["assetId"]: record for records in formal_assets.values() for record in records
    }
    category_by_id = {
        record["assetId"]: category
        for category, records in formal_assets.items() for record in records
    }
    result = {}
    for analysis in analyses:
        groups = {category: [] for category in COREF_CATEGORIES}
        seen = set()
        uncertain_names = []
        for category in COREF_CATEGORIES:
            for candidate in analysis["candidates"][category]:
                if candidate["candidateId"] in uncertain:
                    uncertain_names.append(candidate["proposedName"])
                    continue
                asset_id = candidate_to_asset.get(candidate["candidateId"])
                if asset_id and asset_id not in seen:
                    seen.add(asset_id)
                    groups[category_by_id[asset_id]].append(dict(assets_by_id[asset_id]))
        exclusions = [
            {"item": item["item"], "reason": item["reason"]}
            for item in analysis["exclusions"]
        ] + [
            {"item": name, "reason": "身份消解证据不足，已转入待确认记录。"}
            for name in uncertain_names
        ]
        result[int(analysis["episode"])] = {
            "source": analysis["source"], "episode": analysis["episode"],
            "scriptAnalysis": [dict(item) for item in analysis["scriptAnalysis"]],
            "assets": groups, "exclusions": exclusions,
        }
    return result


def pending_records(
    candidates: Iterable[dict[str, object]],
    cases: Iterable[dict[str, object]],
    uncertain: set[str],
    candidate_to_asset: dict[str, str] | None = None,
    alias_claims: Iterable[dict[str, object]] = (),
) -> list[dict[str, object]]:
    formal_mapping = candidate_to_asset or {}
    by_id = {candidate["candidateId"]: candidate for candidate in candidates}
    semantic_aliases: dict[str, list[str]] = defaultdict(list)
    for claim in alias_claims:
        candidate_id = clean_text(claim.get("targetCandidateId"))
        alias = clean_text(claim.get("alias"))
        if candidate_id in by_id and alias:
            _append_unique(semantic_aliases[candidate_id], alias)
    cases_by_candidate = defaultdict(list)
    for case in cases:
        for candidate in case["candidates"]:
            cases_by_candidate[candidate["candidateId"]].append(case)
    result = []
    for candidate_id in sorted(uncertain, key=lambda value: (
        by_id[value]["episode"], by_id[value]["firstRequiredOrder"], value,
    )):
        candidate = by_id[candidate_id]
        related_cases = cases_by_candidate[candidate_id]
        comparisons_by_id: dict[str, dict[str, object]] = {}
        for case in related_cases:
            case_candidates = {
                item["candidateId"]: item for item in case["candidates"]
            }
            current_case_candidate = case_candidates[candidate_id]
            for edge in case["retrievalEdges"]:
                endpoints = {edge["leftCandidateId"], edge["rightCandidateId"]}
                if candidate_id not in endpoints:
                    continue
                peer_id = next(iter(endpoints.difference({candidate_id})))
                peer_case_candidate = case_candidates[peer_id]
                peer = by_id[peer_id]
                comparison = comparisons_by_id.setdefault(peer_id, {
                    "candidateId": peer_id,
                    "category": peer["category"],
                    "candidate": peer["proposedName"],
                    "episode": peer["episode"],
                    "firstRequiredOrder": peer["firstRequiredOrder"],
                    "assetId": formal_mapping.get(peer_id),
                    "draftAsset": _candidate_draft(peer, semantic_aliases.get(peer_id, [])),
                    "caseIds": [],
                    "sharedValues": [],
                    "retrievalChannels": [],
                    "currentEvidence": [],
                    "peerEvidence": [],
                })
                _append_unique(comparison["caseIds"], case["caseId"])
                for channel in edge["channels"]:
                    channel_record = {
                        "channel": channel["channel"],
                        "score": channel["score"],
                        "matches": list(channel["matches"]),
                    }
                    _append_unique(comparison["retrievalChannels"], channel_record)
                    for match in channel["matches"]:
                        label = _match_label(match)
                        if label:
                            _append_unique(comparison["sharedValues"], label)
                for evidence in current_case_candidate.get("evidence", []):
                    _append_unique(comparison["currentEvidence"], dict(evidence))
                for evidence in peer_case_candidate.get("evidence", []):
                    _append_unique(comparison["peerEvidence"], dict(evidence))
        comparisons = sorted(comparisons_by_id.values(), key=lambda value: (
            int(value["episode"]), int(value["firstRequiredOrder"]), value["candidateId"],
        ))
        if not comparisons:
            fail(f"不确定候选 {candidate_id} 缺少身份案件对比对象")
        conflicts = [{
            "category": comparison["category"],
            "assetId": comparison["assetId"],
            "assetName": comparison["candidate"],
            "sharedValue": " / ".join(comparison["sharedValues"][:3])
            or "身份召回命中",
        } for comparison in comparisons]
        category = candidate["category"]
        draft = _candidate_draft(candidate, semantic_aliases.get(candidate_id, []))
        result.append({
            "pendingId": f"PENDING-{candidate_id.split('-')[1]}-{stable_id('X', candidate_id).split('-', 1)[1]}",
            "episode": candidate["episode"], "observedEpisodes": [candidate["episode"]],
            "candidate": candidate["proposedName"], "proposedCategory": category,
            "firstRequiredEpisode": candidate["episode"],
            "firstRequiredOrder": candidate["firstRequiredOrder"],
            "draftAsset": draft, "comparisons": comparisons,
            "conflicts": conflicts, "assetIds": [], "assetNames": [],
            "issue": (
                f"案件 {'、'.join(case['caseId'] for case in related_cases[:3])}"
                f"{' 等' if len(related_cases) > 3 else ''} 未取得稳定身份结论。"
            ),
            "impact": "影响资产归并与独立建档；人工确认前暂不写入累计资产。",
            "status": "pending",
        })
    return result
