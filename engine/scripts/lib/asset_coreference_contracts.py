"""Strict script-owned contracts for episode asset candidates and evidence."""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from pathlib import Path

from asset_record_validation import ASSET_ID_PREFIXES, CATEGORY_FILES, FACTION_CATEGORIES
from delivery_validation_support import clean_text
from world_records_protocol import world_fact_quality_issues


COREF_CATEGORIES = tuple(CATEGORY_FILES)
SUBJECT_CATEGORIES = frozenset({"characters", "creatures", "extras"})
SCHEMA_VERSION = 5
RULES_VERSION = 5
NAME_CLAIM_ROLES = frozenset({"primary", "alias"})
VISUAL_EVIDENCE_MODES = frozenset({"explicit", "unspecified"})
UNSPECIFIED_VISUAL_SETTING = "原文未提供当前候选可用于区分视觉形态的具体外观信息。"


class AssetCoreferenceError(ValueError):
    pass


def fail(message: str) -> None:
    raise AssetCoreferenceError(message)


def normalized_text(value: object) -> str:
    text = unicodedata.normalize("NFKC", clean_text(value))
    return re.sub(
        r"[\s\u3000\-—_·•,，。.!！?？:：;；'\"“”‘’（）()【】\[\]《》<>]+",
        "",
        text,
    ).casefold()


def canonical_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def stable_id(prefix: str, *parts: object, size: int = 16) -> str:
    digest = hashlib.sha256("\n".join(str(part) for part in parts).encode("utf-8")).hexdigest()
    return f"{prefix}-{digest[:size]}"


def raw_snapshot_sha256(value: object) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def validate_episode_snapshot(
    progress: object, raw_episode: object, episode: int,
) -> str:
    if not isinstance(progress, dict):
        fail("阅读进度结构无效")
    discovered = progress.get("discoveredEpisodes")
    manifest = progress.get("episodeManifest")
    if not isinstance(discovered, list) or not isinstance(manifest, list):
        fail("阅读进度缺少单集快照清单")
    if any(type(item) is not int or item < 1 for item in discovered) \
            or len(discovered) != len(set(discovered)):
        fail("阅读进度发现集数无效或重复")
    entries = {}
    for index, item in enumerate(manifest, start=1):
        if not isinstance(item, dict) or set(item) != {"episode", "sha256"}:
            fail(f"单集快照清单[{index}] 结构无效")
        item_episode, sha256 = item.get("episode"), clean_text(item.get("sha256"))
        if type(item_episode) is not int or item_episode < 1 \
                or not re.fullmatch(r"[0-9a-f]{64}", sha256) or item_episode in entries:
            fail(f"单集快照清单[{index}] 内容无效或重复")
        entries[item_episode] = sha256
    if set(entries) != set(discovered) or episode not in entries:
        fail("单集快照清单与发现集数不一致")
    actual = raw_snapshot_sha256(raw_episode)
    if entries[episode] != actual:
        fail(f"第 {episode} 集原文快照与切分指纹不一致")
    return actual


