import sys
import unittest
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "engine" / "scripts" / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from screenplay_structure import link_episode_structures, parse_episode_structure


def blocks(episode, values):
    return [
        {"blockId": f"EP{episode:04d}-B{index:05d}", "paragraphIndex": index, "text": text}
        for index, text in enumerate(values, start=1)
    ]


class ScreenplayStructureTests(unittest.TestCase):
    def test_scene_dialogue_and_cross_episode_handoff_are_deterministic(self):
        first = blocks(1, ["## 第1集", "【渡口，夜。】", "男人：明晚去魏鹤钟表铺。"])
        second = blocks(2, ["## 第2集", "【魏鹤钟表铺·前厅，傍晚。】", "男人换下雨斗篷。", "魏鹤：砚台，过来。"])
        episodes = {
            1: {"structure": parse_episode_structure(1, first)},
            2: {"structure": parse_episode_structure(2, second)},
        }
        link_episode_structures(episodes)
        one = episodes[1]["structure"]
        self.assertEqual(one["scenes"][0]["location"], "渡口")
        self.assertEqual(one["units"][-1]["speaker"], "男人")
        self.assertTrue(any(
            item["type"] == "direct_address" and item["actor"] == "魏鹤" and item["target"] == "砚台"
            for item in episodes[2]["structure"]["interactions"]
        ))
        link = one["sceneLinks"][0]
        self.assertEqual(link["targetSceneId"], "EP0002-SC001")
        self.assertEqual(link["candidateSubjectRoutes"][0]["targetBlockId"], "EP0002-B00003")

    def test_headingless_episode_has_one_stable_scene(self):
        parsed = parse_episode_structure(3, blocks(3, ["男人：出发。", "他拿着钥匙。"]))
        self.assertEqual(parsed["scenes"][0]["sceneId"], "EP0003-SC001")
        self.assertEqual(len(parsed["units"]), 2)


if __name__ == "__main__":
    unittest.main()
