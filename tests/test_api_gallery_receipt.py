from __future__ import annotations

import errno
import hashlib
import json
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = ROOT / "engine" / "scripts" / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

import api_batch.gallery_receipt as gallery_receipt_module  # noqa: E402
import api_batch.item_runner as item_runner_module  # noqa: E402
from api_batch.gallery_receipt import (  # noqa: E402
    GalleryReceiptError,
    configure_gallery_receipts,
    make_api_generation_gallery_receipt,
    write_api_generation_gallery_receipt,
    write_gallery_receipt_immutable,
)
from project_storage_layout import (  # noqa: E402
    PROJECT_STORAGE_LAYOUT_MARKER_OWNER,
    PROJECT_STORAGE_LAYOUT_VERSION,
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
        self.generation_identity = "request-api-event-a"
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

    def test_exact_receipt_is_event_stable_and_idempotent(self) -> None:
        receipt = make_api_generation_gallery_receipt(
            self.item,
            self.output,
            self.generation_identity,
        )
        output_sha = hashlib.sha256(PNG).hexdigest()
        expected_id = "img-" + hashlib.sha256(
            (
                "gallery-generation-v1\0api\0props:PROP-001-EP1"
                f"\0{output_sha}\0{self.generation_identity}"
            ).encode("utf-8")
        ).hexdigest()
        self.assertEqual(receipt["imageId"], expected_id)
        self.assertEqual(receipt["version"], 2)
        self.assertEqual(
            receipt["blobPath"],
            f"cache/图库/blobs/{output_sha[:2]}/{output_sha}.png",
        )
        self.assertEqual(receipt["usedPrompt"], self.item["prompt"])
        self.assertEqual(receipt["origin"], {"backend": "api", "kind": "generation"})
        self.assertEqual(receipt["status"], "current")
        self.assertEqual(receipt["file"]["width"], 1)
        self.assertEqual(receipt["file"]["height"], 1)

        first = write_api_generation_gallery_receipt(
            self.item,
            self.output,
            self.generation_identity,
        )
        second = write_api_generation_gallery_receipt(
            self.item,
            self.output,
            self.generation_identity,
        )
        self.assertFalse(first["reused"])
        self.assertTrue(second["reused"])
        saved = json.loads(first["path"].read_text(encoding="utf-8"))
        self.assertEqual(saved, receipt)
        blob = self.root.joinpath(*receipt["blobPath"].split("/"))
        self.assertEqual(blob.read_bytes(), PNG)
        self.output.unlink()
        self.assertEqual(blob.read_bytes(), PNG)

        conflict = dict(receipt)
        conflict["usedPrompt"] = "不同 Prompt"
        with self.assertRaisesRegex(GalleryReceiptError, "禁止覆盖"):
            write_gallery_receipt_immutable(self.root, conflict)

    def test_grouped_layout_writes_gallery_ledger_below_project_envelope(self) -> None:
        (self.root / ".ka" / "state").mkdir(parents=True)
        (self.root / "cache" / ".layout.json").write_text(
            json.dumps({
                "version": PROJECT_STORAGE_LAYOUT_VERSION,
                "owner": PROJECT_STORAGE_LAYOUT_MARKER_OWNER,
            }),
            encoding="utf-8",
        )
        receipt = make_api_generation_gallery_receipt(
            self.item,
            self.output,
            self.generation_identity,
        )
        output_sha = hashlib.sha256(PNG).hexdigest()
        self.assertEqual(
            receipt["blobPath"],
            f".ka/state/gallery/blobs/{output_sha[:2]}/{output_sha}.png",
        )

        written = write_gallery_receipt_immutable(self.root, receipt)

        self.assertEqual(
            written["path"].parent,
            self.root.resolve() / ".ka" / "state" / "gallery" / "receipts",
        )
        self.assertTrue(self.root.joinpath(*receipt["blobPath"].split("/")).is_file())
        self.assertFalse((self.root / "state").exists())

        pre_envelope_receipt = dict(receipt)
        pre_envelope_receipt["blobPath"] = receipt["blobPath"].removeprefix(".ka/")
        written["path"].write_text(
            json.dumps(pre_envelope_receipt, ensure_ascii=False),
            encoding="utf-8",
        )
        reused = write_gallery_receipt_immutable(self.root, receipt)
        self.assertTrue(reused["reused"])

    def test_identical_pngs_from_distinct_remote_events_share_blob_not_receipt(self) -> None:
        first = write_api_generation_gallery_receipt(
            self.item,
            self.output,
            "request-api-event-a",
        )
        same_bytes_and_prompt = write_api_generation_gallery_receipt(
            self.item,
            self.output,
            "request-api-event-b",
        )
        different_prompt = write_api_generation_gallery_receipt(
            {**self.item, "prompt": "different exact prompt"},
            self.output,
            "request-api-event-c",
        )

        image_ids = {
            first["receipt"]["imageId"],
            same_bytes_and_prompt["receipt"]["imageId"],
            different_prompt["receipt"]["imageId"],
        }
        self.assertEqual(len(image_ids), 3)
        self.assertEqual(
            {
                first["receipt"]["blobPath"],
                same_bytes_and_prompt["receipt"]["blobPath"],
                different_prompt["receipt"]["blobPath"],
            },
            {first["receipt"]["blobPath"]},
        )
        self.assertEqual(
            len(list((self.root / "cache" / "图库" / "blobs").glob("*/*.png"))),
            1,
        )

    def test_non_generate_operation_does_not_write_a_receipt(self) -> None:
        redraw = dict(self.item, operation="reference_redraw")
        self.assertIsNone(write_api_generation_gallery_receipt(
            redraw,
            self.output,
            self.generation_identity,
        ))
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
            return write_api_generation_gallery_receipt(
                item,
                output,
                f"request-parallel-{index}",
            )

        with ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(write_one, range(8)))
        self.assertEqual(len({result["receipt"]["imageId"] for result in results}), 8)
        self.assertTrue(all(result["path"].is_file() for result in results))
        blobs = list((self.root / "cache" / "图库" / "blobs").glob("*/*.png"))
        self.assertEqual(len(blobs), 1)

    def test_output_argument_must_match_the_queue_path(self) -> None:
        other = self.output.with_name("other.png")
        other.write_bytes(PNG)
        with self.assertRaisesRegex(GalleryReceiptError, "outputPath 不一致"):
            make_api_generation_gallery_receipt(
                self.item,
                other,
                self.generation_identity,
            )

    def test_source_change_between_snapshot_and_commit_is_rejected(self) -> None:
        receipt = make_api_generation_gallery_receipt(
            self.item,
            self.output,
            self.generation_identity,
        )
        self.output.write_bytes(b"not-a-png")
        with self.assertRaisesRegex(GalleryReceiptError, "交付副本"):
            write_gallery_receipt_immutable(self.root, receipt)
        receipt_path = self.root / "cache" / "图库" / "receipts" / f"{receipt['imageId']}.json"
        self.assertFalse(receipt_path.exists())

    def test_corrupt_existing_blob_is_never_silently_replaced(self) -> None:
        receipt = make_api_generation_gallery_receipt(
            self.item,
            self.output,
            self.generation_identity,
        )
        write_gallery_receipt_immutable(self.root, receipt)
        blob = self.root.joinpath(*receipt["blobPath"].split("/"))
        blob.write_bytes(b"corrupt")
        with self.assertRaisesRegex(GalleryReceiptError, "不可变 blob"):
            write_gallery_receipt_immutable(self.root, receipt)
        self.assertEqual(blob.read_bytes(), b"corrupt")

    def test_concurrent_receipt_reuse_cleans_temp_before_directory_sync(self) -> None:
        receipt = make_api_generation_gallery_receipt(
            self.item,
            self.output,
            self.generation_identity,
        )
        gallery_receipt_module._install_gallery_blob(self.root, receipt)
        receipt_dir = self.root.resolve() / "cache" / "图库" / "receipts"
        target = receipt_dir / f"{receipt['imageId']}.json"
        sync_events = []

        def publish_competing_receipt(_source, linked_target):
            self.assertEqual(Path(linked_target), target)
            target.write_text(
                json.dumps(receipt, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            raise FileExistsError(errno.EEXIST, "simulated receipt race")

        def observe_sync(directory):
            self.assertEqual(Path(directory), receipt_dir)
            self.assertTrue(target.is_file())
            self.assertEqual(list(receipt_dir.glob(f".{receipt['imageId']}.*.tmp")), [])
            sync_events.append("synced")

        with patch.object(
            gallery_receipt_module.os,
            "link",
            side_effect=publish_competing_receipt,
        ), patch.object(
            gallery_receipt_module,
            "_sync_directory",
            side_effect=observe_sync,
        ):
            result = write_gallery_receipt_immutable(self.root, receipt)

        self.assertTrue(result["reused"])
        self.assertEqual(sync_events, ["synced"])

    def test_request_id_survives_submit_response_loss_and_drives_receipt_identity(self) -> None:
        class MemoryStore:
            def __init__(self) -> None:
                self.state = {}
                self.generation_started_backends = []

            def set(self, _key: str, value: dict) -> None:
                self.state = dict(value)

            def record_generation_started(self, backend: str) -> None:
                self.generation_started_backends.append(backend)

        store = MemoryStore()
        submitted_request_ids = []
        polled_ids = []
        receipt_identities = []

        def lose_submit_response(_auth, _item, _references, request_id):
            submitted_request_ids.append(request_id)
            raise item_runner_module.NetworkError("response lost after remote acceptance")

        def resume_remote_result(_auth, task_id, _on_status, **_options):
            polled_ids.append(task_id)
            return {"images": ["https://images.example/result.png"]}

        def capture_receipt_identity(_item, _output, generation_identity):
            receipt_identities.append(generation_identity)
            return {}

        item = {
            **self.item,
            "references": [],
            "operation": "generate",
        }
        patches = (
            patch.object(item_runner_module, "MAX_IMAGE_ATTEMPTS", 3),
            patch.object(item_runner_module, "PROJECT_ID", "project-test"),
            patch.object(item_runner_module, "MODEL_ID", "model-test"),
            patch.object(item_runner_module, "BASE_URL", "https://api.example"),
            patch.object(item_runner_module, "DEFAULT_ASPECT_RATIO", "1:1"),
            patch.object(item_runner_module, "DEFAULT_IMAGE_SIZE", "1K"),
            patch.object(item_runner_module, "resolve_output", return_value=self.output),
            patch.object(
                item_runner_module,
                "current_state_for_item",
                side_effect=lambda current_store, _item: dict(current_store.state),
            ),
            patch.object(item_runner_module, "remote_output_needs_reconciliation", return_value=False),
            patch.object(item_runner_module, "remote_images_for_redownload", return_value=[]),
            patch.object(item_runner_module, "valid_png", return_value=False),
            patch.object(item_runner_module, "require_new_output_target", return_value={"exists": False}),
            patch.object(item_runner_module, "require_unchanged_missing_output_baseline"),
            patch.object(item_runner_module, "api_execution_fingerprint", return_value="f" * 64),
            patch.object(item_runner_module, "submit_task", side_effect=lose_submit_response),
            patch.object(item_runner_module, "wait_for_result", side_effect=resume_remote_result),
            patch.object(
                item_runner_module,
                "download_first_valid_image",
                return_value="https://images.example/result.png",
            ),
            patch.object(
                item_runner_module,
                "write_api_generation_gallery_receipt",
                side_effect=capture_receipt_identity,
            ),
        )
        for active_patch in patches:
            active_patch.start()
            self.addCleanup(active_patch.stop)

        interrupted = item_runner_module.run_item(0, object(), item, {}, store)
        self.assertEqual(interrupted["status"], "generating")
        self.assertEqual(store.generation_started_backends, ["api"])
        persisted_request_id = store.state["requestId"]
        self.assertEqual(store.state["taskId"], persisted_request_id)
        self.assertFalse(store.state["submissionAcknowledged"])
        self.assertEqual(submitted_request_ids, [persisted_request_id])

        resumed = item_runner_module.run_item(0, object(), item, {}, store)
        self.assertEqual(resumed["status"], "completed")
        self.assertEqual(store.generation_started_backends, ["api", "api"])
        self.assertEqual(polled_ids, [persisted_request_id])
        self.assertEqual(receipt_identities, [persisted_request_id])

    def test_directory_sync_only_ignores_explicitly_unsupported_errors(self) -> None:
        with patch.object(
            gallery_receipt_module.os,
            "open",
            side_effect=OSError(errno.EINVAL, "directory fsync unsupported"),
        ):
            gallery_receipt_module._sync_directory(self.root)

        with patch.object(gallery_receipt_module.os, "open", return_value=41), patch.object(
            gallery_receipt_module.os,
            "fsync",
            side_effect=OSError(errno.EIO, "storage failure"),
        ), patch.object(gallery_receipt_module.os, "close") as close_mock:
            with self.assertRaises(OSError) as raised:
                gallery_receipt_module._sync_directory(self.root)
        self.assertEqual(raised.exception.errno, errno.EIO)
        close_mock.assert_called_once_with(41)


if __name__ == "__main__":
    unittest.main()
