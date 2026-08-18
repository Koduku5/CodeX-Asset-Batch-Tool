from __future__ import annotations

import json
from typing import Any


def build_adjudication_prompt(component: dict[str, Any]) -> str:
    return f"""你是 Asset Evidence Compiler 的实体组件裁决器。你只处理下面一个完整连通组件。输入已经包含该组件的全部成员、概率边、硬约束和直接证据；不要检索外部资料，不要使用其他组件记忆，只返回 output schema 要求的 JSON。

任务：把每个 memberId 恰好放入一个 entityGroup。这里判断的是“是否同一个剧情实体/同一个物理对象/同一个空间”，不是“是否同一视觉形态”。同一人物换装、伪装、使用化名仍是同一实体；视觉形态会在下一阶段另行划分。

规则：
1. memberIds 必须无遗漏、无重复地覆盖输入 memberIds。不能因为证据弱就删除记录。
2. HARD CANNOT_LINK 两端不得进入同组；概率分数只是模型证据，不能覆盖硬约束。
3. 同名、相似名称或共同称谓不能单独证明 SAME。结合说话人、直接称呼、同场互动、身份揭示、固定习惯、身体标记、关系和时间连续性判断。
4. 被否认的称呼可能是语境化误称，也可能仍指向被称呼者；必须区分“这个称呼指向谁”和“称呼是否真实姓名”。
5. 只被提及或只有声音的记录仍可与已出现实体归为同一身份，但这不会让它单独生成制作资产。
6. 道具的完整体、拆出的独立子件、容器和内容物通常是不同实体，必要时用 relatedLinks 表示 part_of、contained_in、derived_from 等关系。
7. 同一个物理道具的烧焦、单页、拼合、公开证据等状态，如果证据显示物理连续，可以同组；同型号但不是同一件应分组。
8. 不同颜色的镜片碎片不是因为同属“镜片”就合并。组合后的整体与独立碎片通常是相关实体而非同一物理对象。
9. 场景简称、房间全称和同一空间不同标题可以同组；建筑内明确可独立调度的房间仍是不同空间。
10. relatedLinks 只写不同组但存在明确生产/物理关系的成员对。unresolvedPairs 只写看完全部证据仍存在两个近似等价解释的成员对；不要把一般低概率边全部抄进去。
11. 每个分组和关系只引用输入 members[].evidence 或 retrievedEvidence 中真实存在、直接支持判断的 blockId。retrievedEvidence 只是补充剧本证据，命中本身不证明 SAME。没有直接证据时 evidenceBlockIds 可以为空，不得编造。

组件输入：
{json.dumps(component, ensure_ascii=False, indent=2)}
"""
