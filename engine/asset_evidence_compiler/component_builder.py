from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import networkx as nx

from .contracts import ConstraintKind, HardConstraint, PairTerminalState
from .normalization import normalize_surface
from .scoring import LOCAL_PAIR_MODEL_VERSION
from .store import EvidenceStore


_IGNORED_RELATED_SUFFIXES = {
    "东西", "物品", "记录", "文件", "装置", "人员", "男人",
}
_OBJECT_FAMILY_SUFFIXES = {
    "镜片", "碎片", "钥匙", "账册", "账页", "印章", "徽章",
    "灯芯", "制服", "面具", "斗篷", "围巾", "证书", "档案",
}
_GENERIC_CONTAINMENT_TERMS = {
    "人", "男人", "女人", "老人", "孩子", "人员", "群体",
    "东西", "物品", "守卫", "钥匙", "账页", "账册", "镜片",
    "房间", "建筑", "记录", "文件", "装置",
}
_EXPLICIT_IDENTITY_PREDICATES = {"same_as", "same_identity_as"}
_EXPLICIT_IDENTITY_REASON = "剧本显式关系声明两个主体为同一实体"
_LOCAL_IDENTITY_REASON = "确定性非泛称同名或身份锚点"


@dataclass(frozen=True, slots=True)
class ComponentBuildReport:
    component_count: int
    ambiguous_edge_count: int
    auto_same_edge_count: int
    related_candidate_edge_count: int
    hard_must_count: int
    hard_cannot_count: int
    component_sizes: tuple[int, ...]
    component_edge_counts: tuple[int, ...]


def _constraint_id(left_id: str, right_id: str, kind: str) -> str:
    payload = "\0".join(sorted([left_id, right_id]) + [kind])
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:24]


def _is_related_object_pair(domain: str, features: dict[str, Any]) -> bool:
    if domain != "object":
        return False
    suffix_length = int(features.get("common_suffix_length", 0))
    if suffix_length < 2:
        return False
    right_surface = str(features.get("normalized_surface_right", ""))
    common_suffix = right_surface[-suffix_length:]
    type_suffix = right_surface[-2:]
    if common_suffix in _IGNORED_RELATED_SUFFIXES:
        return False
    # A shared production noun is enough to establish a semantic family edge.
    # It is deliberately RELATED_ONLY, never SAME. For other nouns require a
    # much stronger whole-string containment signal.
    return (
        type_suffix in _OBJECT_FAMILY_SUFFIXES
        or float(features.get("rapidfuzz_partial_ratio", 0)) >= 0.75
    )


def _is_containment_identity_candidate(
    domain: str,
    features: dict[str, Any],
) -> bool:
    if domain not in {"actor", "object", "place"}:
        return False
    left = str(features.get("normalized_surface_left", ""))
    right = str(features.get("normalized_surface_right", ""))
    shorter = min((left, right), key=len)
    if len(shorter) < 2 or shorter in _GENERIC_CONTAINMENT_TERMS:
        return False
    literal_containment = (
        shorter in max((left, right), key=len)
        and float(features.get("rapidfuzz_partial_ratio", 0)) >= 0.999
    )
    if domain == "place":
        # “潮汐档案库”与“潮汐档案库·封存走廊”是空间层级，
        # 不是同一场景实体的简称关系。
        return False
    if domain == "actor":
        # The compiler intentionally emits both the visible group system and
        # numbered bodies.  A system label followed by 甲/乙/丙 is member_of,
        # not an identity ambiguity.  Other descriptive actor containment
        # (e.g. “码头工人” -> “调整信号板的码头工人”) still deserves review.
        longer = max((left, right), key=len)
        if literal_containment and longer == f"{shorter}{longer[-1]}" and longer[-1] in {
            "甲", "乙", "丙", "丁",
        }:
            return False
        return literal_containment
    shared_object_family = any(
        left.endswith(suffix) and right.endswith(suffix)
        for suffix in _OBJECT_FAMILY_SUFFIXES
    )
    # Chinese production nouns are often shortened by dropping interior
    # modifiers: “蓝色镜片碎片” -> “蓝片”, or
    # “黄铜十三号钥匙” -> “黄铜钥匙”.  They are not literal
    # substrings, but a shared concrete prefix/head plus moderate fuzzy
    # similarity is enough to ask SAME-vs-RELATED, never enough to auto-merge.
    abbreviated_object = (
        domain == "object"
        and left[0] == right[0]
        and left[-1] == right[-1]
        and min(len(left), len(right)) <= 6
        and float(features.get("rapidfuzz_wratio", 0)) >= 0.60
    )
    # Literal containment alone is far too broad for objects: “舞台” is a
    # substring of “白色舞台杂工服”, and “后门” of “后台门”.  Require a shared
    # concrete production head; the special abbreviation rule below covers
    # “蓝片”/“蓝色镜片碎片” and similar modifier-dropping shorthand.
    return (literal_containment and shared_object_family) or abbreviated_object


