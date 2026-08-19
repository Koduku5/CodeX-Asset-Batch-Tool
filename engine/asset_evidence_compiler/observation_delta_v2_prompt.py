from __future__ import annotations

import json

from .observation_input import build_observation_input_view
from .screenplay_parser import ScenePacket


def build_observation_delta_v2_prompt(packet: ScenePacket) -> str:
    view = build_observation_input_view(packet)
    screenplay = "\n".join(
        f"[{index}]{block['source_text']}"
        for index, block in enumerate(packet.block_metadata, 1)
    )
    envelope = {
        "engineMode": "observation_delta_v2",
        **view,
        "script": screenplay,
    }
    return f"""使用 $ka-episode-asset-analysis 的 Observation 模式处理此独立场景包。完整读取 compiler-observation-contract、observation-category-ontology 与 observation-mode；它们是输入编码和高召回的唯一规则，不得读取或套用制作资格门槛。

返回 schema 要求的紧凑 wire v2，只输出本地无法恢复的语义原子和数字证据序号。`z` 中的 seed 已由本地保留，可直接被事实/关系/事件引用；除非补充类别、别名、锚点、视觉 cue 或额外 appearance，不要在 `o` 重复 seed，也不得另起 key 复制同场 seed。

逐块扫描 `script`：补齐 seed 以外所有实际可见主体、物件、服装、容器、固定设施，以及必要关系、视觉事实和变化事件。声音/提及不产 appearance；可区分群体逐实例并以 `member_of` 连接。每个新建或增强 observation 必须有支持证据；所有 block 必须处理或列入 `u`，不得用虚构主体闭合 coverage。

输入：
{json.dumps(envelope, ensure_ascii=False, separators=(',', ':'))}
"""


__all__ = ["build_observation_delta_v2_prompt"]
