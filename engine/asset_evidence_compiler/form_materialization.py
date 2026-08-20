from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Mapping

from .store import EvidenceStore
from .visual_form_validation import validate_visual_form_receipt, visual_forms


@dataclass(frozen=True, slots=True)
class FormMaterializationReport:
    run_id: str
    entity_count: int
    appearance_count: int
    form_count: int
    explicit_form_count: int
    production_form_count: int
    neutral_form_count: int
    nonvisual_form_count: int
    transition_count: int
    adjudicated_case_count: int
    human_component_count: int


def _hash_id(prefix: str, values: list[str]) -> str:
    payload = "\0".join(values)
    return f"{prefix}-{hashlib.sha256(payload.encode('utf-8')).hexdigest()[:16]}"


def _load_payloads(directory: Path, prefix: str) -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for path in sorted(directory.glob(f"{prefix}-*.json")):
        if path.name.endswith(".meta.json") or path.name == "report.json":
            continue
        payload = json.loads(path.read_text(encoding="utf-8"))
        key = payload["caseId"]
        result[key] = payload
    return result


def _appearance_rows(
    store: EvidenceStore,
    *,
    entity_run_id: str,
    entity_id: str,
) -> list[dict[str, Any]]:
    rows = store.connection.execute(
        """
        SELECT a.appearance_id, a.presence_mode,
               a.requires_independent_reference, a.visual_facts,
               a.evidence_block_ids, a.episode, a.scene_id
        FROM entity_memberships em
        JOIN appearances a ON a.subject_id = em.subject_id
        WHERE em.run_id = ? AND em.entity_id = ?
        ORDER BY a.episode, a.order_in_episode, a.appearance_id
        """,
        [entity_run_id, entity_id],
    ).fetchall()
    return [
        {
            "appearanceId": row[0],
            "presenceMode": row[1],
            "requiresIndependentReference": bool(row[2]),
            "visualFacts": row[3] or [],
            "evidenceBlockIds": row[4] or [],
            "episode": int(row[5]),
            "sceneId": row[6],
        }
        for row in rows
    ]


def _appearance_rows_by_entity(
    store: EvidenceStore,
    *,
    entity_run_id: str,
) -> dict[str, list[dict[str, Any]]]:
    rows = store.connection.execute(
        """
        SELECT em.entity_id, a.appearance_id, a.presence_mode,
               a.requires_independent_reference, a.visual_facts,
               a.evidence_block_ids, a.episode, a.scene_id
        FROM entity_memberships em
        JOIN appearances a ON a.subject_id = em.subject_id
        WHERE em.run_id = ?
        ORDER BY em.entity_id, a.episode, a.order_in_episode, a.appearance_id
        """,
        [entity_run_id],
    ).fetchall()
    result: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        result.setdefault(str(row[0]), []).append({
            "appearanceId": row[1],
            "presenceMode": row[2],
            "requiresIndependentReference": bool(row[3]),
            "visualFacts": row[4] or [],
            "evidenceBlockIds": row[5] or [],
            "episode": int(row[6]),
            "sceneId": row[7],
        })
    return result


def _sentinel_form(
    entity_id: str,
    kind: str,
    appearance_ids: list[str],
) -> dict[str, Any]:
    return {
        "formId": _hash_id("FORM", [entity_id, kind, *sorted(appearance_ids)]),
        "label": "未提供视觉形态" if kind == "neutral" else "非视觉出现",
        "formKind": kind,
        "requiresSeparateProductionAsset": False,
        "appearanceIds": sorted(appearance_ids),
        "eventIds": [],
        "visualFacts": [],
        "evidenceBlockIds": [],
    }


