from __future__ import annotations

import json
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from time import perf_counter
from typing import Any, Callable

from .cache_layout import AssetEnginePaths
from .component_builder import build_resolution_components, component_requires_agent
from .entity_materialization import materialize_entities
from .identity_decision import (
    IDENTITY_PROMPT_HARD_MAX_UTF8_BYTES,
    IDENTITY_PROMPT_TARGET_UTF8_BYTES,
    aggregate_identity_decisions,
    build_identity_decision_items,
    build_identity_decision_prompt,
    validate_identity_decision_receipt,
)
from .identity_sharding import IdentityShard
from .scoring import score_all_pairs
from .stage_repository import (
    canonical_json,
    put_stage_item,
    stage_descriptors,
    stage_items,
    value_sha256,
)
from .store import EvidenceStore


_TERMINAL_PAIR_STATES = {"SAME", "DIFFERENT", "RELATED", "HUMAN"}


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def identity_shard_plan_payload(
    component: dict[str, Any], shards: list[IdentityShard],
) -> dict[str, Any]:
    """Keep legacy shard checkpoints readable while v5 uses pair decisions."""

    return {
        "parentComponent": component,
        "shards": [json.loads(canonical_json(asdict(shard))) for shard in shards],
    }


def restore_identity_shard_plan(value: object) -> tuple[dict[str, Any], list[IdentityShard]]:
    if not isinstance(value, dict):
        raise ValueError("Identity shard plan is malformed")
    parent = value.get("parentComponent")
    raw_shards = value.get("shards")
    if not isinstance(parent, dict) or not isinstance(raw_shards, list) or not raw_shards:
        raise ValueError("Identity shard plan has no parent component or shards")
    parent_component_id = parent.get("componentId")
    if not isinstance(parent_component_id, str) or not parent_component_id:
        raise ValueError("Identity shard plan parent componentId is malformed")
    shards: list[IdentityShard] = []
    for raw_shard in raw_shards:
        if not isinstance(raw_shard, dict):
            raise ValueError("Identity shard plan contains a malformed shard")
        member_ids = raw_shard.get("member_ids")
        edge_ids = raw_shard.get("owned_ambiguous_edge_ids")
        shard_component = raw_shard.get("component")
        if (
            raw_shard.get("parent_component_id") != parent_component_id
            or not isinstance(raw_shard.get("shard_id"), str)
            or not isinstance(member_ids, list)
            or not all(isinstance(row, str) and row for row in member_ids)
            or not isinstance(edge_ids, list)
            or not all(isinstance(row, str) and row for row in edge_ids)
            or not isinstance(raw_shard.get("prompt_utf8_bytes"), int)
            or not isinstance(shard_component, dict)
        ):
            raise ValueError("Identity shard plan contains invalid shard fields")
        shards.append(IdentityShard(
            parent_component_id=parent_component_id,
            shard_id=raw_shard["shard_id"],
            member_ids=tuple(member_ids),
            owned_ambiguous_edge_ids=tuple(edge_ids),
            prompt_utf8_bytes=raw_shard["prompt_utf8_bytes"],
            component=shard_component,
        ))
    return parent, shards