def load_coreference_rules(path: Path) -> dict[str, object]:
    try:
        rules = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"候选召回规则不可用：{exc}")
    if not isinstance(rules, dict) or rules.get("version") not in {3, 4, RULES_VERSION}:
        fail("候选召回规则版本或字段无效")
    required = {"version", "retrieval"}
    if rules["version"] >= 4:
        required.add("semanticBridge")
    if rules["version"] == RULES_VERSION:
        required.add("residualTargeting")
    if set(rules) != required:
        fail("候选召回规则版本或字段无效")
    retrieval = rules.get("retrieval")
    retrieval_fields = {"maxCaseCandidates", "maxPostingSize"}
    if not isinstance(retrieval, dict) or set(retrieval) != retrieval_fields \
            or any(type(value) is not int or value < 1 for value in retrieval.values()):
        fail("候选召回规则.retrieval 无效")
    if retrieval["maxPostingSize"] > retrieval["maxCaseCandidates"]:
        fail("候选召回规则 maxPostingSize 不得大于 maxCaseCandidates")
    if rules["version"] == 3:
        return {**rules, "semanticBridge": None, "residualTargeting": None}
    semantic_bridge = rules.get("semanticBridge")
    bridge_fields = {"maxComponentsPerPackage", "maxGroupComponents"}
    if not isinstance(semantic_bridge, dict) or set(semantic_bridge) != bridge_fields \
            or any(type(value) is not int or value < 2 for value in semantic_bridge.values()):
        fail("候选召回规则.semanticBridge 无效")
    if semantic_bridge["maxGroupComponents"] > semantic_bridge["maxComponentsPerPackage"]:
        fail("语义补漏每组组件数不得大于每包组件数")
    if rules["version"] == 4:
        return {**rules, "residualTargeting": None}
    residual_targeting = rules.get("residualTargeting")
    residual_fields = {
        "maxTargetsPerCandidate", "maxFeaturePostingSize",
        "minRetrievalScore", "minSharedNameBigrams",
    }
    if not isinstance(residual_targeting, dict) or set(residual_targeting) != residual_fields \
            or any(type(value) is not int or value < 1 for value in residual_targeting.values()):
        fail("候选召回规则.residualTargeting 无效")
    if residual_targeting["maxTargetsPerCandidate"] \
            > residual_targeting["maxFeaturePostingSize"]:
        fail("残余复查每候选目标数不得大于特征倒排上限")
    if residual_targeting["minRetrievalScore"] > 100:
        fail("残余复查最低召回分不得大于 100")
    return rules


def raw_blocks(raw_episode: object, episode: int) -> dict[str, dict[str, object]]:
    if not isinstance(raw_episode, dict) or raw_episode.get("episode") != episode:
        fail(f"第 {episode} 集原文结构无效")
    blocks = raw_episode.get("blocks")
    if not isinstance(blocks, list) or not blocks:
        paragraphs = raw_episode.get("paragraphs")
        if not isinstance(paragraphs, list) or not paragraphs:
            fail(f"第 {episode} 集原文缺少 blocks/paragraphs")
        blocks = [
            {"blockId": f"EP{episode:04d}-B{index:05d}", "paragraphIndex": index, "text": text}
            for index, text in enumerate(paragraphs, start=1)
        ]
    result: dict[str, dict[str, object]] = {}
    for index, block in enumerate(blocks, start=1):
        if not isinstance(block, dict) or set(block) != {"blockId", "paragraphIndex", "text"}:
            fail(f"第 {episode} 集 blocks[{index}] 结构无效")
        block_id = clean_text(block.get("blockId"))
        if not re.fullmatch(rf"EP{episode:04d}-B[0-9]{{5}}", block_id) or block_id in result:
            fail(f"第 {episode} 集 blocks[{index}].blockId 无效或重复")
        if type(block.get("paragraphIndex")) is not int or block["paragraphIndex"] != index:
            fail(f"第 {episode} 集 blocks[{index}].paragraphIndex 无效")
        if not clean_text(block.get("text")):
            fail(f"第 {episode} 集 blocks[{index}].text 不能为空")
        result[block_id] = dict(block)
    return result


def clean_string_array(value: object, label: str, *, maximum: int = 100) -> list[str]:
    if not isinstance(value, list) or len(value) > maximum:
        fail(f"{label} 必须是不超过 {maximum} 项的数组")
    result = []
    seen = set()
    for index, item in enumerate(value, start=1):
        text = clean_text(item)
        key = normalized_text(text)
        if not text or not key:
            fail(f"{label}[{index}] 必须是非空字符串")
        if key not in seen:
            seen.add(key)
            result.append(text)
    return result


