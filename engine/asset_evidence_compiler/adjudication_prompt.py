from __future__ import annotations

import json
from typing import Any


_AMBIGUOUS_EDGE_FEATURES = (
    "domain",
    "normalized_surface_left",
    "normalized_surface_right",
    "exact_surface",
    "alias_overlap",
    "identity_anchor_overlap",
    "relation_anchor_overlap",
    "rapidfuzz_ratio",
    "rapidfuzz_wratio",
    "rapidfuzz_partial_ratio",
    "jaro_winkler",
    "common_suffix_length",
    "same_scene",
    "episode_distance",
)
_AMBIGUOUS_EDGE_COLUMNS = (
    "leftId",
    "rightId",
    "matchProbability",
    *_AMBIGUOUS_EDGE_FEATURES,
)


def _member_ids(component: dict[str, Any]) -> list[str]:
    values = component.get("memberIds")
    if (
        not isinstance(values, list)
        or not values
        or any(not isinstance(value, str) or not value for value in values)
        or len(set(values)) != len(values)
    ):
        raise ValueError("Identity component memberIds are invalid")
    return sorted(values)


def _must_link_groups(
    member_ids: list[str],
    constraints: list[dict[str, Any]],
) -> list[list[str]]:
    parent = {member_id: member_id for member_id in member_ids}

    def find(member_id: str) -> str:
        while parent[member_id] != member_id:
            parent[member_id] = parent[parent[member_id]]
            member_id = parent[member_id]
        return member_id

    for constraint in constraints:
        if constraint.get("kind") != "MUST_LINK":
            continue
        left_id = constraint.get("leftId")
        right_id = constraint.get("rightId")
        if left_id not in parent or right_id not in parent:
            raise ValueError("Identity component MUST_LINK references an unknown member")
        left_root = find(left_id)
        right_root = find(right_id)
        if left_root != right_root:
            parent[right_root] = left_root

    groups: dict[str, list[str]] = {}
    for member_id in member_ids:
        groups.setdefault(find(member_id), []).append(member_id)
    return sorted(
        (sorted(group) for group in groups.values() if len(group) > 1),
        key=lambda group: group[0],
    )


