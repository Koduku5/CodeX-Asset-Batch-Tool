from __future__ import annotations

import json

from .screenplay_parser import ScenePacket


def build_observation_prompt(packet: ScenePacket) -> str:
    input_envelope = {
        "engineMode": "evidence_observation",
        "packetId": packet.packet_id,
        "episode": packet.episode,
        "sceneIds": packet.scene_ids,
        "blockIds": packet.block_ids,
        "structureHints": packet.structure_hints,
        "screenplay": packet.text,
    }
    return f"""使用 $ka-episode-asset-analysis 完成这一个独立场景包的 `engineMode: evidence_observation` 任务。严格读取该 Skill 的全部分类 reference；新引擎 Observation 模式优先于旧候选资产模式。

你只处理本包，不使用其他集记忆，不做跨集实体合并，也不分配实体或资产编号。目标是无损提取后续实体消解、视觉形态和制作判定所需的局部主体、视觉呈现、剧本事实、关系与变化事件。直接可见的主体、物件、服装、容器、固定设施和空间必须入账；不得根据是否值得独立制作过滤。只返回调用方 output schema 要求的 JSON。

回执约束：
1. `schemaVersion` 必须为 2，`observationMode` 必须为 `evidence_observation`。
2. coverage 逐个覆盖输入 blockId，不能遗漏或重复；无法判断写 unresolved，不能静默跳过。
3. 只在画面直接呈现或经清晰照片/屏幕/投影呈现时使用 direct/clear_media；只有声音使用 voice_only，只有对白、名册、告示或转述使用 mentioned。
4. direct/clear_media 的 `requiresIndependentReference` 一律为 false、`productionReason` 为 null：false 表示已召回但尚未证明独立制作，不是排除。voice_only/mentioned 同样不得产生制作资产。
5. 同一包内的姓名、化名、头衔和岗位称呼写入 aliases；相同表面称呼但指向不明时建立不同 subjectKey，不能按字符串硬合并。
6. `structureHints` 是本地确定性结构路由：`b` 为本包 block 顺序，`k` 为块类型，`v` 为可见性，`t` 为舞台指示多标签。它不删除原文，也不替代语义抽取；mixed_or_unknown 必须阅读原文，declared_not_visible 不算实际出场。
7. identityAnchors、visualFacts、facts、relations 与 changeEvents 仅记录原文明示且可由 blockId 直接支持的内容；`form: unresolved` 只是视觉变化候选，轻微瞬时状态仍写 minor_transient，不直接拆形态。

输入：
{json.dumps(input_envelope, ensure_ascii=False, indent=2)}
"""
