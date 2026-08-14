from __future__ import annotations

import sys
import time
import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = REPO_ROOT / "engine" / "scripts" / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from asset_world_context import attach_world_contexts, build_world_context  # noqa: E402


def asset(
    asset_id: str,
    category: str,
    name: str,
    setting: str,
    faction: str | None = None,
) -> dict[str, object]:
    value = {
        "category": category,
        "assetId": asset_id,
        "assetName": name,
        "scriptSetting": setting,
        "aliases": [],
        "firstRequiredEpisode": 1,
        "firstRequiredOrder": 1,
    }
    if faction is not None:
        value["faction"] = faction
    return value


class AssetWorldContextTest(unittest.TestCase):
    def test_all_five_asset_routes_recall_their_own_world_anchor(self) -> None:
        records = [
            {"item": "青云宗｜服饰材料", "content": "青云宗成员使用厚织物、皮革与金属扣件制作耐寒服装。"},
            {"item": "雾沼｜生态条件", "content": "雾沼水汽浓重，生物表面长期附着湿润泥膜与水生苔藓。"},
            {"item": "城防军｜制服制度", "content": "城防军采用深蓝制式制服和可见金属身份徽记。"},
            {"item": "C0372冻土区｜环境资源", "content": "C0372冻土区严寒但矿物和耐寒植被资源丰富。"},
            {"item": "晶髓能源｜使用结构", "content": "晶髓设备必须使用封闭金属管线隔离未经净化的能源。"},
        ]
        cases = [
            (asset("CHAR-001-EP1", "characters", "李掌门", "李掌门在寒冷山地活动。", "青云宗｜掌门"), "青云宗｜服饰材料"),
            (asset("CREATURE-001-EP1", "creatures", "雾沼鳄", "雾沼鳄生活在雾沼。", "雾沼生态｜掠食者"), "雾沼｜生态条件"),
            (asset("CROWD-001-EP1", "extras", "城防军士兵", "普通城防军巡逻人员。", "王城｜城防军"), "城防军｜制服制度"),
            (asset("SCENE-001-EP1", "scenes", "C0372冻土区", "寒冷的C0372冻土荒原。"), "C0372冻土区｜环境资源"),
            (asset("PROP-001-EP1", "props", "晶髓发动机", "由晶髓供能的机械装置。"), "晶髓能源｜使用结构"),
        ]
        for current, expected_item in cases:
            with self.subTest(assetId=current["assetId"]):
                context = build_world_context(current, records, "人类依赖受限资源维持聚居体系。")
                selected = {fact["item"] for fact in context["relevantWorldFacts"]}
                self.assertIn(expected_item, selected)
                self.assertEqual(context["assetId"], current["assetId"])
                self.assertLessEqual(len(selected), 8)

    def test_enum_regex_and_normalized_overlap_recover_missing_proper_name(self) -> None:
        current = asset(
            "CHAR-002-EP8", "characters", "旅人", "旅人长期在寒冷冻土荒原求生。", "无明确阵营｜独立个体",
        )
        records = [{
            "item": "C0372冻土区｜环境资源",
            "content": "C0372冻土区属于极寒冻土环境，但矿物和耐寒植被资源丰富。",
        }]
        context = build_world_context(current, records, "人类被投放到不同求生区域。")
        self.assertEqual([fact["item"] for fact in context["relevantWorldFacts"]], [records[0]["item"]])
        matched = context["relevantWorldFacts"][0]["matchedBy"]
        self.assertTrue(any(item.startswith("normalized_overlap:") for item in matched))
        self.assertIn("enum:cold_environment", matched)
        self.assertIn("regex:temperature", matched)

    def test_facts_already_supplied_verbatim_are_not_duplicated(self) -> None:
        content = "C0372冻土区严寒但矿物和耐寒植被资源丰富。"
        current = asset("SCENE-002-EP1", "scenes", "C0372冻土区", "寒冷的C0372冻土荒原。")
        context = build_world_context(
            current,
            [{"item": "C0372冻土区｜环境资源", "content": content}],
            f"人类被投放到求生区域。{content}",
        )
        self.assertEqual(context["relevantWorldFacts"], [])
        self.assertEqual(context["retrievalSummary"]["omittedAsDuplicate"], 1)

    def test_high_frequency_generic_channel_is_bounded(self) -> None:
        records = [
            {"item": f"寒区{i}｜气候", "content": f"寒区{i}长期寒冷并存在低温天气。"}
            for i in range(45)
        ]
        current = asset("CHAR-003-EP1", "characters", "无名旅人", "一名在寒冷环境活动的旅人。")
        context = build_world_context(current, records, "不同区域具有不同生存条件。")
        self.assertEqual(context["relevantWorldFacts"], [])
        self.assertEqual(context["retrievalSummary"]["sourceFactCount"], 45)

    def test_context_package_is_capped_at_eight_ranked_facts(self) -> None:
        records = [
            {"item": f"C0372冻土区｜规则{i}", "content": f"C0372冻土区的稳定机制{i}会改变材料选择{i}。"}
            for i in range(10)
        ]
        current = asset("SCENE-008-EP1", "scenes", "C0372冻土区", "C0372冻土区的荒原。")
        context = build_world_context(current, records, "人类被投放到求生区域。")
        self.assertEqual(len(context["relevantWorldFacts"]), 8)
        self.assertEqual(context["retrievalSummary"]["matchedFactCount"], 10)
        self.assertTrue(context["retrievalSummary"]["truncated"])

    def test_stage_boundary_is_preserved_with_the_visual_asset_scope(self) -> None:
        current = asset(
            "SCENE-009-EP18", "scenes", "冻土庇护所（升级后）",
            "C0372冻土区的庇护所在升级后形成封闭保温层。",
        )
        current["firstRequiredEpisode"] = 18
        content = "庇护所升级前依赖壁炉供暖；升级后形成封闭保温层，但入口仍需保留防风结构。"
        context = build_world_context(
            current,
            [{"item": "冻土庇护所｜阶段性结构", "content": content}],
            "人类依靠系统生成的庇护所生存。",
        )
        self.assertEqual(context["scope"]["firstRequiredEpisode"], 18)
        self.assertEqual(context["relevantWorldFacts"][0]["content"], content)
        self.assertTrue(context["relevantWorldFacts"][0]["containsStageBoundary"])

    def test_same_entity_visual_forms_receive_separate_context_packages(self) -> None:
        frozen = asset(
            "CHAR-011-EP1", "characters", "韩烈（冻土初始形态）",
            "韩烈在C0372冻土区穿着初始求生服。",
        )
        battle = asset(
            "CHAR-012-EP19", "characters", "韩烈（熔岩战斗形态）",
            "韩烈进入L190熔岩区后换用耐火战斗服。",
        )
        frozen["entityId"] = battle["entityId"] = "ENTITY-000007"
        battle["firstRequiredEpisode"] = 19
        facts = [
            {"item": "C0372冻土区｜环境", "content": "C0372冻土区严寒，常规衣料必须多层保温。"},
            {"item": "L190熔岩区｜环境", "content": "L190熔岩区存在高温飞灰，外层材料必须耐火。"},
        ]

        contextual = attach_world_contexts(
            [frozen, battle], facts, "人类被投放到不同的求生区域。",
        )

        self.assertEqual("ENTITY-000007", contextual[0]["entityId"])
        self.assertEqual("ENTITY-000007", contextual[1]["entityId"])
        self.assertEqual("CHAR-011-EP1", contextual[0]["worldContext"]["assetId"])
        self.assertEqual("CHAR-012-EP19", contextual[1]["worldContext"]["assetId"])
        self.assertEqual(["C0372冻土区｜环境"], [
            item["item"] for item in contextual[0]["worldContext"]["relevantWorldFacts"]
        ])
        self.assertEqual(["L190熔岩区｜环境"], [
            item["item"] for item in contextual[1]["worldContext"]["relevantWorldFacts"]
        ])

    def test_large_fact_library_remains_bounded_and_exact(self) -> None:
        records = [
            {"item": f"ZONE{i:04d}｜环境资源", "content": f"ZONE{i:04d}具有独立材料M{i:04d}和寒冷气候。"}
            for i in range(600)
        ]
        assets = [
            asset(f"SCENE-{i + 1:03d}-EP1", "scenes", f"ZONE{i:04d}", f"ZONE{i:04d}的室外区域。")
            for i in range(120)
        ]
        started = time.perf_counter()
        contextual = attach_world_contexts(assets, records, "人类被分配到不同生存区域。")
        elapsed = time.perf_counter() - started
        self.assertLess(elapsed, 5.0)
        for index, current in enumerate(contextual):
            facts = current["worldContext"]["relevantWorldFacts"]
            self.assertEqual([fact["item"] for fact in facts], [f"ZONE{index:04d}｜环境资源"])
            self.assertFalse(current["worldContext"]["retrievalSummary"]["truncated"])


if __name__ == "__main__":
    unittest.main()