def _prompt_evidence_projection(
    members: list[Any],
    retrieved_evidence: list[Any],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Deduplicate screenplay text without weakening the evidence contract.

    The same source block often supports many members in one identity component.
    Repeating its raw text in every member dossier is pure context growth.  The
    Agent receives one catalog entry per block while every member/retrieval row
    retains its exact block reference.  The authoritative component payload is
    deliberately left unchanged for local validation and materialization.
    """

    catalog: dict[str, dict[str, Any]] = {}

    def add_evidence(value: Any) -> str:
        if not isinstance(value, dict):
            raise ValueError("Identity component evidence is invalid")
        block_id = value.get("blockId")
        raw_text = value.get("rawText")
        if not isinstance(block_id, str) or not block_id:
            raise ValueError("Identity component evidence blockId is invalid")
        if not isinstance(raw_text, str):
            raise ValueError("Identity component evidence rawText is invalid")
        row = {
            key: value[key]
            for key in ("blockId", "blockType", "speaker", "rawText")
            if key in value
        }
        existing = catalog.get(block_id)
        if existing is not None and existing.get("rawText") != raw_text:
            raise ValueError(f"Identity component evidence blockId has conflicting text: {block_id}")
        if existing is None:
            catalog[block_id] = row
        else:
            for key, item in row.items():
                existing.setdefault(key, item)
        return block_id

    projected_members: list[dict[str, Any]] = []
    for member in members:
        if not isinstance(member, dict):
            raise ValueError("Identity component member is invalid")
        evidence = member.get("evidence")
        if not isinstance(evidence, list):
            raise ValueError("Identity component member evidence is invalid")
        projected_members.append({
            **{key: value for key, value in member.items() if key != "evidence"},
            "evidenceBlockIds": sorted({add_evidence(value) for value in evidence}),
        })

    retrieved_refs: list[dict[str, Any]] = []
    for value in retrieved_evidence:
        block_id = add_evidence(value)
        matched_terms = value.get("matchedTerms", []) if isinstance(value, dict) else []
        if not isinstance(matched_terms, list) or any(
            not isinstance(term, str) for term in matched_terms
        ):
            raise ValueError("Identity retrieved evidence matchedTerms is invalid")
        retrieved_refs.append({
            "blockId": block_id,
            "matchedTerms": sorted(set(matched_terms)),
        })
    return (
        projected_members,
        sorted(catalog.values(), key=lambda value: value["blockId"]),
        sorted(retrieved_refs, key=lambda value: value["blockId"]),
    )


def build_adjudication_prompt_view(component: dict[str, Any]) -> dict[str, Any]:
    """Build the compact Agent view while retaining the full local payload.

    Dense deterministic AUTO_SAME cliques become transitive groups here. The
    complete component remains authoritative for validation/materialization.
    """

    member_ids = _member_ids(component)
    constraints = component.get("hardConstraints", [])
    edges = component.get("scoredEdges", [])
    if not isinstance(constraints, list) or not all(
        isinstance(value, dict) for value in constraints
    ):
        raise ValueError("Identity component hardConstraints are invalid")
    if not isinstance(edges, list) or not all(isinstance(value, dict) for value in edges):
        raise ValueError("Identity component scoredEdges are invalid")
    members = component.get("members", [])
    retrieved_evidence = component.get("retrievedEvidence", [])
    if not isinstance(members, list) or not isinstance(retrieved_evidence, list):
        raise ValueError("Identity component evidence projection is invalid")
    prompt_members, evidence_catalog, retrieved_refs = _prompt_evidence_projection(
        members, retrieved_evidence,
    )

    member_set = set(member_ids)
    cannot_link_pairs: list[list[str]] = []
    for constraint in constraints:
        if constraint.get("kind") != "CANNOT_LINK":
            continue
        left_id = constraint.get("leftId")
        right_id = constraint.get("rightId")
        if left_id not in member_set or right_id not in member_set:
            raise ValueError("Identity component CANNOT_LINK references an unknown member")
        cannot_link_pairs.append(sorted((left_id, right_id)))

    ambiguous_edges: list[list[Any]] = []
    for edge in edges:
        state = edge.get("terminalState")
        if state == "AUTO_SAME":
            continue
        left_id = edge.get("leftId")
        right_id = edge.get("rightId")
        if left_id not in member_set or right_id not in member_set:
            raise ValueError("Identity component scored edge references an unknown member")
        if state == "RELATED_ONLY":
            # RELATED_ONLY is already a settled non-identity decision.  It is
            # persisted after partitioning and must not consume the identity
            # adjudicator's context window inside a mixed component.
            continue
        if state != "AMBIGUOUS":
            raise ValueError(f"Unsupported Identity edge terminal state: {state}")
        features = edge.get("features")
        if not isinstance(features, dict):
            raise ValueError("Identity ambiguous edge features are invalid")
        ambiguous_edges.append([
            left_id,
            right_id,
            edge.get("matchProbability"),
            *(features.get(key) for key in _AMBIGUOUS_EDGE_FEATURES),
        ])

    return {
        "schemaVersion": component.get("schemaVersion"),
        "componentId": component.get("componentId"),
        "modelVersion": component.get("modelVersion"),
        "memberIds": member_ids,
        "members": prompt_members,
        "evidenceCatalog": evidence_catalog,
        "retrievedEvidence": retrieved_refs,
        "mustLinkGroups": _must_link_groups(member_ids, constraints),
        "cannotLinkPairs": sorted(cannot_link_pairs),
        "ambiguousEdgeColumns": list(_AMBIGUOUS_EDGE_COLUMNS),
        "ambiguousEdges": sorted(ambiguous_edges, key=lambda row: (row[0], row[1])),
    }


def build_adjudication_prompt(component: dict[str, Any]) -> str:
    component_json = json.dumps(
        build_adjudication_prompt_view(component),
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return f"""你是 Asset Evidence Compiler 的实体组件裁决器。你只处理下面一个完整连通组件。输入包含该组件的全部成员、直接证据，以及语义等价的紧凑约束投影；不要检索外部资料，不要使用其他组件记忆，只返回 output schema 要求的 JSON。

任务：把每个 memberId 恰好放入一个 entityGroup。这里判断的是“是否同一个剧情实体/同一个物理对象/同一个空间”，不是“是否同一视觉形态”。同一人物换装、伪装、使用化名仍是同一实体；视觉形态会在下一阶段另行划分。

紧凑字段：
- mustLinkGroups 中每个数组是确定性的传递闭包，同组成员必须保持在同一个 entityGroup。
- cannotLinkPairs 中每一对成员禁止进入同一个 entityGroup。
- ambiguousEdges 的每一行按 ambiguousEdgeColumns 对应字段读取，仅表示必须结合证据裁决的灰区边。

规则：
1. memberIds 必须无遗漏、无重复地覆盖输入 memberIds。不能因为证据弱就删除记录。
2. mustLinkGroups 必须保持同组；cannotLinkPairs 两端不得进入同组；概率分数不能覆盖硬约束。
3. 同名、相似名称或共同称谓不能单独证明 SAME。结合说话人、直接称呼、同场互动、身份揭示、固定习惯、身体标记、关系和时间连续性判断。
4. 被否认的称呼可能是语境化误称，也可能仍指向被称呼者；必须区分“这个称呼指向谁”和“称呼是否真实姓名”。
5. 只被提及或只有声音的记录仍可与已出现实体归为同一身份，但这不会让它单独生成制作资产。
6. 道具的完整体、拆出的独立子件、容器和内容物通常是不同实体，必要时用 relatedLinks 表示 part_of、contained_in、derived_from 等关系。
7. 同一个物理道具的烧焦、单页、拼合、公开证据等状态，如果证据显示物理连续，可以同组；同型号但不是同一件应分组。
8. 不同颜色的镜片碎片不是因为同属“镜片”就合并。组合后的整体与独立碎片通常是相关实体而非同一物理对象。
9. 场景简称、房间全称和同一空间不同标题可以同组；建筑内明确可独立调度的房间仍是不同空间。
10. relatedLinks 只写不同组但存在明确生产/物理关系的成员对；它不参与身份分组，也不能用相似名称推断。unresolvedPairs 只写看完全部证据仍存在两个近似等价解释的成员对；不要把一般低概率边全部抄进去。
11. 每个分组和关系只引用 evidenceCatalog 中真实存在、直接支持判断的 blockId。members[].evidenceBlockIds 和 retrievedEvidence 只说明该证据与哪个成员/检索词相关；retrievedEvidence 命中本身不证明 SAME。没有直接证据时 evidenceBlockIds 可以为空，不得编造。

组件输入：
{component_json}
"""


__all__ = ["build_adjudication_prompt", "build_adjudication_prompt_view"]
