"""Pair-scoped identity decisions over deterministic MUST_LINK supernodes.

The exhaustive pair ledger remains authoritative in DuckDB.  This module only
projects one real AMBIGUOUS supernode pair at a time to the Agent boundary, so
transport capacity can never redefine the entity graph.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any, Iterable, Mapping

from .contracts import ConstraintKind, HardConstraint
from .disjoint_set import DisjointSet
from .normalization import normalize_surface
from .store import EvidenceStore


IDENTITY_DECISION_CONTRACT = "IdentityDecisionItem/v1"
IDENTITY_PROMPT_TARGET_UTF8_BYTES = 32 * 1024
IDENTITY_PROMPT_HARD_MAX_UTF8_BYTES = 160 * 1024
MAX_EVIDENCE_EXPANSIONS = 1


@dataclass(frozen=True, slots=True)
class IdentityDecisionWorkItem:
    decision_id: str
    root_decision_id: str
    parent_component_id: str
    attempt_ordinal: int
    prompt_utf8_bytes: int
    payload: dict[str, Any]


@dataclass(frozen=True, slots=True)
class IdentityUnresolvedDecision:
    parent_component_id: str
    decision_id: str
    edge_id: str
    left_id: str
    right_id: str
    relation: str
    evidence_block_ids: tuple[str, ...]
    member_ids: tuple[str, ...] = ()

    @property
    def shard_id(self) -> str:
        """Compatibility with the pre-v5 materializer audit key."""

        return self.decision_id


@dataclass(frozen=True, slots=True)
class IdentityDecisionAggregation:
    parent_component_id: str
    constraints: tuple[HardConstraint, ...]
    unresolved_decisions: tuple[IdentityUnresolvedDecision, ...]


def _canonical_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _sha256(value: object) -> str:
    return hashlib.sha256(_canonical_json(value).encode("utf-8")).hexdigest()


def _must_link_supernodes(component: dict[str, Any]) -> tuple[list[tuple[str, ...]], dict[str, int]]:
    member_ids = component.get("memberIds")
    if not isinstance(member_ids, list) or not member_ids:
        raise ValueError("Identity component memberIds are invalid")
    forest = DisjointSet(str(value) for value in member_ids)
    for constraint in component.get("hardConstraints", []):
        if constraint.get("kind") == "MUST_LINK":
            forest.union(str(constraint["leftId"]), str(constraint["rightId"]))
    supernodes = sorted(
        (tuple(sorted(group)) for group in forest.components()),
        key=lambda values: values[0],
    )
    by_member = {
        member_id: index
        for index, members in enumerate(supernodes)
        for member_id in members
    }
    return supernodes, by_member


def _member_summary(member: dict[str, Any], selected_evidence_ids: set[str]) -> dict[str, Any]:
    presences = member.get("presences", [])
    identity_facts = [
        {
            "predicate": row.get("predicate"),
            "statement": row.get("statement"),
            "evidenceBlockIds": [
                block_id for block_id in row.get("evidenceBlockIds", [])
                if block_id in selected_evidence_ids
            ],
        }
        for row in member.get("facts", [])
        if str(row.get("predicate", "")).casefold() in {
            "identity", "identity_reveal", "named_as", "alias", "occupation", "role"
        }
    ]
    return {
        "subjectId": member["subjectId"],
        "surface": member.get("surface"),
        "aliases": member.get("aliases", []),
        "identityAnchors": member.get("identityAnchors", []),
        "sourceCategory": member.get("sourceCategory"),
        "visibilityClass": member.get("visibilityClass", "reference_only"),
        "episodes": sorted({int(row["episode"]) for row in presences if row.get("episode")}),
        "presenceModes": sorted({str(row.get("presenceMode")) for row in presences}),
        "identityFacts": identity_facts,
        "evidenceBlockIds": sorted({
            str(block_id)
            for row in presences
            for block_id in row.get("evidenceBlockIds", [])
            if block_id in selected_evidence_ids
        }),
    }


def _direct_evidence(members: Iterable[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    catalog: dict[str, dict[str, Any]] = {}
    for member in members:
        for row in member.get("evidence", []):
            block_id = str(row.get("blockId") or "")
            raw_text = row.get("rawText")
            if not block_id or not isinstance(raw_text, str):
                continue
            existing = catalog.get(block_id)
            if existing is not None and existing["rawText"] != raw_text:
                raise ValueError(f"Conflicting screenplay evidence text: {block_id}")
            catalog.setdefault(block_id, {
                "blockId": block_id,
                "blockType": row.get("blockType"),
                "speaker": row.get("speaker"),
                "rawText": raw_text,
            })
    return catalog


def _expanded_evidence(
    store: EvidenceStore,
    members: Iterable[dict[str, Any]],
    direct_ids: set[str],
) -> dict[str, dict[str, Any]]:
    terms = sorted({
        str(term).strip()
        for member in members
        for term in [member.get("surface"), *(member.get("aliases") or [])]
        if isinstance(term, str) and len(normalize_surface(term)) >= 2
    }, key=lambda value: (-len(value), value))
    result: dict[str, dict[str, Any]] = {}
    for term in terms:
        for hit in store.search_evidence(term, limit=4):
            block_id = str(hit.get("evidenceId") or "")
            if hit.get("evidenceType") != "block" or not block_id or block_id in direct_ids:
                continue
            result.setdefault(block_id, {
                "blockId": block_id,
                "blockType": None,
                "speaker": None,
                "rawText": str(hit.get("rawText") or ""),
                "matchedTerms": [],
            })["matchedTerms"].append(term)
    for row in result.values():
        row["matchedTerms"] = sorted(set(row["matchedTerms"]))
    return result


def build_identity_decision_prompt(item: dict[str, Any]) -> str:
    payload = _canonical_json(item)
    return f"""你是 Asset Evidence Compiler 的身份 pair 裁决器。只判断下面两个 MUST_LINK supernode 是否表示同一个剧情实体。不要对完整组件分区，不要检索外部资料，只返回 output schema 要求的 JSON。

