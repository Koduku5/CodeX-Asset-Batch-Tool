"""CAS-protected human cross-season choices, sharing the compiler publication contract."""
import json
import hashlib
import os
import sys
from copy import deepcopy
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from engine.asset_evidence_compiler import project_pipeline as pipeline
from engine.asset_evidence_compiler import series_stage
from engine.asset_evidence_compiler.formal_publisher import build_formal_publication, write_formal_publication
from engine.asset_evidence_compiler.pipeline_stage_support import items_with_receipts
from engine.scripts.pipeline.season_migration import safe, write_json


def archive_current_outputs(project, operation, journal):
    """Retire only mutable projections; receipts and image histories keep their identity."""
    journal_path = project / ".ka/state/series/review-operations" / (operation + ".json")
    if "outputs" not in journal:
        root = project / "cache/screenplay"
        paths = [root / name for name in (
            "正式资产.json", "视觉规格/回填进度.json", "出图/队列.json", "出图/进度.json", "出图/已开始.json",
            "出图/配置/提示词分支匹配.json", "交付/validation-receipt.json", "交付/资产表范围.json")]
        paths += list(project.glob("*.xlsx"))
        if (project / "输出").exists():
            paths += list((project / "输出").rglob("*.xlsx"))
        journal["outputs"] = [{"path": str(path.relative_to(project)),
            "sha256": hashlib.sha256(safe(project, path).read_bytes()).hexdigest()}
            for path in paths if path.is_file()]
        write_json(journal_path, journal)
    # Inventory separately so operations interrupted by an older version also
    # retire their stale input snapshots when they resume.
    if "visualSpecStaging" not in journal:
        staging = safe(project, project / "cache/screenplay/.runtime/staging/visual-specs")
        journal["visualSpecStaging"] = [{"path": str(path.relative_to(project)),
            "sha256": hashlib.sha256(safe(project, path).read_bytes()).hexdigest()}
            for path in staging.rglob("*") if path.is_file()]
        write_json(journal_path, journal)
    for item in journal["outputs"] + journal["visualSpecStaging"]:
        source = safe(project, project / item["path"])
        target = safe(project, project / ".ka/state/series/review-archive" / operation / item["path"])
        if target.exists():
            if source.exists() or hashlib.sha256(target.read_bytes()).hexdigest() != item["sha256"]:
                raise ValueError("跨季审核恢复时发现产物冲突")
            continue
        if hashlib.sha256(source.read_bytes()).hexdigest() != item["sha256"]:
            raise ValueError("跨季审核期间下游产物已改变")
        target.parent.mkdir(parents=True, exist_ok=True)
        os.replace(source, target)


def review(project, request):
    project, compilation, run, paths, store = pipeline._open_current(project)
    try:
        run_id = run["runId"]
        operation = pipeline._sha256(request)
        journal_path = project / ".ka/state/series/review-operations" / (operation + ".json")
        journal = pipeline._safe_json_file(journal_path) or {}
        if journal.get("complete"):
            # A crash can persist the completion journal before the active marker.
            # Replaying an older request must not clear a newer operation's marker.
            active_path = project / ".ka/state/series/review-active.json"
            active_marker = pipeline._safe_json_file(active_path) or {}
            if active_marker.get("operationId") == operation and not active_marker.get("complete"):
                write_json(active_path, {**active_marker, "complete": True})
            return {"ok": True, "revision": journal["revision"], "replayed": True}
        active_marker = pipeline._safe_json_file(project / ".ka/state/series/review-active.json") or {}
        if active_marker and not active_marker.get("complete") and active_marker.get("operationId") != operation:
            raise ValueError("上一次跨季审核尚未完成，请刷新以恢复后重试")
        previous = pipeline._checkpoint_payload(store, run_id, "series-materialized")
        if journal.get("updated") == previous:
            journal.update(complete=True, revision=pipeline._sha256(previous["mappings"]))
            write_json(journal_path, journal)
            write_json(project / ".ka/state/series/review-active.json", {"operationId": operation, "complete": True})
            return {"ok": True, "revision": journal["revision"], "replayed": True}
        if not previous or request.get("expectedRevision") != pipeline._sha256(previous["mappings"]):
            raise ValueError("跨季审核已更新，请刷新后重试")
        updated = deepcopy(previous)
        if request.get("action") == "refresh":
            from engine.asset_evidence_compiler.series_refresh import refresh_review
            updated = refresh_review(previous, series_stage.freeze(project))
            if "reviewForms" not in updated:
                updated["reviewForms"] = [form for item in items_with_receipts(store, run_id, "series")
                                          for form in item["payload"]["businessPayload"]["forms"]]
        else:
            updated = apply_review_choice(previous, request, store, run_id)
        fields = ("decision", "visualId", "referenceVisualId", "historicalEntityId")
        default_only = all(
            {k: m[k] for k in fields} == {k: updated["mappings"][key][k] for k in fields}
            for key, m in previous["mappings"].items())
        return publish_review(project, request, operation, journal, previous, updated, default_only,
                              compilation, run_id, paths, store, pipeline)
    finally:
        store.close()