def materialize_forms(
    store: EvidenceStore,
    *,
    entity_run_id: str,
    cases_directory: str | Path | None = None,
    adjudications_directory: str | Path | None = None,
    case_payloads: Mapping[str, dict[str, Any]] | None = None,
    adjudication_payloads: Mapping[str, dict[str, Any]] | None = None,
    run_id: str,
    solver_version: str = "visual-form-v1",
) -> tuple[list[dict[str, Any]], FormMaterializationReport]:
    if case_payloads is None:
        if cases_directory is None:
            raise ValueError("Visual form materialization requires cases")
        cases = _load_payloads(Path(cases_directory), "VF")
    else:
        cases = {}
        for key, value in case_payloads.items():
            payload = dict(value)
            case_id = payload.get("caseId")
            if not isinstance(case_id, str) or case_id != str(key):
                raise ValueError(
                    f"Visual case mapping key does not match caseId: {key}"
                )
            cases[case_id] = payload
    if adjudication_payloads is None:
        if adjudications_directory is None:
            raise ValueError("Visual form materialization requires adjudications")
        receipts = _load_payloads(Path(adjudications_directory), "VF")
    else:
        receipts = {}
        for key, value in adjudication_payloads.items():
            payload = dict(value)
            case_id = payload.get("caseId")
            if not isinstance(case_id, str) or case_id != str(key):
                raise ValueError(
                    f"Visual adjudication mapping key does not match caseId: {key}"
                )
            receipts[case_id] = payload
    if set(cases) != set(receipts):
        raise ValueError(
            f"Visual case/receipt mismatch; missing={sorted(set(cases)-set(receipts))}, "
            f"unknown={sorted(set(receipts)-set(cases))}"
        )
    for case_id, receipt in receipts.items():
        validate_visual_form_receipt(receipt, cases[case_id])

    entities = store.connection.execute(
        """
        SELECT entity_id, canonical_surface, produces_asset_candidate
        FROM entities WHERE run_id = ? ORDER BY entity_id
        """,
        [entity_run_id],
    ).fetchall()
    appearances_by_entity = _appearance_rows_by_entity(
        store, entity_run_id=entity_run_id,
    )
    forms: list[dict[str, Any]] = []
    transitions: list[dict[str, Any]] = []
    adjudication_rows: list[tuple[str, str, str, str]] = []
    human_rows: list[tuple[str, str, str]] = []
    all_appearances: set[str] = set()

    for entity_id, canonical_surface, produces_candidate in entities:
        appearances = appearances_by_entity.get(str(entity_id), [])
        all_appearances.update(row["appearanceId"] for row in appearances)
        case_id = f"VF-{entity_id.removeprefix('ENT-')}"
        receipt = receipts.get(case_id)
        entity_forms: list[dict[str, Any]] = []
        if receipt is None:
            visual = [
                row for row in appearances
                if row["presenceMode"] in {"direct", "clear_media"}
            ]
            nonvisual = [
                row for row in appearances
                if row["presenceMode"] in {"mentioned", "voice_only"}
            ]
            if visual:
                appearance_ids = [row["appearanceId"] for row in visual]
                evidence_ids = sorted({
                    evidence_id
                    for row in visual
                    for evidence_id in row["evidenceBlockIds"]
                })
                visual_facts = [
                    {
                        "statement": statement,
                        "evidenceBlockIds": row["evidenceBlockIds"],
                    }
                    for row in visual
                    for statement in row["visualFacts"]
                ]
                entity_forms.append({
                    "formId": _hash_id("FORM", [entity_id, "base", *appearance_ids]),
                    "label": f"{canonical_surface}·基础形态",
                    "formKind": "explicit",
                    "requiresSeparateProductionAsset": bool(produces_candidate),
                    "appearanceIds": appearance_ids,
                    "eventIds": [],
                    "visualFacts": visual_facts,
                    "evidenceBlockIds": evidence_ids,
                })
            if nonvisual:
                entity_forms.append(_sentinel_form(
                    entity_id,
                    "nonvisual",
                    [row["appearanceId"] for row in nonvisual],
                ))
        else:
            case = cases[case_id]
            adjudication_rows.append((
                run_id,
                case_id,
                entity_id,
                json.dumps(receipt, ensure_ascii=False),
            ))
            form_id_by_key: dict[str, str] = {}
            for form in visual_forms(receipt):
                support_ids = sorted(set(form["appearanceIds"] + form["eventIds"]))
                form_id = _hash_id(
                    "FORM",
                    [entity_id, form["formKey"], *support_ids],
                )
                form_id_by_key[form["formKey"]] = form_id
                entity_forms.append({
                    "formId": form_id,
                    "label": form["label"],
                    "formKind": "explicit",
                    "requiresSeparateProductionAsset": bool(
                        produces_candidate and form["requiresSeparateProductionAsset"]
                    ),
                    "appearanceIds": form["appearanceIds"],
                    "eventIds": form["eventIds"],
                    "visualFacts": form["visualFacts"],
                    "evidenceBlockIds": form["evidenceBlockIds"],
                })
            if receipt["neutralAppearanceIds"]:
                entity_forms.append(_sentinel_form(
                    entity_id,
                    "neutral",
                    receipt["neutralAppearanceIds"],
                ))
            if receipt["nonVisualAppearanceIds"]:
                entity_forms.append(_sentinel_form(
                    entity_id,
                    "nonvisual",
                    receipt["nonVisualAppearanceIds"],
                ))
            for transition in receipt["transitions"]:
                transitions.append({
                    "entityId": entity_id,
                    "eventId": transition["eventId"],
                    "fromFormId": None if transition["fromFormKey"] is None else (
                        form_id_by_key[transition["fromFormKey"]]
                    ),
                    "toFormId": None if transition["toFormKey"] is None else (
                        form_id_by_key[transition["toFormKey"]]
                    ),
                    "productionImpact": transition["productionImpact"],
                    "evidenceBlockIds": transition["evidenceBlockIds"],
                })
            if receipt["unresolved"]:
                human_rows.append((
                    run_id,
                    case_id,
                    json.dumps(receipt["unresolved"], ensure_ascii=False),
                ))
        for form in entity_forms:
            forms.append({"entityId": entity_id, **form})

    linked_appearances = {
        appearance_id
        for form in forms
        for appearance_id in form["appearanceIds"]
    }
    if linked_appearances != all_appearances:
        raise ValueError(
            f"Form materialization does not cover appearances; "
            f"missing={sorted(all_appearances-linked_appearances)}, "
            f"unknown={sorted(linked_appearances-all_appearances)}"
        )

    # A compatibility primary membership remains one-per-appearance. The full
    # many-to-many evidence mapping is stored in form_evidence_links.
    primary_form_by_appearance: dict[str, tuple[str, str]] = {}
    form_by_id = {form["formId"]: form for form in forms}
    for form in sorted(
        forms,
        key=lambda row: (
            row["formKind"] != "explicit",
            row["formId"],
        ),
    ):
        for appearance_id in form["appearanceIds"]:
            primary_form_by_appearance.setdefault(
                appearance_id,
                (form["entityId"], form["formId"]),
            )

    connection = store.connection
    connection.execute("BEGIN TRANSACTION")
    try:
        for table in [
            "form_memberships", "forms", "form_evidence_links",
            "form_transitions", "visual_adjudications", "visual_human_components",
        ]:
            connection.execute(f"DELETE FROM {table} WHERE run_id = ?", [run_id])
        connection.executemany(
            "INSERT INTO forms "
            "(run_id, entity_id, form_id, label, form_kind, "
            "requires_separate_production_asset, visual_facts, evidence_block_ids, "
            "solver_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [(
                run_id,
                form["entityId"],
                form["formId"],
                form["label"],
                form["formKind"],
                form["requiresSeparateProductionAsset"],
                json.dumps(form["visualFacts"], ensure_ascii=False),
                form["evidenceBlockIds"],
                solver_version,
            ) for form in forms],
        )
        connection.executemany(
            "INSERT INTO form_evidence_links "
            "(run_id, form_id, appearance_id) VALUES (?, ?, ?)",
            [
                (run_id, form["formId"], appearance_id)
                for form in forms
                for appearance_id in form["appearanceIds"]
            ],
        )
        connection.executemany(
            "INSERT INTO form_memberships "
            "(run_id, entity_id, form_id, appearance_id, solver_version) "
            "VALUES (?, ?, ?, ?, ?)",
            [
                (run_id, entity_id, form_id, appearance_id, solver_version)
                for appearance_id, (entity_id, form_id) in sorted(
                    primary_form_by_appearance.items()
                )
            ],
        )
        if transitions:
            connection.executemany(
                "INSERT INTO form_transitions "
                "(run_id, entity_id, event_id, from_form_id, to_form_id, "
                "production_impact, evidence_block_ids) VALUES (?, ?, ?, ?, ?, ?, ?)",
                [(
                    run_id,
                    row["entityId"],
                    row["eventId"],
                    row["fromFormId"],
                    row["toFormId"],
                    row["productionImpact"],
                    row["evidenceBlockIds"],
                ) for row in transitions],
            )
        if adjudication_rows:
            connection.executemany(
                "INSERT INTO visual_adjudications "
                "(run_id, case_id, entity_id, payload) VALUES (?, ?, ?, ?)",
                adjudication_rows,
            )
        if human_rows:
            connection.executemany(
                "INSERT INTO visual_human_components "
                "(run_id, case_id, unresolved) VALUES (?, ?, ?)",
                human_rows,
            )
        connection.execute("COMMIT")
    except Exception:
        connection.execute("ROLLBACK")
        raise

    report = FormMaterializationReport(
        run_id=run_id,
        entity_count=len(entities),
        appearance_count=len(all_appearances),
        form_count=len(forms),
        explicit_form_count=sum(1 for form in forms if form["formKind"] == "explicit"),
        production_form_count=sum(
            1 for form in forms if form["requiresSeparateProductionAsset"]
        ),
        neutral_form_count=sum(1 for form in forms if form["formKind"] == "neutral"),
        nonvisual_form_count=sum(1 for form in forms if form["formKind"] == "nonvisual"),
        transition_count=len(transitions),
        adjudicated_case_count=len(adjudication_rows),
        human_component_count=len(human_rows),
    )
    return forms, report


def write_form_materialization(
    output_directory: str | Path,
    forms: list[dict[str, Any]],
    report: FormMaterializationReport,
) -> None:
    root = Path(output_directory)
    root.mkdir(parents=True, exist_ok=True)
    (root / "forms.json").write_text(
        json.dumps(forms, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (root / "report.json").write_text(
        json.dumps(asdict(report), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
