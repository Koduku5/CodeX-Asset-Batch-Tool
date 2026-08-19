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

返回 schema 要求的紧凑 wire v2，只输出本地无法恢复的语义原子和数字证据序号。`z` 中的 seed、`cm` 中的候选提及、`df` 中的确定性事实、`dr` 中的确定性关系均由编译器只读生成；不得重复、删除或改写它们。名称、domain、既定类别和本地出现均不可写：
- `h` 只能按 seed key 补别名、身份锚点、视觉 cue 或额外 appearance，不含可改写 seed 的字段；
- `y` 只给 `z` 中类别码为 `u` 的 actor seed 补 character/creature/extra 分类；
- `o` 只能创建 key 以 `new_` 开头的新主体，严禁把 seed 放进 `o`，也不得另起 key 复制同场 seed。
`cm` 的 key 以 `cand_` 开头时，它只是本地发现的 noun span，不是 subject key：先检查它是否只是同场 `z` seed 的修饰、部件、材质或别称；若是，增强该 seed，不得复制新主体。只有语境确认它是未被任何 seed 覆盖的实际可见主体/物件/服装/容器/固定设施，才在 `o` 创建一个 `new_` 主体，并使用该候选所在 block 的数字证据；若不是视觉实体或仅是抽象/临时语言，不创建主体。不得把 `cand_` 填入 `h/y/f/r/e` 的 subject 字段。
`f`、`r`、`e` 只补本地无法可靠机械判定的身份、世界、视觉、复杂关系或变化；它们可直接引用 seed key 或 new subject key，没有记录 ID，记录 ID 由本地按数组顺序生成。`a` 只能放被原文证明为该主体稳定称呼的别名；“今晚都可这样叫”“临时称呼”“所有戴某物的人都可这样叫”一类语境化或共用称呼绝不能放进 `a`。音效、OS、电话、广播和其他仅声音证据不得放入 `p`，它们不产生视觉 appearance。

逐块扫描 `script`：先以 `z/cm/df/dr` 为准，再仅补齐本地候选之外所有实际可见主体、物件、服装、容器、固定设施，以及真正复杂的关系、视觉事实和变化事件。声音/提及不产 appearance；可区分群体逐实例并以 `member_of` 连接。每个新建或增强 observation 必须有支持证据；所有 block 必须处理或列入 `u`，不得用虚构主体闭合 coverage。appearance 的每个 cue 必须使用 ontology 规定的受控 `d`；`formRelevant` 由本地按该维度确定性派生，不由你填写。位置、交互和临时状态不可伪装成稳定形态 cue。

输入：
{json.dumps(envelope, ensure_ascii=False, separators=(',', ':'))}
"""


__all__ = ["build_observation_delta_v2_prompt"]