def apply_review_choice(previous, request, store, run_id):
    updated = deepcopy(previous)
    entity_id = request["entityId"]
    if "reviewForms" in previous:
        forms = [f for f in previous["reviewForms"] if f["internalEntityId"] == entity_id]
        if not forms:
            raise ValueError("跨季审核实体不存在")
        payload = series_stage.review_payload(previous["snapshot"], entity_id, forms)
    else:
        item = next((i for i in items_with_receipts(store, run_id, "series") if i["itemId"] == entity_id), None)
        if not item:
            raise ValueError("跨季审核实体不存在")
        payload = item["payload"]["businessPayload"]
    receipt = {"entityId": entity_id, "historicalEntityId": request["historicalEntityId"], "forms": request["forms"]}
    from jsonschema import Draft202012Validator
    Draft202012Validator(series_stage.SCHEMA).validate(receipt)
    series_stage.validate(receipt, payload)
    for form in request["forms"]:
        updated["mappings"][form["internalAssetId"]].update(form, historicalEntityId=request["historicalEntityId"])
    return updated


def publish_review(project, request, operation, journal, previous, updated, default_only,
               compilation, run_id, paths, store, pipeline):
    journal_path = project / ".ka/state/series/review-operations" / (operation + ".json")
    artifacts = pipeline._downstream_artifacts(project)
    usage_path = project / "cache/screenplay/series-usage.json"
    # Default-only changes publish the same revision and need the same
    # durable intent, even though they do not archive downstream outputs.
    if not journal:
        journal = {"request": request, "updated": updated,
                   "previousHistory": pipeline._safe_json_file(pipeline.formal_output_paths(project).asset_id_history)}
        write_json(journal_path, journal)
    active = project / ".ka/state/series/review-active.json"
    write_json(active, {"operationId": operation, "complete": False})
    if default_only:
        usage = pipeline._safe_json_file(usage_path)
        usage["decisions"] = updated["mappings"]
        usage["review"] = {"snapshot": updated["snapshot"],
                           "forms": updated.get("reviewForms", usage.get("review", {}).get("forms", []))}
        for asset in usage["assets"]:
            asset["isDefault"] = updated["mappings"][asset["internalAssetId"]]["isDefault"]
        pipeline._atomic_json(usage_path, usage)
    else:
        archive_current_outputs(project, operation, journal)
        cases = (pipeline._safe_json_file(paths.review_cases) or {}).get("cases", [])
        decisions = {d["reviewCaseId"]: d["caseOptionId"] for d in
                     (pipeline._safe_json_file(paths.review_decisions) or {}).get("decisions", [])}
        bundle = build_formal_publication(store, compilation,
            entity_run_id=f"{run_id}:{pipeline.ENTITY_RUN_SUFFIX}",
            form_run_id=f"{run_id}:{pipeline.FORM_RUN_SUFFIX}",
            production_run_id=f"{run_id}:{pipeline.PRODUCTION_RUN_SUFFIX}",
            review_cases=cases, review_decisions=decisions,
            previous_history=journal["previousHistory"],
            series_decisions=updated)
        write_formal_publication(project, bundle)
    pipeline._checkpoint(store, run_id, "series-materialized", updated)
    journal.update(complete=True, revision=pipeline._sha256(updated["mappings"]))
    write_json(journal_path, journal)
    write_json(active, {"operationId": operation, "complete": True})
    return {"ok": True, "revision": pipeline._sha256(updated["mappings"])}


if __name__ == "__main__":
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    try:
        print(json.dumps(review(sys.argv[1], json.load(sys.stdin)), ensure_ascii=False))
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
