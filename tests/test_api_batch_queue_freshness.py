from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = ROOT / "engine" / "scripts" / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from api_batch.queue_freshness import queue_freshness_errors, production_publication_errors  # noqa: E402
from project_storage_layout import project_owner_path, screenplay_storage_paths  # noqa: E402


class ApiBatchQueueFreshnessTest(unittest.TestCase):
    def test_external_table_requires_current_import_to_be_locked(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = project_owner_path(root, "screenplay")
            storage = screenplay_storage_paths(cache)
            storage.external_asset_registration.parent.mkdir(parents=True, exist_ok=True)
            registration = {"sha256": "a" * 64, "registeredAt": "2026-09-08T00:00:00Z"}
            storage.external_asset_registration.write_text(json.dumps(registration), encoding="utf-8")
            storage.formal_assets.write_text('{"assets":[]}', encoding="utf-8")
            self.assertIn("尚未核对锁定", production_publication_errors(root)[0])
            state = {"version": 1, "lock": {"state": "published", "snapshot": {
                "sourceKind": "external", "externalRegistration": registration}, "result": {
                "formalAssetsSha256": hashlib.sha256(storage.formal_assets.read_bytes()).hexdigest()}}}
            payload = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
            state["hash"] = hashlib.sha256(payload.encode("utf-8")).hexdigest()
            target = cache / "production-workbench" / "current.json"
            target.parent.mkdir(parents=True)
            target.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
            self.assertEqual(production_publication_errors(root), [])
            storage.external_asset_registration.write_text(json.dumps({**registration, "registeredAt": "2026-09-08T01:00:00Z"}), encoding="utf-8")
            self.assertIn("尚未核对锁定", production_publication_errors(root)[0])

    def test_current_formal_queue_requires_the_same_formal_source(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / "cache"
            cache.mkdir()
            formal = cache / "正式资产.json"
            formal.write_text('{"version":1}\n', encoding="utf-8")
            formal_sha256 = hashlib.sha256(formal.read_bytes()).hexdigest()
            queue = {
                "version": 4,
                "operation": "generate",
                "eligibilityFingerprint": f"formal:{formal_sha256}",
                "items": [],
            }

            self.assertEqual(
                queue_freshness_errors(
                    queue,
                    cache_dir=cache,
                    directory_redraw_mode=False,
                    directory_redraw_source_root=None,
                    directory_redraw_output_root=None,
                    skill_root=root,
                    image_sheet_order=("角色", "生物", "群演", "场景", "道具"),
                ),
                [],
            )

            formal.write_text('{"version":1,"assets":[]}\n', encoding="utf-8")
            self.assertEqual(
                queue_freshness_errors(
                    queue,
                    cache_dir=cache,
                    directory_redraw_mode=False,
                    directory_redraw_source_root=None,
                    directory_redraw_output_root=None,
                    skill_root=root,
                    image_sheet_order=("角色", "生物", "群演", "场景", "道具"),
                ),
                ["当前正式资产已变化，请重新经过 Prompt Studio 生成出图队列"],
            )

    def test_legacy_external_queue_cannot_bypass_current_formal_assets(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / "cache"
            cache.mkdir()
            (cache / "正式资产.json").write_text(
                '{"version":1,"kind":"formal-assets-current","assets":[{"assetId":"NEW-001"}]}\n',
                encoding="utf-8",
            )
            legacy_sha256 = "a" * 64
            queue = {
                "version": 5,
                "operation": "generate",
                "eligibilityFingerprint": f"external:{legacy_sha256}",
                "assetRegistration": {
                    "version": 1,
                    "source": "external-workbook",
                    "filename": "旧资产表.xlsx",
                    "sha256": legacy_sha256,
                    "registeredAt": "2026-08-20T00:00:00.000Z",
                    "assetCount": 1,
                },
                "items": [{"assetId": "OLD-001"}],
            }

            self.assertEqual(
                queue_freshness_errors(
                    queue,
                    cache_dir=cache,
                    directory_redraw_mode=False,
                    directory_redraw_source_root=None,
                    directory_redraw_output_root=None,
                    skill_root=root,
                    image_sheet_order=("角色", "生物", "群演", "场景", "道具"),
                ),
                ["出图队列未绑定正式资产或所选资产表，请重新建立批量队列"],
            )

    def test_selected_asset_table_queue_is_self_contained_after_conversion(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / "cache"
            cache.mkdir()
            source_sha256 = "c" * 64
            queue = {
                "version": 4,
                "operation": "generate",
                "eligibilityFingerprint": f"asset-table:{source_sha256}",
                "assetTableSource": {
                    "version": 1,
                    "source": "selected-asset-workbook",
                    "filename": "本次出图资产.xlsx",
                    "sha256": source_sha256,
                    "importedAt": "2026-09-01T03:04:05.000Z",
                    "assetCount": 1,
                },
                "items": [{"key": "角色:CHAR-001-EP1"}],
            }

            self.assertEqual(
                queue_freshness_errors(
                    queue,
                    cache_dir=cache,
                    directory_redraw_mode=False,
                    directory_redraw_source_root=None,
                    directory_redraw_output_root=None,
                    skill_root=root,
                    image_sheet_order=("角色", "生物", "群演", "场景", "道具"),
                ),
                [],
            )

    def test_external_queue_is_stale_after_same_content_registration_replacement(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / "cache"
            cache.mkdir()
            formal = cache / "正式资产.json"
            formal.write_text(
                '{"version":1,"kind":"formal-assets-current","assets":[]}\n',
                encoding="utf-8",
            )
            current_registration = {
                "version": 1,
                "source": "external-workbook",
                "filename": "新版.xlsx",
                "sha256": "b" * 64,
                "registeredAt": "2026-09-01T02:00:00.000Z",
                "assetCount": 1,
            }
            (cache / "外部资产注册.json").write_text(
                json.dumps(current_registration, ensure_ascii=False),
                encoding="utf-8",
            )
            queue = {
                "version": 5,
                "operation": "generate",
                "eligibilityFingerprint": (
                    f"formal:{hashlib.sha256(formal.read_bytes()).hexdigest()}"
                ),
                "assetRegistration": {
                    **current_registration,
                    "filename": "旧版.xlsx",
                    "sha256": "a" * 64,
                    "registeredAt": "2026-09-01T01:00:00.000Z",
                },
                "items": [],
            }

            self.assertEqual(
                queue_freshness_errors(
                    queue,
                    cache_dir=cache,
                    directory_redraw_mode=False,
                    directory_redraw_source_root=None,
                    directory_redraw_output_root=None,
                    skill_root=root,
                    image_sheet_order=("角色", "生物", "群演", "场景", "道具"),
                ),
                ["外部资产注册已变化，请重新经过 Prompt Studio 生成出图队列"],
            )

            queue["assetRegistration"] = current_registration
            self.assertEqual(
                queue_freshness_errors(
                    queue,
                    cache_dir=cache,
                    directory_redraw_mode=False,
                    directory_redraw_source_root=None,
                    directory_redraw_output_root=None,
                    skill_root=root,
                    image_sheet_order=("角色", "生物", "群演", "场景", "道具"),
                ),
                [],
            )


if __name__ == "__main__":
    unittest.main()
