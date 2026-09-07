from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from copy import deepcopy
from collections import defaultdict
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any, Iterable

from .project_compiler import ProjectCompilation
from .review_partition_projection import apply_identity_partition
from .store import EvidenceStore
from .narrative_importance import importance_for_form, publication_catalog


CATEGORY_FILES = {
    "characters": "角色记录.json",
    "creatures": "生物记录.json",
    "extras": "群演记录.json",
    "scenes": "场景记录.json",
    "props": "道具记录.json",
}
ROUTE_TO_CATEGORY = {
    "character": "characters",
    "creature": "creatures",
    "extra": "extras",
    "scene": "scenes",
    "prop": "props",
}
CATEGORY_PREFIX = {
    "characters": "CHAR",
    "creatures": "CREATURE",
    "extras": "CROWD",
    "scenes": "SCENE",
    "props": "PROP",
}
FACTION_CATEGORIES = {"characters", "creatures", "extras"}
_BLOCK_EPISODE = re.compile(r"^EP(?P<episode>[0-9]+)-")


@dataclass(frozen=True, slots=True)
class FormalPublicationBundle:
    source_sha256: str
    cumulative: dict[str, list[dict[str, Any]]]
    world_records: dict[str, list[dict[str, str]]]
    episode_results: dict[int, dict[str, Any]]
    aliases: dict[str, Any]
    asset_id_history: dict[str, Any]
    pending_records: list[dict[str, Any]]
    narrative_catalog: dict[str, Any] | None = None
    series_usage: dict[str, Any] | None = None
    identity_usage: dict[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class FormalOutputPaths:
    """The existing public screenplay contract, deliberately outside engine state."""

    root: Path
    manifest: Path
    reading_progress: Path
    formal_episode_results: Path
    cumulative_records: Path
    asset_id_history: Path
    aliases: Path
    pending_records: Path


def formal_output_paths(
    project_root: str | Path,
    *,
    output_root: str | Path | None = None,
) -> FormalOutputPaths:
    project = Path(project_root).expanduser().resolve()
    if not project.is_dir() or project.is_symlink():
        raise ValueError("Project root must be an ordinary directory")
    root = (
        Path(output_root).expanduser().resolve()
        if output_root is not None
        else (project / "cache" / "screenplay").resolve()
    )
    try:
        root.relative_to(project)
    except ValueError as error:
        raise ValueError("Formal output root must remain inside the project") from error
    if root.is_symlink():
        raise ValueError("Formal output root cannot be a symlink")
    return FormalOutputPaths(
        root=root,
        manifest=root / "元数据" / "screenplay-manifest.json",
        reading_progress=root / "元数据" / "阅读进度.json",
        formal_episode_results=root / "单集正式结果",
        cumulative_records=root / "累计记录",
        asset_id_history=root / "累计记录" / "资产编号沿革.json",
        aliases=root / "身份消解" / "账本" / "别名称呼.json",
        pending_records=root / "待确认" / "记录.json",
    )


def _json_value(value: object, fallback: Any) -> Any:
    if value is None:
        return fallback
    if isinstance(value, str):
        return json.loads(value)
    return value


def _normalized(value: object) -> str:
    return "".join(str(value or "").split()).casefold()


def _unique_text(values: Iterable[object]) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for value in values:
        text = str(value or "").strip()
        key = _normalized(text)
        if text and key not in seen:
            seen.add(key)
            result.append(text)
    return result


def _episode_from_block(block_id: object, block_episodes: dict[str, int]) -> int | None:
    value = str(block_id or "")
    if value in block_episodes:
        return block_episodes[value]
    match = _BLOCK_EPISODE.match(value)
    return int(match.group("episode")) if match else None


def _evidence_episodes(
    evidence_block_ids: Iterable[object],
    block_episodes: dict[str, int],
) -> set[int]:
    return {
        episode
        for block_id in evidence_block_ids
        if (episode := _episode_from_block(block_id, block_episodes)) is not None
    }


def _episode_order_rows(
    store: EvidenceStore,
    *,
    form_run_id: str,
    production_run_id: str,
) -> dict[str, list[tuple[int, int]]]:
    rows = store.connection.execute(
        """
        SELECT pa.asset_id, a.episode, a.order_in_episode
        FROM production_assets pa
        JOIN form_evidence_links fel
          ON fel.run_id = ? AND fel.form_id = pa.form_id
        JOIN appearances a ON a.appearance_id = fel.appearance_id
        WHERE pa.run_id = ?
        ORDER BY pa.asset_id, a.episode, a.order_in_episode, a.appearance_id
        """,
        [form_run_id, production_run_id],
    ).fetchall()
    result: defaultdict[str, list[tuple[int, int]]] = defaultdict(list)
    for asset_id, episode, order in rows:
        pair = (int(episode), int(order))
        if pair not in result[str(asset_id)]:
            result[str(asset_id)].append(pair)
    return dict(result)


def _publication_rows(
    store: EvidenceStore,
    *,
    entity_run_id: str,
    form_run_id: str,
    production_run_id: str,
) -> list[dict[str, Any]]:
    episode_orders = _episode_order_rows(
        store,
        form_run_id=form_run_id,
        production_run_id=production_run_id,
    )
    rows = store.connection.execute(
        """
        SELECT pa.asset_id, pa.canonical_entity_id, pa.source_entity_id,
               pa.form_id, pa.route, pa.asset_name, pa.script_facts,
               pa.visual_facts, pa.evidence_block_ids,
               e.canonical_surface, e.aliases
        FROM production_assets pa
        JOIN entities e
          ON e.run_id = ? AND e.entity_id = pa.canonical_entity_id
        WHERE pa.run_id = ?
        ORDER BY pa.asset_id
        """,
        [entity_run_id, production_run_id],
    ).fetchall()
    result: list[dict[str, Any]] = []
    for row in rows:
        internal_asset_id = str(row[0])
        if str(row[4]) not in ROUTE_TO_CATEGORY:
            raise ValueError(f"Unsupported production route: {row[4]}")
        occurrence_rows = episode_orders.get(internal_asset_id, [])
        if not occurrence_rows:
            raise ValueError(
                f"Production asset has no formal visual occurrence: {internal_asset_id}"
            )
        script_facts = _json_value(row[6], [])
        visual_facts = _json_value(row[7], [])
        if not isinstance(script_facts, list) or not isinstance(visual_facts, list):
            raise ValueError(f"Production facts are malformed: {internal_asset_id}")
        statements = _unique_text([
            *(fact.get("statement") for fact in script_facts if isinstance(fact, dict)),
            *(fact.get("statement") for fact in visual_facts if isinstance(fact, dict)),
        ])
        canonical_surface = str(row[9]).strip()
        asset_name = str(row[5]).strip()
        aliases = _unique_text(_json_value(row[10], []))
        excluded_aliases = {_normalized(asset_name), _normalized(canonical_surface)}
        result.append({
            "internalAssetId": internal_asset_id,
            "internalEntityId": str(row[1]),
            "sourceEntityId": str(row[2]),
            "formId": str(row[3]),
            "route": str(row[4]),
            "category": ROUTE_TO_CATEGORY[str(row[4])],
            "assetName": asset_name,
            "canonicalSurface": canonical_surface,
            "aliases": [alias for alias in aliases if _normalized(alias) not in excluded_aliases],
            "scriptSetting": "；".join(statements) or canonical_surface or asset_name,
            "firstEpisode": occurrence_rows[0][0],
            "firstOrder": occurrence_rows[0][1],
            "occurrenceRows": occurrence_rows,
            "evidenceBlockIds": list(row[8] or []),
        })
    return result


def _assign_public_ids(
    rows: list[dict[str, Any]],
) -> tuple[
    dict[str, list[dict[str, Any]]],
    dict[str, dict[str, Any]],
    dict[str, str],
]:
    earliest_by_entity: dict[str, tuple[int, int, str]] = {}
    surface_by_entity: dict[str, str] = {}
    for row in rows:
        entity_id = row["internalEntityId"]
        rank = (row["firstEpisode"], row["firstOrder"], row["internalAssetId"])
        earliest_by_entity[entity_id] = min(earliest_by_entity.get(entity_id, rank), rank)
        surface_by_entity[entity_id] = row["canonicalSurface"]
    ordered_entities = sorted(
        earliest_by_entity,
        key=lambda entity_id: (
            earliest_by_entity[entity_id],
            _normalized(surface_by_entity[entity_id]),
            entity_id,
        ),
    )
    public_entity_ids = {
        entity_id: f"ENTITY-{index:06d}"
        for index, entity_id in enumerate(ordered_entities, 1)
    }
    cumulative = {category: [] for category in CATEGORY_FILES}
    by_internal_asset: dict[str, dict[str, Any]] = {}
    for category in CATEGORY_FILES:
        category_rows = sorted(
            (row for row in rows if row["category"] == category),
            key=lambda row: (
                row["firstEpisode"], row["firstOrder"],
                _normalized(row["assetName"]), row["internalAssetId"],
            ),
        )
        per_episode_order: defaultdict[int, int] = defaultdict(int)
        for sequence, row in enumerate(category_rows, 1):
            episode = int(row["firstEpisode"])
            per_episode_order[episode] += 1
            record = {
                "entityId": public_entity_ids[row["internalEntityId"]],
                "assetId": (
                    f"{CATEGORY_PREFIX[category]}-{sequence:03d}-EP{episode}"
                ),
                "assetName": row["assetName"],
                "productionNotes": None,
                "scriptSetting": row["scriptSetting"],
                "inferenceBasis": None,
                "aliases": row["aliases"],
                **({"importance": row["importance"]} if row.get("importance") else {}),
                **({"faction": "未明确｜未明确"} if category in FACTION_CATEGORIES else {}),
                "firstRequiredEpisode": episode,
                "firstRequiredOrder": per_episode_order[episode],
            }
            cumulative[category].append(record)
            by_internal_asset[row["internalAssetId"]] = {
                "category": category,
                "record": record,
                "occurrenceRows": row["occurrenceRows"],
                "formId": row["formId"],
                "internalEntityId": row["internalEntityId"],
            }
    return cumulative, by_internal_asset, public_entity_ids


def _world_records_by_episode(
    store: EvidenceStore,
    block_episodes: dict[str, int],
) -> dict[int, list[dict[str, str]]]:
    rows = store.connection.execute(
        """
        SELECT fact_id, predicate, statement, evidence_block_ids, commit_seq
        FROM facts
        WHERE fact_kind = 'world'
        ORDER BY commit_seq, fact_id
        """
    ).fetchall()
    grouped: defaultdict[int, dict[str, list[str]]] = defaultdict(dict)
    labels: defaultdict[int, dict[str, str]] = defaultdict(dict)
    for _, predicate, statement, evidence_ids, _ in rows:
        item = str(predicate).strip() or "剧本事实"
        content = str(statement).strip()
        if not content:
            continue
        for episode in _evidence_episodes(evidence_ids or [], block_episodes):
            key = _normalized(item)
            labels[episode].setdefault(key, item)
            grouped[episode].setdefault(key, [])
            if content not in grouped[episode][key]:
                grouped[episode][key].append(content)
    return {
        episode: [
            {"item": labels[episode][key], "content": "；".join(contents)}
            for key, contents in items.items()
        ]
        for episode, items in grouped.items()
    }


def _exclusions_by_episode(
    store: EvidenceStore,
    *,
    entity_run_id: str,
    production_run_id: str,
    block_episodes: dict[str, int],
) -> dict[int, list[dict[str, str]]]:
    result: defaultdict[int, list[dict[str, str]]] = defaultdict(list)
    seen: defaultdict[int, set[tuple[str, str]]] = defaultdict(set)

    def append(episode: int, item: object, reason: object) -> None:
        value = {"item": str(item).strip(), "reason": str(reason).strip()}
        key = (_normalized(value["item"]), _normalized(value["reason"]))
        if value["item"] and value["reason"] and key not in seen[episode]:
            seen[episode].add(key)
            result[episode].append(value)

    for item, reason, evidence_ids in store.connection.execute(
        "SELECT item, reason, evidence_block_ids FROM exclusions ORDER BY commit_seq, exclusion_id"
    ).fetchall():
        for episode in _evidence_episodes(evidence_ids or [], block_episodes):
            append(episode, item, reason)

    rows = store.connection.execute(
        """
        SELECT pd.entity_id, e.canonical_surface, pd.reason,
               pd.evidence_block_ids, a.episode
        FROM production_decisions pd
        JOIN entities e ON e.run_id = ? AND e.entity_id = pd.entity_id
        LEFT JOIN entity_memberships em
          ON em.run_id = ? AND em.entity_id = pd.entity_id
        LEFT JOIN appearances a ON a.subject_id = em.subject_id
        WHERE pd.run_id = ? AND pd.include = false
        ORDER BY pd.entity_id, a.episode
        """,
        [entity_run_id, entity_run_id, production_run_id],
    ).fetchall()
    for _, surface, reason, evidence_ids, appearance_episode in rows:
        episodes = _evidence_episodes(evidence_ids or [], block_episodes)
        if appearance_episode is not None:
            episodes.add(int(appearance_episode))
        for episode in episodes:
            append(episode, surface, reason)
    return dict(result)


def _pending_records(
    review_cases: Iterable[dict[str, Any]],
    block_episodes: dict[str, int],
    affected_rows: Iterable[dict[str, Any]] = (),
) -> list[dict[str, Any]]:
    rows = list(affected_rows)
    result: list[dict[str, Any]] = []
    for case in review_cases:
        evidence_ids = sorted({
            str(block_id)
            for issue in case.get("unresolved", [])
            if isinstance(issue, dict)
            for block_id in issue.get("evidenceBlockIds", [])
        })
        evidence_ids.extend(
            str(item.get("blockId"))
            for item in case.get("evidence", []) if isinstance(item, dict) and item.get("blockId")
        )
        evidence_ids = _unique_text(evidence_ids)
        episodes = sorted(_evidence_episodes(evidence_ids, block_episodes))
        participants = [value for value in case.get("participants", []) if isinstance(value, dict)]
        participant_ids = {str(value.get("objectId")) for value in participants}
        case_rows = [
            row for row in rows
            if row["internalEntityId"] in participant_ids
            or row["sourceEntityId"] in participant_ids
        ]
        participant_episodes = sorted({
            int(episode)
            for participant in participants
            for episode in participant.get("episodes", [])
            if isinstance(episode, int) and episode > 0
        })
        episodes = sorted(set(episodes) | set(participant_episodes))
        episode = episodes[0] if episodes else min(block_episodes.values(), default=1)
        names = _unique_text(
            [*(value.get("name") for value in participants), *(row["assetName"] for row in case_rows)]
        )
        candidate = "、".join(names) or str(case.get("question") or "待确认资产")
        category = str(case.get("proposedCategory") or "props")
        if category not in CATEGORY_FILES:
            category = "props"
        aliases = _unique_text(case.get("nameChain", []))
        normalized_names = {_normalized(value) for value in names}
        script_statements = _unique_text([
            *(row["scriptSetting"] for row in case_rows),
            *(value.get("reason") for value in case.get("conflictFacts", []) if isinstance(value, dict)),
            case.get("currentResult"),
        ])
        draft_asset = {
            "assetName": names[0] if names else candidate,
            "scriptSetting": "；".join(script_statements) or str(case.get("question") or candidate),
            "aliases": [value for value in aliases if _normalized(value) not in normalized_names],
            **({"faction": "未明确｜未明确"} if category in FACTION_CATEGORIES else {}),
            "firstRequiredEpisode": episode,
            "firstRequiredOrder": min(
                (int(row["firstOrder"]) for row in case_rows), default=1,
            ),
        }
        result.append({
            "pendingId": "PENDING-CASE-" + hashlib.sha256(
                str(case.get("reviewCaseId", candidate)).encode("utf-8")
            ).hexdigest()[:16],
            "episode": episode,
            "observedEpisodes": episodes or [episode],
            "candidate": candidate,
            "proposedCategory": category,
            "firstRequiredEpisode": draft_asset["firstRequiredEpisode"],
            "firstRequiredOrder": draft_asset["firstRequiredOrder"],
            "draftAsset": draft_asset,
            "conflicts": [],
            "issue": str(case.get("question") or "需要人工确认资产结论"),
            "impact": "确认前暂存该歧义组件及其依赖资产，不进入后续出图队列。",
            "status": "pending",
            # These legacy fields may only point at already-published public
            # assets. Ambiguous component assets are intentionally withheld.
            "assetIds": [],
            "assetNames": [],
            "reviewCase": case,
        })
    return result


def _review_affected_entity_ids(
    store: EvidenceStore,
    review_cases: Iterable[dict[str, Any]],
    *,
    entity_run_id: str,
) -> set[str]:
    entity_ids = {
        str(row[0]) for row in store.connection.execute(
            "SELECT entity_id FROM entities WHERE run_id = ?", [entity_run_id]
        ).fetchall()
    }
    subject_to_entity = {
        str(row[0]): str(row[1]) for row in store.connection.execute(
            "SELECT subject_id, entity_id FROM entity_memberships WHERE run_id = ?",
            [entity_run_id],
        ).fetchall()
    }
    affected: set[str] = set()
    for case in review_cases:
        for participant in case.get("participants", []):
            if not isinstance(participant, dict):
                continue
            object_id = str(participant.get("objectId") or "")
            if object_id in entity_ids:
                affected.add(object_id)
            if object_id in subject_to_entity:
                affected.add(subject_to_entity[object_id])
    return affected


def _apply_review_decisions(
    store: EvidenceStore,
    rows: list[dict[str, Any]],
    review_cases: list[dict[str, Any]],
    decisions: dict[str, str],
    *,
    entity_run_id: str,
    form_run_id: str,
) -> list[dict[str, Any]]:
    """Apply controlled review options to the public projection, never to facts.

    The evidence store remains an immutable audit of the provisional solver run.
    Human overrides are projected here and persisted separately by the review
    finalizer.  This keeps every source fact while allowing deterministic public
    entity/form/production boundaries.
    """

    result = deepcopy(rows)
    subject_to_entity = {
        str(row[0]): str(row[1]) for row in store.connection.execute(
            "SELECT subject_id, entity_id FROM entity_memberships WHERE run_id = ?",
            [entity_run_id],
        ).fetchall()
    }

    def affected_ids(case: dict[str, Any]) -> set[str]:
        values: set[str] = set()
        for participant in case.get("participants", []):
            if not isinstance(participant, dict):
                continue
            object_id = str(participant.get("objectId") or "")
            values.add(subject_to_entity.get(object_id, object_id))
        return {value for value in values if value}

    for case in review_cases:
        case_id = str(case.get("reviewCaseId") or "")
        option = decisions.get(case_id)
        if not option or option == "defer":
            continue
        if case.get("kind") == "identity":
            alternative = next((
                value for value in case.get("partitionAlternatives", [])
                if isinstance(value, dict) and value.get("caseOptionId") == option
            ), None)
            if isinstance(alternative, dict) and alternative.get("partition"):
                result = apply_identity_partition(
                    store, result, case, alternative,
                    entity_run_id=entity_run_id, form_run_id=form_run_id,
                )
                continue
        impacted = affected_ids(case)
        if case.get("kind") == "identity" and option == "same" and impacted:
            entity_id = "ENT-REVIEW-" + hashlib.sha256(case_id.encode("utf-8")).hexdigest()[:16]
            names = _unique_text(
                participant.get("name") for participant in case.get("participants", [])
                if isinstance(participant, dict)
            )
            aliases = _unique_text(case.get("nameChain", []))
            for row in result:
                if row["internalEntityId"] not in impacted and row["sourceEntityId"] not in impacted:
                    continue
                row["internalEntityId"] = entity_id
                row["sourceEntityId"] = entity_id
                if names:
                    row["canonicalSurface"] = names[0]
                row["aliases"] = _unique_text([*row["aliases"], *aliases])
        elif case.get("kind") == "identity" and option == "different" and len(impacted) == 1:
            participant_by_subject = {
                str(participant.get("objectId")): participant
                for participant in case.get("participants", []) if isinstance(participant, dict)
            }
            split_rows: list[dict[str, Any]] = []
            for row in result:
                if row["internalEntityId"] not in impacted and row["sourceEntityId"] not in impacted:
                    split_rows.append(row)
                    continue
                appearances = store.connection.execute(
                    """
                    SELECT a.subject_id, a.episode, a.order_in_episode
                    FROM form_evidence_links fel
                    JOIN appearances a ON a.appearance_id = fel.appearance_id
                    WHERE fel.run_id = ? AND fel.form_id = ?
                    ORDER BY a.episode, a.order_in_episode, a.appearance_id
                    """,
                    [form_run_id, row["formId"]],
                ).fetchall()
                grouped: defaultdict[str, list[tuple[int, int]]] = defaultdict(list)
                for subject_id, episode, order in appearances:
                    if str(subject_id) in participant_by_subject:
                        grouped[str(subject_id)].append((int(episode), int(order)))
                if not grouped:
                    split_rows.append(row)
                    continue
                for subject_id, occurrences in sorted(grouped.items()):
                    participant = participant_by_subject[subject_id]
                    copy = deepcopy(row)
                    suffix = hashlib.sha256(
                        f"{case_id}\0{subject_id}\0{row['internalAssetId']}".encode("utf-8")
                    ).hexdigest()[:12]
                    split_entity = "ENT-REVIEW-" + hashlib.sha256(
                        f"{case_id}\0{subject_id}".encode("utf-8")
                    ).hexdigest()[:16]
                    copy["internalAssetId"] = f"{row['internalAssetId']}:review:{suffix}"
                    copy["internalEntityId"] = split_entity
                    copy["sourceEntityId"] = split_entity
                    copy["canonicalSurface"] = str(participant.get("name") or row["canonicalSurface"])
                    copy["assetName"] = str(participant.get("name") or row["assetName"])
                    copy["aliases"] = _unique_text(participant.get("aliases", []))
                    copy["occurrenceRows"] = sorted(set(occurrences))
                    copy["firstEpisode"], copy["firstOrder"] = copy["occurrenceRows"][0]
                    split_rows.append(copy)
            result = split_rows
        elif case.get("kind") == "visual" and option == "same_form" and impacted:
            untouched = [
                row for row in result
                if row["internalEntityId"] not in impacted and row["sourceEntityId"] not in impacted
            ]
            grouped_rows: defaultdict[tuple[str, str, str], list[dict[str, Any]]] = defaultdict(list)
            for row in result:
                if row not in untouched:
                    grouped_rows[(row["internalEntityId"], row["route"], row["category"])].append(row)
            merged: list[dict[str, Any]] = []
            for key, values in sorted(grouped_rows.items()):
                base = deepcopy(min(values, key=lambda value: (
                    value["firstEpisode"], value["firstOrder"], value["internalAssetId"]
                )))
                base["internalAssetId"] = "ASSET-REVIEW-" + hashlib.sha256(
                    f"{case_id}\0{'\0'.join(sorted(value['internalAssetId'] for value in values))}".encode("utf-8")
                ).hexdigest()[:16]
                base["occurrenceRows"] = sorted({
                    occurrence for value in values for occurrence in value["occurrenceRows"]
                })
                base["firstEpisode"], base["firstOrder"] = base["occurrenceRows"][0]
                base["evidenceBlockIds"] = _unique_text(
                    block_id for value in values for block_id in value["evidenceBlockIds"]
                )
                base["scriptSetting"] = "；".join(_unique_text(
                    value["scriptSetting"] for value in values
                ))
                base["aliases"] = _unique_text(alias for value in values for alias in value["aliases"])
                merged.append(base)
            result = [*untouched, *merged]
        elif case.get("kind") == "production" and option == "exclude":
            result = [
                row for row in result
                if row["internalEntityId"] not in impacted and row["sourceEntityId"] not in impacted
            ]
    return result


def build_formal_publication(
    store: EvidenceStore,
    compilation: ProjectCompilation,
    *,
    entity_run_id: str,
    form_run_id: str,
    production_run_id: str,
    review_cases: Iterable[dict[str, Any]] = (),
    review_decisions: dict[str, str] | None = None,
    previous_history: dict[str, Any] | None = None,
    series_decisions: dict[str, Any] | None = None,
) -> FormalPublicationBundle:
    """Project globally resolved state into legacy-compatible formal outputs.

    The per-episode documents produced here are formal accumulated-asset views.
    They are intentionally built after entity, visual-form and production
    materialization and are never used as Observation inputs or checkpoints.
    """

    from .series_stage import default_publication, reconcile_review

    known_episodes = {episode.episode for episode in compilation.document.episodes}
    block_episodes = {
        str(block_id): int(episode)
        for block_id, episode in store.connection.execute(
            "SELECT block_id, episode FROM blocks"
        ).fetchall()
    }
    unknown_block_episodes = set(block_episodes.values()).difference(known_episodes)
    if unknown_block_episodes:
        raise ValueError(
            f"Evidence store contains episodes outside current screenplay: {sorted(unknown_block_episodes)}"
        )
    cases = list(review_cases)
    all_rows = _publication_rows(
        store,
        entity_run_id=entity_run_id,
        form_run_id=form_run_id,
        production_run_id=production_run_id,
    )
    decisions = review_decisions or {}
    all_rows = _apply_review_decisions(
        store, all_rows, cases, decisions,
        entity_run_id=entity_run_id, form_run_id=form_run_id,
    )
    for row in all_rows:
        importance = importance_for_form(store, production_run_id.removesuffix(":production"), row["formId"])
        if importance:
            row["importance"] = importance
    unresolved_cases = [
        case for case in cases
        if decisions.get(str(case.get("reviewCaseId") or "")) in {None, "defer"}
    ]
    affected_entity_ids = _review_affected_entity_ids(
        store, unresolved_cases, entity_run_id=entity_run_id,
    )
    affected_rows = [
        row for row in all_rows
        if row["internalEntityId"] in affected_entity_ids
        or row["sourceEntityId"] in affected_entity_ids
    ]
    rows = [row for row in all_rows if row not in affected_rows]
    cumulative, by_internal_asset, public_entity_ids = _assign_public_ids(rows)
    if series_decisions and review_decisions:
        series_decisions = reconcile_review(series_decisions, rows)
    series_usage = None
    if series_decisions and series_decisions["snapshot"].get("enabled"):
        from .series_stage import apply_publication
        series_usage = apply_publication(rows, cumulative, by_internal_asset, series_decisions, previous_history)
        pending_ids = {m["internalAssetId"] for m in series_usage["pending"]}
        by_internal_asset = {key: value for key, value in by_internal_asset.items() if key not in pending_ids}
    world_by_episode = _world_records_by_episode(store, block_episodes)
    exclusions_by_episode = _exclusions_by_episode(
        store,
        entity_run_id=entity_run_id,
        production_run_id=production_run_id,
        block_episodes=block_episodes,
    )
    assets_by_episode: defaultdict[int, dict[str, list[dict[str, Any]]]] = defaultdict(
        lambda: {category: [] for category in CATEGORY_FILES}
    )
    for value in by_internal_asset.values():
        for episode in sorted({pair[0] for pair in value["occurrenceRows"]}):
            # Episode evidence keeps deferred visual fields empty, even when
            # the cumulative asset inherits an earlier season's production notes.
            assets_by_episode[episode][value["category"]].append({
                **value["record"], "productionNotes": None, "inferenceBasis": None,
            })
    for groups in assets_by_episode.values():
        for category in CATEGORY_FILES:
            groups[category] = sorted({record["assetId"]: record for record in groups[category]}.values(),
                                      key=lambda record: record["assetId"])

    source_by_episode = {
        episode.episode: episode.source_name
        for episode in compilation.document.episodes
    }
    episode_results = {
        episode: {
            "source": source_by_episode[episode],
            "episode": episode,
            "scriptAnalysis": world_by_episode.get(episode, []),
            "assets": assets_by_episode[episode],
            "exclusions": exclusions_by_episode.get(episode, []),
        }
        for episode in sorted(known_episodes)
    }
    world_latest: dict[str, dict[str, str]] = {}
    for episode in sorted(world_by_episode):
        for record in world_by_episode[episode]:
            world_latest[_normalized(record["item"])] = record

    rows_by_entity: dict[str, dict[str, Any]] = {}
    for row in rows:
        rows_by_entity.setdefault(row["internalEntityId"], row)
    aliases = {
        "version": 1,
        "entities": [
            {
                "entityId": public_entity_ids[entity_id],
                "internalEntityId": entity_id,
                "canonicalSurface": value["canonicalSurface"],
                "aliases": _unique_text([value["canonicalSurface"], *value["aliases"]]),
            }
            for entity_id, value in sorted(rows_by_entity.items())
        ],
    }
    prior_bindings = (
        previous_history.get("bindings", {})
        if isinstance(previous_history, dict) and isinstance(previous_history.get("bindings"), dict)
        else {}
    )
    bindings = {
        internal_id: value["record"]["assetId"]
        for internal_id, value in sorted(by_internal_asset.items())
    }
    revisions = list(previous_history.get("revisions", [])) \
        if isinstance(previous_history, dict) and isinstance(previous_history.get("revisions"), list) \
        else []
    if prior_bindings and prior_bindings != bindings:
        revisions.append({
            "sourceSha256": compilation.document.source_sha256,
            "previousBindings": prior_bindings,
            "newBindings": bindings,
            "reason": "full_publication_renumber",
        })
    history = {"version": 1, "revisions": revisions, "bindings": bindings}
    return FormalPublicationBundle(
        source_sha256=compilation.document.source_sha256,
        cumulative=cumulative,
        world_records={"records": list(world_latest.values())},
        episode_results=episode_results,
        aliases=aliases,
        asset_id_history=history,
        pending_records=_pending_records(unresolved_cases, block_episodes, affected_rows),
        narrative_catalog=publication_catalog(store, production_run_id.removesuffix(":production"), by_internal_asset, compilation.document.source_sha256),
        series_usage=series_usage,
        identity_usage=(default_publication(
            rows, by_internal_asset, series_decisions
        ) if series_decisions and not series_decisions["snapshot"].get("enabled") else None),
    )


def _atomic_write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=path.parent
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_name, path)
    except Exception:
        try:
            os.unlink(temporary_name)
        except FileNotFoundError:
            pass
        raise


