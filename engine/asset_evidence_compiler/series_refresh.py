"""Refresh review material without replacing extraction or model receipts."""
from copy import deepcopy


def refresh_review(previous, snapshot):
    updated = deepcopy(previous)
    old = previous["snapshot"]
    def shape(source, entity_id):
        return {"entity": next((e for e in source["entities"] if e["entityId"] == entity_id), None),
                "visuals": [{k: v.get(k) for k in ("visualId", "version", "name", "scriptSetting", "productionNotes", "isDefault")}
                            | {"description": (v.get("galleryStyle") or {}).get("description")}
                            for v in source["visuals"] if v["entityId"] == entity_id]}
    ids = {e["entityId"] for source in (old, snapshot) for e in source["entities"]}
    changed = {key for key in ids if shape(old, key) != shape(snapshot, key)}
    changed_names = {str(name).strip() for source in (old, snapshot) for e in source["entities"]
                     if e["entityId"] in changed for name in [e["name"], *[
                         a if isinstance(a, str) else a["name"] for a in e.get("aliases", [])]]}
    for mapping in updated["mappings"].values():
        if mapping["historicalEntityId"] in changed or mapping.get("entityName", "").strip() in changed_names:
            mapping.update(decision="pending", visualId="", referenceVisualId="", isDefault=False,
                           reason="相关历史造型资料已更新，请重新确认本项；原始答卷保持不变。")
            if mapping["historicalEntityId"] not in {e["entityId"] for e in snapshot["entities"]}:
                mapping["historicalEntityId"] = ""
    updated["snapshot"] = snapshot
    return updated
