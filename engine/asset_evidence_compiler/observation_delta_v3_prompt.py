from __future__ import annotations

import json

from .observation_input import build_observation_input_view
from .screenplay_parser import ScenePacket


def build_observation_delta_v3_prompt(
    packet: ScenePacket | dict,
    *,
    semantic: dict,
    ledger: dict,
) -> str:
    """Build the sole Observation Wire V3 prompt."""

    view = build_observation_input_view(
        packet,
        semantic=semantic,
        ledger=ledger,
    )
    metadata = (
        packet.get("block_metadata", [])
        if isinstance(packet, dict)
        else packet.block_metadata
    )
    screenplay = "\n".join(
        f"[{index}]{block['source_text']}"
        for index, block in enumerate(metadata, 1)
    )
    envelope = {
        "engineMode": "observation_delta_v3",
        **view,
        "script": screenplay,
    }
    return f"""使用 $ka-episode-asset-analysis 的 Observation 模式处理此独立场景包。完整读取 compiler-observation-contract、observation-category-ontology 与 observation-mode；不得读取或套用制作资格门槛。

返回 schema 要求的紧凑 wire v3。`z/cm/df/dr` 是编译器只读结构；不得重复、删除或改写。`cl/ev/ar/sa` 是 Block 内 Clause/Event/Argument/Assertion 辅助视图：`cl=[clause序号,block序号,semantic起止,source起止]`，`ev=[event序号,clause序号,tag码]`，`ar=[候选key,event序号,source起止,role]`，`sa=[event序号,subject或null,producer,authority,predicate,value,stance]`。它们用于精确定位，不是开放语义最终真值；必须结合原始 `script` 判断。

- `h` 只增强现有 seed；`o` 只创建 `new_` 主体；`y/f/r/e/x/u` 遵守当前 Wire V3 语义。
- `h.p[*].e` 与 `o.p[*].e` 必须引用同一 Scene 的 Event 序号；视觉 cue 使用 `q.e`，不得再给 appearance/cue 填 Block 序号。Alias、Fact、Relation、Change、Exclusion 与 Coverage 仍使用 Block 序号。
- 每个 `p` 都是对该 Subject 在所引 Event 中 `direct/clear_media` 的明确判断；声音、提及、远端文字聊天不得放入 `p`。
- `s` 只追加 scoped correction：`g` 是 seed/new subject 或 event modality 使用 null；`e` 是 Event 序号；`p` 是 presence/delivery/modality；`a` 是 support/refute。不要在 `s` 重复与 `p` 相同的 direct/clear_media 判断。
- Delivery 与人物是否出镜相互独立；OS、电话、广播不能单独推出人物可见或不可见。同一 Block 有声画混合时，分别对主体所在 Event 判断。
- `cand_` 只是候选 span，不是 subject key；只有确认是未被 seed 覆盖的开放式视觉主体时才创建 `new_`。
- 所有 Block 必须处理或列入 `u`；不得用虚构主体闭合 coverage。稳定别名、视觉 cue、事实和关系仍必须有原文证据。

输入：
{json.dumps(envelope, ensure_ascii=False, separators=(',', ':'))}
"""


__all__ = ["build_observation_delta_v3_prompt"]
