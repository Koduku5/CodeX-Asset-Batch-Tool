"""Serialize first formal bindings with a durable, replayable publication intent."""
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import asdict
from pathlib import Path
import hashlib
import json
import sys
import time

from .series_stage import _read


@contextmanager
def publication_lock(root):
    # The same v2 lock protocol and file used by SeriesAssetLibrary in Node.
    scripts = str(Path(__file__).resolve().parents[1] / "scripts/lib")
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    from pipeline_lock_protocol import acquire_pipeline_lock, release_pipeline_lock, _PipelineLockedError
    lock = None
    for attempt in range(1000):
        try:
            lock = acquire_pipeline_lock(root, "series_formal_publication", "binding",
                                         lease_mode="transient", lock_name="publication.lock")
            break
        except _PipelineLockedError:
            if attempt == 999:
                raise
            time.sleep(.01)
    try:
        yield
    finally:
        release_pipeline_lock(root, lock, lock_name="publication.lock")


def rebind_projection(value, mapping):
    """Only public identity fields; evidence, notes and historical revisions are untouched."""
    value = deepcopy(value)
    for records in value["cumulative"].values():
        for row in records:
            row["assetId"] = mapping.get(row["assetId"], row["assetId"])
    for episode in value["episode_results"].values():
        for records in episode["assets"].values():
            for row in records:
                row["assetId"] = mapping.get(row["assetId"], row["assetId"])
    history = value["asset_id_history"]
    history["bindings"] = {key: mapping.get(asset_id, asset_id) for key, asset_id in history["bindings"].items()}
    for row in (value.get("narrative_catalog") or {}).get("publishedAssets", []):
        row["assetId"] = mapping.get(row["assetId"], row["assetId"])
    for usage in ("series_usage", "identity_usage"):
        for row in (value.get(usage) or {}).get("assets", []):
            for field in ("assetId", "sourceAssetId"):
                if field in row:
                    row[field] = mapping.get(row[field], row[field])
    return value


def publish_series_bundle(project, bundle, writer):
    from .formal_publisher import FormalPublicationBundle, _atomic_write_json
    project = Path(project).resolve()
    usage = bundle.series_usage
    root = project.parent.parent / "series-assets" / usage["settings"]["seriesId"]
    project_id = (_read(project / ".ka/project.json") or {}).get("projectId", project.name)
    intent_path = project / ".ka/state/series/formal-publication.json"
    original = asdict(bundle)
    def intent(value, operation, complete):
        return {"version": 1, "projectId": project_id, "operationId": operation, "bundle": value, "complete": complete}
    def commit(value):
        usage = value["series_usage"]
        operation = hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        data = _read(root / "library.json")
        if not data or data["seriesId"] != usage["settings"]["seriesId"]:
            raise ValueError("Series library is missing")
        mapping = {}
        changed = False
        for asset in usage["assets"]:
            if asset["decision"] != "reuse":
                continue
            visual = next((v for v in data["visuals"] if v["visualId"] == asset["visualId"]), None)
            if not visual or visual.get("retired") or visual["entityId"] != asset["historicalEntityId"]:
                raise ValueError("Historical visual changed; refresh matching materials")
            if not visual.get("sourceAssetId"):
                style = visual.get("galleryStyle")
                if not style:
                    raise ValueError("Free visual has no registered gallery identity")
                visual["sourceAssetId"] = asset["assetId"]
                style["firstFormalBinding"] = {"projectId": project_id,
                    "seasonNumber": usage["settings"]["seasonNumber"],
                    "assetType": asset["category"], "assetId": asset["assetId"]}
                changed = True
            mapping[asset["assetId"]] = visual["sourceAssetId"]
            if visual.get("galleryStyle"):
                asset["creationSource"] = visual["galleryStyle"].get("creationSource")
                asset["firstFormalBinding"] = visual["galleryStyle"].get("firstFormalBinding")
        value = rebind_projection(value, mapping)
        # Intent precedes the binding. Recovery never allocates a second ID.
        _atomic_write_json(intent_path, intent(value, operation, False))
        if changed:
            data["revision"] += 1
            _atomic_write_json(root / "library.json", data)
        restored = {**value, "episode_results": {int(key): episode for key, episode in value["episode_results"].items()}}
        result = writer(project, FormalPublicationBundle(**restored))
        _atomic_write_json(intent_path, intent(value, operation, True))
        return result
    with publication_lock(root):
        pending = _read(intent_path)
        if pending and (pending.get("version") != 1 or pending.get("projectId") != project_id
                        or pending["bundle"]["series_usage"]["settings"] != usage["settings"]):
            raise ValueError("Formal publication intent belongs to different project settings")
        if pending and not pending.get("complete"):
            # Re-resolve against committed bindings even if interruption preceded
            # the library write and another season published in the meantime.
            commit(pending["bundle"])
        return commit(original)