裁决值：
- SAME：证据足以证明两端为同一身份/同一物理对象/同一空间。
- DIFFERENT：证据足以证明两端是不同实例。
- INSUFFICIENT：现有证据同时容许 SAME 与 DIFFERENT，禁止猜测。

硬规则：
1. 同名、模糊相似或共同类型不能单独证明 SAME。
2. direct/clear_media 与 voice_only/mentioned 都可参与身份链，但后两者不能独立生成资产。
3. 只能引用 evidenceCatalog 中真实存在且直接支持结论的 blockId；不得编造。
4. 如证据不足，必须返回 INSUFFICIENT 和 EVIDENCE_INSUFFICIENT。
5. decisionId 必须原样回传。
6. sourceCategory 是单场初步分类，character 与单人 extra 可以是同一个人；群体与其中的具体成员是不同实体。结合揭露和否定原文判断，不按类别、岗位名或重要性代替身份证据。

IdentityDecisionItem：
{payload}
"""


def _fit_evidence(
    base: dict[str, Any],
    evidence_rows: list[dict[str, Any]],
    *,
    target_bytes: int,
) -> tuple[list[dict[str, Any]], list[str]]:
    selected: list[dict[str, Any]] = []
    omitted: list[str] = []
    for row in evidence_rows:
        candidate = [*selected, row]
        view = {**base, "evidenceCatalog": candidate, "omittedEvidenceBlockIds": []}
        if len(build_identity_decision_prompt(view).encode("utf-8")) <= target_bytes:
            selected = candidate
        else:
            omitted.append(str(row["blockId"]))
    return selected, omitted


def _build_item(
    component: dict[str, Any],
    *,
    decision_key: str,
    left_members: tuple[str, ...],
    right_members: tuple[str, ...],
    edges: list[dict[str, Any]],
    attempt_ordinal: int,
    store: EvidenceStore | None,
) -> IdentityDecisionWorkItem:
    members_by_id = {str(row["subjectId"]): row for row in component.get("members", [])}
    member_ids = (*left_members, *right_members)
    members = [members_by_id[value] for value in member_ids]
    direct = _direct_evidence(members)
    expanded = (
        _expanded_evidence(store, members, set(direct))
        if attempt_ordinal == 1 and store is not None
        else {}
    )
    all_evidence = [direct[key] for key in sorted(direct)] + [
        expanded[key] for key in sorted(expanded)
    ]
    root_decision_id = f"{component['componentId']}:D{decision_key}"
    decision_id = root_decision_id if attempt_ordinal == 0 else f"{root_decision_id}:E1"
    selected_ids = {str(row["blockId"]) for row in all_evidence}
    local_edges = [{
        "edgeId": edge.get("edgeId"),
        "leftId": edge.get("leftId"),
        "rightId": edge.get("rightId"),
        "matchProbability": edge.get("matchProbability"),
        "matchWeight": edge.get("matchWeight"),
        "features": edge.get("features", {}),
    } for edge in edges]
    base = {
        "contract": IDENTITY_DECISION_CONTRACT,
        "decisionId": decision_id,
        "rootDecisionId": root_decision_id,
        "parentComponentId": component["componentId"],
        "attemptOrdinal": attempt_ordinal,
        "leftSupernode": {
            "supernodeId": f"SN-{hashlib.sha256(chr(0).join(left_members).encode()).hexdigest()[:16]}",
            "memberIds": list(left_members),
            "members": [],
        },
        "rightSupernode": {
            "supernodeId": f"SN-{hashlib.sha256(chr(0).join(right_members).encode()).hexdigest()[:16]}",
            "memberIds": list(right_members),
            "members": [],
        },
        "localSignals": {
            "ambiguousEdges": local_edges,
            "evidenceExpansionOrdinal": attempt_ordinal,
        },
        "productionImpact": any(
            row.get("visibilityClass") == "visual_candidate" for row in members
        ),
        "evidenceCatalog": [],
        "omittedEvidenceBlockIds": [],
    }
    selected, omitted = _fit_evidence(
        base, all_evidence, target_bytes=IDENTITY_PROMPT_TARGET_UTF8_BYTES,
    )
    selected_ids = {str(row["blockId"]) for row in selected}
    base["leftSupernode"]["members"] = [
        _member_summary(members_by_id[value], selected_ids) for value in left_members
    ]
    base["rightSupernode"]["members"] = [
        _member_summary(members_by_id[value], selected_ids) for value in right_members
    ]
    base["evidenceCatalog"] = selected
    base["omittedEvidenceBlockIds"] = sorted(set(omitted))
    while (
        base["evidenceCatalog"]
        and len(build_identity_decision_prompt(base).encode("utf-8"))
        > IDENTITY_PROMPT_TARGET_UTF8_BYTES
    ):
        removed = base["evidenceCatalog"].pop()
        base["omittedEvidenceBlockIds"] = sorted({
            *base["omittedEvidenceBlockIds"], str(removed["blockId"]),
        })
        selected_ids = {str(row["blockId"]) for row in base["evidenceCatalog"]}
        base["leftSupernode"]["members"] = [
            _member_summary(members_by_id[value], selected_ids) for value in left_members
        ]
        base["rightSupernode"]["members"] = [
            _member_summary(members_by_id[value], selected_ids) for value in right_members
        ]
    if len(build_identity_decision_prompt(base).encode("utf-8")) > IDENTITY_PROMPT_TARGET_UTF8_BYTES:
        # The closure itself can be large. Preserve every member identity while
        # dropping repeated dossier detail already durable in DuckDB.
        for side in ("leftSupernode", "rightSupernode"):
            base[side]["members"] = [{
                key: member[key]
                for key in ("subjectId", "surface", "visibilityClass")
            } for member in base[side]["members"]]
        base["projectionMode"] = "COMPACT_SUPERNODE_MEMBERS"
    fingerprint_basis = {
        key: value for key, value in base.items()
        if key not in {"decisionId", "rootDecisionId", "parentComponentId", "inputSha256"}
    }
    base["inputSha256"] = _sha256(fingerprint_basis)
    prompt_bytes = len(build_identity_decision_prompt(base).encode("utf-8"))
    if prompt_bytes > IDENTITY_PROMPT_HARD_MAX_UTF8_BYTES:
        raise ValueError(
            f"Identity decision projection exceeds hard limit: {decision_id} {prompt_bytes}"
        )
    return IdentityDecisionWorkItem(
        decision_id=decision_id,
        root_decision_id=root_decision_id,
        parent_component_id=str(component["componentId"]),
        attempt_ordinal=attempt_ordinal,
        prompt_utf8_bytes=prompt_bytes,
        payload=base,
    )


def build_identity_decision_items(
    component: dict[str, Any],
    *,
    store: EvidenceStore | None = None,
    attempt_ordinal: int = 0,
    root_decision_id: str | None = None,
) -> list[IdentityDecisionWorkItem]:
    if attempt_ordinal not in {0, 1}:
        raise ValueError("Identity evidence expansion ordinal must be 0 or 1")
    supernodes, by_member = _must_link_supernodes(component)
    grouped: dict[tuple[int, int], list[dict[str, Any]]] = {}
    for edge in component.get("scoredEdges", []):
        if edge.get("terminalState") != "AMBIGUOUS":
            continue
        pair = tuple(sorted((by_member[str(edge["leftId"])], by_member[str(edge["rightId"])])))
        if pair[0] == pair[1]:
            continue
        grouped.setdefault(pair, []).append(edge)
    result: list[IdentityDecisionWorkItem] = []
    for pair, edges in sorted(grouped.items(), key=lambda row: (
        supernodes[row[0][0]][0], supernodes[row[0][1]][0]
    )):
        raw_key = "\0".join((component["componentId"], *supernodes[pair[0]], "::", *supernodes[pair[1]]))
        decision_key = hashlib.sha256(raw_key.encode("utf-8")).hexdigest()[:16]
        item = _build_item(
            component,
            decision_key=decision_key,
            left_members=supernodes[pair[0]],
            right_members=supernodes[pair[1]],
            edges=edges,
            attempt_ordinal=attempt_ordinal,
            store=store,
        )
        if root_decision_id is None or item.root_decision_id == root_decision_id:
            result.append(item)
    return result


def validate_identity_decision_receipt(
    receipt: dict[str, Any], item: dict[str, Any],
) -> dict[str, Any]:
    if receipt.get("decisionId") != item.get("decisionId"):
        raise ValueError("Identity decisionId does not match its input")
    allowed_ids = {
        str(row.get("blockId")) for row in item.get("evidenceCatalog", [])
        if row.get("blockId")
    }
    evidence_ids = receipt.get("evidenceBlockIds")
    if not isinstance(evidence_ids, list) or len(evidence_ids) != len(set(evidence_ids)):
        raise ValueError("Identity decision evidenceBlockIds are invalid")
    unknown = sorted(set(evidence_ids) - allowed_ids)
    if unknown:
        raise ValueError(f"Identity decision cites unknown evidenceBlockIds: {unknown}")
    decision = receipt.get("decision")
    if decision in {"SAME", "DIFFERENT"} and not evidence_ids:
        raise ValueError("Identity SAME/DIFFERENT requires direct evidence")
    if decision == "INSUFFICIENT" and receipt.get("reasonCode") != "EVIDENCE_INSUFFICIENT":
        raise ValueError("Identity INSUFFICIENT requires EVIDENCE_INSUFFICIENT")
    if decision != "INSUFFICIENT" and receipt.get("reasonCode") == "EVIDENCE_INSUFFICIENT":
        raise ValueError("Identity conclusive decision has insufficient reasonCode")
    return {
        "decision": decision,
        "evidenceCount": len(evidence_ids),
        "attemptOrdinal": int(item.get("attemptOrdinal", 0)),
    }


def aggregate_identity_decisions(
    component: dict[str, Any],
    items: Iterable[dict[str, Any]],
    receipts_by_decision_id: Mapping[str, dict[str, Any]],
) -> IdentityDecisionAggregation:
    by_root: dict[str, list[dict[str, Any]]] = {}
    for item in items:
        if item.get("parentComponentId") != component.get("componentId"):
            raise ValueError("Identity decision belongs to a different parent component")
        by_root.setdefault(str(item["rootDecisionId"]), []).append(item)
    constraints: list[HardConstraint] = []
    unresolved: list[IdentityUnresolvedDecision] = []
    for root_id, attempts in sorted(by_root.items()):
        selected = max(attempts, key=lambda row: int(row.get("attemptOrdinal", 0)))
        receipt = receipts_by_decision_id.get(str(selected["decisionId"]))
        if receipt is None:
            raise ValueError(f"Missing Identity decision receipt: {selected['decisionId']}")
        validate_identity_decision_receipt(receipt, selected)
        left_members = tuple(str(value) for value in selected["leftSupernode"]["memberIds"])
        right_members = tuple(str(value) for value in selected["rightSupernode"]["memberIds"])
        left_id, right_id = left_members[0], right_members[0]
        evidence_ids = tuple(sorted(str(value) for value in receipt["evidenceBlockIds"]))
        if receipt["decision"] in {"SAME", "DIFFERENT"}:
            constraints.append(HardConstraint(
                left_id=left_id,
                right_id=right_id,
                kind=(ConstraintKind.MUST_LINK if receipt["decision"] == "SAME" else ConstraintKind.CANNOT_LINK),
                reason=f"Identity Agent pair decision: {receipt['reasonCode']}",
                evidence_block_ids=evidence_ids,
            ))
            continue
        if not bool(selected.get("productionImpact")):
            continue
        unresolved.append(IdentityUnresolvedDecision(
            parent_component_id=str(component["componentId"]),
            decision_id=root_id,
            edge_id=root_id,
            left_id=left_id,
            right_id=right_id,
            relation="证据不足；SAME 与 DIFFERENT 都会改变实际可视资产归属",
            evidence_block_ids=evidence_ids,
            member_ids=tuple(sorted((*left_members, *right_members))),
        ))
    # Global hard decisions can make an Agent INSUFFICIENT pair unique through
    # transitive closure. Such a pair is not a human decision.
    all_members = [str(value) for value in component.get("memberIds", [])]
    forest = DisjointSet(all_members)
    all_constraints = [
        HardConstraint(
            left_id=str(row["leftId"]), right_id=str(row["rightId"]),
            kind=ConstraintKind(str(row["kind"])), reason=str(row.get("reason") or ""),
            evidence_block_ids=tuple(row.get("evidenceBlockIds", [])),
        )
        for row in component.get("hardConstraints", [])
    ] + constraints
    for constraint in all_constraints:
        if constraint.kind == ConstraintKind.MUST_LINK:
            forest.union(constraint.left_id, constraint.right_id)
    cannot_roots = {
        tuple(sorted((forest.find(row.left_id), forest.find(row.right_id))))
        for row in all_constraints if row.kind == ConstraintKind.CANNOT_LINK
    }
    unresolved = [
        row for row in unresolved
        if forest.find(row.left_id) != forest.find(row.right_id)
        and tuple(sorted((forest.find(row.left_id), forest.find(row.right_id)))) not in cannot_roots
    ]
    return IdentityDecisionAggregation(
        parent_component_id=str(component["componentId"]),
        constraints=tuple(constraints),
        unresolved_decisions=tuple(unresolved),
    )


__all__ = [
    "IDENTITY_DECISION_CONTRACT", "IDENTITY_PROMPT_TARGET_UTF8_BYTES",
    "IDENTITY_PROMPT_HARD_MAX_UTF8_BYTES", "MAX_EVIDENCE_EXPANSIONS",
    "IdentityDecisionAggregation", "IdentityDecisionWorkItem",
    "IdentityUnresolvedDecision", "aggregate_identity_decisions",
    "build_identity_decision_items", "build_identity_decision_prompt",
    "validate_identity_decision_receipt",
]