def write_formal_publication(
    project_root, bundle, *, output_root=None,
) -> FormalOutputPaths:
    if output_root is None and bundle.series_usage:
        from .series_publication import publish_series_bundle
        return publish_series_bundle(project_root, bundle, _write_formal_publication)
    return _write_formal_publication(project_root, bundle, output_root=output_root)


def _write_formal_publication(
    project_root: str | Path,
    bundle: FormalPublicationBundle,
    *,
    output_root: str | Path | None = None,
) -> FormalOutputPaths:
    """Write only formal published outputs; no source or Agent snapshot is created."""

    if output_root is None:
        alias_path = Path(project_root) / ".ka/state/gallery/asset-aliases.json"
        if alias_path.exists():
            from .series_stage import _read
            aliases = (_read(alias_path) or {}).get("assets", {})
            def project_ids(value):
                if isinstance(value, str):
                    return aliases.get(value, value)
                if isinstance(value, list):
                    return [project_ids(item) for item in value]
                if isinstance(value, dict):
                    return {aliases.get(key, key): project_ids(item) for key, item in value.items()}
                return value
            bundle = FormalPublicationBundle(**project_ids(asdict(bundle)))
    paths = formal_output_paths(project_root, output_root=output_root)
    for category, filename in CATEGORY_FILES.items():
        _atomic_write_json(paths.cumulative_records / filename, bundle.cumulative[category])
    _atomic_write_json(paths.cumulative_records / "世界观记录.json", bundle.world_records)
    for episode, result in sorted(bundle.episode_results.items()):
        _atomic_write_json(
            paths.formal_episode_results / f"第{episode:03d}集.json",
            result,
        )
    _atomic_write_json(paths.aliases, bundle.aliases)
    _atomic_write_json(paths.asset_id_history, bundle.asset_id_history)
    _atomic_write_json(paths.pending_records, bundle.pending_records)
    if bundle.narrative_catalog:
        _atomic_write_json(paths.root / "narrative" / "current.json", bundle.narrative_catalog)
    if bundle.series_usage:
        _atomic_write_json(paths.root / "series-usage.json", {**bundle.series_usage,
                           "sourceFingerprint": bundle.source_sha256})
    if bundle.identity_usage:
        _atomic_write_json(paths.root / "asset-identity-usage.json", {**bundle.identity_usage,
                           "sourceFingerprint": bundle.source_sha256})
    return paths


__all__ = [
    "CATEGORY_FILES",
    "FormalOutputPaths",
    "FormalPublicationBundle",
    "build_formal_publication",
    "formal_output_paths",
    "write_formal_publication",
]
