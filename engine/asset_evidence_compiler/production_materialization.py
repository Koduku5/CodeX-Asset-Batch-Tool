from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Mapping

from rapidfuzz import fuzz, process

from .normalization import normalize_surface
from .production_decision import expand_production_receipt, validate_production_receipt
from .store import EvidenceStore


@dataclass(frozen=True, slots=True)
class ProductionMaterializationReport:
    run_id: str
    decision_count: int
    included_entity_count: int
    excluded_entity_count: int
    asset_count: int
    route_entity_counts: dict[str, int]
    route_asset_counts: dict[str, int]
    transferred_form_count: int
    unresolved_count: int
    design_proposal_count: int


def _asset_id(entity_id: str, form_id: str) -> str:
    digest = hashlib.sha256(f"{entity_id}\0{form_id}".encode("utf-8")).hexdigest()[:16]
    return f"ASSET-{digest}"


def _load_batches(directory: Path) -> dict[str, dict[str, Any]]:
    result = {}
    for path in sorted(directory.glob("PRODUCTION-*.json")):
        if path.name.endswith(".meta.json"):
            continue
        payload = json.loads(path.read_text(encoding="utf-8"))
        result[payload["batchId"]] = payload
    return result


def _entity_script_facts(
    store: EvidenceStore,
    *,
    entity_run_id: str,
    entity_id: str,
) -> list[dict[str, Any]]:
    facts = store.connection.execute(
        """
        SELECT f.fact_id, f.fact_kind, f.predicate, f.statement,
               f.evidence_block_ids
        FROM entity_memberships em
        JOIN facts f ON f.subject_id = em.subject_id
        WHERE em.run_id = ? AND em.entity_id = ?
        ORDER BY f.fact_id
        """,
        [entity_run_id, entity_id],
    ).fetchall()
    relations = store.connection.execute(
        """
        SELECT r.relation_id, r.predicate, r.statement, r.evidence_block_ids,
               CASE WHEN ems.entity_id = ? THEN emt.entity_id ELSE ems.entity_id END,
               CASE WHEN ems.entity_id = ? THEN et.canonical_surface ELSE es.canonical_surface END
        FROM relations r
        JOIN entity_memberships ems
          ON ems.run_id = ? AND ems.subject_id = r.source_subject_id
        JOIN entity_memberships emt
          ON emt.run_id = ? AND emt.subject_id = r.target_subject_id
        JOIN entities es ON es.run_id = ? AND es.entity_id = ems.entity_id
        JOIN entities et ON et.run_id = ? AND et.entity_id = emt.entity_id
        WHERE ems.entity_id = ? OR emt.entity_id = ?
        ORDER BY r.relation_id
        """,
        [
            entity_id, entity_id, entity_run_id, entity_run_id,
            entity_run_id, entity_run_id, entity_id, entity_id,
        ],
    ).fetchall()
    result = [
        {
            "factId": row[0],
            "kind": row[1],
            "predicate": row[2],
            "statement": row[3],
            "evidenceBlockIds": row[4] or [],
        }
        for row in facts
    ]
    result.extend({
        "factId": row[0],
        "kind": "relation",
        "predicate": row[1],
        "statement": row[2],
        "otherEntityId": row[4],
        "otherSurface": row[5],
        "evidenceBlockIds": row[3] or [],
    } for row in relations)
    return result