def _input_attribution(
    store: EvidenceStore,
    *,
    components: list[dict[str, Any]],
    decision_items: list[Any],
    scoring: dict[str, Any],
    component_report: dict[str, Any],
) -> dict[str, Any]:
    """Attribute Identity input growth before any SDK call is made."""

    visibility_rows = store.connection.execute(
        """
        SELECT
          CASE WHEN EXISTS (
            SELECT 1 FROM appearances a
            WHERE a.subject_id = s.subject_id
              AND a.presence_mode IN ('direct', 'clear_media')
          ) THEN 'visual_candidate' ELSE 'reference_only' END AS visibility_class,
          count(*)
        FROM local_subjects s
        GROUP BY visibility_class
        ORDER BY visibility_class
        """
    ).fetchall()
    reason_rows = store.connection.execute(
        "SELECT kind, reason, count(*) FROM hard_constraints "
        "GROUP BY kind, reason ORDER BY kind, reason"
    ).fetchall()
    prompt_bytes = sorted(
        len(build_identity_decision_prompt(item.payload).encode("utf-8"))
        for item in decision_items
    )

    def percentile(values: list[int], fraction: float) -> int:
        if not values:
            return 0
        index = min(len(values) - 1, max(0, int((len(values) - 1) * fraction + 0.5)))
        return values[index]

    source_bytes = {
        "memberMetadata": 0,
        "directEvidence": 0,
        "factsRelations": 0,
        "retrieval": 0,
        "constraintsAndSignals": 0,
        "promptInstructions": 0,
    }
    term_bytes: dict[str, int] = {}
    connector_counts: dict[str, int] = {}
    for item in decision_items:
        payload = item.payload
        supernodes = [payload["leftSupernode"], payload["rightSupernode"]]
        members = [member for supernode in supernodes for member in supernode["members"]]
        source_bytes["memberMetadata"] += len(canonical_json([{
            key: value for key, value in member.items()
            if key not in {"identityFacts", "evidenceBlockIds"}
        } for member in members]).encode("utf-8"))
        source_bytes["factsRelations"] += len(canonical_json([
            member.get("identityFacts", []) for member in members
        ]).encode("utf-8"))
        for evidence in payload.get("evidenceCatalog", []):
            size = len(canonical_json(evidence).encode("utf-8"))
            if evidence.get("matchedTerms"):
                source_bytes["retrieval"] += size
                for term in evidence["matchedTerms"]:
                    term_bytes[str(term)] = term_bytes.get(str(term), 0) + size
            else:
                source_bytes["directEvidence"] += size
        source_bytes["constraintsAndSignals"] += len(
            canonical_json(payload.get("localSignals", {})).encode("utf-8")
        )
        dynamic_json_bytes = len(canonical_json(payload).encode("utf-8"))
        source_bytes["promptInstructions"] += max(
            0,
            len(build_identity_decision_prompt(payload).encode("utf-8"))
            - dynamic_json_bytes,
        )
        for edge in payload.get("localSignals", {}).get("ambiguousEdges", []):
            for endpoint in (str(edge.get("leftId")), str(edge.get("rightId"))):
                connector_counts[endpoint] = connector_counts.get(endpoint, 0) + 1

    closure_sizes: list[int] = []
    supernode_count = 0
    for component in components:
        forest: dict[str, str] = {str(value): str(value) for value in component["memberIds"]}

        def find(value: str) -> str:
            while forest[value] != value:
                forest[value] = forest[forest[value]]
                value = forest[value]
            return value

        for constraint in component.get("hardConstraints", []):
            if constraint.get("kind") != "MUST_LINK":
                continue
            left, right = find(str(constraint["leftId"])), find(str(constraint["rightId"]))
            if left != right:
                forest[right] = left
        counts: dict[str, int] = {}
        for member_id in forest:
            root = find(member_id)
            counts[root] = counts.get(root, 0) + 1
        closure_sizes.extend(counts.values())
        supernode_count += len(counts)

    return {
        "schemaVersion": 1,
        "generatedAt": _utc_now(),
        "subjects": {str(name): int(count) for name, count in visibility_rows},
        "pairs": {
            "total": int(scoring.get("exhaustive_pair_count", 0)),
            "localSeconds": float(scoring.get("localPairSeconds", 0)),
            "terminalStateCounts": scoring.get("terminal_state_counts", {}),
            "autoSame": int(component_report.get("auto_same_edge_count", 0)),
            "ambiguous": int(component_report.get("ambiguous_edge_count", 0)),
            "relatedOnly": int(component_report.get("related_candidate_edge_count", 0)),
        },
        "constraintsByReason": [{
            "kind": str(kind), "reason": str(reason), "count": int(count),
        } for kind, reason, count in reason_rows],
        "components": {
            "count": len(components),
            "maximumMemberCount": max((len(row["memberIds"]) for row in components), default=0),
            "maximumMustLinkClosure": max(closure_sizes, default=0),
            "supernodeCount": supernode_count,
            "connectorEdges": [{"subjectId": key, "edgeCount": value} for key, value in sorted(
                connector_counts.items(), key=lambda row: (-row[1], row[0])
            )[:20]],
        },
        "decisions": {
            "supernodePairCount": len(decision_items),
            "promptBytes": {
                "p50": percentile(prompt_bytes, 0.50),
                "p95": percentile(prompt_bytes, 0.95),
                "maximum": max(prompt_bytes, default=0),
                "target": IDENTITY_PROMPT_TARGET_UTF8_BYTES,
                "hardMaximum": IDENTITY_PROMPT_HARD_MAX_UTF8_BYTES,
            },
        },
        "bytesBySource": source_bytes,
        "largestEvidenceTermContributors": [{"term": key, "bytes": value} for key, value in sorted(
            term_bytes.items(), key=lambda row: (-row[1], row[0])
        )[:20]],
    }


