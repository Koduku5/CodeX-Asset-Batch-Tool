import json
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = ROOT / "engine" / "scripts" / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from asset_coreference_storage import (  # noqa: E402
    CoreferenceStorageError,
    ensure_coreference_cache_layout,
)


class CoreferenceStorageTests(unittest.TestCase):
    def test_flat_private_state_moves_into_one_identity_resolution_tree(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            cache.mkdir()
            legacy_candidates = cache / "候选分析"
            legacy_candidates.mkdir()
            (legacy_candidates / "第001集.json").write_text(
                '{"episode":1}\n', encoding="utf-8",
            )
            (cache / "语义补漏清单.json").write_text(
                '{"schemaVersion":1}\n', encoding="utf-8",
            )
            (cache / "实体别名称呼账本.json").write_text(
                '{"version":1,"claims":[]}\n', encoding="utf-8",
            )

            paths = ensure_coreference_cache_layout(cache)

            self.assertEqual(
                {"version": 1},
                json.loads((paths.root / ".layout.json").read_text(encoding="utf-8")),
            )
            self.assertTrue((paths.candidates / "第001集.json").is_file())
            self.assertTrue(paths.scout_manifest.is_file())
            self.assertTrue(paths.alias_ledger.is_file())
            self.assertTrue(paths.residual_resolver_inputs.is_dir())
            self.assertTrue(paths.residual_resolver_receipts.is_dir())
            self.assertFalse((paths.root / "残余复查" / "目标").exists())
            self.assertEqual(
                paths.root / "残余复查" / "案件" / "清单.json",
                paths.residual_resolver_manifest,
            )
            self.assertFalse((cache / "候选分析").exists())
            self.assertFalse((cache / "语义补漏清单.json").exists())
            self.assertFalse((cache / "实体别名称呼账本.json").exists())
            self.assertEqual(paths, ensure_coreference_cache_layout(cache))

    def test_conflicting_old_and_new_entries_fail_without_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            old = cache / "候选分析"
            new = cache / "身份消解" / "候选"
            old.mkdir(parents=True)
            new.mkdir(parents=True)
            (old / "第001集.json").write_text("old", encoding="utf-8")
            (new / "第001集.json").write_text("new", encoding="utf-8")

            with self.assertRaisesRegex(CoreferenceStorageError, "新旧身份消解路径同时存在"):
                ensure_coreference_cache_layout(cache)

            self.assertEqual("old", (old / "第001集.json").read_text(encoding="utf-8"))
            self.assertEqual("new", (new / "第001集.json").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