def derive_covisible_actor_constraints(store: EvidenceStore) -> list[HardConstraint]:
    store.connection.execute(
        "DELETE FROM hard_constraints WHERE reason IN (?, ?, ?, ?)",
        [
            "同一场中作为两个独立可见行动主体出现",
            "同一证据块中作为两个独立可见行动主体出现",
            "排除项恢复记录与原观察引用同一可见主体和同一原文块",
            _EXPLICIT_IDENTITY_REASON,
        ],
    )
    explicit_rows = store.connection.execute(
        """
        SELECT r.source_subject_id, r.target_subject_id, r.evidence_block_ids
        FROM relations r
        JOIN local_subjects l ON l.subject_id = r.source_subject_id
        JOIN local_subjects t ON t.subject_id = r.target_subject_id
        WHERE r.predicate IN (SELECT unnest(?))
          AND l.domain = 'actor'
          AND t.domain = 'actor'
          AND r.source_subject_id <> r.target_subject_id
        ORDER BY r.source_subject_id, r.target_subject_id
        """,
        [sorted(_EXPLICIT_IDENTITY_PREDICATES)],
    ).fetchall()
    explicit_graph = nx.Graph()
    explicit_evidence: dict[tuple[str, str], set[str]] = {}
    for left_id, right_id, evidence_ids in explicit_rows:
        explicit_graph.add_edge(left_id, right_id)
        pair = tuple(sorted((left_id, right_id)))
        explicit_evidence.setdefault(pair, set()).update(evidence_ids or [])
    explicit_component_by_subject: dict[str, int] = {}
    for component_index, members in enumerate(nx.connected_components(explicit_graph), 1):
        for member in members:
            explicit_component_by_subject[member] = component_index
    rows = store.connection.execute(
        """
        WITH visible AS (
            SELECT DISTINCT
                s.subject_id,
                a.scene_id,
                a.evidence_block_ids
            FROM local_subjects s
            JOIN appearances a ON a.subject_id = s.subject_id
            WHERE s.domain = 'actor'
              AND a.presence_mode IN ('direct', 'clear_media')
        )
        SELECT
            l.subject_id,
            r.subject_id,
            list_distinct(list_concat(l.evidence_block_ids, r.evidence_block_ids)),
            ls.packet_id,
            rs.packet_id,
            ls.surface,
            rs.surface,
            l.evidence_block_ids,
            r.evidence_block_ids,
            ls.source_category,
            rs.source_category
        FROM visible l
        JOIN visible r
          ON l.scene_id = r.scene_id
         AND l.subject_id < r.subject_id
        JOIN local_subjects ls ON ls.subject_id = l.subject_id
        JOIN local_subjects rs ON rs.subject_id = r.subject_id
        ORDER BY l.subject_id, r.subject_id
        """
    ).fetchall()
    constraints: list[HardConstraint] = []
    for row in rows:
        left_evidence = set(row[7] or [])
        right_evidence = set(row[8] or [])
        left_surface = normalize_surface(row[5])
        right_surface = normalize_surface(row[6])
        evidence_overlap = left_evidence & right_evidence
        recovery_duplicate = (
            (str(row[3]).startswith("RECOVERY:") or str(row[4]).startswith("RECOVERY:"))
            and bool(evidence_overlap)
            and row[9] == row[10]
            and (
                left_surface in right_surface
                or right_surface in left_surface
            )
        )
        explicitly_same = (
            explicit_component_by_subject.get(row[0]) is not None
            and explicit_component_by_subject.get(row[0])
            == explicit_component_by_subject.get(row[1])
        )
        # Sharing a scene is not co-visibility: the same character can be
        # referred to under a different description several beats later.  A
        # hard CANNOT requires evidence that both bodies are present in the
        # same screenplay block (or an explicit identity/recovery override).
        if not (recovery_duplicate or explicitly_same or evidence_overlap):
            continue
        constraints.append(HardConstraint(
            left_id=row[0],
            right_id=row[1],
            kind=(
                ConstraintKind.MUST_LINK
                if recovery_duplicate or explicitly_same
                else ConstraintKind.CANNOT_LINK
            ),
            reason=(
                (
                    "排除项恢复记录与原观察引用同一可见主体和同一原文块"
                    if recovery_duplicate
                    else _EXPLICIT_IDENTITY_REASON
                )
                if recovery_duplicate or explicitly_same
                else "同一证据块中作为两个独立可见行动主体出现"
            ),
            evidence_block_ids=tuple(sorted(
                explicit_evidence.get(tuple(sorted((row[0], row[1]))), set())
                or set(row[2] or [])
            )),
        ))
    constrained_pairs = {
        tuple(sorted((constraint.left_id, constraint.right_id)))
        for constraint in constraints
    }
    for left_id, right_id, evidence_ids in explicit_rows:
        pair = tuple(sorted((left_id, right_id)))
        if pair in constrained_pairs:
            continue
        constraints.append(HardConstraint(
            left_id=pair[0],
            right_id=pair[1],
            kind=ConstraintKind.MUST_LINK,
            reason=_EXPLICIT_IDENTITY_REASON,
            evidence_block_ids=tuple(sorted(evidence_ids or [])),
        ))
        constrained_pairs.add(pair)
    for constraint in constraints:
        store.connection.execute(
            "INSERT OR REPLACE INTO hard_constraints "
            "(constraint_id, left_id, right_id, kind, reason, evidence_block_ids) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            [
                _constraint_id(
                    constraint.left_id,
                    constraint.right_id,
                    constraint.kind.value,
                ),
                constraint.left_id,
                constraint.right_id,
                constraint.kind.value,
                constraint.reason,
                list(constraint.evidence_block_ids),
            ],
        )
    return constraints