def prepare_identity_stage(
    store: EvidenceStore,
    *,
    run_id: str,
    paths: AssetEnginePaths,
    runtime_identity: dict[str, Any] | None,
    engine_version: str,
    pair_input_version: str,
    checkpoint: Callable[[EvidenceStore, str, str, object], None],
    safe_json_file: Callable[[Path], dict[str, Any] | None],
    atomic_json: Callable[[Path, object], None],
    record_agent_receipt: Callable[..., dict[str, Any]],
) -> list[dict[str, Any]]:
    pair_started = perf_counter()
    pair_count = int(store.connection.execute(
        "SELECT count(*) FROM pair_features_v4 WHERE model_input_version = ?",
        [pair_input_version],
    ).fetchone()[0])
    scoring = asdict(score_all_pairs(store)) if pair_count else {
        "subject_count": int(store.connection.execute(
            "SELECT count(*) FROM local_subjects"
        ).fetchone()[0]),
        "exhaustive_pair_count": 0,
        "splink_prediction_count": 0,
    }
    components, component_report = build_resolution_components(store)
    scoring["localPairSeconds"] = max(0.0, perf_counter() - pair_started)
    rows: list[tuple[str, str, dict[str, Any], bool]] = []
    decision_items = []
    runtime_fingerprint = runtime_identity or {
        "model": "unspecified", "reasoningEffort": "unspecified",
    }
    if set(runtime_fingerprint) != {"model", "reasoningEffort"} or any(
        not isinstance(value, str) or not value for value in runtime_fingerprint.values()
    ):
        raise ValueError("Identity runtime fingerprint is invalid")
    for component in components:
        if not component_requires_agent(component):
            continue
        for item in build_identity_decision_items(component):
            item.payload["runtimeFingerprint"] = runtime_fingerprint
            item.payload["cacheKey"] = value_sha256({
                "engineVersion": engine_version,
                "decisionInputSha256": item.payload["inputSha256"],
                "runtime": runtime_fingerprint,
            })
            decision_items.append(item)
            rows.append((item.decision_id, build_identity_decision_prompt(item.payload), item.payload, True))
    for item_id, prompt, payload, needs_agent in rows:
        put_stage_item(
            store, run_id=run_id, stage="identity", item_id=item_id,
            prompt=prompt, payload=payload, needs_agent=needs_agent,
        )
    cache_path = paths.root / "runtime" / "identity-decision-cache.json"
    cache_document = safe_json_file(cache_path) or {}
    cache_entries = cache_document.get("entries", {})
    cache_reused = 0
    if isinstance(cache_entries, dict):
        items_by_id = {str(row["itemId"]): row for row in stage_items(store, run_id, "identity")}
        for decision_item in decision_items:
            cached = cache_entries.get(decision_item.payload["cacheKey"])
            if not isinstance(cached, dict) or not isinstance(cached.get("receipt"), dict):
                continue
            if cached["receipt"].get("decision") not in {"SAME", "DIFFERENT"}:
                continue
            cached_receipt = {**cached["receipt"], "decisionId": decision_item.decision_id}
            validate_identity_decision_receipt(cached_receipt, decision_item.payload)
            stage_item = items_by_id[decision_item.decision_id]
            record_agent_receipt(
                store, run_id=run_id, stage="identity", item_id=decision_item.decision_id,
                input_sha256=stage_item["inputSha256"], receipt=cached_receipt,
                timing={"agentSeconds": 0, "cacheReused": True},
            )
            cache_reused += 1
    attribution = _input_attribution(
        store,
        components=components,
        decision_items=decision_items,
        scoring=scoring,
        component_report=asdict(component_report),
    )
    atomic_json(paths.run_root / "identity-input-attribution.json", attribution)
    checkpoint(store, run_id, "identity-prepared", {
        "scoring": scoring,
        "componentReport": asdict(component_report),
        "identityComponents": components,
        "identityDecisionCount": len(decision_items),
        "identityCacheReused": cache_reused,
        "identityPromptTargetUtf8Bytes": IDENTITY_PROMPT_TARGET_UTF8_BYTES,
        "identityPromptHardMaxUtf8Bytes": IDENTITY_PROMPT_HARD_MAX_UTF8_BYTES,
        "attributionPath": "identity-input-attribution.json",
    })
    return stage_descriptors(stage_items(store, run_id, "identity"))


