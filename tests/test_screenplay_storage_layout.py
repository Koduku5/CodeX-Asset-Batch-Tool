import json
import tempfile
import unittest
from pathlib import Path

from engine.scripts.lib.screenplay_storage_layout import (
    ScreenplayStorageLayoutError,
    resolve_screenplay_cache_root,
    screenplay_cache_layout_version,
)


class ScreenplayStorageLayoutTests(unittest.TestCase):
    def test_defaults_to_v2_and_can_explicitly_select_empty_v1(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "cache").mkdir()
            canonical_root = root.resolve()
            self.assertEqual(
                canonical_root / "cache" / "screenplay",
                resolve_screenplay_cache_root(root),
            )
            self.assertEqual(
                canonical_root / "cache",
                resolve_screenplay_cache_root(root, default_layout_version=1),
            )
            self.assertEqual(1, screenplay_cache_layout_version(root, canonical_root / "cache"))
            self.assertEqual(2, screenplay_cache_layout_version(root, canonical_root / "cache" / "screenplay"))

    def test_manifest_selects_exact_layout_and_conflicts_fail_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            legacy = root / "cache"
            current = legacy / "screenplay"
            current.mkdir(parents=True)
            manifest = {"owner": "screenplay-pipeline", "layoutVersion": 2}
            (current / "screenplay-manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            self.assertEqual(current.resolve(), resolve_screenplay_cache_root(root))
            (legacy / "阅读进度.json").write_text("{}", encoding="utf-8")
            self.assertEqual(current.resolve(), resolve_screenplay_cache_root(root))
            (legacy / "screenplay-manifest.json").write_text(
                json.dumps({"owner": "screenplay-pipeline", "layoutVersion": 1}), encoding="utf-8"
            )
            with self.assertRaises(ScreenplayStorageLayoutError):
                resolve_screenplay_cache_root(root)


if __name__ == "__main__":
    unittest.main()
