"""Transactional orchestration for human-reviewed pending asset decisions."""

from __future__ import annotations

import json
from pathlib import Path

from asset_record_validation import SUBJECT_CATEGORIES
from pending_asset_contracts import (
    CATEGORY_FILES,
    EMPTY_DOWNSTREAM_PLACEHOLDERS,
    LEDGER_PATH,
    UserError,
    assert_no_downstream_artifacts,
    canonical_sha256,
    fail,
    now_text,
    validate_final_asset,
)
from pending_asset_episode import (
    add_episode_exclusion,
    load_analyses,
    load_ledger,
    replace_episode_asset_references,
    upsert_episode_asset,
)
from pending_asset_identity import (
    compact_asset_ids,
    ensure_entity_ids,
    next_entity_id,
    next_temporary_id,
    remap_pending_references,
)
from pending_asset_facts import merge_pending_draft_facts
from pending_asset_appearance import (
    appearance_transaction_values,
    load_pending_appearance_ledger,
    resolve_pending_appearances,
)
from pending_asset_targets import (
    compatible_categories,
    ordered_staged_decisions,
    pending_id as get_pending_id,
    resolve_target,
    target_reference,
)
from sync_episode_analysis import (
    clean_text,
    ensure_asset_ids_unique,
    ensure_no_exact_identity_conflicts,
    ensure_order_unique,
)