def seal_pair_terminals(
    store: EvidenceStore, *, entity_run_id: str, pair_input_version: str,
) -> dict[str, int]:
    human_pairs: set[tuple[str, str]] = set()
    for raw in store.connection.execute(
        "SELECT unresolved_pairs FROM human_components WHERE run_id = ?", [entity_run_id]
    ).fetchall():
        pairs = json.loads(raw[0]) if isinstance(raw[0], str) else raw[0]
        human_pairs.update(tuple(sorted((row["leftId"], row["rightId"]))) for row in pairs)
    related_pairs = {
        tuple(sorted(row[0] or []))
        for row in store.connection.execute(
            "SELECT member_ids FROM agent_judgements WHERE run_id = ? AND decision_kind = 'RELATED'",
            [entity_run_id],
        ).fetchall()
        if len(row[0] or []) == 2
    }
    connection = store.connection
    ledger_counts = connection.execute(
        """
        SELECT
          (SELECT count(*) FROM pair_features_v4 WHERE model_input_version = ?) AS typed_count,
          (SELECT count(*) FROM pair_audit WHERE model_input_version = ?) AS audit_count,
          (SELECT count(*) FROM pair_features_v4 v LEFT JOIN pair_audit a
             ON a.left_id = v.left_id AND a.right_id = v.right_id
            AND a.model_input_version = v.model_input_version
           WHERE v.model_input_version = ? AND a.left_id IS NULL) AS typed_only_count,
          (SELECT count(*) FROM pair_audit a LEFT JOIN pair_features_v4 v
             ON v.left_id = a.left_id AND v.right_id = a.right_id
            AND v.model_input_version = a.model_input_version
           WHERE a.model_input_version = ? AND v.left_id IS NULL) AS audit_only_count,
          (SELECT coalesce(sum(n * (n - 1) / 2), 0)::BIGINT
             FROM (SELECT count(*)::BIGINT AS n FROM local_subjects GROUP BY domain)) AS expected_count
        """,
        [pair_input_version] * 4,
    ).fetchone()
    typed_count, audit_count, typed_only, audit_only, expected_count = map(int, ledger_counts)
    if typed_count != expected_count or audit_count != expected_count or typed_only or audit_only:
        raise ValueError(
            "Pair terminal seal ledger mismatch: "
            f"expected={expected_count}, typed={typed_count}, audit={audit_count}, "
            f"typedOnly={typed_only}, auditOnly={audit_only}"
        )
    invalid_endpoints = int(connection.execute(
        """
        SELECT count(*) FROM pair_features_v4 v
        LEFT JOIN local_subjects l ON l.subject_id = v.left_id
        LEFT JOIN local_subjects r ON r.subject_id = v.right_id
        WHERE v.model_input_version = ?
          AND (v.left_id >= v.right_id OR l.subject_id IS NULL OR r.subject_id IS NULL
               OR l.domain <> r.domain OR v.domain <> l.domain)
        """,
        [pair_input_version],
    ).fetchone()[0])
    if invalid_endpoints:
        raise ValueError(f"Pair terminal seal has {invalid_endpoints} invalid typed endpoints")
    connection.execute("DROP TABLE IF EXISTS _human_terminal_pairs")
    connection.execute("DROP TABLE IF EXISTS _related_terminal_pairs")
    connection.execute("DROP TABLE IF EXISTS _pair_terminal_updates")
    connection.execute(
        "CREATE TEMP TABLE _human_terminal_pairs ("
        "left_id VARCHAR, right_id VARCHAR, PRIMARY KEY (left_id, right_id))"
    )
    connection.execute(
        "CREATE TEMP TABLE _related_terminal_pairs ("
        "left_id VARCHAR, right_id VARCHAR, PRIMARY KEY (left_id, right_id))"
    )
    if human_pairs:
        connection.executemany(
            "INSERT OR IGNORE INTO _human_terminal_pairs (left_id, right_id) VALUES (?, ?)",
            sorted(human_pairs),
        )
    if related_pairs:
        connection.executemany(
            "INSERT OR IGNORE INTO _related_terminal_pairs (left_id, right_id) VALUES (?, ?)",
            sorted(related_pairs),
        )
    membership_errors = int(connection.execute(
        """
        SELECT count(*) FROM pair_features_v4 v
        LEFT JOIN entity_memberships l ON l.run_id = ? AND l.subject_id = v.left_id
        LEFT JOIN entity_memberships r ON r.run_id = ? AND r.subject_id = v.right_id
        WHERE v.model_input_version = ? AND (l.subject_id IS NULL OR r.subject_id IS NULL)
        """,
        [entity_run_id, entity_run_id, pair_input_version],
    ).fetchone()[0])
    if membership_errors:
        raise ValueError(f"Pair terminal seal has {membership_errors} endpoints without an entity")
    connection.execute(
        """
        CREATE TEMP TABLE _pair_terminal_updates AS
        SELECT v.left_id, v.right_id, v.model_input_version,
               CASE WHEN h.left_id IS NOT NULL THEN 'HUMAN'
                    WHEN l.entity_id = r.entity_id THEN 'SAME'
                    WHEN related.left_id IS NOT NULL THEN 'RELATED'
                    ELSE 'DIFFERENT' END AS terminal_state
        FROM pair_features_v4 v
        JOIN entity_memberships l ON l.run_id = ? AND l.subject_id = v.left_id
        JOIN entity_memberships r ON r.run_id = ? AND r.subject_id = v.right_id
        LEFT JOIN _human_terminal_pairs h ON h.left_id = v.left_id AND h.right_id = v.right_id
        LEFT JOIN _related_terminal_pairs related
          ON related.left_id = v.left_id AND related.right_id = v.right_id
        WHERE v.model_input_version = ?
        """,
        [entity_run_id, entity_run_id, pair_input_version],
    )
    seal_commit_seq = store.next_commit_seq()
    transaction_started = False
    try:
        connection.execute("BEGIN TRANSACTION")
        transaction_started = True
        connection.execute(
            "UPDATE pair_audit AS target SET state = source.terminal_state, commit_seq = ? "
            "FROM _pair_terminal_updates AS source "
            "WHERE target.left_id = source.left_id AND target.right_id = source.right_id "
            "AND target.model_input_version = source.model_input_version",
            [seal_commit_seq],
        )
        connection.execute("COMMIT")
        transaction_started = False
    except Exception:
        if transaction_started:
            connection.execute("ROLLBACK")
        raise
    audit = connection.execute(
        "SELECT state, count(*) FROM pair_audit WHERE model_input_version = ? GROUP BY state",
        [pair_input_version],
    ).fetchall()
    invalid = {str(state): int(count) for state, count in audit if state not in _TERMINAL_PAIR_STATES}
    if invalid:
        raise ValueError(f"Pair terminal seal failed: {invalid}")
    sealed_count = sum(int(count) for _, count in audit)
    if sealed_count != expected_count:
        raise ValueError(
            f"Pair terminal seal count mismatch: expected={expected_count}, actual={sealed_count}"
        )
    counts = {str(state): int(count) for state, count in audit}
    connection.execute("DROP TABLE IF EXISTS _pair_terminal_updates")
    connection.execute("DROP TABLE IF EXISTS _human_terminal_pairs")
    connection.execute("DROP TABLE IF EXISTS _related_terminal_pairs")
    return dict(sorted(counts.items()))