def _entity_script_facts_by_entity(
    store: EvidenceStore,
    *,
    entity_run_id: str,
) -> dict[str, list[dict[str, Any]]]:
    """Load all entity facts/relations in two scans, preserving legacy order."""

    result: dict[str, list[dict[str, Any]]] = {
        str(row[0]): [] for row in store.connection.execute(
            "SELECT entity_id FROM entities WHERE run_id = ? ORDER BY entity_id",
            [entity_run_id],
        ).fetchall()
    }
    fact_rows = store.connection.execute(
        """
        SELECT em.entity_id, f.fact_id, f.fact_kind, f.predicate,
               f.statement, f.evidence_block_ids
        FROM entity_memberships em
        JOIN facts f ON f.subject_id = em.subject_id
        WHERE em.run_id = ?
        ORDER BY em.entity_id, f.fact_id
        """,
        [entity_run_id],
    ).fetchall()
    for row in fact_rows:
        result.setdefault(str(row[0]), []).append({
            "factId": row[1], "kind": row[2], "predicate": row[3],
            "statement": row[4], "evidenceBlockIds": row[5] or [],
        })
    relation_rows = store.connection.execute(
        """
        SELECT r.relation_id, r.predicate, r.statement, r.evidence_block_ids,
               ems.entity_id, es.canonical_surface,
               emt.entity_id, et.canonical_surface
        FROM relations r
        JOIN entity_memberships ems
          ON ems.run_id = ? AND ems.subject_id = r.source_subject_id
        JOIN entity_memberships emt
          ON emt.run_id = ? AND emt.subject_id = r.target_subject_id
        JOIN entities es ON es.run_id = ? AND es.entity_id = ems.entity_id
        JOIN entities et ON et.run_id = ? AND et.entity_id = emt.entity_id
        ORDER BY r.relation_id
        """,
        [entity_run_id, entity_run_id, entity_run_id, entity_run_id],
    ).fetchall()
    for row in relation_rows:
        source_id = str(row[4])
        target_id = str(row[6])
        base = {
            "factId": row[0], "kind": "relation", "predicate": row[1],
            "statement": row[2], "evidenceBlockIds": row[3] or [],
        }
        result.setdefault(source_id, []).append({
            **base, "otherEntityId": target_id, "otherSurface": row[7],
        })
        if target_id != source_id:
            result.setdefault(target_id, []).append({
                **base, "otherEntityId": source_id, "otherSurface": row[5],
            })
    return result