def validate_name_claims(
    value: object,
    label: str,
    blocks: dict[str, dict[str, object]],
) -> list[dict[str, object]]:
    if not isinstance(value, list) or not value or len(value) > 101:
        fail(f"{label} 必须是 1 到 101 项的数组")
    result = []
    seen = set()
    for index, claim in enumerate(value, start=1):
        claim_label = f"{label}[{index}]"
        if not isinstance(claim, dict) or set(claim) != {"text", "role", "evidenceBlockIds"}:
            fail(f"{claim_label} 字段无效")
        text = clean_text(claim.get("text"))
        role = clean_text(claim.get("role"))
        expected_role = "primary" if index == 1 else "alias"
        key = normalized_text(text)
        if not text or not key or role not in NAME_CLAIM_ROLES or role != expected_role:
            fail(f"{label} 第一项必须是 primary，其余项必须是 alias")
        if key in seen:
            fail(f"{label} 的称呼不得标准化后重复")
        seen.add(key)
        evidence_ids = clean_string_array(
            claim.get("evidenceBlockIds"), f"{claim_label}.evidenceBlockIds",
        )
        if not evidence_ids or any(block_id not in blocks for block_id in evidence_ids):
            fail(f"{claim_label}.evidenceBlockIds 必须引用本集原文")
        result.append({
            "text": text,
            "role": role,
            "evidenceBlockIds": evidence_ids,
        })
    return result


def validate_candidate_analysis(
    analysis: object,
    raw_episode: object,
    episode: int,
    rules: dict[str, object],
) -> dict[str, object]:
    required = {"source", "episode", "scriptAnalysis", "candidates", "exclusions"}
    if not isinstance(analysis, dict) or set(analysis) != required:
        fail("候选分析字段必须且只能包含 source、episode、scriptAnalysis、candidates、exclusions")
    if analysis.get("episode") != episode or analysis.get("source") != raw_episode.get("source"):
        fail("候选分析 source/episode 与单集原文不一致")
    blocks = raw_blocks(raw_episode, episode)
    script_analysis = analysis.get("scriptAnalysis")
    if not isinstance(script_analysis, list):
        fail("scriptAnalysis 必须是数组")
    normalized_world = []
    for index, record in enumerate(script_analysis, start=1):
        if not isinstance(record, dict) or set(record) != {"item", "content"}:
            fail(f"scriptAnalysis[{index}] 字段无效")
        item = clean_text(record.get("item"))
        content = clean_text(record.get("content"))
        if not item or not content:
            fail(f"scriptAnalysis[{index}] 不能为空")
        quality_issues = world_fact_quality_issues(item, content)
        if quality_issues:
            fail(
                f"scriptAnalysis[{index}] 质量不合格："
                + "；".join(quality_issues)
            )
        normalized_world.append({"item": item, "content": content})
    candidates = analysis.get("candidates")
    if not isinstance(candidates, dict) or set(candidates) != set(COREF_CATEGORIES):
        fail("candidates 必须且只能包含五类资产")
    normalized_candidates = {category: [] for category in COREF_CATEGORIES}
    for category in COREF_CATEGORIES:
        records = candidates.get(category)
        if not isinstance(records, list):
            fail(f"candidates.{category} 必须是数组")
        used_orders = set()
        for index, record in enumerate(records, start=1):
            label = f"candidates.{category}[{index}]"
            expected = {
                "nameClaims", "visualEvidenceMode", "scriptSetting",
                "evidenceBlockIds", "firstRequiredOrder",
            }
            if category in FACTION_CATEGORIES:
                expected.add("faction")
            if not isinstance(record, dict) or set(record) != expected:
                fail(f"{label} 字段无效")
            script_setting = clean_text(record.get("scriptSetting"))
            visual_evidence_mode = clean_text(record.get("visualEvidenceMode"))
            order = record.get("firstRequiredOrder")
            if not script_setting or type(order) is not int or order < 1:
                fail(f"{label} 剧本设定或首次顺序无效")
            if visual_evidence_mode not in VISUAL_EVIDENCE_MODES:
                fail(f"{label}.visualEvidenceMode 必须是 explicit 或 unspecified")
            if visual_evidence_mode == "unspecified" \
                    and script_setting != UNSPECIFIED_VISUAL_SETTING:
                fail(f"{label}.visualEvidenceMode 为 unspecified 时必须使用固定的无视觉信息说明")
            if visual_evidence_mode == "explicit" \
                    and script_setting == UNSPECIFIED_VISUAL_SETTING:
                fail(f"{label}.visualEvidenceMode 为 explicit 时必须填写原文明示的具体视觉形态")
            if order in used_orders:
                fail(f"candidates.{category} 的 firstRequiredOrder 不得重复")
            used_orders.add(order)
            faction = clean_text(record.get("faction")) if category in FACTION_CATEGORIES else None
            if category in FACTION_CATEGORIES and (
                not faction or faction.count("｜") != 1 or not all(part.strip() for part in faction.split("｜"))
            ):
                fail(f"{label}.faction 必须且只能包含一个全角｜，两侧均不能为空")
            evidence_ids = clean_string_array(
                record.get("evidenceBlockIds"), f"{label}.evidenceBlockIds",
            )
            if not evidence_ids or any(block_id not in blocks for block_id in evidence_ids):
                fail(f"{label}.evidenceBlockIds 必须引用本集原文")
            name_claims = validate_name_claims(record.get("nameClaims"), f"{label}.nameClaims", blocks)
            name = name_claims[0]["text"]
            candidate_id = f"EP{episode:04d}-{ASSET_ID_PREFIXES[category]}-C{index:04d}"
            normalized_candidates[category].append({
                "candidateId": candidate_id,
                "category": category,
                "episode": episode,
                "proposedName": name,
                "aliases": [claim["text"] for claim in name_claims[1:]],
                "nameClaims": name_claims,
                "visualEvidenceMode": visual_evidence_mode,
                "scriptSetting": script_setting,
                "evidenceBlockIds": evidence_ids,
                "firstRequiredEpisode": episode,
                "firstRequiredOrder": order,
                **({"faction": faction} if category in FACTION_CATEGORIES else {}),
            })
    exclusions = analysis.get("exclusions")
    if not isinstance(exclusions, list):
        fail("exclusions 必须是数组")
    normalized_exclusions = []
    for index, record in enumerate(exclusions, start=1):
        if not isinstance(record, dict) or set(record) != {"item", "reason", "evidenceBlockIds"}:
            fail(f"exclusions[{index}] 字段无效")
        item = clean_text(record.get("item"))
        reason = clean_text(record.get("reason"))
        evidence = clean_string_array(record.get("evidenceBlockIds"), f"exclusions[{index}].evidenceBlockIds")
        if not item or not reason or not evidence or any(block_id not in blocks for block_id in evidence):
            fail(f"exclusions[{index}] 内容无效")
        normalized_exclusions.append({"item": item, "reason": reason, "evidenceBlockIds": evidence})
    return {
        "schemaVersion": SCHEMA_VERSION,
        "rawSha256": raw_snapshot_sha256(raw_episode),
        "source": analysis["source"],
        "episode": episode,
        "scriptAnalysis": normalized_world,
        "candidates": normalized_candidates,
        "exclusions": normalized_exclusions,
    }