def _member_documents(
    store: EvidenceStore,
    subject_ids: list[str],
) -> dict[str, dict[str, Any]]:
    """Build all component dossiers with a fixed number of DB scans."""

    ordered_ids = list(dict.fromkeys(str(value) for value in subject_ids))
    if not ordered_ids:
        return {}
    placeholders = ", ".join("?" for _ in ordered_ids)
    connection = store.connection
    subject_rows = connection.execute(
        f"""
        SELECT subject_id, packet_id, episode, scene_id, domain, surface,
               aliases, identity_anchors, relation_anchors,
               evidence_block_ids, source_category
        FROM local_subjects
        WHERE subject_id IN ({placeholders})
        ORDER BY subject_id
        """,
        ordered_ids,
    ).fetchall()
    subjects = {str(row[0]): row[1:] for row in subject_rows}
    if set(subjects) != set(ordered_ids):
        raise ValueError(
            f"Resolution component contains unknown subjects: "
            f"{sorted(set(ordered_ids) - set(subjects))}"
        )

    presences: dict[str, list[Any]] = {value: [] for value in ordered_ids}
    for row in connection.execute(
        f"""
        SELECT subject_id, appearance_id, episode, scene_id, presence_mode,
               requires_independent_reference, production_reason,
               visual_facts, evidence_block_ids
        FROM appearances
        WHERE subject_id IN ({placeholders})
        ORDER BY subject_id, order_in_episode
        """,
        ordered_ids,
    ).fetchall():
        presences[str(row[0])].append(row[1:])

    facts: dict[str, list[Any]] = {value: [] for value in ordered_ids}
    for row in connection.execute(
        f"""
        SELECT subject_id, fact_kind, predicate, statement, evidence_block_ids
        FROM facts
        WHERE subject_id IN ({placeholders})
        ORDER BY subject_id, fact_id
        """,
        ordered_ids,
    ).fetchall():
        facts[str(row[0])].append(row[1:])

    requested = set(ordered_ids)
    relations: dict[str, list[Any]] = {value: [] for value in ordered_ids}
    relation_rows = connection.execute(
        f"""
        SELECT r.source_subject_id, r.target_subject_id, r.predicate,
               r.statement, r.evidence_block_ids,
               source.surface, target.surface
        FROM relations r
        JOIN local_subjects source ON source.subject_id = r.source_subject_id
        JOIN local_subjects target ON target.subject_id = r.target_subject_id
        WHERE r.source_subject_id IN ({placeholders})
           OR r.target_subject_id IN ({placeholders})
        ORDER BY r.relation_id
        """,
        [*ordered_ids, *ordered_ids],
    ).fetchall()
    for source_id, target_id, predicate, statement, evidence_ids, source_surface, target_surface in relation_rows:
        source_key = str(source_id)
        target_key = str(target_id)
        if source_key in requested:
            relations[source_key].append((
                predicate, statement, evidence_ids, target_id, target_surface,
            ))
        if target_key in requested and target_key != source_key:
            relations[target_key].append((
                predicate, statement, evidence_ids, source_id, source_surface,
            ))

    evidence_ids_by_subject: dict[str, set[str]] = {
        value: set(subjects[value][8] or []) for value in ordered_ids
    }
    for subject_id in ordered_ids:
        for presence in presences[subject_id]:
            evidence_ids_by_subject[subject_id].update(presence[7] or [])
        for fact in facts[subject_id]:
            evidence_ids_by_subject[subject_id].update(fact[3] or [])
        for relation in relations[subject_id]:
            evidence_ids_by_subject[subject_id].update(relation[2] or [])
    all_evidence_ids = sorted({
        evidence_id
        for values in evidence_ids_by_subject.values()
        for evidence_id in values
    })
    evidence_by_id: dict[str, Any] = {}
    if all_evidence_ids:
        evidence_placeholders = ", ".join("?" for _ in all_evidence_ids)
        evidence_by_id = {
            str(row[0]): row
            for row in connection.execute(
                f"""
                SELECT block_id, block_type, speaker, raw_text
                FROM blocks
                WHERE block_id IN ({evidence_placeholders})
                ORDER BY block_id
                """,
                all_evidence_ids,
            ).fetchall()
        }

    documents: dict[str, dict[str, Any]] = {}
    for subject_id in ordered_ids:
        subject = subjects[subject_id]
        subject_presences = presences[subject_id]
        subject_facts = facts[subject_id]
        subject_relations = relations[subject_id]
        evidence_rows = [
            evidence_by_id[evidence_id]
            for evidence_id in sorted(evidence_ids_by_subject[subject_id])
            if evidence_id in evidence_by_id
        ]
        documents[subject_id] = {
            "subjectId": subject_id,
            "packetId": subject[0],
            "episode": int(subject[1]),
            "sceneId": subject[2],
            "domain": subject[3],
            "surface": subject[4],
            "aliases": subject[5] or [],
            "identityAnchors": subject[6] or [],
            "relationAnchors": subject[7] or [],
            "sourceCategory": subject[9],
            "presences": [{
                "appearanceId": row[0], "episode": int(row[1]),
                "sceneId": row[2], "presenceMode": row[3],
                "requiresIndependentReference": bool(row[4]),
                "productionReason": row[5], "visualFacts": row[6] or [],
                "evidenceBlockIds": row[7] or [],
            } for row in subject_presences],
            "facts": [{
                "kind": row[0], "predicate": row[1], "statement": row[2],
                "evidenceBlockIds": row[3] or [],
            } for row in subject_facts],
            "relations": [{
                "predicate": row[0], "statement": row[1],
                "evidenceBlockIds": row[2] or [],
                "otherSubjectId": row[3], "otherSurface": row[4],
            } for row in subject_relations],
            "evidence": [{
                "blockId": row[0], "blockType": row[1],
                "speaker": row[2], "rawText": row[3],
            } for row in evidence_rows],
        }
    return documents