def materialize_production_assets(
    store: EvidenceStore,
    *,
    entity_run_id: str,
    form_run_id: str,
    batches_directory: str | Path | None = None,
    receipts_directory: str | Path | None = None,
    batch_payloads: Mapping[str, dict[str, Any]] | None = None,
    receipt_payloads: Mapping[str, dict[str, Any]] | None = None,
    run_id: str,
) -> tuple[list[dict[str, Any]], ProductionMaterializationReport]:
    if batch_payloads is None:
        if batches_directory is None:
            raise ValueError("Production materialization requires batches")
        batches = _load_batches(Path(batches_directory))
    else:
        batches = {}
        for key, value in batch_payloads.items():
            payload = dict(value)
            batch_id = payload.get("batchId")
            if not isinstance(batch_id, str) or batch_id != str(key):
                raise ValueError(
                    f"Production batch mapping key does not match batchId: {key}"
                )
            batches[batch_id] = payload
    if receipt_payloads is None:
        if receipts_directory is None:
            raise ValueError("Production materialization requires receipts")
        receipts = _load_batches(Path(receipts_directory))
    else:
        receipts = {}
        for key, value in receipt_payloads.items():
            payload = dict(value)
            batch_id = payload.get("batchId")
            if not isinstance(batch_id, str) or batch_id != str(key):
                raise ValueError(
                    f"Production receipt mapping key does not match batchId: {key}"
                )
            receipts[batch_id] = payload
    if set(batches) != set(receipts):
        raise ValueError("Production batch/receipt set mismatch")
    reports = [
        validate_production_receipt(receipts[batch_id], batch)
        for batch_id, batch in sorted(batches.items())
    ]
    receipts = {
        batch_id: expand_production_receipt(receipts[batch_id], batch)
        for batch_id, batch in sorted(batches.items())
    }
    decisions = {
        decision["entityId"]: decision
        for receipt in receipts.values()
        for decision in receipt["decisions"]
    }
    all_entity_ids = {
        row[0]
        for row in store.connection.execute(
            "SELECT entity_id FROM entities WHERE run_id = ?",
            [entity_run_id],
        ).fetchall()
    }
    if set(decisions) != all_entity_ids:
        raise ValueError("Production decisions do not cover entity run")

    canonical_by_source: dict[str, str] = {}
    for entity_id, decision in decisions.items():
        canonical_by_source[entity_id] = (
            entity_id if decision["include"] else (
                decision["suppressIntoEntityId"] or entity_id
            )
        )
    included_surface_rows = store.connection.execute(
        """
        SELECT entity_id, canonical_surface, aliases, domain
        FROM entities WHERE run_id = ? ORDER BY entity_id
        """,
        [entity_run_id],
    ).fetchall()
    included_surfaces = {
        row[0]: {
            "canonicalSurface": row[1],
            "aliases": row[2] or [],
            "domain": row[3],
        }
        for row in included_surface_rows
    }
    route_by_entity = {
        entity_id: decision["route"]
        for entity_id, decision in decisions.items()
        if decision["include"]
    }

    form_sources: list[tuple[str, str, str]] = []
    for entity_id, decision in decisions.items():
        if decision["include"]:
            form_sources.extend(
                (entity_id, entity_id, form_id)
                for form_id in decision["productionFormIds"]
            )
        elif decision["suppressionMode"] == "same_asset_state":
            canonical = decision["suppressIntoEntityId"]
            if canonical is None:
                raise ValueError("same_asset_state requires a canonical target")
            form_sources.extend(
                (canonical, entity_id, form_id)
                for form_id in decision["productionFormIds"]
            )
    if len({form_id for _, _, form_id in form_sources}) != len(form_sources):
        raise ValueError("A production form is emitted more than once")

    form_ids = sorted({form_id for _, _, form_id in form_sources})
    forms_by_id: dict[str, tuple[Any, Any, Any]] = {}
    if form_ids:
        placeholders = ", ".join("?" for _ in form_ids)
        forms_by_id = {
            str(row[0]): (row[1], row[2], row[3])
            for row in store.connection.execute(
                f"SELECT form_id, label, visual_facts, evidence_block_ids "
                f"FROM forms WHERE run_id = ? AND form_id IN ({placeholders})",
                [form_run_id, *form_ids],
            ).fetchall()
        }
    script_facts_by_entity = _entity_script_facts_by_entity(
        store, entity_run_id=entity_run_id,
    )

    # Normalize every included prop name once. RapidFuzz scans the remaining
    # candidates in its C implementation; exact substrings retain their legacy
    # short-name semantics even if the fuzzy score would fall below 85.
    prop_name_rows: list[tuple[str, str]] = []
    for other_entity_id, other in included_surfaces.items():
        if route_by_entity.get(other_entity_id) != "prop":
            continue
        seen_names: set[str] = set()
        for name in [other["canonicalSurface"], *other["aliases"]]:
            normalized = normalize_surface(name)
            if normalized and normalized not in seen_names:
                seen_names.add(normalized)
                prop_name_rows.append((str(other_entity_id), normalized))
    prop_choices = [name for _, name in prop_name_rows]

    assets: list[dict[str, Any]] = []
    for canonical_entity_id, source_entity_id, form_id in form_sources:
        canonical = included_surfaces[canonical_entity_id]
        form = forms_by_id.get(str(form_id))
        if form is None:
            raise ValueError(f"Unknown production form: {form_id}")
        visual_facts = json.loads(form[1]) if isinstance(form[1], str) else (form[1] or [])
        script_facts = list(script_facts_by_entity.get(canonical_entity_id, []))
        if source_entity_id != canonical_entity_id:
            script_facts.extend(script_facts_by_entity.get(source_entity_id, []))
        world_constraints = [
            fact for fact in script_facts if fact["kind"] == "world"
        ]
        fact_text = " ".join(
            str(fact.get("statement", "")) for fact in visual_facts
        )
        normalized_fact_text = normalize_surface(fact_text)
        related_entity_ids = {
            entity_id for entity_id, normalized in prop_name_rows
            if entity_id != canonical_entity_id
            and len(normalized) >= 2
            and normalized in normalized_fact_text
        }
        if prop_choices and normalized_fact_text:
            for _, _score, choice_index in process.extract(
                normalized_fact_text,
                prop_choices,
                scorer=fuzz.WRatio,
                score_cutoff=85,
                limit=None,
            ):
                entity_id = prop_name_rows[int(choice_index)][0]
                if entity_id != canonical_entity_id:
                    related_entity_ids.add(entity_id)
        related_production_assets = []
        for other_entity_id, other in included_surfaces.items():
            if other_entity_id not in related_entity_ids:
                continue
            related_production_assets.append({
                "entityId": other_entity_id,
                "canonicalSurface": other["canonicalSurface"],
                "relation": "explicit_visual_element",
            })
        identity_facts = [
            fact for fact in script_facts if fact["kind"] in {"identity", "relation"}
        ]
        base_design_input = {
            "schemaVersion": 1,
            "entityId": canonical_entity_id,
            "canonicalSurface": canonical["canonicalSurface"],
            "aliases": canonical["aliases"],
            "route": route_by_entity[canonical_entity_id],
            "identityAndRelationConstraints": identity_facts,
            "worldConstraints": world_constraints,
            "proposalPolicy": "下游设计补全必须标记 DESIGN_PROPOSAL，不得反写剧本事实",
        }
        form_design_input = {
            "schemaVersion": 1,
            "formId": form_id,
            "formLabel": form[0],
            "explicitVisualFacts": visual_facts,
            "relatedProductionAssets": related_production_assets,
            "proposalPolicy": "只补足生成所需视觉维度；原文未给出的内容必须标记 DESIGN_PROPOSAL",
        }
        evidence_ids = sorted({
            *(form[2] or []),
            *(
                evidence_id
                for fact in script_facts
                for evidence_id in fact.get("evidenceBlockIds", [])
            ),
        })
        asset_name = (
            canonical["canonicalSurface"]
            if len(decisions[canonical_entity_id]["productionFormIds"]) == 1
            else f"{canonical['canonicalSurface']}｜{form[0]}"
        )
        assets.append({
            "assetId": _asset_id(canonical_entity_id, form_id),
            "canonicalEntityId": canonical_entity_id,
            "sourceEntityId": source_entity_id,
            "formId": form_id,
            "route": route_by_entity[canonical_entity_id],
            "assetName": asset_name,
            "scriptFacts": script_facts,
            "visualFacts": visual_facts,
            "worldConstraints": world_constraints,
            "baseDesignInput": base_design_input,
            "formDesignInput": form_design_input,
            "designProposals": [],
            "evidenceBlockIds": evidence_ids,
        })
    assets.sort(key=lambda row: (row["route"], row["assetName"], row["assetId"]))

    connection = store.connection
    connection.execute("BEGIN TRANSACTION")
    try:
        connection.execute("DELETE FROM production_decisions WHERE run_id = ?", [run_id])
        connection.execute("DELETE FROM production_assets WHERE run_id = ?", [run_id])
        connection.executemany(
            "INSERT INTO production_decisions "
            "(run_id, entity_id, include, route, production_form_ids, "
            "suppress_into_entity_id, suppression_mode, reason_code, reason, "
            "evidence_block_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [(
                run_id,
                entity_id,
                decision["include"],
                decision["route"],
                decision["productionFormIds"],
                decision["suppressIntoEntityId"],
                decision["suppressionMode"],
                decision["reasonCode"],
                decision["reason"],
                decision["evidenceBlockIds"],
            ) for entity_id, decision in sorted(decisions.items())],
        )
        connection.executemany(
            "INSERT INTO production_assets "
            "(run_id, asset_id, canonical_entity_id, source_entity_id, form_id, route, "
            "asset_name, script_facts, visual_facts, world_constraints, base_design_input, "
            "form_design_input, design_proposals, evidence_block_ids) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [(
                run_id,
                asset["assetId"],
                asset["canonicalEntityId"],
                asset["sourceEntityId"],
                asset["formId"],
                asset["route"],
                asset["assetName"],
                json.dumps(asset["scriptFacts"], ensure_ascii=False),
                json.dumps(asset["visualFacts"], ensure_ascii=False),
                json.dumps(asset["worldConstraints"], ensure_ascii=False),
                json.dumps(asset["baseDesignInput"], ensure_ascii=False),
                json.dumps(asset["formDesignInput"], ensure_ascii=False),
                json.dumps([], ensure_ascii=False),
                asset["evidenceBlockIds"],
            ) for asset in assets],
        )
        connection.execute("COMMIT")
    except Exception:
        connection.execute("ROLLBACK")
        raise

    route_entity_counts: dict[str, int] = {}
    for decision in decisions.values():
        if decision["include"]:
            route = str(decision["route"])
            route_entity_counts[route] = route_entity_counts.get(route, 0) + 1
    route_asset_counts: dict[str, int] = {}
    for asset in assets:
        route_asset_counts[asset["route"]] = route_asset_counts.get(asset["route"], 0) + 1
    report = ProductionMaterializationReport(
        run_id=run_id,
        decision_count=len(decisions),
        included_entity_count=sum(1 for row in decisions.values() if row["include"]),
        excluded_entity_count=sum(1 for row in decisions.values() if not row["include"]),
        asset_count=len(assets),
        route_entity_counts=dict(sorted(route_entity_counts.items())),
        route_asset_counts=dict(sorted(route_asset_counts.items())),
        transferred_form_count=sum(
            len(row["productionFormIds"])
            for row in decisions.values()
            if not row["include"]
        ),
        unresolved_count=sum(len(receipt["unresolved"]) for receipt in receipts.values()),
        design_proposal_count=sum(len(asset["designProposals"]) for asset in assets),
    )
    return assets, report


def write_production_assets(
    output_directory: str | Path,
    assets: list[dict[str, Any]],
    report: ProductionMaterializationReport,
) -> None:
    root = Path(output_directory)
    root.mkdir(parents=True, exist_ok=True)
    (root / "production-assets.json").write_text(
        json.dumps(assets, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (root / "report.json").write_text(
        json.dumps(asdict(report), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
