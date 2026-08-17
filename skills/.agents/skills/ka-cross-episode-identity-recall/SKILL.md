---
name: ka-cross-episode-identity-recall
description: 分析跨集候选组件包，依据原文身份事实找出需要共同复核的组件，并补录有证据但单集提取遗漏的候选别名。用于输入包含 bridgeId、bucket、components、identityFacts 的跨集身份线索查找任务。
---

# 跨集身份线索查找

输入已经完成候选汇总、精确名称或别名连接和范围裁剪。本 Skill 只选择应进入同一个后续身份案件的候选组件，并补录候选级别名声明；不得判断最终实体、视觉形态或分配正式编号。

## 执行顺序

1. 根据输入组件实际包含的类别，完整读取对应 reference：
   - `characters` 或 `extras`：[角色、NPC 与群演召回](references/characters-extras.md)
   - `creatures`：[生物召回](references/creatures.md)
   - `props`：[道具召回](references/props.md)
2. 每次都完整读取[候选级别名补录](references/alias-claims.md)。即使预计没有别名也不得跳过。
3. 只按已读取的类别 reference 判断不同组件是否值得共同进入后续身份案件；组件内部已有连接不需要重复确认。
4. 独立检查遗漏称呼并生成 `aliasClaims`。别名补录与组件召回互不依赖。

`bucket: "subjects"` 只允许角色、NPC、群演和生物组件；`bucket: "props"` 只允许道具组件。场景不进入本阶段。

## 共通边界

- `bridgeGroups` 只是扩大后续复核的召回范围，不是同一实体结论。
- 只连接不同 `componentId`；未选组件由脚本保持原状，不会丢失。
- 若一个逻辑组超过 `maxGroupComponents`，应拆成多个有重叠锚点的分组，使同一身份链在后续有界案件中仍能完整传递。
- 每个分组内的 `componentId` 不得重复；同一组件可以在多个分组中复用为身份链锚点，但不得用于连接证据不相干的逻辑组。
- 外观相似本身不能建立身份连接，也不能在本阶段判断视觉资产复用。
- 角色、生物或群演不得与道具互连；部件与整体、容器与内容物、同系列不同实例保持分开。
- 证据不足时省略，不要为提高召回数量制造弱连接。

## 输入与输出

`bridgeId` 原样返回。`bridgeGroups[].componentIds` 只能引用输入中的组件编号，至少包含两个不同编号，且不得超过 `maxGroupComponents`。`aliasClaims` 的字段语义和证据要求完全由别名 reference 定义。

严格按本次调用提供的 output schema 返回 JSON，不增加字段或解释文字，不改写任何输入编号。