def _member_document(store: EvidenceStore, subject_id: str) -> dict[str, Any]:
    """Compatibility adapter for focused callers and legacy tests."""

    return _member_documents(store, [subject_id])[subject_id]


def _retrieved_component_evidence(
    store: EvidenceStore,
    members: list[dict[str, Any]],
    *,
    per_term_limit: int = 8,
) -> list[dict[str, Any]]:
    """Retrieve corroborating screenplay blocks without changing graph edges.

    This is deliberately evidence expansion, not candidate generation: every
    component member was already selected by exhaustive pair scoring or a
    RELATED_ONLY edge. FTS may give the adjudicator more context, but a hit can
    never create SAME by itself.
    """

    generic_terms = {
        "男人", "女人", "老人", "孩子", "人员", "东西", "物品",
        "守卫", "钥匙", "账页", "账册", "镜片", "房间", "建筑",
    }
    direct_ids = {
        evidence["blockId"]
        for member in members
        for evidence in member["evidence"]
    }
    terms: set[str] = set()
    family_term_counts: dict[str, int] = {}
    for member in members:
        for term in [member["surface"], *member["aliases"]]:
            normalized = term.strip()
            if normalized and normalized not in generic_terms:
                terms.add(normalized)
        if member["domain"] == "object":
            normalized_surface = normalize_surface(member["surface"])
            type_suffix = normalized_surface[-2:]
            if type_suffix in _OBJECT_FAMILY_SUFFIXES:
                family_term_counts[type_suffix] = family_term_counts.get(type_suffix, 0) + 1
    family_terms = {
        term for term, count in family_term_counts.items() if count >= 2
    }
    terms.update(family_terms)

    retrieved: dict[str, dict[str, Any]] = {}
    for term in sorted(terms, key=lambda value: (-len(value), value)):
        limit = 64 if term in family_terms else per_term_limit
        for hit in store.search_evidence(term, limit=limit):
            if hit["evidenceType"] != "block" or hit["evidenceId"] in direct_ids:
                continue
            row = retrieved.setdefault(
                hit["evidenceId"],
                {
                    "blockId": hit["evidenceId"],
                    "rawText": hit["rawText"],
                    "matchedTerms": [],
                },
            )
            row["matchedTerms"].append(term)
    return [
        {
            **row,
            "matchedTerms": sorted(set(row["matchedTerms"])),
        }
        for _, row in sorted(retrieved.items())
    ]


