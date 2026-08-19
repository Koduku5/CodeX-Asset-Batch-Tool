from __future__ import annotations

import json

from .screenplay_parser import ScenePacket


_BLOCK_CODES = {
    "stage_direction": "s", "bracket_annotation": "b", "voice_dialogue": "v",
    "scene_heading": "h", "scene_cast": "c", "episode_preamble": "p", "episode_end": "e",
}
_VISIBILITY_CODES = {
    "direct_visual": "d", "audio_only": "a", "onscreen_media": "m", "mixed": "x",
    "structural": "s", "conditional": "c", "mixed_or_unknown": "u",
    "declared_not_visible": "n", "structural_not_appearance": "n",
}
_TAG_CODES = {
    "performance_action": "p", "object_interaction": "o", "appearance_state": "f",
    "camera_direction": "c", "screen_media": "m", "audio_direction": "a",
    "transition_temporal": "t", "production_note": "n", "bracket_annotation": "b",
}
_DELIVERY_CODES = {
    "off_screen": "o", "voice_over": "v", "phone": "p", "broadcast": "b",
    "recorded_media": "r", "system_voice": "s",
}


def _compact_hints(packet: ScenePacket) -> list[list[object]]:
    rows: list[list[object]] = []
    for hint in packet.structure_hints:
        row: list[object] = [hint["b"], _BLOCK_CODES[hint["k"]]]
        if "v" in hint:
            row.append(_VISIBILITY_CODES[hint["v"]])
        if "t" in hint:
            row.append("".join(_TAG_CODES[tag] for tag in hint["t"]))
        if "d" in hint:
            row.append(_DELIVERY_CODES.get(hint["d"], hint["d"]))
        if hint["k"] == "scene_heading":
            row.extend([hint.get("location"), hint.get("time"), hint.get("space")])
            while row and row[-1] is None:
                row.pop()
        elif hint["k"] == "scene_cast":
            row.append(hint.get("cast", []))
        rows.append(row)
    return rows


def build_observation_delta_v2_prompt(packet: ScenePacket) -> str:
    screenplay = packet.text
    for index, block_id in enumerate(packet.block_ids, 1):
        screenplay = screenplay.replace(f"[{block_id}]", f"[{index}]")
    envelope = {
        "engineMode": "observation_delta_v2", "p": packet.packet_id,
        "n": len(packet.block_ids), "h": _compact_hints(packet), "script": screenplay,
    }
    return f"""使用 $ka-episode-asset-analysis 完成独立场景包事实观察，遵循随附 Observation 规则。

返回紧凑 wire v2。schema 中字段是 wire 缩写：只写不能由本地剧本恢复的语义。不可输出完整 blockId、coverage、scene、顺序、制作资格、事实/关系/事件复述句或排除理由；所有证据使用 `b` 的 block 正整数序号。本地用原文和 predicate 回填这些字段。

输入 `h` 每行依次是 `[块序号,块型,可见性,标签/附加字段]`。块型：s舞台、b括号媒介、v画外对白、h场标、c声明人物、p/e结构；可见性：d直接可见、a纯声音、m屏幕媒介、x混合、s结构、c条件、u不确定、n不算出场；舞台标签串：p表演、o物件交互、f外观变化候选、c镜头、m屏幕、a声音、t时序、n制作备注、b括号。f 只表示变化待判，不能直接拆形态；u 必须读原文。

直接可见主体、物件、服装、容器、固定设施、空间必须有 observation 与 appearance。每个 observation 的 `m` 必须至少包含一个直接支持其存在或提及的 block 序号；没有 `m`、appearance、别名、锚点或事实支撑的空 subject 绝不能输出。声音/提及不能有 appearance，但若其身份事实需要 `f.s` 指向，仍必须建立无 appearance 的 observation 并在 `m` 给证据。每个 `f.s` 非 null 的值必须对应一个 observation `k`；纯全局世界事实才写 `s:null`。人数明确且成员可分别动作、位置可辨、被点名或可能分别承担关系时，输出体系和每个成员实例；实例以 `member_of` relation 指向体系。视觉 cue `q` 只写最短可比较原文短语。

输入：
{json.dumps(envelope, ensure_ascii=False, separators=(',', ':'))}
"""
