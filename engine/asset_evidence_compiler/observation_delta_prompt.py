from __future__ import annotations

import json

from .screenplay_parser import ScenePacket


def build_observation_delta_prompt(packet: ScenePacket) -> str:
    compact_screenplay = packet.text
    for index, block_id in enumerate(packet.block_ids, 1):
        compact_screenplay = compact_screenplay.replace(f"[{block_id}]", f"[{index}]")
    envelope = {
        "engineMode": "evidence_observation_delta",
        "packetId": packet.packet_id,
        "blockCount": len(packet.block_ids),
        "structureHints": packet.structure_hints,
        "screenplayWithBlockOrdinals": compact_screenplay,
    }
    return f"""使用 $ka-episode-asset-analysis 完成一个独立场景包的事实观察；遵循随附 Skill 的 Observation 规则。

这是紧凑回执：模型只写无法由本地剧本解析器恢复的语义事实。不得重复 coverage、sceneId、orderInPacket、完整 blockId、制作资格或 productionReason。本地会把 blockOrdinal 映射回证据 ID，并自动补全所有 coverage 与 direct/clear_media 的制作默认值。

`structureHints` 中 `b` 是块序号、`k` 是块类型、`v` 是可见性、`t` 是舞台指示多标签；它只负责结构路由。mixed_or_unknown 必须读原文，declared_not_visible 不能算实际出场，form:unresolved 不能直接拆形态。

逐块扫描所有直接可见主体、物件、服装、容器、固定设施、空间；它们必须各有 observation 和 direct/clear_media appearance。声音/提及只保留身份或世界事实，且不可产生 appearance。若原文明示人数且成员可分别动作、位置可辨、被点名或后续可能分别承担关系，必须输出一个群体体系 observation 和每个成员实例 observation；每个实例以 `member_of` relation 指向体系，不能将多个实例压成一个“若干人”主体。一个 subject 只写一次；所有别名、身份锚点、appearance、视觉差异、关系、变化写最短的原文明示表述。只有无法判断的块才写 unresolvedBlockOrdinals。

输入：
{json.dumps(envelope, ensure_ascii=False, indent=2)}
"""