def build_resolution_components(
    store: EvidenceStore,
    *,
    model_version: str = LOCAL_PAIR_MODEL_VERSION,
) -> tuple[list[dict[str, Any]], ComponentBuildReport]:
    constraints = derive_covisible_actor_constraints(store)
    # Filter the dense matrix inside DuckDB before crossing into Python.  The
    # predicate is an exact superset of the local RELATED/containment rules:
    # Python still performs the authoritative semantic check below, but the
    # overwhelmingly common AUTO_DIFFERENT rows and their JSON documents never
    # leave the columnar store.
    typed_rows = store.connection.execute(
        """
        WITH candidate_scores AS (
            SELECT s.left_id, s.right_id, s.match_probability,
                   s.match_weight, s.terminal_state, v.domain
            FROM pair_scores s
            JOIN pair_features_v4 v
              ON v.left_id = s.left_id AND v.right_id = s.right_id
             AND v.model_input_version = 'aec-pair-v1'
            WHERE s.model_version = ?
              AND (
                  s.terminal_state IN ('AUTO_SAME', 'AMBIGUOUS')
                  OR (
                      v.domain = 'object'
                      AND (
                          v.common_suffix_length >= 2
                          OR v.rapidfuzz_wratio >= 0.60
                      )
                  )
                  OR (
                      v.domain = 'actor'
                      AND v.rapidfuzz_partial_ratio >= 0.999
                  )
              )
        )
        SELECT c.left_id, c.right_id, c.match_probability, c.match_weight,
               c.terminal_state, c.domain, left_subject.surface,
               right_subject.surface, v.exact_surface, v.alias_overlap,
               v.identity_anchor_overlap, v.relation_anchor_overlap,
               v.rapidfuzz_ratio, v.rapidfuzz_wratio,
               v.rapidfuzz_partial_ratio, v.jaro_winkler,
               v.common_suffix_length, v.same_scene, v.episode_distance
        FROM candidate_scores c
        JOIN pair_features_v4 v
          ON v.left_id = c.left_id AND v.right_id = c.right_id
         AND v.model_input_version = 'aec-pair-v1'
        JOIN local_subjects left_subject ON left_subject.subject_id = c.left_id
        JOIN local_subjects right_subject ON right_subject.subject_id = c.right_id
        ORDER BY c.left_id, c.right_id
        """,
        [model_version],
    ).fetchall()
    score_rows = [
        (
            row[0], row[1], row[2], row[3], row[4], row[5],
            {
                "left_id": str(row[0]),
                "right_id": str(row[1]),
                "domain": str(row[5]),
                "normalized_surface_left": normalize_surface(str(row[6])),
                "normalized_surface_right": normalize_surface(str(row[7])),
                "exact_surface": bool(row[8]),
                "alias_overlap": int(row[9]),
                "identity_anchor_overlap": int(row[10]),
                "relation_anchor_overlap": int(row[11]),
                "rapidfuzz_ratio": float(row[12]),
                "rapidfuzz_wratio": float(row[13]),
                "rapidfuzz_partial_ratio": float(row[14]),
                "jaro_winkler": float(row[15]),
                "common_suffix_length": int(row[16]),
                "same_scene": bool(row[17]),
                "episode_distance": int(row[18]),
            },
        )
        for row in typed_rows
    ]
    score_count, typed_score_count = store.connection.execute(
        """
        SELECT count(*), count(v.left_id)
        FROM pair_scores s
        LEFT JOIN pair_features_v4 v
          ON v.left_id = s.left_id AND v.right_id = s.right_id
         AND v.model_input_version = 'aec-pair-v1'
        WHERE s.model_version = ?
        """,
        [model_version],
    ).fetchone()
    if int(typed_score_count) != int(score_count):
        # Read-only compatibility for a pre-V4 run. New runs are sealed against
        # this condition by ``verify_dense_pair_feature_coverage``.
        legacy_rows = store.connection.execute(
            """
            SELECT s.left_id, s.right_id, s.match_probability, s.match_weight,
                   s.terminal_state, f.domain, f.features
            FROM pair_scores s
            JOIN pair_features f
              ON f.left_id = s.left_id AND f.right_id = s.right_id
             AND f.model_input_version = 'aec-pair-v1'
            WHERE s.model_version = ?
            ORDER BY s.left_id, s.right_id
            """,
            [model_version],
        ).fetchall()
        score_rows = [
            (
                left_id, right_id, probability, weight, state, domain,
                json.loads(raw_features)
                if isinstance(raw_features, str) else raw_features,
            )
            for (
                left_id, right_id, probability, weight, state, domain,
                raw_features,
            ) in legacy_rows
        ]
    constrained_pairs = {
        tuple(sorted((constraint.left_id, constraint.right_id))): constraint.kind
        for constraint in constraints
    }
    # AUTO_SAME is emitted only by deterministic non-generic exact-name/identity
    # rules. Promote it to a transitive must-link so a long reveal chain is not
    # broken by unrelated negative pairs. A co-visible CANNOT remains
    # authoritative and is never overwritten here.
    for left_id, right_id, _, _, state, _, _ in score_rows:
        pair = tuple(sorted((str(left_id), str(right_id))))
        if (
            state == PairTerminalState.AUTO_SAME.value
            and pair not in constrained_pairs
        ):
            constraint = HardConstraint(
                left_id=pair[0], right_id=pair[1], kind=ConstraintKind.MUST_LINK,
                reason=_LOCAL_IDENTITY_REASON, evidence_block_ids=(),
            )
            constraints.append(constraint)
            constrained_pairs[pair] = constraint.kind
            store.connection.execute(
                "INSERT OR REPLACE INTO hard_constraints "
                "(constraint_id, left_id, right_id, kind, reason, evidence_block_ids) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                [
                    _constraint_id(pair[0], pair[1], constraint.kind.value),
                    pair[0], pair[1], constraint.kind.value,
                    constraint.reason, [],
                ],
            )
    graph = nx.Graph()
    included_score_rows = []
    for left_id, right_id, probability, weight, state, domain, features in score_rows:
        related_candidate = _is_related_object_pair(domain, features)
        containment_candidate = _is_containment_identity_candidate(domain, features)
        if (
            state not in {"AUTO_SAME", "AMBIGUOUS"}
            and not related_candidate
            and not containment_candidate
        ):
            continue
        if containment_candidate and state == "AUTO_DIFFERENT":
            # Strong surface containment is exactly where local string rules
            # cannot decide SAME versus RELATED: “蓝片” may be the later short
            # name of “蓝色镜片碎片”, while “零点镜片” can be the
            # assembled whole.  Admit the pair to one bounded adjudication
            # component; never hard-seal it as DIFFERENT before evidence review.
            effective_state = PairTerminalState.AMBIGUOUS.value
        elif related_candidate and state == "AUTO_DIFFERENT":
            effective_state = "RELATED_ONLY"
        else:
            effective_state = state
        included_score_rows.append(
            (left_id, right_id, probability, weight, effective_state, features)
        )
        graph.add_edge(
            left_id,
            right_id,
            probability=float(probability),
            weight=float(weight),
            state=effective_state,
            features=features,
        )
    for constraint in constraints:
        if constraint.kind != ConstraintKind.MUST_LINK:
            continue
        graph.add_edge(
            constraint.left_id,
            constraint.right_id,
            probability=1.0,
            weight=1_000_000.0,
            state=PairTerminalState.AUTO_SAME.value,
            features={
                "hard_constraint": constraint.kind.value,
                "reason": constraint.reason,
            },
        )
    member_documents_by_id = _member_documents(store, sorted(graph.nodes))
    components: list[dict[str, Any]] = []
    for ordinal, member_ids in enumerate(
        sorted(nx.connected_components(graph), key=lambda values: sorted(values)),
        1,
    ):
        member_set = set(member_ids)
        edges = []
        for left_id, right_id, edge in graph.subgraph(member_set).edges(data=True):
            normalized_left, normalized_right = sorted((left_id, right_id))
            edges.append(
                {
                    "edgeId": f"{normalized_left}::{normalized_right}",
                    "leftId": normalized_left,
                    "rightId": normalized_right,
                    "terminalState": edge["state"],
                    "matchProbability": edge["probability"],
                    "matchWeight": edge["weight"],
                    "features": edge["features"],
                }
            )
        component_constraints = [
            constraint
            for constraint in constraints
            if constraint.left_id in member_set and constraint.right_id in member_set
        ]
        member_documents = [
            member_documents_by_id[subject_id]
            for subject_id in sorted(member_set)
        ]
        components.append(
            {
                "schemaVersion": 1,
                "componentId": f"RC-{ordinal:04d}",
                "modelVersion": model_version,
                "memberIds": sorted(member_set),
                "members": member_documents,
                "retrievedEvidence": _retrieved_component_evidence(
                    store,
                    member_documents,
                ),
                "scoredEdges": sorted(edges, key=lambda row: row["edgeId"]),
                "hardConstraints": sorted([
                    {
                        "leftId": min(constraint.left_id, constraint.right_id),
                        "rightId": max(constraint.left_id, constraint.right_id),
                        "kind": constraint.kind.value,
                        "reason": constraint.reason,
                        "evidenceBlockIds": sorted(constraint.evidence_block_ids),
                    }
                    for constraint in component_constraints
                ], key=lambda row: (row["leftId"], row["rightId"], row["kind"], row["reason"])),
            }
        )
    return components, ComponentBuildReport(
        component_count=len(components),
        ambiguous_edge_count=sum(1 for row in included_score_rows if row[4] == PairTerminalState.AMBIGUOUS.value),
        auto_same_edge_count=sum(1 for row in included_score_rows if row[4] == PairTerminalState.AUTO_SAME.value),
        related_candidate_edge_count=sum(1 for row in included_score_rows if row[4] == PairTerminalState.RELATED_ONLY.value),
        hard_must_count=sum(
            1 for constraint in constraints
            if constraint.kind == ConstraintKind.MUST_LINK
        ),
        hard_cannot_count=sum(
            1 for constraint in constraints
            if constraint.kind == ConstraintKind.CANNOT_LINK
        ),
        component_sizes=tuple(len(component["memberIds"]) for component in components),
        component_edge_counts=tuple(len(component["scoredEdges"]) for component in components),
    )


def component_requires_agent(component: dict[str, Any]) -> bool:
    """Whether a resolution component contains an actual identity ambiguity.

    ``RELATED_ONLY`` is deliberately not an identity question.  It means the
    deterministic scorer found an object-family/containment relationship while
    retaining a DIFFERENT entity partition.  Sending those cases to an Agent
    wastes a call and, worse, lets a settled terminal relation regress into a
    speculative identity merge.
    """

    return any(
        edge.get("terminalState") == PairTerminalState.AMBIGUOUS.value
        for edge in component.get("scoredEdges", [])
    )


def write_resolution_components(
    output_directory: str | Path,
    components: list[dict[str, Any]],
) -> None:
    root = Path(output_directory)
    root.mkdir(parents=True, exist_ok=True)
    for component in components:
        (root / f"{component['componentId']}.json").write_text(
            json.dumps(component, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
