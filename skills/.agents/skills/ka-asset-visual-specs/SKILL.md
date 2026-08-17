---
name: ka-asset-visual-specs
description: 依据一个已经正式累计的视觉资产及其只读世界观上下文，补全可直接交付美术或出图模型的 productionNotes，并说明实际补全的 inferenceBasis。
---

# 单资产视觉规格装填

只处理输入中的一个正式资产 JSON，并按提供的 schema 返回结果。

先依据 `asset.category` 完整读取且只读取一个对应 reference，然后再生成结果：

- `characters`：[角色视觉规格](references/characters.md)
- `creatures`：[生物视觉规格](references/creatures.md)
- `extras`：[群演与 NPC 视觉规格](references/extras-npcs.md)
- `scenes`：[场景视觉规格](references/scenes.md)
- `props`：[道具视觉规格](references/props.md)

## 输入含义

- `asset.scriptSetting` 是当前视觉形态的剧本明确设定。
- `asset.faction` 仅在角色、生物和群演类别中出现，表示原文明确的阵营或归属。
- `asset.worldContext.globalFrame` 是已经确认的宏观世界前提。
- `asset.worldContext.relevantWorldFacts` 是为当前资产召回的局部世界事实。只采用与当前 `scriptSetting`、`faction` 和视觉形态适用阶段一致的事实；互斥阶段不得混合。
- `factId`、`relevanceScore`、`matchedBy` 和 `retrievalSummary` 只是召回审计字段，不是故事事实，不得写入最终结果。

## productionNotes

输出一套脱离剧情上下文仍可直接制作、可复现的确定视觉定义。

- 只写可见、稳定，并且有助于辨识、复现或功能表达的结果。
- 不写依据、推理过程、信息缺口、候选方案、镜头、构图、生成命令、风格标签、剧情动作或临时情绪。
- 不用姓名、职业或身份标签代替外观。
- 不使用“可能”“可以”“或”“任选”等没有收敛到单一方案的表达。
- 信息不足时，只补齐形成一套明确可制作方案所必需的最少内容；优先服从已给出的时代、地域、文化、势力、技术或法术水平、材料、气候和资源条件。
- 只使用当前类别 reference 定义的视觉范围，不把其他类别的设计维度套入当前资产。

## inferenceBasis

只解释最终实际采用的补全如何受到世界观、环境、功能、身份层级和资源条件约束，并区分剧本明确事实、整体约束与最小补全。

不得复述完整剧本事实或 `productionNotes`，不得新增身份、经历、能力、阵营、品牌、象征含义、神器功能或剧情结果。没有发生推演时，固定填写“无需推演，制作说明均来自剧本明确设定”。
