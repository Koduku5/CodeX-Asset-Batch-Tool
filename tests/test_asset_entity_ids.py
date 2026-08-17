from __future__ import annotations

import sys
import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = REPO_ROOT / "engine" / "scripts" / "lib"
PIPELINE_DIR = REPO_ROOT / "engine" / "scripts" / "pipeline"
for module_dir in (LIB_DIR, PIPELINE_DIR):
    if str(module_dir) not in sys.path:
        sys.path.insert(0, str(module_dir))

from asset_record_validation import (  # noqa: E402
    complete_asset_record,
    same_subject_form_family,
    validate_asset_structure,
)
from episode_asset_merge import (  # noqa: E402
    EpisodeAssetMergeError,
    assign_asset_ids,
    ensure_no_exact_identity_conflicts,
    merge_by_name,
)
from sync_episode_analysis import UserError, validate_asset_record  # noqa: E402


def asset(
    name: str,
    asset_id: str | None = "CHAR-001-EP1",
    entity_id: str | None = None,
    *,
    order: int = 1,
) -> dict[str, object]:
    record: dict[str, object] = {
        "assetName": name,
        "productionNotes": None,
        "scriptSetting": f"{name}的剧本事实。",
        "inferenceBasis": None,
        "aliases": ["韩烈"],
        "faction": "求生者｜玩家",
        "firstRequiredEpisode": 1,
        "firstRequiredOrder": order,
    }
    if asset_id is not None:
        record["assetId"] = asset_id
    if entity_id is not None:
        record["entityId"] = entity_id
    return record


class AssetEntityIdTests(unittest.TestCase):
    def test_formal_record_accepts_legacy_or_valid_entity_id_and_rejects_invalid_id(self) -> None:
        legacy = asset("韩烈（常服造型）")
        current = asset("韩烈（常服造型）", entity_id="ENTITY-000001")
        invalid = asset("韩烈（常服造型）", entity_id="ENTITY-000000")

        self.assertTrue(complete_asset_record(
            legacy, "characters", allow_deferred_visual_fields=True,
        ))
        self.assertTrue(complete_asset_record(
            current, "characters", allow_deferred_visual_fields=True,
        ))
        self.assertFalse(complete_asset_record(
            invalid, "characters", allow_deferred_visual_fields=True,
        ))

        errors: list[str] = []
        validate_asset_structure(
            invalid,
            "characters",
            "角色记录.json[1]",
            {1},
            errors,
            allow_deferred_visual_fields=True,
        )
        self.assertTrue(any("entityId" in error for error in errors))

    def test_entity_id_is_authoritative_before_legacy_name_heuristic(self) -> None:
        same_entity_left = asset(
            "旅人", "CHAR-001-EP1", "ENTITY-000001",
        )
        same_entity_right = asset(
            "疤脸男人", "CHAR-002-EP18", "ENTITY-000001",
        )
        self.assertTrue(same_subject_form_family(same_entity_left, same_entity_right))

        same_asset = dict(same_entity_right, assetId="CHAR-001-EP1")
        self.assertFalse(same_subject_form_family(same_entity_left, same_asset))

        different_entity_left = asset(
            "韩烈（常服造型）", "CHAR-001-EP1", "ENTITY-000001",
        )
        different_entity_right = asset(
            "韩烈（战损造型）", "CHAR-002-EP18", "ENTITY-000002",
        )
        self.assertFalse(same_subject_form_family(different_entity_left, different_entity_right))

        legacy_left = asset("韩烈（常服造型）", "CHAR-001-EP1")
        legacy_right = asset("韩烈（战损造型）", "CHAR-002-EP18")
        self.assertTrue(same_subject_form_family(legacy_left, legacy_right))

    def test_shared_alias_is_many_to_many_but_canonical_name_stays_unique(self) -> None:
        same_entity = {
            "characters": [
                asset("旅人", "CHAR-001-EP1", "ENTITY-000001"),
                asset("疤脸男人", "CHAR-002-EP18", "ENTITY-000001", order=2),
            ],
            "creatures": [], "extras": [], "scenes": [], "props": [],
        }
        ensure_no_exact_identity_conflicts(same_entity)

        different_entities = {
            **same_entity,
            "characters": [
                same_entity["characters"][0],
                dict(same_entity["characters"][1], entityId="ENTITY-000002"),
            ],
        }
        ensure_no_exact_identity_conflicts(different_entities)

        canonical_collision = {
            **same_entity,
            "characters": [
                same_entity["characters"][0],
                dict(
                    same_entity["characters"][1],
                    assetName="旅人", entityId="ENTITY-000002",
                ),
            ],
        }
        with self.assertRaises(EpisodeAssetMergeError):
            ensure_no_exact_identity_conflicts(canonical_collision)

    def test_legacy_agent_input_cannot_supply_entity_id_but_registry_can_read_it(self) -> None:
        current = asset("韩烈（常服造型）", entity_id="ENTITY-000001")
        with self.assertRaises(UserError):
            validate_asset_record(
                current, "characters", 1, {1}, require_asset_id=True,
            )

        validated = validate_asset_record(
            current,
            "characters",
            1,
            {1},
            require_asset_id=True,
            allow_entity_id=True,
        )
        self.assertEqual(validated["entityId"], "ENTITY-000001")

        invalid = dict(current, entityId="ENTITY-123")
        with self.assertRaises(UserError):
            validate_asset_record(
                invalid,
                "characters",
                1,
                {1},
                require_asset_id=True,
                allow_entity_id=True,
            )

    def test_legacy_update_preserves_script_owned_entity_id(self) -> None:
        existing_record = asset(
            "韩烈（常服造型）", "CHAR-001-EP1", "ENTITY-000001",
        )
        incoming_record = asset("韩烈（常服造型）", "CHAR-001-EP1")
        existing = {
            "characters": [existing_record],
            "creatures": [], "extras": [], "scenes": [], "props": [],
        }
        incoming = {
            "characters": [incoming_record],
            "creatures": [], "extras": [], "scenes": [], "props": [],
        }

        assign_asset_ids(existing, incoming)
        self.assertEqual(incoming_record["entityId"], "ENTITY-000001")
        merged = merge_by_name(existing["characters"], incoming["characters"])
        self.assertEqual(merged[0]["entityId"], "ENTITY-000001")

        forged = dict(incoming_record, entityId="ENTITY-000002")
        with self.assertRaises(EpisodeAssetMergeError):
            merge_by_name(existing["characters"], [forged])


if __name__ == "__main__":
    unittest.main()
