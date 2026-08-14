import sys
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LIB = ROOT / "engine" / "scripts" / "lib"
if str(LIB) not in sys.path:
    sys.path.insert(0, str(LIB))

from asset_appearance_statistics import (  # noqa: E402
    apply_pending_contribution_resolutions,
    assign_pending_contribution,
    build_initial_appearance_ledger,
    drop_pending_contribution,
    render_character_appearance_records,
    render_character_appearance_statistics,
    validate_appearance_ledger,
)


CATEGORIES = ("characters", "creatures", "extras", "scenes", "props")


def candidate(
    candidate_id, category, episode, order, name, *mentions,
):
    return {
        "candidateId": candidate_id,
        "category": category,
        "episode": episode,
        "firstRequiredOrder": order,
        "proposedName": name,
        "mentions": [
            {"presence": presence, "sceneAnchorBlockId": anchor}
            for presence, anchor in mentions
        ],
    }


def pending(candidate_value, pending_id):
    return {
        "pendingId": pending_id,
        "proposedCategory": candidate_value["category"],
        "episode": candidate_value["episode"],
        "firstRequiredOrder": candidate_value["firstRequiredOrder"],
        "candidate": candidate_value["proposedName"],
    }


def assets(*records):
    value = {category: [] for category in CATEGORIES}
    for category, entity_id, asset_id in records:
        value[category].append({"entityId": entity_id, "assetId": asset_id})
    return value


class AppearanceStatisticsTests(unittest.TestCase):
    def test_large_pending_batch_is_resolved_in_one_complete_pass(self):
        total = 1500
        ledger = {
            "version": 1,
            "contributions": [
                {
                    "candidateId": f"CAND-{index:04d}",
                    "entityId": None,
                    "pendingId": f"PENDING-{index:04d}",
                    "episodeIds": [1],
                    "sceneIds": [f"EP0001:SCENE-{index:04d}"],
                    "speakingSceneIds": [],
                    "mentionedOnlySceneIds": [],
                }
                for index in range(total)
            ],
        }
        assignments = {
            f"PENDING-{index:04d}": f"ENTITY-{index + 1:06d}"
            for index in range(total - 5)
        }
        excluded = {f"PENDING-{index:04d}" for index in range(total - 5, total)}

        resolved = apply_pending_contribution_resolutions(
            ledger, assignments, excluded,
        )

        self.assertEqual(total - 5, len(resolved["contributions"]))
        self.assertTrue(all(item["pendingId"] is None for item in resolved["contributions"]))

    def test_merge_unions_exact_sets_without_double_counting(self):
        first = candidate(
            "EP0001-CHAR-C0001", "characters", 1, 1, "韩烈",
            ("speaking", "EP0001-B00001"),
            ("visible", "EP0001-B00001"),
        )
        unresolved = candidate(
            "EP0001-CHAR-C0002", "characters", 1, 2, "疤脸男人",
            ("speaking", "EP0001-B00001"),
            ("mentioned_only", "EP0001-B00002"),
        )
        pending_id = "PENDING-CHAR-0000000000000001"
        ledger = build_initial_appearance_ledger(
            [first, unresolved],
            {first["candidateId"]: "ENTITY-000001"},
            {unresolved["candidateId"]},
            [pending(unresolved, pending_id)],
        )

        merged = assign_pending_contribution(ledger, pending_id, "ENTITY-000001")
        record = render_character_appearance_records(
            merged, assets(("characters", "ENTITY-000001", "CHAR-001-EP1")),
        )[0]

        self.assertEqual(1, record["episodeCount"])
        self.assertEqual(1, record["sceneCount"])
        self.assertEqual(1, record["speakingSceneCount"])
        self.assertEqual(1, record["mentionedOnlySceneCount"])
        self.assertEqual([1], record["episodeIds"])

    def test_new_character_form_selects_prior_extras_entity(self):
        extra = candidate(
            "EP0001-CROWD-C0001", "extras", 1, 1, "旅人",
            ("visible", "EP0001-B00001"),
        )
        character_form = candidate(
            "EP0018-CHAR-C0001", "characters", 18, 1, "韩烈",
            ("speaking", "EP0018-B00003"),
        )
        pending_id = "PENDING-CHAR-0000000000000018"
        ledger = build_initial_appearance_ledger(
            [extra, character_form],
            {extra["candidateId"]: "ENTITY-000007"},
            {character_form["candidateId"]},
            [pending(character_form, pending_id)],
        )

        reassigned = assign_pending_contribution(ledger, pending_id, "ENTITY-000007")
        records = render_character_appearance_records(reassigned, assets(
            ("extras", "ENTITY-000007", "CROWD-001-EP1"),
            ("characters", "ENTITY-000007", "CHAR-001-EP18"),
        ))

        self.assertEqual(1, len(records))
        self.assertEqual(
            ["CHAR-001-EP18", "CROWD-001-EP1"], records[0]["assetIds"],
        )
        self.assertEqual("CHAR-001-EP18", records[0]["assetId"])
        self.assertEqual([1, 18], records[0]["episodeIds"])
        self.assertEqual(2, records[0]["sceneCount"])

    def test_exclude_drops_pending_events(self):
        stable = candidate(
            "EP0002-CHAR-C0001", "characters", 2, 1, "林雪",
            ("visible", "EP0002-B00001"),
        )
        excluded = candidate(
            "EP0030-CHAR-C0001", "characters", 30, 1, "同名路人",
            ("speaking", "EP0030-B00001"),
        )
        pending_id = "PENDING-CHAR-0000000000000030"
        ledger = build_initial_appearance_ledger(
            [stable, excluded],
            {stable["candidateId"]: "ENTITY-000002"},
            {excluded["candidateId"]},
            [pending(excluded, pending_id)],
        )

        dropped = drop_pending_contribution(ledger, pending_id)
        self.assertEqual(1, len(dropped["contributions"]))
        record = render_character_appearance_records(
            dropped, assets(("characters", "ENTITY-000002", "CHAR-001-EP2")),
        )[0]
        self.assertEqual([2], record["episodeIds"])
        self.assertEqual(0, record["speakingSceneCount"])

    def test_renderer_uses_compacted_asset_ids_not_ledger_history(self):
        current = candidate(
            "EP0008-CHAR-C0001", "characters", 8, 1, "赵媛",
            ("speaking", "EP0008-B00001"),
        )
        ledger = build_initial_appearance_ledger(
            [current], {current["candidateId"]: "ENTITY-000009"}, set(), [],
        )
        normalized = validate_appearance_ledger(ledger)

        document = render_character_appearance_statistics(normalized, assets(
            ("characters", "ENTITY-000009", "CHAR-001-EP8"),
            ("characters", "ENTITY-000009", "CHAR-002-EP30"),
        ))

        self.assertEqual(2, document["version"])
        self.assertEqual(
            ["CHAR-001-EP8", "CHAR-002-EP30"],
            document["records"][0]["assetIds"],
        )
        self.assertEqual("CHAR-001-EP8", document["records"][0]["assetId"])
        self.assertNotIn("assetId", normalized["contributions"][0])
        self.assertEqual(
            "兼容旧读取器的主要角色视觉形态资产编号",
            document["definitions"]["assetId"],
        )


if __name__ == "__main__":
    unittest.main()
