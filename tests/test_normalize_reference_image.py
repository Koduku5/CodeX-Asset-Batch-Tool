import importlib.util
import tempfile
import unittest
from pathlib import Path

from PIL import Image


MODULE_PATH = Path(__file__).parents[1] / "engine" / "scripts" / "pipeline" / "normalize_reference_image.py"
SPEC = importlib.util.spec_from_file_location("normalize_reference_image", MODULE_PATH)
NORMALIZER = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(NORMALIZER)


class NormalizeReferenceImageTests(unittest.TestCase):
    def test_normalization_limits_the_image_viewer_payload_and_edge(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source.png"
            destination = Path(directory) / "normalized.png"
            Image.new("RGB", (2050, 32), (32, 96, 160)).save(source, format="PNG")

            NORMALIZER.normalize_reference_image(
                source,
                destination,
                NORMALIZER.HARD_MAX_BYTES,
                NORMALIZER.HARD_MAX_PIXELS,
            )

            self.assertLessEqual(destination.stat().st_size, NORMALIZER.VIEWER_MAX_BYTES)
            with Image.open(destination) as normalized:
                self.assertEqual(max(normalized.size), NORMALIZER.VIEWER_MAX_EDGE)


if __name__ == "__main__":
    unittest.main()
