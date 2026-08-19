from __future__ import annotations

import json
from typing import Any


def build_visual_form_prompt(case: dict[str, Any]) -> str:
    return f"""你是 Asset Evidence Compiler 的视觉形态裁决器。实体身份已经确定；你只判断同一实体在剧本中需要哪些不同的完整制作形态。不要重新拆实体，不要做美术设计补全，只返回 output schema 要求的 JSON。

规则：
1. primaryForm 是必填的首个完整视觉形态；additionalForms 只放其余需要独立、稳定参考的形态。整体服装体系、稳定伪装、变身、主要结构、展开/闭合或损毁重构如果导致旧参考图无法稳定复现新状态，应拆形态。
2. 表情、姿势、手持物变化、光照、雨水、煤灰、墨迹、轻微破损和短暂动作通常不拆形态；用 same_form/state_only transition 表示。
3. 只依据输入的剧本事实。不得补颜色、材质、五官或设计提案；角色设计会在下游通过 baseDesignInput/formDesignInput 单独完成。
4. appearance 的 presenceMode 为 direct/clear_media 才是视觉 appearance。`visualCues` 中只有 `formRelevant=true` 的受控 cue 可以作为拆形态证据；`false` 的位置、交互、关系和临时状态仍是事实，但不得据此拆形态。每个视觉 appearance 必须至少进入一个 form，或进入 neutralAppearanceIds；没有足够服装/结构证据且无法从连续性确定形态时放 neutral，不得猜测。**但本案件既然被送来裁决，就至少有一个 direct/clear_media appearance：primaryForm 必须列入至少一个这样的 appearanceId，并引用它的 evidenceBlockIds；不得把全部视觉 appearance 都放入 neutral 而留下空 primaryForm。**
5. mentioned/voice_only 必须且只能放 nonVisualAppearanceIds，不得因此产生 form。
6. 同一场内发生形态转换时，同一个 appearanceId 可以同时列入转换前后两个 form；否则避免重复。
7. 每个 changeEvent 都必须恰好写入一条 transition。requiresTransitionDecision=true 的事件必须明确 new_form/same_form/destroyed/state_only；from/to 无证据时可为 null，不能编造。
8. requiresSeparateProductionAsset 只对确实需要单独完整参考的形态为 true。独立道具实体不会因为被穿戴就被吞进角色形态，角色形态只记录剧本明示的穿戴事实。
9. 每个 form、visualFact 和 transition 只能引用输入 evidence 中存在且直接支持它的 blockId。不能引用外部资料。
10. unresolved 只保留存在两个近似等价制作解释且原文无法决定的情况；缺少服装描述应进 neutral，不是人工问题。

视觉案件输入：
{json.dumps(case, ensure_ascii=False, indent=2)}
"""
