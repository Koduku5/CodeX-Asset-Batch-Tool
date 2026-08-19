from __future__ import annotations

import json

from .screenplay_parser import ScenePacket


def build_observation_delta_v2_prompt(packet: ScenePacket) -> str:
    screenplay = packet.text
    for index, block_id in enumerate(packet.block_ids, 1):
        screenplay = screenplay.replace(f"[{block_id}]", f"[{index}]")
    envelope = {"engineMode": "observation_delta_v2", "p": packet.packet_id, "n": len(packet.block_ids), "script": screenplay}
    return f"""使用 $ka-episode-asset-analysis 完成独立场景包事实观察，遵循随附 Observation 规则。

返回紧凑 wire v2。schema 中字段是 wire 缩写：只写不能由本地剧本恢复的语义。不可输出完整 blockId、coverage、scene、顺序、制作资格、事实/关系/事件复述句或排除理由；所有证据使用 `b` 的 block 正整数序号。本地用原文和 predicate 回填这些字段。

直接可见主体、物件、服装、容器、固定设施、空间必须有 observation 与 appearance。每个 observation 的 `m` 必须至少包含一个直接支持其存在或提及的 block 序号；没有 `m`、appearance、别名、锚点或事实支撑的空 subject 绝不能输出。声音/提及不能有 appearance，但若其身份事实需要 `f.s` 指向，仍必须建立无 appearance 的 observation 并在 `m` 给证据。每个 `f.s` 非 null 的值必须对应一个 observation `k`；纯全局世界事实才写 `s:null`。人数明确且成员可分别动作、位置可辨、被点名或可能分别承担关系时，输出体系和每个成员实例；实例以 `member_of` relation 指向体系。视觉 cue `q` 只写最短可比较原文短语。

输入：
{json.dumps(envelope, ensure_ascii=False, separators=(',', ':'))}
"""