def materialize_identity_stage(
    store: EvidenceStore,
    *,
    run_id: str,
    prepared: object,
    items: list[dict[str, Any]],
    entity_run_id: str,
    pair_model_version: str,
    pair_input_version: str,
) -> dict[str, Any]:
    raw_components = prepared.get("identityComponents", []) if isinstance(prepared, dict) else []
    if not isinstance(raw_components, list) or any(not isinstance(row, dict) for row in raw_components):
        raise ValueError("Identity prepared checkpoint has malformed components")
    components = {str(component["componentId"]): component for component in raw_components}
    decision_payloads_by_parent: dict[str, list[dict[str, Any]]] = {}
    receipts_by_id: dict[str, dict[str, Any]] = {}
    for item in items:
        payload = item["payload"]["businessPayload"]
        parent_id = str(payload.get("parentComponentId") or "")
        if parent_id not in components:
            raise ValueError(f"Identity decision has unknown parent: {item['itemId']}")
        decision_payloads_by_parent.setdefault(parent_id, []).append(payload)
        if item["receipt"] is not None:
            receipts_by_id[str(item["itemId"])] = item["receipt"]
    decision_aggregations = {
        component_id: aggregate_identity_decisions(
            component, decision_payloads_by_parent.get(component_id, []), receipts_by_id,
        )
        for component_id, component in components.items()
        if component_requires_agent(component)
    }
    entities, report = materialize_entities(
        store,
        component_payloads=components,
        adjudication_payloads={},
        identity_shard_aggregations=decision_aggregations,
        run_id=entity_run_id,
        model_version=pair_model_version,
    )
    terminals = seal_pair_terminals(
        store, entity_run_id=entity_run_id, pair_input_version=pair_input_version,
    )
    return {"report": asdict(report), "pairTerminals": terminals, "entityCount": len(entities)}


__all__ = [
    "identity_shard_plan_payload",
    "materialize_identity_stage",
    "prepare_identity_stage",
    "restore_identity_shard_plan",
    "seal_pair_terminals",
]
