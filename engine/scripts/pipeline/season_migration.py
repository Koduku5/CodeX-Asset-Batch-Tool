"""Recoverable migration of public asset projections; immutable receipts stay intact."""
from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from pathlib import Path


FILES = {"characters": "角色记录.json", "creatures": "生物记录.json", "extras": "群演记录.json",
         "scenes": "场景记录.json", "props": "道具记录.json"}
ID = re.compile(r"^(?:CHAR|CREATURE|CROWD|SCENE|PROP)-\d{3,}(?:-EP[1-9]\d*)?$")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def safe(root, path):
    relative = path.relative_to(root)
    current = root
    for part in relative.parts:
        current = current / part
        if current.is_symlink() or (hasattr(current, "is_junction") and current.is_junction()):
            raise ValueError("迁移路径包含链接")
    if not path.resolve().is_relative_to(root):
        raise ValueError("迁移路径超出项目")
    return path


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".season-tmp")
    with temporary.open("w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)


def load(path, default=None):
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else default


def substitute(value, mapping):
    # Exact identifiers, dictionary keys, and explicitly inventoried file paths only.
    if isinstance(value, str):
        return mapping.get(value, value)
    if isinstance(value, list):
        return [substitute(item, mapping) for item in value]
    if isinstance(value, dict):
        return {mapping.get(key, key): substitute(item, mapping) for key, item in value.items()}
    return value


def migrate(project, settings):
    root = Path(project).resolve()
    if type(settings.get("seasonNumber")) is not int or not 1 <= settings["seasonNumber"] <= 10000:
        raise ValueError("季号无效")
    state = safe(root, root / ".ka/state/series")
    state.mkdir(parents=True, exist_ok=True)
    journal_path = state / "migration.json"
    journal = load(journal_path)
    if journal and journal["settings"] != settings:
        raise ValueError("已有季号迁移记录，不能改变季号")
    if journal and journal.get("complete"):
        return {"ok": True, "assetCount": len(journal["aliases"]["assets"]), "resumed": True}
    if not journal:
        screenplay = root / "cache/screenplay"
        formal = load(safe(root, screenplay / "正式资产.json"))
        records = []
        cumulative = screenplay / "累计记录"
        for category, name in FILES.items():
            value = load(safe(root, cumulative / name), [])
            if isinstance(value, dict):
                value = value.get("records", [])
            records.extend({**r, "category": category} for r in value)
        evidence_by_id = {(r["category"], r["assetId"]): r for r in records}
        if formal is None:
            # Legacy analysis-only projects have no published production catalog.
            by_id = {r["assetId"]: r for r in records}
        else:
            # Published production owns both membership and all production fields.
            # The migration only needs entity identity from earlier evidence.
            by_id = {}
            for record in formal["assets"]:
                evidence = evidence_by_id.get((record["category"], record["assetId"]), {})
                by_id[record["assetId"]] = {
                    **record, "entityId": record.get("entityId") or evidence.get("entityId")
                }
        suffix = f"-S{settings['seasonNumber']:02d}"
        ids = {key: key + suffix for key in by_id if ID.fullmatch(key)}
        if any(to in by_id for to in ids.values()):
            raise ValueError("季号迁移后的资产编号冲突")
        moves = []
        output = root / "输出/资产图"
        for path in output.rglob("*.png") if output.exists() else []:
            safe(root, path)
            for old, new in ids.items():
                if path.name.startswith(old + "_"):
                    target = path.with_name(new + path.name[len(old):])
                    safe(root, target)
                    if target.exists():
                        raise ValueError("季号图片文件名冲突：" + target.name)
                    moves.append({"from": str(path.relative_to(root)).replace("\\", "/"),
                                  "to": str(target.relative_to(root)).replace("\\", "/"),
                                  "sha256": digest(path.read_bytes())})
                    break
        mapping = dict(ids)
        mapping.update({m["from"]: m["to"] for m in moves})
        for old, new in ids.items():
            category = by_id[old]["category"]
            mapping[f"{category}:{old}"] = f"{category}:{new}"
            label = FILES[category].removesuffix("记录.json")
            mapping[f"{label}:{old}"] = f"{label}:{new}"
        aliases = {"version": 1, "assets": ids, "paths": {m["from"]: m["to"] for m in moves}}
        receipts = root / ".ka/state/gallery/receipts"
        for path in receipts.glob("*.json") if receipts.exists() else []:
            receipt = load(safe(root, path))
            asset = receipt.get("asset") or {}
            old = receipt.get("assetId") or asset.get("id") or asset.get("assetId")
            if old not in ids:
                continue
            asset_type = receipt.get("assetType") or asset.get("type") or asset.get("assetType")
            old_key = receipt.get("assetKey") or asset.get("key") or f"{asset_type}:{old}"
            new_key = f"{asset_type}:{ids[old]}"
            mapping[old_key] = new_key
            purpose = (receipt.get("derivation") or {}).get("outputPurpose", receipt.get("outputPurpose", "primary"))
            seed = lambda key: "primary\0" + key if purpose == "primary" else "derived\0" + key + "\0" + purpose
            mapping["grp-" + digest(seed(old_key).encode())] = "grp-" + digest(seed(new_key).encode())
        paths = [screenplay / "正式资产.json", screenplay / "资产编号沿革.json",
                 screenplay / "出场事实.json", screenplay / "narrative/current.json",
                 screenplay / "出图/队列.json", screenplay / "出图/进度.json",
                 screenplay / "出图队列.json", screenplay / "出图进度.json",
                 root / ".ka/state/gallery/current.json", root / ".ka/state/gallery/binding-state.v1.json",
                 root / ".ka/state/gallery/trash-state.v1.json"]
        for folder in ("累计记录", "单集正式结果", "视觉规格"):
            directory = screenplay / folder
            if directory.exists():
                paths.extend(directory.rglob("*.json"))
        changes = []
        for path in dict.fromkeys(paths):
            safe(root, path)
            if not path.exists():
                continue
            value = load(path)
            updated = substitute(value, mapping)
            if value != updated:
                changes.append({"path": str(path.relative_to(root)), "before": digest(path.read_bytes()), "value": updated})
        workbooks = []
        from openpyxl import load_workbook
        candidates = list(root.glob("*.xlsx"))
        if (root / "输出").exists():
            candidates.extend((root / "输出").rglob("*.xlsx"))
        for index, path in enumerate(candidates):
            safe(root, path)
            book = load_workbook(path)
            changed = False
            for sheet in book:
                for row in sheet:
                    for cell in row:
                        if isinstance(cell.value, str) and cell.value in ids:
                            cell.value = ids[cell.value]
                            changed = True
            if changed:
                staged = state / f"workbook-{index}.xlsx"
                book.save(staged)
                workbooks.append({"path": str(path.relative_to(root)), "stage": str(staged.relative_to(root)),
                                  "before": digest(path.read_bytes()), "after": digest(staged.read_bytes())})
            book.close()
        usage_path = screenplay / "series-usage.json"
        usage = {"version": 1, "settings": settings, "sourceFingerprint": digest(json.dumps(by_id, sort_keys=True).encode()),
                 "bootstrap": True, "defaultsReviewed": False, "pending": [], "assets": []}
        for old, record in by_id.items():
            asset_id = ids.get(old, old)
            usage["assets"].append({"assetId": asset_id, "sourceAssetId": asset_id,
                "internalAssetId": old, "internalEntityId": record.get("entityId") or old,
                "entityName": re.sub(r"[（(].*?[）)]$", "", record["assetName"]),
                "assetName": record["assetName"], "category": record["category"],
                "productionNotes": record.get("productionNotes"), "scriptSetting": record["scriptSetting"],
                "decision": "new", "historicalEntityId": "", "visualId": "", "referenceVisualId": "", "isDefault": False})
        journal = {"version": 1, "settings": settings, "aliases": aliases, "moves": moves,
                   "changes": changes, "workbooks": workbooks, "usage": usage, "complete": False}
        write_json(journal_path, journal)
    for move in journal["moves"]:
        source, target = safe(root, root / move["from"]), safe(root, root / move["to"])
        if target.exists():
            if digest(target.read_bytes()) != move["sha256"] or source.exists():
                raise ValueError("迁移图片在恢复前发生冲突")
        else:
            if digest(source.read_bytes()) != move["sha256"]:
                raise ValueError("迁移图片内容已改变")
            os.rename(source, target)
    for change in journal["changes"]:
        path = safe(root, root / change["path"])
        if load(path) != change["value"]:
            if digest(path.read_bytes()) != change["before"]:
                raise ValueError("迁移资料已被其他操作修改")
            write_json(path, change["value"])
    for book in journal["workbooks"]:
        path = safe(root, root / book["path"])
        if digest(path.read_bytes()) != book["after"]:
            if digest(path.read_bytes()) != book["before"]:
                raise ValueError("迁移表格已被其他操作修改")
            os.replace(safe(root, root / book["stage"]), path)
    write_json(root / ".ka/state/gallery/asset-aliases.json", journal["aliases"])
    write_json(root / "cache/screenplay/series-usage.json", journal["usage"])
    journal["complete"] = True
    write_json(journal_path, journal)
    return {"ok": True, "assetCount": len(journal["aliases"]["assets"]), "resumed": False}


if __name__ == "__main__":
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    try:
        print(json.dumps(migrate(sys.argv[1], json.load(sys.stdin)), ensure_ascii=False))
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
