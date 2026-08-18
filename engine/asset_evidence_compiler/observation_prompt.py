from __future__ import annotations

import json

from .screenplay_parser import ScenePacket


def build_observation_prompt(packet: ScenePacket) -> str:
    input_envelope = {
        "packetId": packet.packet_id,
        "episode": packet.episode,
        "sceneIds": packet.scene_ids,
        "blockIds": packet.block_ids,
        "screenplay": packet.text,
    }
    return f"""你是 Asset Evidence Compiler 的原子观察提取器。你只处理这一个独立场景包，不使用其他集的记忆，不做跨集实体合并，也不分配实体或资产编号。

目标不是直接列最终资产，而是无损提取后续概率消解和制作判定需要的局部主体、视觉呈现、剧本事实、关系与变化事件。只返回调用方 output schema 要求的 JSON。

硬规则：
1. 完整阅读包内所有 block。coverage 必须逐个覆盖输入 blockId，不能遗漏或重复；无法判断写 unresolved，不能静默跳过。
2. 人形、非人解剖主体、NPC/群体、空间、道具五条制作路线都要扫描，但输出仍是一份原子观察回执。
3. 只在画面直接呈现或经清晰照片/屏幕/投影呈现时使用 direct/clear_media。只有声音使用 voice_only，只有对白、名册、告示或转述使用 mentioned。
4. voice_only 和 mentioned 主体可以保留身份事实，但 requiresIndependentReference 必须为 false，不能借此生成制作资产。
5. requiresIndependentReference 只在对象需要跨镜头/跨集保持同一视觉身份、具有专属设计、会被近距离读取/操作、是可复用体系，或一次性画面复杂到必须先有参考图时为 true。
6. 普通可见物件、固定场景设施、临时动作、表情、姿势、天气、光照、轻微污损不能因为“出现了”就升级为独立资产。
7. 同一局部主体在本包内的姓名、化名、头衔、岗位称呼写进 aliases；有歧义的相同表面称呼必须建立不同 subjectKey，不能仅按字符串合并。
8. identityAnchors 只写可跨场景比较的身份锚点，如身体标记、固定习惯、明确经历、专属关系；普通情绪和当前动作不写。
9. visualFacts 只写原文明示的外观、解剖、服装体系、结构、材质、颜色、空间布局等可比较事实。身份、能力、用途和剧情结果另写 facts/relations。
10. changeEvents 记录可能影响完整参考图的换装、伪装、变身、展开、损毁重构或空间变化；轻微瞬时状态写 minor_transient，不因此直接拆形态。
11. 世界事实只保留跨场景稳定成立或具有明确阶段边界的命题，保留条件、范围、门槛、代价和例外；不写剧情流水或推测。
12. 一切结论必须引用直接支持它的真实 blockId；不得生成输入中不存在的 ID。

分类语义：
- actor 域可以覆盖角色、生物、群演和具有身份连续性的机械主体，sourceCategory 再标记 character/creature/extra/prop/unknown；
- object 域用于可分离物件、设备、载具和独立服装；
- place 域用于实际承载画面并需要稳定空间设计的场景。
- 同一交付目标不得为了规避判断同时复制到两个 sourceCategory；从属元素只有自身也需要独立参考时才另建 object。

输入：
{json.dumps(input_envelope, ensure_ascii=False, indent=2)}
"""

