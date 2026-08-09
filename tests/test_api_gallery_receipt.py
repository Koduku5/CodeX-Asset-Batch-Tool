from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = ROOT / "engine" / "scripts" / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from api_batch.gallery_receipt import (  # noqa: E402
    GalleryReceiptError,
    configure_gallery_receipts,
    make_api_generation_gallery_receipt,
    write_api_generation_gallery_receipt,
    write_gallery_receipt_immutable,
)


PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c02"
    "0000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082"
)


class ApiGalleryReceiptTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="ka-api-gallery-receipt-")
        self.root = Path(self.temp.name)
        self.output_root = self.root / "输出" / "资产图"
        self.output = self.output_root / "道具" / "PROP-001-EP1_钥匙.png"
        self.output.parent.mkdir(parents=True)
        (self.root / "cache").mkdir()
        self.output.write_bytes(PNG)
        configure_gallery_receipts(
            skill_root=self.root,
            image_output_root=self.output_root,
            directory_redraw_mode=False,
        )
        self.item = {
            "key": "道具:PROP-001-EP1",
            "sheetName": "道具",
            "assetId": "PROP-001-EP1",
            "assetName": "钥匙",
            "prompt": "逐字发送给 API 的 Prompt\n保留换行与空格  ",
            "outputPath": "输出/资产图/道具/PROP-001-EP1_钥匙.png",
            "inputFingerprint": "1" * 64,
        }

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_exact_receipt_is_historical_id_compatible_and_idempotent(self) -> None:
        receipt = make_api_generation_gallery_receipt(self.item, self.output)
        output_sha = hashlib.sha256(PNG).hexdigest()
        expected_id = "img-" + hashlib.sha256(
            f"props:PROP-001-EP1\0{output_sha}".encode("utf-8")
        ).hexdigest()
        self.assertEqual(receipt["imageId"], expected_id)
        self.assertEqual(receipt["usedPrompt"], self.item["prompt"])
        self.assertEqual(receipt["origin"], {"backend": "api", "kind": "generation"})
        self.assertEqual(receipt["status"], "current")
        self.assertEqual(receipt["file"]["width"], 1)
        self.assertEqual(receipt["file"]["height"], 1)

        first = write_api_generation_gallery_receipt(self.item, self.output)
        second = write_api_generation_gallery_receipt(self.item, self.output)
        self.assertFalse(first["reused"])
        self.assertTrue(second["reused"])
        saved = json.loads(first["path"].read_text(encoding="utf-8"))
        self.assertEqual(saved, receipt)

        conflict = dict(receipt)
        conflict["usedPrompt"] = "不同 Prompt"
        with self.assertRaisesRegex(GalleryReceiptError, "禁止覆盖"):
            write_gallery_receipt_immutable(self.root, conflict)

    def test_non_generate_operation_does_not_write_a_receipt(self) -> None:
        redraw = dict(self.item, operation="reference_redraw")
        self.assertIsNone(write_api_generation_gallery_receipt(redraw, self.output))
        receipt_dir = self.root / "cache" / "图库" / "receipts"
        self.assertFalse(receipt_dir.exists())

    def test_parallel_workers_create_directories_and_distinct_receipts_safely(self) -> None:
        barrier = threading.Barrier(8)

        def write_one(index: int) -> dict:
            asset_id = f"PROP-{index + 10:03d}-EP1"
            relative = f"输出/资产图/道具/{asset_id}_道具{index}.png"
            output = self.root.joinpath(*relative.split("/"))
            output.write_bytes(PNG)
            item = {
                **self.item,
                "key": f"道具:{asset_id}",
                "assetId": asset_id,
                "assetName": f"道具{index}",
                "outputPath": relative,
                "inputFingerprint": f"{index + 2:x}" * 64,
            }
            barrier.wait(timeout=5)
            return write_api_generation_gallery_receipt(item, output)

        with ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(write_one, range(8)))
        self.assertEqual(len({result["receipt"]["imageId"] for result in results}), 8)
        self.assertTrue(all(result["path"].is_file() for result in results))

    def test_output_argument_must_match_the_queue_path(self) -> None:
        other = self.output.with_name("other.png")
        other.write_bytes(PNG)
        with self.assertRaisesRegex(GalleryReceiptError, "outputPath 不一致"):
            make_api_generation_gallery_receipt(self.item, other)


if __name__ == "__main__":
    unittest.main()