def validate_candidate_checkpoint(
    value: object,
    raw_episode: object,
    episode: int,
    rules: dict[str, object],
) -> dict[str, object]:
    if not isinstance(value, dict):
        fail("候选检查点必须是对象")
    normalized = validate_candidate_analysis(
        candidate_analysis_payload(value), raw_episode, episode, rules,
    )
    if value != normalized:
        fail(f"第 {episode} 集候选检查点与当前原文或脚本结构不一致")
    return normalized


def candidate_analysis_payload(value: object) -> dict[str, object]:
    """Remove script-owned identity metadata before checkpoint revalidation."""
    if not isinstance(value, dict):
        fail("候选分析必须是对象")
    required = ("source", "episode", "scriptAnalysis", "candidates", "exclusions")
    try:
        base = {key: value[key] for key in required}
        categories = base["candidates"]
    except (KeyError, TypeError):
        fail("候选分析缺少必要字段")
    if not isinstance(categories, dict):
        fail("候选分析 candidates 必须是对象")
    cleaned_categories = {category: [] for category in COREF_CATEGORIES}
    script_owned = {
        "candidateId", "category", "episode", "proposedName", "aliases",
        "firstRequiredEpisode", "_regexMatches",
    }
    for category in COREF_CATEGORIES:
        records = categories.get(category)
        if not isinstance(records, list):
            fail(f"candidates.{category} 必须是数组")
        for record in records:
            if not isinstance(record, dict):
                fail(f"candidates.{category} 必须包含对象")
            cleaned_categories[category].append({
                key: nested for key, nested in record.items() if key not in script_owned
            })
    return {**base, "candidates": cleaned_categories}
