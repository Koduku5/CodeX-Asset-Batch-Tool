"""Create season-numbered workbook deliveries without modifying uploaded sources."""
from __future__ import annotations

import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path


def digest(data):
    return hashlib.sha256(data).hexdigest()


def safe(root, path):
    current = root
    for part in path.relative_to(root).parts:
        current = current / part
        if current.is_symlink() or (hasattr(current, "is_junction") and current.is_junction()):
            raise ValueError("转换路径包含链接")
    if not path.resolve().is_relative_to(root):
        raise ValueError("转换路径超出项目")
    return path


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(prefix=path.name + ".season-", dir=path.parent)
    temporary = Path(name)
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)


def deliver(project, request):
    from openpyxl import Workbook, load_workbook

    root = Path(project).resolve()
    plan, formal = request["plan"], request["formal"]
    ids = {asset["from"]: asset["to"] for asset in plan["assets"]}
    output = safe(root, root / "输出" / f"第{plan['seasonNumber']}季资产表")
    manifest_path = safe(root, root / ".ka/state/series/migration-deliveries.json")
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if manifest["planHash"] != plan["planHash"]:
            raise ValueError("交付表转换计划冲突")
        for delivery in manifest["deliveries"]:
            if digest(safe(root, root / delivery["path"]).read_bytes()) != delivery["sha256"]:
                raise ValueError("已转换交付表发生变化")
        return {"ok": True, "deliveries": manifest["deliveries"]}
    output.mkdir(parents=True, exist_ok=True)
    snapshots = {item["path"]: item for item in plan["snapshots"]}
    deliveries = []
    candidates = [(path, None) for path in plan["workbooks"]] or [(None, formal)]
    for index, (source_path, fallback) in enumerate(candidates):
        if source_path:
            source = safe(root, root / source_path)
            if digest(source.read_bytes()) != snapshots[source_path]["sha256"]:
                raise ValueError("原始表格在转换前发生变化")
            book = load_workbook(source)
            for sheet in book:
                definition = next((item for item in request.get("workbookLayouts", []) if item["sheetName"] == sheet.title), None)
                required = set(definition["coreHeaders"] if definition else ["资产ID", "资产名称", "制作说明"])
                headers = [(row[0].row, [cell.column for cell in row if cell.value in ("资产ID", "资产 ID")])
                           for row in sheet if required.issubset({cell.value.strip() for cell in row if isinstance(cell.value, str)})]
                headers = [(row, columns) for row, columns in headers if columns]
                if len(headers) > 1 or any(len(columns) != 1 for _, columns in headers):
                    raise ValueError("迁移表格资产表头不唯一")
                for header_row, columns in headers:
                    column = columns[0]
                    for row in range(header_row + 1, sheet.max_row + 1):
                        cell = sheet.cell(row, column)
                        if isinstance(cell.value, str) and cell.value in ids:
                            cell.value = ids[cell.value]
            name = source.stem
        else:
            book = Workbook()
            book.remove(book.active)
            names = {"characters": "角色", "creatures": "生物", "extras": "群演", "scenes": "场景", "props": "道具"}
            for category, title in names.items():
                sheet = book.create_sheet(title)
                sheet.append(["资产ID", "资产名称", "制作说明", "剧本设定"])
                for asset in fallback["assets"]:
                    if asset["category"] == category:
                        sheet.append([asset["assetId"], asset["assetName"], asset.get("productionNotes", ""), asset["scriptSetting"]])
            name = "当前生产资产"
        target = safe(root, output / f"{index + 1:02d}-{name}-S{plan['seasonNumber']:02d}.xlsx")
        staged = safe(root, output / (target.name + ".season-tmp.xlsx"))
        book.save(staged)
        book.close()
        # This path belongs to the frozen migration. Keep a durable per-file
        # digest before installation so retries never overwrite foreign files.
        intent_path = safe(root, output / (target.name + ".intent.json"))
        after = digest(staged.read_bytes())
        if target.exists():
            if not intent_path.exists() or digest(target.read_bytes()) != json.loads(intent_path.read_text(encoding="utf-8"))["sha256"]:
                raise ValueError("迁移交付表目标冲突")
            staged.unlink()
            after = digest(target.read_bytes())
        else:
            write_json(intent_path, {"planHash": plan["planHash"], "sha256": after})
            os.replace(staged, target)
        deliveries.append({"path": target.relative_to(root).as_posix(), "sha256": after,
                           "sourcePath": source_path, "sourceSha256": snapshots[source_path]["sha256"] if source_path else None})
    write_json(manifest_path, {"version": 1, "planHash": plan["planHash"], "deliveries": deliveries})
    return {"ok": True, "deliveries": deliveries}


if __name__ == "__main__":
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    try:
        print(json.dumps(deliver(sys.argv[1], json.load(sys.stdin)), ensure_ascii=False))
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