def apply_staged_decisions(
    cache: Path,
    assets: dict[str, list[dict[str, object]]],
    pending: list[object],
    discovered: set[int],
    episodes: list[int],
) -> tuple[dict[Path, object], dict[str, object]]:
    analyses = load_analyses(cache, episodes)
    appearance_ledger = load_pending_appearance_ledger(cache)
    staged = [
        item
        for item in pending
        if isinstance(item, dict)
        and isinstance(item.get("draftAsset"), dict)
        and clean_text(item.get("status")) == "resolved"
        and not clean_text(item.get("appliedAt"))
    ]
    ordered_staged, pending_by_id = ordered_staged_decisions(pending, staged)
    seen_merge_targets: set[tuple[str, str]] = set()
    resolved_pending: dict[str, dict[str, str]] = {}
    appearance_assignments: dict[str, str] = {}
    appearance_exclusions: set[str] = set()
    applied: list[dict[str, object]] = []
    before = json.loads(
        json.dumps(
            {
                "assets": assets,
                "analyses": {path.name: value for path, value in analyses.items()},
                "pending": pending,
            },
            ensure_ascii=False,
        )
    )
    preexisting_ids = {
        clean_text(record.get("assetId"))
        for records in assets.values()
        for record in records
        if clean_text(record.get("assetId"))
    }
    # Legacy formal records predate the identity/form split. Assign each missing
    # identity independently; guessing that two legacy forms are one entity is
    # less safe than preserving them as separate entities for human review.
    ensure_entity_ids(assets)

    for item in ordered_staged:
        decision = clean_text(item.get("decision"))
        category = clean_text(item.get("proposedCategory"))
        candidate = clean_text(item.get("candidate"))
        pending_id = get_pending_id(item)
        if category not in assets:
            fail(f"待确认项 proposedCategory 无效：{category}")
        observed = sorted(
            set(
                value
                for value in item.get("observedEpisodes", [])
                if type(value) is int and value in discovered
            )
        )
        if item.get("firstRequiredEpisode") not in observed:
            observed.insert(0, int(item["firstRequiredEpisode"]))
        source_id = ""
        if decision == "independent":
            final = validate_final_asset(
                item.get("finalAsset"),
                category,
                discovered,
            )
            source_id = next_temporary_id(
                category,
                assets[category],
                int(final["firstRequiredEpisode"]),
            )
            final["entityId"] = next_entity_id(assets)
            final["assetId"] = source_id
            assets[category].append(final)
        elif decision == "merge":
            target_category, target, source_id, reference = resolve_target(
                item, assets, pending_by_id, resolved_pending,
            )
            if not compatible_categories(category, target_category):
                fail(f"待确认项 {pending_id} 与合并目标类别不兼容")
            if reference[0] == "asset":
                if reference in seen_merge_targets:
                    fail(
                        f"多个待确认项同时合并到并修改正式资产 {reference[1]}；"
                        "请提交一份无歧义的统一最终记录"
                    )
                seen_merge_targets.add(reference)
                final = validate_final_asset(
                    item.get("finalAsset"),
                    target_category,
                    discovered,
                )
                final["entityId"] = clean_text(target.get("entityId"))
                final["assetId"] = source_id
                target.clear()
                target.update(final)
            else:
                if "finalAsset" in item:
                    fail(f"待确认项 {pending_id} 复用 pending 形态时不得覆盖目标最终记录")
                merge_pending_draft_facts(target, item.get("draftAsset"), target_category)
                final = target
            category = target_category
        elif decision == "new_form":
            target_category, target, _target_id, _reference = resolve_target(
                item, assets, pending_by_id, resolved_pending,
            )
            if not compatible_categories(category, target_category):
                fail(f"待确认项 {pending_id} 与形态所属实体类别不兼容")
            final = validate_final_asset(
                item.get("finalAsset"),
                category,
                discovered,
            )
            source_id = next_temporary_id(
                category,
                assets[category],
                int(final["firstRequiredEpisode"]),
            )
            final["entityId"] = clean_text(target.get("entityId"))
            final["assetId"] = source_id
            assets[category].append(final)
        elif decision == "exclude":
            target_reference(item)
            for episode in observed:
                add_episode_exclusion(
                    analyses[cache / "单集分析" / f"第{episode:03d}集.json"],
                    candidate,
                    clean_text(item.get("resolution")),
                )
            if category in SUBJECT_CATEGORIES:
                appearance_exclusions.add(pending_id)
            applied.append({"pending": item, "decision": decision, "sourceAssetId": None})
            continue
        else:
            fail(f"待确认项缺少有效人工决定：{item.get('pendingId')}")
        if not clean_text(final.get("entityId")):
            fail(f"待确认项 {pending_id} 未能解析实体编号")
        if category in SUBJECT_CATEGORIES:
            appearance_assignments[pending_id] = clean_text(final.get("entityId"))
        corrected_episode = int(final["firstRequiredEpisode"])
        if corrected_episode not in observed:
            observed.append(corrected_episode)
            observed.sort()
        applied.append(
            {
                "pending": item,
                "decision": decision,
                "sourceAssetId": source_id,
                "category": category,
                "observed": observed,
            }
        )
        resolved_pending[pending_id] = {
            "sourceAssetId": source_id,
            "entityId": clean_text(final.get("entityId")),
            "category": category,
        }

    appearance_ledger = resolve_pending_appearances(
        appearance_ledger, appearance_assignments, appearance_exclusions,
    )
    ensure_order_unique(assets)
    ensure_no_exact_identity_conflicts(assets)
    compacted, mapping, lineage_entries = compact_asset_ids(assets)
    ensure_asset_ids_unique(compacted)

    final_by_id = {
        clean_text(record.get("assetId")): (category, record)
        for category, records in compacted.items()
        for record in records
    }
    for analysis in analyses.values():
        groups = analysis.get("assets")
        if not isinstance(groups, dict):
            fail("单集分析 assets 结构无效")
        for category, records in groups.items():
            if not isinstance(records, list):
                fail("单集分析资产类别必须是数组")
            for index, record in enumerate(records):
                if not isinstance(record, dict):
                    continue
                old_id = clean_text(record.get("assetId"))
                new_id = mapping.get(old_id, old_id)
                final_match = final_by_id.get(new_id)
                if final_match is not None and final_match[0] == category:
                    records[index] = dict(final_match[1])
    for item in pending:
        if isinstance(item, dict):
            remap_pending_references(item, mapping)
            final_asset_id = clean_text(item.get("finalAssetId"))
            final_match = final_by_id.get(final_asset_id)
            if final_match is not None:
                item["entityId"] = clean_text(final_match[1].get("entityId"))
    timestamp = now_text()
    for entry in applied:
        item = entry["pending"]
        if entry["decision"] != "exclude":
            new_id = mapping[entry["sourceAssetId"]]
            final_category, final_record = final_by_id[new_id]
            replace_episode_asset_references(
                analyses,
                final_category,
                new_id,
                final_record,
            )
            for episode in entry["observed"]:
                upsert_episode_asset(
                    analyses[cache / "单集分析" / f"第{episode:03d}集.json"],
                    final_category,
                    final_record,
                )
            item["assetIds"] = [new_id]
            item["assetNames"] = [clean_text(final_record.get("assetName"))]
            item["finalAssetId"] = new_id
            item["entityId"] = clean_text(final_record.get("entityId"))
        else:
            item["assetIds"] = []
            item["assetNames"] = []
            item.pop("entityId", None)
        item["appliedAt"] = timestamp
    ledger = load_ledger(cache)
    revisions = ledger["revisions"]
    changed = [
        entry
        for entry in lineage_entries
        if entry["oldAssetId"] in preexisting_ids
        and entry["oldAssetId"] != entry["newAssetId"]
    ]
    created = [entry for entry in lineage_entries if entry["oldAssetId"] not in preexisting_ids]
    after = {
        "assets": compacted,
        "analyses": {path.name: value for path, value in analyses.items()},
        "pending": pending,
    }
    revisions.append(
        {
            "revision": len(revisions) + 1,
            "finalizedAt": timestamp,
            "pendingIds": [clean_text(entry["pending"].get("pendingId")) for entry in applied],
            "beforeFingerprint": canonical_sha256(before),
            "afterFingerprint": canonical_sha256(after),
            "mappings": changed,
            "created": created,
        }
    )

    values: dict[Path, object] = {
        cache / "待确认记录.json": pending,
        cache / LEDGER_PATH.name: ledger,
        **analyses,
    }
    registry = cache / "累计记录"
    for category, filename in CATEGORY_FILES.items():
        values[registry / filename] = compacted[category]
    values.update(appearance_transaction_values(cache, appearance_ledger, compacted))
    return values, {
        "finalized": True,
        "appliedCount": len(applied),
        "renumberedCount": len(changed),
        "ledgerRevision": len(revisions),
    }


__all__ = ["apply_staged_decisions"]
